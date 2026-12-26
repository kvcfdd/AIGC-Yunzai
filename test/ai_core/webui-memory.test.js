import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import * as memory from "../../lib/webui/memory.js"
import { addNote, getNote } from "../../lib/ai_core/memory/note-store.js"
import { insertStories } from "../../lib/ai_core/memory/summary-store.js"
import { rememberRecent } from "../../lib/ai_core/memory/recent.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

const sid = { self_id: "9", user_id: "1" }

test("记忆归属按三个来源去重并完整返回，显式分页按最近更新时间排序", t => {
  const database = new Database(":memory:")
  t.after(() => database.close())
  const now = Date.now()
  for (let i = 1; i <= 22; i++) addNote(database, { selfId: "9", scope: "user", ownerId: String(i), content: "便签" })
  addNote(database, { selfId: "9", scope: "group", ownerId: "1", content: "同号群" })
  addNote(database, { selfId: "8", scope: "user", ownerId: "1", content: "另一机器人" })
  database.prepare("UPDATE aigc_memory_note SET updated_at=?+id").run(now - 1000)
  const stories = [{ summary: "话题一" }, { summary: "话题二" }]
  insertStories(database, { sid, day: "2026-12-25", stories })
  insertStories(database, { sid: { ...sid, user_id: "故事" }, day: "2026-12-25", stories })
  insertStories(database, { sid: { ...sid, user_id: "空" }, day: "2026-12-25", stories: [{ isEmpty: true, summary: "占位" }] })
  database.prepare("UPDATE aigc_memory_story SET updated_at=?").run(now - 500)
  for (const [user_id, time] of [
    ["失效", now - 4 * 86400000],
    ["近期", now - 100],
    ["1", now],
  ]) {
    rememberRecent(database, { ...sid, user_id }, 1, [{ role: "user", content: "周末活动安排" }], time)
  }

  const first = memory.getOverview(database, { limit: 20 })
  assert.equal(first.hasMore, true)
  assert.equal(first.ownerKeys.length, 20)
  assert.deepEqual(first.ownerKeys.slice(0, 5), ["9:user:1", "9:user:近期", "9:user:故事", "8:user:1", "9:group:1"])
  assert.equal(first.noteOwners.length, 18)
  assert.equal(first.storyOwners.find(row => row.user_id === "1").stories, 2)
  assert.equal(first.recentOwners.length, 2)
  const last = memory.getOverview(database, { cursor: first.nextCursor })
  assert.equal(last.hasMore, false)
  assert.equal(last.nextCursor, null)
  assert.deepEqual(
    last.ownerKeys,
    [7, 6, 5, 4, 3, 2].map(id => `9:user:${id}`),
  )
  assert.equal(last.storyOwners.length + last.recentOwners.length, 0)
  assert.equal(new Set([...first.ownerKeys, ...last.ownerKeys]).size, 26)
  const all = memory.getOverview(database)
  assert.equal(all.hasMore, false)
  assert.deepEqual(all.ownerKeys, [...first.ownerKeys, ...last.ownerKeys])
  assert.equal(all.noteOwners.length, 24)
  assert.equal(all.storyOwners[0].days, 1)
  assert.equal(all.storyOwners[0].first_day, "2026-12-25")
  assert.equal(all.storyOwners[0].last_day, "2026-12-25")
  assert.equal(all.recentOwners[0].recent, 1)
  const added = addNote(database, { selfId: "9", scope: "user", ownerId: "新", content: "新增便签" })
  database.prepare("UPDATE aigc_memory_note SET updated_at=? WHERE id=?").run(now + 1000, added.id)
  assert.deepEqual(memory.getOverview(database, { cursor: first.nextCursor }).ownerKeys, last.ownerKeys)
  assert.throws(() => memory.getOverview(database, { cursor: "无效" }), /cursor/)
  assert.throws(() => memory.getOverview(database, { cursor: ["x", "y"] }), /cursor/)
  assert.throws(() => memory.getOverview(database, { limit: 501 }), /limit/)
})

test("webui memory: 概览、便签编辑与删除", () => {
  const database = new Database(":memory:")
  const note = addNote(database, { selfId: "9", scope: "user", ownerId: "1", content: "喜欢简洁回答", category: "preference" })
  addNote(database, { selfId: "9", scope: "group", ownerId: "100", content: "群规：不刷屏", category: "fact" })

  const overview = memory.getOverview(database)
  assert.equal(typeof overview.enabled, "boolean")
  assert.equal(overview.noteOwners.length, 2)
  assert.equal(overview.noteOwners.find(item => item.scope === "user")?.active_notes, 1)

  const notes = memory.getNotes({ selfId: "9", scope: "user", ownerId: "1", database })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].content, "喜欢简洁回答")
  addNote(database, { selfId: "9", scope: "user", ownerId: "1", content: "第二页便签", category: "fact" })
  const page = memory.getNotes({ selfId: "9", scope: "user", ownerId: "1", limit: 1, offset: 1, database })
  assert.equal(page.length, 1)
  assert.equal(page[0].content, "喜欢简洁回答")

  addNote(database, { selfId: "9", scope: "user", ownerId: "1", content: "另一个偏好", category: "preference" })
  const updated = memory.updateNote(note.id, { content: "更喜欢直接回答", category: "preference", status: "active", expires_at: null, updated_at: note.updated_at }, database)
  assert.equal(updated.content, "更喜欢直接回答")
  assert.equal(getNote(database, note.id).category, "preference")

  assert.throws(() => memory.updateNote(note.id, { content: "另一个偏好", updated_at: updated.updated_at }, database), /已存在/)
  assert.throws(() => memory.updateNote(note.id, { content: "x", updated_at: updated.updated_at - 1 }, database), /409|其他操作/)
  assert.throws(() => memory.updateNote(note.id, { updated_at: updated.updated_at }, database), /没有可更新/)
  assert.throws(() => memory.getNotes({ selfId: "9", scope: "bad", ownerId: "1", database }), /scope/)

  memory.deleteNote(note.id, database)
  assert.equal(getNote(database, note.id), null)
  database.close()
})

test("webui memory: 故事列表、详情与删除", async () => {
  const database = new Database(":memory:")
  const [story] = insertStories(database, {
    sid,
    day: "2026-11-07",
    stories: [{ summary: "用户确认项目预算", importance: 4, raw: "[2026-11-07 10:00:00] [私聊] 用户: 预算三十五万" }],
  })
  insertStories(database, { sid, day: "2026-11-08", stories: [{ summary: "空记忆", isEmpty: true }] })

  const overview = memory.getOverview(database)
  assert.equal(overview.storyOwners.length, 1)
  assert.equal(overview.storyOwners[0].stories, 1, "空故事不计入概览")

  const stories = memory.getStories({ selfId: "9", userId: "1", database })
  assert.equal(stories.length, 1)
  assert.equal(stories[0].summary, "用户确认项目预算")

  const detail = memory.getStory(story.id, database)
  assert.match(detail.raw, /预算三十五万/)

  const derived = addNote(database, { selfId: "9", scope: "user", ownerId: "1", content: "项目预算三十五万", sourceStoryId: story.id })
  await memory.removeStory(story.id, database)
  assert.equal(getNote(database, derived.id).status, "expired", "删除故事会过期派生便签")
  assert.throws(() => memory.getStory(story.id, database), /不存在/)
  database.close()
})
