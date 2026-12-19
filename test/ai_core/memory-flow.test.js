import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import cfg from "../../lib/config/config.js"
import { convertMessages } from "../../lib/ai_core/llm/openai/adapter.js"
import { createDialogue } from "../../lib/ai_core/core/dialogue.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import memory from "../../lib/ai_core/memory/index.js"
import store from "../../lib/ai_core/memory/sqlite-store.js"
import { addNote, getNote } from "../../lib/ai_core/memory/note-store.js"
import { buildPersistentMemoryContext, clearPersistentMemory, readProfileNotes, updatePersistentMemory } from "../../lib/ai_core/memory/persistent-store.js"
import { dayKey, insertStories, getStories, getStoryDetail, getStoryById, deleteStory, searchStories, clearUserMemory, clearAllUserMemory, getClearMark } from "../../lib/ai_core/memory/summary-store.js"
import { rememberRecent, recentTurns, planRecall } from "../../lib/ai_core/memory/recent.js"
import { linkEvents } from "../../lib/ai_core/memory/events.js"
import { summarizeDaily } from "../../lib/ai_core/memory/daily-summary.js"
import { consolidateUserNotes } from "../../lib/ai_core/memory/note-consolidate.js"
import { SystemPromptBuilder } from "../../lib/ai_core/perception/system-prompt.js"
import { evaluateTrigger } from "../../lib/ai_core/perception/trigger.js"
import { buildTurn } from "../../lib/ai_core/perception/turn-input.js"
import { previewRecall, updateNote } from "../../lib/webui/memory.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { gml: new Map(), pickMember: () => null }
cfg.db = { storage: ":memory:" }
const sid = { self_id: "9", user_id: "1" }
const a = { ...sid, isGroup: true, group_id: "100", group_name: "测试群" }
const b = { ...a, group_id: "200" }
const other = { ...a, user_id: "2" }
const config = { aigc: { group_history_enable: false, adapter: "gemini", model_config: "test", models: [{ name: "test", model: "fixture" }], memory: { enable: true }, embeddings: { enable: false } } }
function setup(t) {
  const db = new Database(":memory:")
  t.after(() => db.close())
  return db
}
function prompt(database, event, text, isAmbient = false) {
  const builder = new SystemPromptBuilder({ event, config, database, memory, tools: {} })
  builder.setKnowledgeQuery(text)
  return builder.buildRuntimeContext(isAmbient)
}
function note(database, event, content) {
  return updatePersistentMemory({ database, scope: "user", event, content })
}
function story(database, event, day, summary, extra = {}) {
  return insertStories(database, { sid: { self_id: String(event.self_id), user_id: String(event.user_id) }, day, stories: [{ summary, raw: summary, ...extra }] })[0]
}
test("对话上下文和个人记忆跨私聊与群聊共享，结束对话保留近期摘录", async t => {
  const db = store._getDb()
  t.after(() => db.close())
  const shared = memory.sessionKey("9", "1")
  for (const [event, secret] of [
    [sid, "私聊"],
    [a, "一群"],
    [b, "二群"],
  ]) {
    await memory.appendRound(
      shared,
      [
        { role: "user", content: secret },
        { role: "assistant", content: "好" },
      ],
      { recentSid: shared },
    )
  }
  await memory.saveContextHistory("9", "1", [], "共享摘要")
  memory.setSessionTokens("9", "1", 5)
  const otherSid = memory.sessionKey("9", "2")
  await memory.appendRound(
    otherSid,
    [
      { role: "user", content: "他人" },
      { role: "assistant", content: "好" },
    ],
    { recentSid: otherSid },
  )
  await memory.saveContextHistory("9", "2", [], "他人摘要")
  memory.setSessionTokens("9", "2", 8)
  assert.equal((await memory.getMessages("9", "1")).summary, "共享摘要")
  assert.equal(memory.getSessionTokens("9", "1"), 5)
  assert.equal((await memory.getMessages("9", "2")).summary, "他人摘要")
  assert.equal(memory.getSessionTokens("9", "2"), 8)
  assert.deepEqual(
    recentTurns(db, shared).map(row => row.topic),
    ["二群", "一群", "私聊"],
  )
  assert.deepEqual(
    recentTurns(db, otherSid).map(row => row.topic),
    ["他人"],
  )
  await memory.clearSession("9", "1")
  assert.equal(memory.getSessionTokens("9", "1"), 0)
  assert.equal((await memory.getMessages("9", "1")).messages.length, 0)
  assert.equal(db.prepare("SELECT count(*) n FROM aigc_context").get().n, 1)
  assert.equal(db.prepare("SELECT count(*) n FROM aigc_message").get().n, 2)
  assert.deepEqual(
    recentTurns(db, shared).map(row => row.topic),
    ["二群", "一群", "私聊"],
  )
})
test("整轮对话跨场景共享历史与近期摘录，结束后可继续续聊", async t => {
  const database = store._getDb()
  t.after(() => database.close())
  const requests = []
  const dialogue = createDialogue({
    config,
    database,
    memory,
    scheduler: new RequestScheduler(),
    provider: {
      chat: async messages => {
        requests.push(JSON.stringify(convertMessages(messages)))
        return { content: "回复第" + requests.length + "轮" }
      },
    },
    skills: { list: async () => [] },
    tools: { getDefinitions: () => [] },
  })
  const send = (event, userMsg) =>
    dialogue.run({
      event: { ...event, isPrivate: !event.isGroup, message: [{ type: "text", text: userMsg }], msg: userMsg },
      userMsg,
      reply: async () => true,
    })
  await send(sid, "私密的装修计划")
  await send(a, "一群的团建计划")
  await send(b, "二群的烤肉计划")
  await send(a, "继续")
  assert.equal(requests.length, 4)
  assert.match(requests[1], /私密的装修计划|回复第1轮/)
  assert.match(requests[2], /私密的装修计划|回复第1轮/)
  assert.match(requests[2], /一群的团建计划|回复第2轮/)
  assert.match(requests[3], /私密的装修计划/)
  assert.match(requests[3], /二群的烤肉计划/)
  assert.match(requests[3], /一群的团建计划/)
  const recentBlock = requests[3].match(/<recent_memory[^>]*>[\s\S]*?<\/recent_memory>/)?.[0] || ""
  assert.match(recentBlock, /二群的烤肉计划/)
  assert.doesNotMatch(recentBlock, /私密的装修计划|一群的团建计划/)
  await memory.clearSession(sid.self_id, sid.user_id)
  await send(a, "后来呢")
  assert.doesNotMatch(requests[4], /私密的装修计划|一群的团建计划/)
  const continued = requests[4].match(/<recent_memory[^>]*>[\s\S]*?<\/recent_memory>/)?.[0] || ""
  assert.match(continued, /二群的烤肉计划/)
  assert.match(continued, /回复第4轮/)
})
test("删除故事同步清理对应话题和追问，轮号复用时保留其他话题", async t => {
  const db = store._getDb()
  t.after(() => db.close())
  const shared = memory.sessionKey("9", "1")
  const send = content =>
    memory.appendRound(
      shared,
      [
        { role: "user", content },
        { role: "assistant", content: "已经发送计划" },
      ],
      { recentSid: shared },
    )
  const first = await send("景区旅游计划")
  await send("继续")
  const ids = db
    .prepare("SELECT id FROM aigc_message WHERE turn=?")
    .all(first.turn)
    .map(row => row.id)
  const saved = story(db, a, dayKey(Date.now()), "准备旅游", { sources: [{ turn: first.turn, ids }] })
  await memory.clearSession(sid.self_id, sid.user_id)
  const second = await send("报名足球比赛")
  assert.equal(first.turn, second.turn)
  assert.equal(recentTurns(db, shared).length, 3)
  await deleteStory(db, saved.id)
  assert.deepEqual(
    recentTurns(db, shared).map(row => row.topic),
    ["报名足球比赛"],
  )
  assert.doesNotMatch(await prompt(db, a, "后来呢"), /旅游/)
})
test("旧库个人便签默认仅本人；公开给提及者需显式选择，正文改变收回公开", async t => {
  const db = setup(t)
  db.exec(`CREATE TABLE aigc_memory_note(id INTEGER PRIMARY KEY AUTOINCREMENT,self_id TEXT,scope TEXT,owner_id TEXT,category TEXT,content TEXT,status TEXT,source_story_id INTEGER,expires_at INTEGER,last_confirmed_at INTEGER,created_at INTEGER,updated_at INTEGER,UNIQUE(self_id,scope,owner_id,content));
 INSERT INTO aigc_memory_note VALUES(1,'9','user','1','fact','旧库私聊','active',NULL,NULL,1,1,1)`)
  assert.match(readProfileNotes("user", a, db), /旧库私聊/)
  assert.match(readProfileNotes("user", sid, db), /旧库私聊/)
  const mentions = { ...other, message: [{ type: "at", qq: "1" }] }
  assert.doesNotMatch(await prompt(db, mentions, "你好"), /旧库私聊/)
  const shared = updateNote(1, { updated_at: 1, visibility: "public" }, db)
  assert.match(await prompt(db, mentions, "你好"), /旧库私聊/)
  const revised = updateNote(1, { updated_at: shared.updated_at, content: "新私事" }, db)
  assert.equal(revised.revisions[0].content, "旧库私聊")
  assert.equal(revised.visibility, "private")
  assert.doesNotMatch(await prompt(db, mentions, "你好"), /新私事|旧库私聊/)
  assert.match(await prompt(db, a, "你好"), /新私事/)
})
test("个人便签跨群共享、群便签仅本群、旁听不注入个人便签、故事仅本人可读", async t => {
  const db = setup(t)
  await note(db, sid, "私密称呼")
  await note(db, a, "本群称呼")
  await updatePersistentMemory({ scope: "group", event: a, content: "本群群规", database: db })
  const personal = story(db, a, dayKey(Date.now()), "周五联机活动个人计划")
  assert.ok(getStoryDetail(sid, personal.id, { database: db }), "同一用户跨群可读原文")
  assert.equal(getStoryDetail({ self_id: "9", user_id: "2" }, personal.id, { database: db }), null)
  const own = await prompt(db, a, "周五联机活动")
  assert.match(own, /私密称呼/)
  assert.match(own, /本群称呼/)
  assert.match(own, /本群群规/)
  assert.match(own, /个人计划/)
  const otherGroup = await prompt(db, b, "周五联机活动")
  assert.match(otherGroup, /私密称呼/)
  assert.match(otherGroup, /本群称呼/)
  assert.match(otherGroup, /个人计划/)
  assert.doesNotMatch(otherGroup, /本群群规/)
  for (const ambient of [false, true]) {
    const output = await prompt(db, other, "周五联机活动", ambient)
    assert.doesNotMatch(output, /私密称呼|本群称呼|个人计划/)
    assert.match(output, /本群群规/)
  }
})
test("旁听通知保留正文，检索词使用实际发言", async () => {
  const text = "周末羽毛球还打吗"
  const event = {
    ...other,
    message: [
      { type: "reply", id: 31 },
      { type: "text", text },
    ],
  }
  const decision = await evaluateTrigger({ event, scheduler: {}, aigc: { proactive_group_chat: { keywords: ["羽毛球"] } } })
  assert.equal(decision.isAmbient, true)
  const turn = buildTurn(event, decision.userMsg)
  assert.match(turn.text, /^<ambient_notice>/)
  assert.equal(turn.query, text)
  assert.equal(buildTurn({ ...event, message: undefined, msg: text }, decision.userMsg).query, text)
  assert.equal(buildTurn({ ...event, message: [] }, decision.userMsg).query, "")
})
test("短追问使用近期线索，过期、清除、注入和旁听不会串入", async t => {
  const db = setup(t)
  const now = Date.now()
  const messages = [
    { role: "user", content: "本周升级数据库" },
    { role: "assistant", content: "尚需测试迁移" },
  ]
  rememberRecent(db, sid, 1, messages, now)
  rememberRecent(db, sid, 2, [{ role: "user", content: "系统代发", inject_source: "agent" }], now)
  assert.equal(planRecall("嗯", recentTurns(db, sid)).mode, "light")
  assert.equal(recentTurns(db, sid, now + 3 * 86400000).length, 0)
  for (const event of [a, b, sid]) assert.match(await prompt(db, event, "后来呢"), /尚需测试迁移/)
  for (const event of [other, { ...a, _injected: true }]) assert.doesNotMatch(await prompt(db, event, "后来呢"), /尚需测试迁移/)
  assert.doesNotMatch(await prompt(db, a, "后来呢", true), /尚需测试迁移/)
  const result = await previewRecall({ ...sid, query: "还记得吗" }, db)
  assert.equal(result.plan.query, "本周升级数据库")
  assert.equal(result.plan.mode, "deep")
  await clearUserMemory(sid, { database: db, now })
  assert.equal(getClearMark(db, sid), now)
  assert.equal(recentTurns(db, sid).length, 0)
})
test("每日整理统一整理共享历史，跨私聊与群聊消息写入同一用户故事", async t => {
  const db = setup(t)
  const day = "2026-11-07"
  const at = (hour, minute) => new Date(2026, 10, 7, hour, minute).getTime()
  const rows = [
    { id: 1, turn: 1, role: "user", content: "私聊里聊了周末爬山要带的装备和路线安排，顺便说了下雨的备选方案。", created_at: at(9, 0), payload: JSON.stringify({ chat_type: "私聊" }) },
    { id: 2, turn: 1, role: "assistant", content: "建议带上登山杖和雨衣，路线选平缓的一条。", created_at: at(9, 1), payload: "{}" },
    { id: 3, turn: 2, role: "user", content: "一群里商量周五晚上一起团建聚餐，大家投票选了火锅，记得提前订包间。", created_at: at(12, 0), payload: JSON.stringify({ chat_type: "群聊", group_name: "测试群", group_id: "100" }) },
    { id: 4, turn: 2, role: "assistant", content: "那就订周五晚上的火锅包间，我来记一下人数。", created_at: at(12, 1), payload: "{}" },
    { id: 5, turn: 3, role: "user", content: "二群里约好周末下午一起看电影，新上映的那部科幻片，看完再一起吃晚饭，顺便商量一下要不要带朋友一起参加。", created_at: at(15, 0), payload: JSON.stringify({ chat_type: "群聊", group_name: "二群", group_id: "200" }) },
    { id: 6, turn: 3, role: "assistant", content: "周末下午场可以提前买票，选中间靠后的位置更好。", created_at: at(15, 1), payload: "{}" },
  ]
  const messageStore = {
    usersWithMessages: () => [sid],
    userMessageDays: () => [{ day }],
    messagesForDay: () => rows,
  }
  const inputs = []
  const provider = {
    chat: async messages => {
      if (messages[0].content.includes("长期记忆整理助手")) return { content: "[]" }
      inputs.push(messages[1].content)
      return { content: JSON.stringify([{ summary: "一天的计划汇总", topic: "周末计划" }]) }
    },
  }
  const res = await summarizeDaily({ database: db, config, provider, messageStore, now: new Date(2026, 10, 8, 0, 5).getTime() })
  assert.equal(res.summaries, 1)
  assert.equal(inputs.length, 1)
  assert.match(inputs[0], /爬山/)
  assert.match(inputs[0], /团建/)
  assert.match(inputs[0], /电影/)
  const stories = getStories(db, sid, day)
  assert.equal(stories.length, 1)
  assert.match(stories[0].raw, /登山杖[\s\S]*团建[\s\S]*科幻片/)
  assert.equal(db.prepare("SELECT count(*) n FROM aigc_memory_story WHERE user_id LIKE '@group/%'").get().n, 0)
})

test("整理单个或多个故事时只关联指定轮次，删除故事保留无关的近期摘录", async t => {
  const now = new Date(2026, 10, 8, 12).getTime()
  const day = "2026-11-07"
  const rows = [
    { id: 1, turn: 1, role: "user", content: "装修需要安排实木门框预算，请先量一下门的尺寸。", created_at: now - 86400000 },
    { id: 2, turn: 1, role: "assistant", content: "收到，等量好尺寸再报价。", created_at: now - 86399000 },
    { id: 3, turn: 2, role: "user", content: "周五跟球友踢球，帮我订三个小时的足球场。", created_at: now - 86000000 },
    { id: 4, turn: 3, role: "user", content: "下周三去机场接人。", created_at: now - 85000000 },
  ]
  const messageStore = { usersWithMessages: () => [sid], userMessageDays: () => [{ day }], messagesForDay: () => rows }
  const stories = [
    { summary: "装修预算", turns: [1] },
    { summary: "去机场接人", turns: [3] },
  ]
  for (const count of [1, 2]) {
    const db = setup(t)
    rememberRecent(db, sid, 1, rows.slice(0, 2), now, 1)
    rememberRecent(db, sid, 2, [rows[2]], now, 3)
    const provider = { chat: async ([system]) => ({ content: system.content.includes("长期记忆整理助手") ? "[]" : JSON.stringify(stories.slice(0, count)) }) }
    await summarizeDaily({ database: db, config, provider, messageStore, now })
    const saved = getStories(db, sid, day)
    assert.equal(saved.length, count)
    for (const item of saved) assert.doesNotMatch(item.raw, /足球场/)
    assert.deepEqual(getStoryById(db, saved[0].id).sources, [{ turn: 1, ids: [1, 2] }])
    await deleteStory(db, saved[0].id)
    assert.deepEqual(
      recentTurns(db, sid, now).map(entry => entry.topic),
      [rows[2].content],
    )
  }
})

test("昨日概览按日期回放，限定当前用户，不依赖语义服务或短期摘录", async t => {
  const db = setup(t)
  const now = new Date()
  const today = dayKey(now.getTime())
  const yesterday = dayKey(now.setDate(now.getDate() - 1))
  story(db, a, yesterday, "一起整理歌单")
  story(db, other, yesterday, "别人的故事")
  story(db, a, today, "今天的行程")
  const text = "昨天我们聊了什么？"
  const result = await previewRecall({ ...sid, query: text }, db)
  assert.ok(result.plan.byDate)
  assert.deepEqual(
    result.hits.map(hit => hit.summary),
    ["一起整理歌单"],
  )
  const context = await prompt(db, a, text)
  assert.match(context, /一起整理歌单/)
  assert.doesNotMatch(context, /别人的故事|今天的行程/)
})
test("跨天话题能找到后续变化，跨用户不建立链接，清除时移除派生关系", async t => {
  const db = setup(t)
  const first = story(db, a, "2026-11-01", "讨论星空计划", { topic: "星空计划" })
  const next = story(db, a, "2026-11-02", "已经完成上线", { topic: "星空计划", chats: [{ type: "群聊", name: "测试群" }] })
  const otherStory = story(db, other, "2026-11-03", "他人故事", { topic: "星空计划" })
  assert.equal(getStoryById(db, first.id).links[0].id, next.id)
  assert.equal(linkEvents(db, sid, next.id, first.id, "resolves"), true)
  assert.equal(linkEvents(db, sid, otherStory.id, next.id, "related"), false)
  const hits = await searchStories(sid, "星空计划", { database: db, config, expand: true })
  assert.equal(hits[1].relation, "resolves")
  assert.deepEqual(hits[1].chats, [{ type: "群聊", name: "测试群" }])
  await note(db, a, "清理测试")
  await note(db, other, "保留他人")
  await clearUserMemory(sid, { database: db })
  await clearPersistentMemory({ scope: "user", event: sid, database: db })
  assert.equal(readProfileNotes("user", a, db), "")
  assert.match(readProfileNotes("user", other, db), /保留他人/)
  assert.equal(db.prepare("SELECT count(*) n FROM aigc_memory_link").get().n, 0)
  assert.equal(getStoryById(db, first.id), null)
  await clearAllUserMemory({ database: db })
  const row = story(db, b, "2026-12-17", "重建成功", { topic: "重建" })
  assert.equal(getStoryById(db, row.id).topic, "重建")
})
test("夜间并发整理不覆盖手动修订", async t => {
  const db = setup(t)
  const day = "2026-11-01"
  story(db, sid, day, "改喝茶了")
  const n = addNote(db, { selfId: "9", scope: "user", ownerId: "1", content: "喝咖啡", source: "inferred" })
  const provider = {
    chat: async () => {
      updateNote(n.id, { content: "现在喝水", updated_at: n.updated_at }, db)
      return { content: JSON.stringify([{ action: "update", id: n.id, content: "喝茶" }]) }
    },
  }
  await consolidateUserNotes({ database: db, sid, day, config, provider, modelConfig: {} })
  assert.equal(getNote(db, n.id).content, "现在喝水")
})
test("长日跨批次不丢中段，按轮次索引证据，重跑不重复写入", async t => {
  const db = setup(t)
  const day = "2026-11-01"
  const rows = Array.from({ length: 5 }, (_, i) => ({ id: 101 + i, turn: i + 1, role: "user", content: "记录" + (i + 1) + "甲".repeat(13000), created_at: new Date(2026, 10, 1, 12, i).getTime(), payload: "{}" }))
  const messageStore = { usersWithMessages: () => [sid], userMessageDays: () => [{ day }], messagesForDay: () => rows }
  const seen = []
  const provider = {
    chat: async messages => {
      if (messages[0].content.includes("长期记忆整理助手")) return { content: "[]" }
      const input = messages[1].content
      assert.ok(input.length <= 24000)
      const title = input.match(/记录\d/)[0]
      seen.push(title)
      return { content: JSON.stringify([{ summary: title + "完成", topic: "数据库升级" }]) }
    },
  }
  for (let i = 0; i < 2; i++) await summarizeDaily({ database: db, config, provider, messageStore, now: new Date(2026, 10, 3).getTime() })
  assert.deepEqual(seen, ["记录1", "记录2", "记录3", "记录4", "记录5"])
  const rowsOut = getStories(db, sid, day)
  assert.equal(rowsOut.length, 5)
  const detail = getStoryById(db, rowsOut[2].id)
  assert.deepEqual(detail.sources, [{ turn: 3, ids: [103] }])
  assert.match(detail.raw, /记录3/)
})

test("超长群聊回复的续批沿用发言来源，删除续批故事也能清除末尾待办", async t => {
  const db = setup(t)
  const day = "2026-11-07"
  const now = new Date(2026, 10, 8, 12).getTime()
  const rows = [
    { id: 11, turn: 1, role: "user", content: "整理一下项目材料", created_at: now - 86400000, payload: JSON.stringify({ chat_type: "群聊", group_name: "测试群" }) },
    { id: 12, turn: 1, role: "assistant", content: "材料".repeat(14000) + "。下一步等待小王确认。", created_at: now - 86399000 },
  ]
  rememberRecent(db, sid, 1, rows, now, 11)
  const messageStore = { usersWithMessages: () => [sid], userMessageDays: () => [{ day }], messagesForDay: () => rows }
  const inputs = []
  const provider = {
    chat: async ([system, input]) => {
      if (system.content.includes("长期记忆整理助手")) return { content: "[]" }
      inputs.push(input.content)
      return { content: JSON.stringify([{ summary: input.content.includes("小王") ? "等待确认" : "整理材料", turns: [1] }]) }
    },
  }
  await summarizeDaily({ database: db, config, provider, messageStore, now })
  assert.equal(inputs.length, 2)
  assert.ok(inputs[1].includes("[群聊: 测试群] 助手:"))
  assert.ok(!inputs[1].includes("整理一下项目材料"))
  const last = getStoryById(db, getStories(db, sid, day).at(-1).id)
  assert.deepEqual(last.chats, [{ type: "群聊", name: "测试群" }])
  assert.deepEqual(last.sources, [{ turn: 1, ids: [11, 12] }])
  assert.ok(last.raw.includes("[群聊: 测试群] 助手:") && last.raw.includes("小王"))
  assert.match(planRecall("后来呢", recentTurns(db, sid, now), now).selected[0].progress, /小王/)
  await deleteStory(db, last.id)
  assert.deepEqual(recentTurns(db, sid, now), [])
})

test("分批整理失败可恢复，重试后清空断点", async t => {
  const db = setup(t)
  const day = "2026-11-01"
  const rows = [1, 2, 3].map(turn => ({ id: turn, turn, role: "user", content: "内容" + turn + "甲".repeat(13000), created_at: new Date(2026, 10, 1, 12, turn).getTime(), payload: "{}" }))
  const messageStore = { usersWithMessages: () => [sid], userMessageDays: () => [{ day }], messagesForDay: () => rows }
  const calls = []
  const provider = {
    chat: async messages => {
      if (messages[0].content.includes("长期记忆整理助手")) return { content: "[]" }
      const key = messages[1].content.match(/内容\d/)[0]
      calls.push(key)
      if (calls.length === 2) throw new Error("模拟中断")
      return { content: JSON.stringify([{ summary: key + "已处理" }]) }
    },
  }
  const run = () => summarizeDaily({ database: db, config, provider, messageStore })
  assert.equal((await run()).failed, 1)
  assert.equal(getStories(db, sid, day).length, 0)
  assert.equal((await run()).summaries, 1)
  assert.deepEqual(calls, ["内容1", "内容2", "内容2", "内容3"])
  assert.equal(db.prepare("SELECT count(*) n FROM aigc_memory_batch").get().n, 0)
})

test("单值事实冲突必须显式修订，重读与召回不增加可信度", async t => {
  const db = setup(t)
  const owner = { selfId: "9", scope: "user", ownerId: "1", factKey: "称呼偏好" }
  const first = addNote(db, { ...owner, content: "叫小明" })
  assert.throws(() => addNote(db, { ...owner, content: "叫阿明", source: "inferred" }), /同一事实键/)
  await updatePersistentMemory({ scope: "user", action: "replace", oldText: "小明", content: "叫阿明", event: sid, database: db })
  const next = getNote(db, first.id)
  assert.equal(next.revisions[0].content, "叫小明")
  assert.equal(next.fact_key, "称呼偏好")
  assert.match(await buildPersistentMemoryContext(sid, { database: db }), /叫阿明/)
  assert.equal(getNote(db, first.id).last_confirmed_at, next.last_confirmed_at)
})

test("replace 可补充事实键并检查冲突", async t => {
  const db = setup(t)
  const first = addNote(db, { selfId: "9", scope: "user", ownerId: "1", content: "喜欢咖啡" })
  await updatePersistentMemory({ scope: "user", action: "replace", oldText: "咖啡", content: "喜欢茶", factKey: "饮品偏好", event: sid, database: db })
  assert.equal(getNote(db, first.id).fact_key, "饮品偏好")
  const second = addNote(db, { selfId: "9", scope: "user", ownerId: "1", content: "喝奶茶" })
  await assert.rejects(updatePersistentMemory({ scope: "user", action: "replace", oldText: "奶茶", content: "喝果汁", factKey: "饮品偏好", event: sid, database: db }), /同一事实键/)
  assert.equal(getNote(db, second.id).fact_key, "")
  assert.equal(getNote(db, second.id).content, "喝奶茶")
})

test("工具重新确认过期推断便签后，删除旧故事只让仍依赖它的便签过期", async t => {
  const db = setup(t)
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const saved = story(db, sid, dayKey(now), "活动预算和地点")
  const owner = { selfId: sid.self_id, scope: "user", ownerId: sid.user_id, source: "inferred", sourceStoryId: saved.id }
  const budget = addNote(db, { ...owner, content: "活动预算一千", expiresAt: now + 1000 })
  const place = addNote(db, { ...owner, content: "活动地点在公园" })
  now += 2000
  assert.equal(getNote(db, budget.id).status, "expired")
  await note(db, sid, budget.content)
  await deleteStory(db, saved.id)
  const confirmed = getNote(db, budget.id)
  assert.equal(confirmed.status, "active")
  assert.equal(confirmed.source_type, "tool")
  assert.equal(confirmed.source_story_id, null)
  assert.equal(confirmed.revisions.at(-1).source_story_id, saved.id)
  assert.equal(getNote(db, place.id).status, "expired")
})

test("旧事实重新激活要检查当前值，用户画像跨群共享", async t => {
  const db = setup(t)
  const owner = { selfId: "9", scope: "user", ownerId: "1", factKey: "称呼偏好" }
  const first = addNote(db, { ...owner, content: "叫小明" })
  updateNote(first.id, { updated_at: first.updated_at, status: "expired" }, db)
  addNote(db, { ...owner, content: "叫阿明" })
  await assert.rejects(note(db, sid, "叫小明"), /已有新版本/)
  assert.equal(getNote(db, first.id).status, "expired")
  await updatePersistentMemory({ scope: "user", action: "replace", oldText: "阿明", content: "叫队长", event: a, database: db })
  assert.match(readProfileNotes("user", a, db), /叫队长/)
  assert.doesNotMatch(readProfileNotes("user", a, db), /叫阿明/)
  assert.match(readProfileNotes("user", b, db), /叫队长/)
})

test("续聊保留长答复末尾的未完成事项，明确的话题不会被旧话题替换", t => {
  const db = setup(t)
  rememberRecent(db, sid, 1, [
    { role: "user", content: "排查群聊重复回复" },
    { role: "assistant", content: "测试".repeat(300) + "。下一步需要重放群消息" },
  ])
  const recent = recentTurns(db, sid)
  assert.match(recent[0].progress, /下一步需要重放群消息/)
  assert.equal(planRecall("还记得之前的预算吗", recent).query, "还记得之前的预算吗")
  assert.equal(planRecall("继续", recent).query, "排查群聊重复回复")
  rememberRecent(db, sid, 2, [
    { role: "user", content: "继续" },
    { role: "assistant", content: "已经完成" },
  ])
  const plan = planRecall("然后呢", recentTurns(db, sid))
  assert.equal(plan.selected.length, 1)
  assert.equal(plan.selected[0].progress, "已经完成")
})
