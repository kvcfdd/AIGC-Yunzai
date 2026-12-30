import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import sharedStore, { ConversationStore } from "../../lib/ai_core/memory/sqlite-store.js"
import memory from "../../lib/ai_core/memory/conversation-history.js"
import { initSchema } from "../../lib/ai_core/memory/schema.js"
import { getAgents, manageAgent } from "../../lib/webui/agents.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"

function makeStore() {
  const db = new Database(":memory:")
  initSchema(db)
  const store = new ConversationStore()
  store._db = db
  return { db, store }
}

test("旧库补充上下文恢复标记后可反复初始化，保留原摘要和用量", t => {
  const { db, store } = makeStore()
  t.after(() => db.close())
  const sid = { self_id: "s", user_id: "u" }
  store.replaceContext(sid, "历史摘要", [], 120)
  db.exec("ALTER TABLE aigc_context DROP COLUMN needs_rebuild")
  initSchema(db)
  initSchema(db)
  const [row] = store.contextRows(sid)
  assert.equal(row.content, "历史摘要")
  assert.equal(row.needs_rebuild, 0)
  assert.equal(store.contextTokens(sid), 120)
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok")
})

test("sqlite 冷启动按实际存在的轮次读取，轮号有间隔时保留同轮所有消息", t => {
  const { db, store } = makeStore()
  t.after(() => db.close())
  const sid = { self_id: "s", user_id: "u" }
  const rows = [1, 3, 3, 10].map(turn => ({ ...sid, turn, role: "user", content: "内容", created_at: Date.now(), payload: "{}" }))
  store.insertMany([...rows, { ...rows[0], user_id: "other", turn: 9 }])
  assert.deepEqual(
    store.recentMessages(sid, 2).map(row => row.turn),
    [3, 3, 10],
  )
})

function useSharedStore(t) {
  const { db, store } = makeStore()
  const original = { ...sharedStore }
  const originalLogger = globalThis.logger
  Object.assign(sharedStore, store)
  globalThis.logger = { warn() {}, debug() {}, info() {} }
  t.after(() => {
    Object.assign(sharedStore, original)
    globalThis.logger = originalLogger
    db.close()
  })
  return { db, store }
}

test("WebUI 清理个人会话等待已有压缩，完成后放行下一轮", { timeout: 2000 }, async t => {
  const { db, store } = useSharedStore(t)
  const sid = memory.sessionKey("s", "ui")
  await memory.appendRound(sid, [{ role: "user", content: "首轮" }], { contextTokens: 10 })
  const ai = { memory, config: { aigc: {} }, requestScheduler: new RequestScheduler() }
  const row = getAgents(ai, db, "sessions", {}).tasks[0]
  const pending = Promise.withResolvers()
  memory.beginCompaction("s", "ui", pending.promise)
  const task = manageAgent(ai, db, "sessions", { ...row, action: "clear" })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.recentMessages(sid, 1).length, 1)
  pending.resolve()
  await task
  await memory.awaitCompaction("s", "ui")
  assert.deepEqual(store.recentMessages(sid, 1), [])
  assert.deepEqual(store.contextRows(sid), [])
})

test("全部清理串行等待压缩，并阻止新会话在两张表清空之间读入旧窗口", { timeout: 2000 }, async t => {
  useSharedStore(t)
  const pause = Promise.withResolvers()
  memory.beginCompaction("s", "old", pause.promise)
  const clearing = memory.clearAll()
  const single = memory.clearSession("s", "old")
  let ready = false
  const next = memory.awaitCompaction("s", "new").then(() => {
    ready = true
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready, false)
  pause.resolve()
  await Promise.all([clearing, single, next])
  assert.equal(ready, true)
})

test("分批清理只删除开始时已有的记录", async t => {
  const { db, store } = makeStore()
  t.after(() => db.close())
  const sid = { self_id: "s", user_id: "u" }
  const row = { ...sid, role: "user", content: "旧", created_at: 1, payload: "{}" }
  for (let turn = 1; turn <= 3; turn++) {
    store.insertMany([{ ...row, turn }])
    store.appendContextMessages(sid, [row])
  }
  const clearing = [store.clearUser(sid, 1), store.clearContext(sid, 1)]
  store.insertMany([{ ...row, turn: 4, content: "新" }])
  store.appendContextMessages(sid, [{ ...row, content: "新" }])
  assert.deepEqual(await Promise.all(clearing), [3, 3])
  assert.equal(store.recentMessages(sid, 1)[0].content, "新")
  assert.equal(store.contextRows(sid)[0].content, "新")
})

test("孤立上下文清理每批复查历史，保留批次之间写入的新消息", async t => {
  const { store } = useSharedStore(t)
  const sid = memory.sessionKey("s", "orphan")
  const old = Array.from({ length: 205 }, () => ({ role: "user", content: "旧消息" }))
  await memory.saveContextHistory("s", "orphan", old, "旧摘要")
  const task = store.clearOrphanContextChunked()
  await memory.appendRound(sid, [{ role: "user", content: "新消息" }], { contextTokens: 20 })
  await task
  assert.equal(store.contextRows(sid).at(-1)?.content, "新消息")
  assert.equal(store.recentMessages(sid, 1)[0].content, "新消息")
})

test("sqlite 同一事务提交历史与上下文，缓存写入失败只回滚缓存并保留摘要", async t => {
  const { db, store } = useSharedStore(t)
  const sid = memory.sessionKey("s", "sqlite")
  const first = [
    { role: "user", content: "问题" },
    { role: "assistant", content: "第一轮" },
  ]
  let insideTransaction = false
  t.mock.method(sharedStore, "appendContextMessages", (...args) => {
    insideTransaction = db.inTransaction
    return store.appendContextMessages(...args)
  })
  await memory.appendRound(sid, first, { contextMsgs: [...first] })
  assert.equal(insideTransaction, true)
  assert.deepEqual(
    store.contextRows(sid).map(row => row.content),
    ["问题", "第一轮"],
  )
  await memory.saveContextHistory("s", "sqlite", first, "已有摘要", 120)
  assert.equal(store.contextTokens(sid), 120)
  db.exec("CREATE TEMP TRIGGER reject_context BEFORE INSERT ON aigc_context WHEN NEW.content = '第二轮' BEGIN SELECT RAISE(ABORT, 'context unavailable'); END")
  const next = [
    { role: "user", content: "追问" },
    { role: "assistant", content: "第二轮" },
  ]
  const result = await memory.appendRound(sid, next, { contextMsgs: [...next], contextTokens: 240 })
  assert.deepEqual(result, { turn: 2, contextAppendFailed: true })
  assert.equal(store.contextTokens(sid), 0)
  assert.deepEqual(
    store.contextRows(sid).map(row => row.content),
    ["已有摘要"],
  )
  db.exec("DROP TRIGGER reject_context")
  // 新模块没有进程内的回退标记，必须从库中识别失效的窗口。
  const { default: cold } = await import("../../lib/ai_core/memory/conversation-history.js?restart")
  const recovered = await cold.getMessages("s", "sqlite")
  assert.ok(store.contextRows(sid).every(row => row.needs_rebuild === 0))
  assert.deepEqual(await memory.getMessages("s", "sqlite"), recovered)
  assert.equal(recovered.summary, "已有摘要")
  assert.deepEqual(
    recovered.messages.map(m => m.content),
    ["问题", "第一轮", "追问", "第二轮"],
  )
  assert.deepEqual(
    store.contextRows(sid).map(row => row.turn),
    [0, 1, 1, 2, 2],
  )
})

test("同一轮部分消息跨越过期边界时保留整轮、摘要与计数", async t => {
  const { db, store } = makeStore()
  t.after(() => db.close())
  const sid = { self_id: "s", user_id: "u" }
  store.replaceContext(
    sid,
    "摘要",
    [1, 3].map((created_at, seq) => ({ turn: 1, seq, role: "user", content: "消息", created_at, payload: "{}" })),
    120,
  )
  assert.equal(await store.clearExpiredContextChunked(2), 0)
  assert.equal(store.contextRows(sid).length, 3)
  assert.equal(store.contextTokens(sid), 120)
})

test("sqlite context retention removes expired turns but keeps recent context", async () => {
  const { db, store } = makeStore()
  const sid = { self_id: "s", user_id: "u" }
  const insertMessage = db.prepare("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload) VALUES (?, ?, ?, 'user', ?, ?, '{}')")
  const insertContext = db.prepare("INSERT INTO aigc_context (self_id, user_id, turn, seq, role, content, payload, created_at) VALUES (?, ?, ?, 0, ?, ?, '{}', ?)")
  const now = Date.now()
  insertMessage.run("s", "u", 1, "old", now - 40 * 86400000)
  insertMessage.run("s", "u", 2, "recent", now)
  insertContext.run("s", "u", 0, "summary", "archived", 0)
  insertContext.run("s", "u", 1, "user", "old context", now - 40 * 86400000)
  insertContext.run("s", "u", 2, "user", "recent context", now)
  db.exec("UPDATE aigc_context SET context_tokens=200 WHERE turn=2")
  assert.equal(store.contextTokens(sid), 200)

  await store.deleteTurnsBeforeChunked(now - 30 * 86400000)
  await store.clearOrphanContextChunked()
  await store.clearExpiredContextChunked(now - 30 * 86400000)

  const rows = store.contextRows(sid)
  assert.deepEqual(
    rows.map(row => row.content),
    ["recent context"],
  )
  assert.equal(rows[0].created_at, now)
  assert.equal(store.contextTokens(sid), 0)
  db.close()
})

test("sqlite context retention 分页清理超过一页的会话", async () => {
  const { db, store } = makeStore()
  const now = Date.now()
  const old = now - 40 * 86400000
  const cutoff = now - 30 * 86400000
  const insertMessage = db.prepare("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload) VALUES (?, ?, 1, 'user', 'x', ?, '{}')")
  const insertContext = db.prepare("INSERT INTO aigc_context (self_id, user_id, turn, seq, role, content, payload, created_at) VALUES (?, ?, ?, 0, ?, ?, '{}', ?)")

  db.transaction(() => {
    for (let i = 0; i < 260; i++) {
      const uid = `u${String(i).padStart(3, "0")}`
      insertMessage.run("s", uid, old)
      insertContext.run("s", uid, 0, "summary", "old summary", 0)
      insertContext.run("s", uid, 1, "user", "old context", old)
    }
    insertMessage.run("s", "recent", now)
    insertContext.run("s", "recent", 0, "summary", "keep summary", 0)
    insertContext.run("s", "recent", 1, "user", "keep context", now)
    // 无消息的孤儿会话：上下文应被整段清除
    insertContext.run("s", "orphan", 1, "user", "orphan", old)
  })()

  await store.clearOrphanContextChunked()
  assert.equal(store.contextRows({ self_id: "s", user_id: "orphan" }).length, 0)
  assert.equal(store.contextRows({ self_id: "s", user_id: "recent" }).length, 2)

  assert.equal(await store.clearExpiredContextChunked(cutoff), 260, "260 个过期会话的非摘要上下文都应删除")
  assert.equal(store.contextRows({ self_id: "s", user_id: "recent" }).length, 2, "近期上下文与摘要保留")
  assert.equal(store.contextRows({ self_id: "s", user_id: "u000" }).length, 0, "过期摘要也一并删除")
  db.close()
})
