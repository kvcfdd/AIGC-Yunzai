import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import cfg from "../../lib/config/config.js"
import { initSchema } from "../../lib/ai_core/memory/schema.js"
import { ConversationStore } from "../../lib/ai_core/memory/sqlite-store.js"
import * as summaryStore from "../../lib/ai_core/memory/summary-store.js"
import { listActiveNotes } from "../../lib/ai_core/memory/note-store.js"
import { buildDailyTranscript, dayRange, isSummaryEnabled, lastCompleteDay, resolveSummaryConfig, summarizeDaily } from "../../lib/ai_core/memory/daily-summary.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

test.after(() => {
  for (const watcher of Object.values(cfg.watcher || {})) watcher.close?.()
})

const sid = { self_id: "9", user_id: "1" }
const noEmbed = { aigc: { embeddings: { enable: false } } }

test("memory daily: 故事写入、关键词检索、时间检索与删除", async () => {
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const [row] = summaryStore.insertStories(db, {
    sid,
    day: "2026-11-07",
    stories: [{ summary: "用户喜欢喝奶茶，周末去上海。", chats: [{ type: "私聊", name: "" }], importance: 4 }],
  })
  assert.equal(row.day, "2026-11-07")
  assert.equal(row.is_empty, 0)
  assert.equal(row.importance, 4)

  const hits = await summaryStore.searchStories(sid, "奶茶", { database: db, config: noEmbed })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].day, "2026-11-07")
  assert.equal(hits[0].id, row.id)

  const timeOnly = await summaryStore.searchStories(sid, "", {
    database: db,
    config: noEmbed,
    startMs: new Date(2026, 10, 1).getTime(),
    endMs: new Date(2026, 10, 8).getTime(),
  })
  assert.equal(timeOnly.length, 1)

  const span = summaryStore.span(sid, { database: db })
  assert.equal(span.first, "2026-11-07")
  assert.equal(span.days, 1)

  assert.equal(await summaryStore.clearUserStories(sid, { database: db }), 1)
  assert.equal(summaryStore.getStories(db, sid, "2026-11-07").length, 0)
  assert.equal((await summaryStore.searchStories(sid, "奶茶", { database: db, config: noEmbed })).length, 0)
  db.close()
})

test("memory daily: 按话题切分故事并保存原始对话", async () => {
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const rows = [
    { turn: 1, role: "user", content: "上午聊了项目预算，预算三十五万，下周一看合同。", created_at: new Date(2026, 10, 7, 9, 10).getTime(), payload: JSON.stringify({ chat_type: "私聊" }) },
    { turn: 1, role: "assistant", content: "记下了预算和看合同的时间。", created_at: new Date(2026, 10, 7, 9, 12).getTime(), payload: "{}" },
    { turn: 2, role: "user", content: "下午聊到晚上想吃火锅，顺便推荐了一家店。", created_at: new Date(2026, 10, 7, 15, 10).getTime(), payload: JSON.stringify({ chat_type: "私聊" }) },
    { turn: 2, role: "assistant", content: "好，晚上可以吃火锅。", created_at: new Date(2026, 10, 7, 15, 12).getTime(), payload: "{}" },
  ]
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => rows,
  }
  const provider = {
    chat: async () => ({
      content: JSON.stringify([
        { start_time: "08:00", end_time: "08:30", summary: "项目预算三十五万，下周一看合同。", importance: 5 },
        { start_time: "14:00", end_time: "14:30", summary: "用户晚上想吃火锅。", importance: 2 },
      ]),
    }),
  }
  const res = await summarizeDaily({ config, provider, now, database: db, messageStore })
  assert.equal(res.summaries, 1)
  const stories = summaryStore.getStories(db, sid, "2026-11-07")
  assert.equal(stories.length, 2)
  assert.match(stories[0].raw, /预算三十五万/)
  assert.doesNotMatch(stories[0].raw, /火锅/)
  assert.match(stories[1].raw, /火锅/)
  assert.doesNotMatch(stories[1].raw, /预算三十五万/)

  const detail = summaryStore.getStoryDetail(sid, stories[0].id, { database: db })
  assert.equal(detail.importance, 5)
  assert.match(detail.raw, /预算三十五万/)

  // 检索结果带 story_id，供 memory_read 继续回查
  const hits = await summaryStore.searchStories(sid, "预算", { database: db, config })
  assert.equal(hits[0].id, stories[0].id)
  db.close()
})

test("memory daily: 删除当天最后一个故事后不再重建", async () => {
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const [story] = summaryStore.insertStories(db, { sid, day: "2026-11-07", stories: [{ summary: "用户确认项目预算", importance: 4, raw: "预算三十五万" }] })
  await summaryStore.deleteStory(db, story.id)
  assert.equal(summaryStore.isDayDeleted(db, sid, "2026-11-07"), true)

  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  let calls = 0
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => [{ turn: 1, role: "user", content: "这是一段足够长的用户发言，用来确认删除后的日子不会被夜间任务重新生成记忆故事，所以这里写满五十个字符以上。", created_at: new Date(2026, 10, 7, 9, 0).getTime(), payload: JSON.stringify({ chat_type: "私聊" }) }],
  }
  const res = await summarizeDaily({ config, provider: { chat: async () => (calls++, { content: "[]" }) }, now, database: db, messageStore })
  assert.equal(res.summaries, 0)
  assert.equal(calls, 0, "被删除的日子不再调用模型")
  assert.equal(summaryStore.getStories(db, sid, "2026-11-07").length, 0)
  db.close()
})

test("memory daily: 故事生成后自动沉淀便签", async () => {
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => [
      { turn: 1, role: "user", content: "项目预算定为三十五万，下周一签合同，这是比较长期的项目安排，需要持续跟进到月底，中间还要确认法务和采购流程。", created_at: new Date(2026, 10, 7, 9, 10).getTime(), payload: JSON.stringify({ chat_type: "私聊" }) },
      { turn: 1, role: "assistant", content: "记下了预算和签约时间。", created_at: new Date(2026, 10, 7, 9, 12).getTime(), payload: "{}" },
    ],
  }
  const provider = {
    chat: async messages => {
      if (messages[0]?.content?.includes("长期记忆整理助手")) {
        return { content: JSON.stringify([{ action: "add", category: "preference", content: "项目预算三十五万", source_story_id: 1 }]) }
      }
      return { content: JSON.stringify([{ start_time: "09:00", end_time: "10:00", summary: "用户确认项目预算三十五万，下周一签合同。", importance: 4 }]) }
    },
  }
  await summarizeDaily({ config, provider, now, database: db, messageStore })
  const notes = listActiveNotes(db, { selfId: "9", scope: "user", ownerId: "1" })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].content, "项目预算三十五万")
  assert.equal(notes[0].category, "preference")
  assert.equal(notes[0].source_story_id, 1)
  assert.equal(summaryStore.getStories(db, sid, "2026-11-07")[0].notes_done, 1)
  db.close()
})

test("memory daily: 跨午夜轮次整轮保存原文", async () => {
  const now = new Date(2026, 10, 8, 0, 30).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const rows = [
    { turn: 1, role: "user", content: "马上零点了，先确认一下明天的安排，记得八点出发去机场，不要迟到，行李也要提前收拾好。", created_at: new Date(2026, 10, 7, 23, 59).getTime(), payload: JSON.stringify({ chat_type: "私聊" }) },
    { turn: 1, role: "assistant", content: "好的，八点出发去机场，我会记住，行李也会提前收拾。", created_at: new Date(2026, 10, 8, 0, 5).getTime(), payload: "{}" },
  ]
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => rows,
  }
  const provider = { chat: async () => ({ content: JSON.stringify([{ start_time: "23:59", end_time: "23:59", summary: "用户确认明天八点去机场。", importance: 3 }]) }) }
  await summarizeDaily({ config, provider, now, database: db, messageStore })
  const [story] = summaryStore.getStories(db, sid, "2026-11-07")
  assert.match(story.raw, /八点出发去机场，我会记住/, "跨午夜后的助手回复也要保存")
  assert.equal(story.end_at, new Date(2026, 10, 8, 0, 5).getTime())
  db.close()
})

test("memory daily: 总结向量化与语义检索", async () => {
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      embeddings: { enable: true, model_config: "emb", adapter: "gemini", retrieval: { min_similarity: 0.5 } },
      models: [{ name: "emb", model: "m", base_url: "https://example.com", api_keys: "k", dimensions: 3 }],
    },
  }
  const embed = texts => texts.map(text => (text.includes("奶茶") ? [1, 0, 0] : text.includes("旅行") ? [0, 1, 0] : [0, 0, 1]))
  const [a] = summaryStore.insertStories(db, { sid, day: "2026-11-05", stories: [{ summary: "用户喜欢喝奶茶" }] })
  const [b] = summaryStore.insertStories(db, { sid, day: "2026-11-06", stories: [{ summary: "用户计划去旅行" }] })
  assert.equal(await summaryStore.embedStory(db, a, { config, embed }), true)
  assert.equal(await summaryStore.embedStory(db, b, { config, embed }), true)

  const hits = await summaryStore.searchStories(sid, "奶茶", { database: db, config, embed })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].day, "2026-11-05")
  db.close()
})

test("memory daily: 用户消息日期按本地自然日归日，不跨日重复", () => {
  const db = new Database(":memory:")
  initSchema(db)
  const insert = db.prepare("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload) VALUES (?, ?, ?, 'user', 'x', ?, '{}')")
  insert.run("9", "1", 1, new Date(2026, 10, 6, 23, 40).getTime())
  insert.run("9", "1", 2, new Date(2026, 10, 6, 23, 55).getTime())
  insert.run("9", "1", 3, new Date(2026, 10, 7, 0, 5).getTime())
  insert.run("9", "2", 1, new Date(2026, 10, 6, 23, 55).getTime())

  const store = new ConversationStore()
  store._db = db
  assert.deepEqual(
    store.userMessageDays({ self_id: "9", user_id: "1" }).map(row => row.day),
    ["2026-11-06", "2026-11-07"],
  )
  assert.deepEqual(
    store.userMessageDays({ self_id: "9", user_id: "2" }).map(row => row.day),
    ["2026-11-06"],
  )
  db.close()
})

test("memory daily: 转录保留群聊/私聊标识与工具调用轨迹", () => {
  const now = new Date(2026, 10, 7, 12, 30).getTime()
  const { transcript, chats } = buildDailyTranscript([
    { turn: 1, role: "user", content: "群里说的话", created_at: now, payload: JSON.stringify({ chat_type: "群聊", group_name: "测试群" }) },
    { turn: 1, role: "assistant", content: null, created_at: now, payload: "{}" },
    { turn: 1, role: "tool", content: "SECRET RESULT", created_at: now, payload: JSON.stringify({ name: "web_search", is_error: false }) },
    { turn: 1, role: "assistant", content: "群回复", created_at: now, payload: "{}" },
    { turn: 2, role: "user", content: "定时注入", created_at: now, payload: JSON.stringify({ chat_type: "私聊", inject_source: "schedule" }) },
    { turn: 2, role: "assistant", content: "注入回复", created_at: now, payload: "{}" },
    { turn: 3, role: "user", content: "私聊说的话 [图片](data/aigc/chat/x.png)", created_at: now, payload: JSON.stringify({ chat_type: "私聊" }) },
    { turn: 4, role: "user", content: "后台任务结果", created_at: now, payload: JSON.stringify({ chat_type: "私聊", inject_source: "agent" }) },
  ])
  assert.match(transcript, /\[群聊: 测试群\] 用户: 群里说的话/)
  assert.match(transcript, /\[群聊: 测试群\] 工具: web_search/)
  assert.match(transcript, /\[群聊: 测试群\] 助手: 群回复/)
  assert.match(transcript, /\[私聊\] 自动唤醒\(定时任务\): 定时注入/)
  assert.match(transcript, /\[私聊\] 助手: 注入回复/)
  assert.match(transcript, /\[私聊\] 用户: 私聊说的话 \[图片\]/)
  assert.match(transcript, /\[私聊\] 自动唤醒\(后台任务\): 后台任务结果/)
  assert.doesNotMatch(transcript, /SECRET RESULT|data\/aigc/)
  assert.deepEqual(chats, [
    { type: "群聊", name: "测试群" },
    { type: "私聊", name: "" },
  ])
})

test("memory daily: 配置解析、自然日窗口与任务幂等", async () => {
  assert.equal(isSummaryEnabled({}), false)
  assert.equal(isSummaryEnabled({ aigc: { memory: { enable: true } } }), true)
  assert.deepEqual(resolveSummaryConfig({}), { modelConfig: "", adapter: "" })

  const now = new Date(2026, 10, 8, 0, 5).getTime()
  assert.equal(lastCompleteDay(now), "2026-11-07")
  assert.equal(lastCompleteDay(new Date(2026, 10, 7, 23, 55).getTime()), "2026-11-06")
  assert.deepEqual(dayRange("2026-11-07"), [new Date(2026, 10, 7, 0, 0).getTime(), new Date(2026, 10, 8, 0, 0).getTime()])

  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => [
      { turn: 1, role: "user", content: "我喜欢喝奶茶，周末打算和朋友们一起去上海玩两天，顺便看看外滩的夜景和豫园的小吃。", created_at: now - 86400000, payload: JSON.stringify({ chat_type: "私聊" }) },
      { turn: 1, role: "assistant", content: "记住了，周末去上海，注意天气，可以提前订好酒店和外滩附近的餐厅。", created_at: now - 86400000, payload: "{}" },
    ],
  }
  let calls = 0
  const provider = {
    chat: async messages => {
      calls++
      if (messages[0]?.content?.includes("长期记忆整理助手")) return { content: "[]" }
      return { content: JSON.stringify([{ start_time: "12:00", end_time: "13:00", summary: "用户喜欢喝奶茶。", importance: 4 }]) }
    },
  }
  const first = await summarizeDaily({ config, provider, now, database: db, messageStore })
  assert.equal(first.summaries, 1)
  const [row] = summaryStore.getStories(db, sid, "2026-11-07")
  assert.match(row.summary, /奶茶/)
  assert.equal(row.importance, 4)
  assert.equal(row.start_at, new Date(2026, 10, 7, 12, 0).getTime())
  assert.match(row.raw, /我喜欢喝奶茶/)
  assert.equal(row.notes_done, 1, "故事生成后完成便签沉淀")
  const second = await summarizeDaily({ config, provider, now, database: db, messageStore })
  assert.equal(second.summaries, 0)
  assert.equal(calls, 2, "第二次不再重复整理故事与便签")
  db.close()
})

test("memory daily: [无重要记忆] 识别为空总结", async () => {
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => [{ turn: 1, role: "user", content: "这是一段足够长的用户发言，用来触发每日总结流程，内容需要明显超过五十个字符才能生成记忆，所以这里再多写一些具体细节和安排。", created_at: now - 86400000, payload: JSON.stringify({ chat_type: "私聊" }) }],
  }
  const res = await summarizeDaily({ config, provider: { chat: async () => ({ content: "[]" }) }, now, database: db, messageStore })
  assert.equal(res.summaries, 1)
  const [row] = summaryStore.getStories(db, sid, "2026-11-07")
  assert.equal(row.is_empty, 1)
  assert.match(row.summary, /无重要记忆/)
  db.close()
})

test("memory daily: 从旧到新逐天总结，过短记录跳过", async () => {
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  const db = new Database(":memory:")
  summaryStore.ensureSchema(db)
  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  const longRows = [{ turn: 1, role: "user", content: "这是一段足够长的用户发言，用来触发每日总结流程，内容需要明显超过五十个字符才能生成记忆，所以这里再多写一些具体细节和安排。", created_at: now - 86400000, payload: JSON.stringify({ chat_type: "私聊" }) }]
  const days = ["2026-11-05", "2026-11-06", "2026-11-07"]
  const observedDays = []
  const messageStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => days.map(day => ({ day })),
    messagesForDay: (sid, startMs) => {
      observedDays.push(summaryStore.dayKey(startMs))
      return longRows
    },
  }
  const provider = { chat: async () => ({ content: "```json\n" + JSON.stringify([{ start_time: "09:00", end_time: "10:00", summary: "用户说明了当天的安排。", importance: 3 }]) + "\n```" }) }
  const res = await summarizeDaily({ config, provider, now, database: db, messageStore })
  assert.equal(res.summaries, 3)
  assert.deepEqual(observedDays, days)

  const emptyDb = new Database(":memory:")
  summaryStore.ensureSchema(emptyDb)
  let shortCalls = 0
  const shortStore = {
    usersWithMessages: () => [{ self_id: "9", user_id: "1" }],
    userMessageDays: () => [{ day: "2026-11-07" }],
    messagesForDay: () => [{ turn: 1, role: "user", content: "嗯", created_at: now - 86400000, payload: JSON.stringify({ chat_type: "私聊" }) }],
  }
  const short = await summarizeDaily({ config, provider: { chat: async () => (shortCalls++, { content: "x" }) }, now, database: emptyDb, messageStore: shortStore })
  assert.equal(short.summaries, 0)
  assert.equal(shortCalls, 0)
  db.close()
  emptyDb.close()
})

test("memory daily: 清除记忆后只总结清除时间之后的消息", async () => {
  const db = new Database(":memory:")
  initSchema(db)
  summaryStore.ensureSchema(db)
  const store = new ConversationStore()
  store._db = db
  const sid = { self_id: "9", user_id: "1" }
  const oldAt = new Date(2026, 10, 7, 12, 0).getTime()
  const clearedAt = new Date(2026, 10, 7, 13, 0).getTime()
  const now = new Date(2026, 10, 8, 0, 5).getTime()
  db.prepare("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload) VALUES ('9', '1', 1, 'user', ?, ?, ?)").run("这是一段足够长的用户发言，用来触发每日总结流程，内容需要明显超过五十个字符才能生成记忆，所以这里再多写一些具体细节和安排。", oldAt, JSON.stringify({ chat_type: "私聊" }))
  await summaryStore.clearUserMemory(sid, { database: db, now: clearedAt })

  const config = {
    aigc: {
      model_config: "main",
      adapter: "gemini",
      models: [{ name: "main", model: "m", base_url: "https://x", api_keys: "k" }],
      embeddings: { enable: false },
      memory: { enable: true },
    },
  }
  let calls = 0
  const res = await summarizeDaily({ config, provider: { chat: async () => (calls++, { content: "不该生成" }) }, now, database: db, messageStore: store })
  assert.equal(res.summaries, 0)
  assert.equal(calls, 0, "清除时间之前的消息不进入总结")

  // 清除之后的新消息仍会正常总结
  db.prepare("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload) VALUES ('9', '1', 2, 'user', ?, ?, ?)").run("清除记忆之后的新发言同样足够长，用来确认新的对话仍会正常进入每日总结流程，而不是被清除时间点永久跳过。", clearedAt + 3600000, JSON.stringify({ chat_type: "私聊" }))
  const after = await summarizeDaily({
    config,
    provider: {
      chat: async messages => {
        calls++
        if (messages[0]?.content?.includes("长期记忆整理助手")) return { content: "[]" }
        return { content: JSON.stringify([{ summary: "新的记忆", importance: 3 }]) }
      },
    },
    now,
    database: db,
    messageStore: store,
  })
  assert.equal(after.summaries, 1)
  assert.equal(calls, 2)
  db.close()
})
