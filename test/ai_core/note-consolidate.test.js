import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { addNote, getNote, listNotes } from "../../lib/ai_core/memory/note-store.js"
import { getStories, insertStories } from "../../lib/ai_core/memory/summary-store.js"
import { consolidateUserNotes } from "../../lib/ai_core/memory/note-consolidate.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

const sid = { self_id: "9", user_id: "1" }

function setup() {
  const database = new Database(":memory:")
  const [story] = insertStories(database, {
    sid,
    day: "2026-11-07",
    stories: [{ summary: "用户确认项目预算三十五万，下周一签合同。", importance: 4, raw: "预算三十五万" }],
  })
  return { database, story }
}

function makeProvider(content) {
  const calls = []
  return {
    calls,
    chat: async (messages, options) => {
      calls.push({ messages, options })
      return { content }
    },
  }
}

test("note consolidate: 注入历史相关故事作为只读上下文", async () => {
  const { database } = setup()
  insertStories(database, { sid, day: "2026-11-06", stories: [{ summary: "历史预算三十五万，准备签合同。", importance: 4 }] })
  const provider = makeProvider("[]")
  await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: { embeddings: { enable: false }, memory: { recall_min_similarity: 0 } } }, provider, modelConfig: {} })
  const content = provider.calls[0].messages[1].content
  const relatedBlock = content.split("历史相关故事")[1].split("现有便签")[0]
  assert.match(relatedBlock, /历史预算三十五万/)
  assert.doesNotMatch(relatedBlock, /用户确认项目预算三十五万/)
  database.close()
})

test("note consolidate: 按故事新增、更新、过期与完成便签", async () => {
  const { database, story } = setup()
  const owner = { selfId: "9", scope: "user", ownerId: "1", source: "inferred" }
  const budget = addNote(database, { ...owner, content: "预算五十万", category: "fact" })
  const old = addNote(database, { ...owner, content: "旧项目已经结束", category: "fact" })
  const todo = addNote(database, { ...owner, content: "周五看合同", category: "todo" })

  const provider = makeProvider(
    JSON.stringify([
      { action: "add", category: "preference", content: "喜欢简洁回答", source_story_id: story.id },
      { action: "update", id: budget.id, content: "项目预算三十五万", category: "fact" },
      { action: "expire", id: old.id },
      { action: "done", id: todo.id },
    ]),
  )
  const stats = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(stats.added, 1)
  assert.equal(stats.updated, 1)
  assert.equal(stats.expired, 1)
  assert.equal(stats.done, 1)
  assert.equal(provider.calls.length, 1)
  assert.equal(provider.calls[0].options.channel, "memory")

  const notes = listNotes(database, owner)
  assert.equal(notes.find(note => note.content === "喜欢简洁回答")?.category, "preference")
  assert.equal(getNote(database, budget.id).content, "项目预算三十五万")
  assert.equal(getNote(database, old.id).status, "expired")
  assert.equal(getNote(database, todo.id).status, "done")
  assert.equal(getStories(database, sid, "2026-11-07")[0].notes_done, 1)

  const again = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(again.skipped, "done")
  assert.equal(provider.calls.length, 1, "已完成的日子不再调用模型")
  database.close()
})

test("note consolidate: 单条操作失败时保留未完成状态以便重试", async () => {
  const { database } = setup()
  const provider = makeProvider(JSON.stringify([{ action: "add", category: "fact", content: "key=sk-abcdefghijklmnopqrstuvwx" }]))
  const stats = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(stats.failed, 1)
  assert.equal(getStories(database, sid, "2026-11-07")[0].notes_done, 0, "失败时保持未沉淀，下次重试")
  database.close()
})

test("note consolidate: 非法 JSON 保留未完成，最多重试 3 次", async () => {
  const { database } = setup()
  const provider = makeProvider("这不是 JSON")
  for (let i = 0; i < 3; i++) {
    const stats = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
    assert.equal(stats.skipped, "invalid_json")
    assert.equal(getStories(database, sid, "2026-11-07")[0].notes_done, 0)
  }
  assert.equal(provider.calls.length, 3)
  assert.equal(getStories(database, sid, "2026-11-07")[0].notes_attempts, 3)
  const exhausted = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(exhausted.skipped, "done")
  assert.equal(provider.calls.length, 3, "达到重试上限后不再调用模型")
  database.close()
})

test("note consolidate: 不能修改其他用户的便签", async () => {
  const { database } = setup()
  const other = addNote(database, { selfId: "9", scope: "user", ownerId: "2", content: "别人的便签", category: "fact" })
  const provider = makeProvider(JSON.stringify([{ action: "update", id: other.id, content: "被篡改" }]))
  const stats = await consolidateUserNotes({ database, sid, day: "2026-11-07", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(stats.skipped, 1)
  assert.equal(getNote(database, other.id).content, "别人的便签")
  database.close()
})

test("note consolidate: 没有故事时直接完成", async () => {
  const database = new Database(":memory:")
  insertStories(database, { sid, day: "2026-11-08", stories: [{ summary: "无重要记忆", isEmpty: true }] })
  const provider = makeProvider("[]")
  const stats = await consolidateUserNotes({ database, sid, day: "2026-11-08", config: { aigc: {} }, provider, modelConfig: {} })
  assert.equal(stats.skipped, "empty")
  assert.equal(provider.calls.length, 0)
  assert.equal(getStories(database, sid, "2026-11-08")[0].notes_done, 1)
  database.close()
})
