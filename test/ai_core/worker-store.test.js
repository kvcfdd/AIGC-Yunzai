import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { WorkerStore, WORKER_STATUS } from "../../lib/ai_core/worker/store.js"
import { HISTORY_TURN } from "../../lib/ai_core/memory/persist.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

function makeStore(t) {
  const database = new Database(":memory:")
  const store = new WorkerStore()
  store.init({ database })
  t.after(() => database.close())
  return { store, database }
}

function createTask(store, overrides = {}) {
  return store.create({
    task_id: "t1",
    self_id: "9",
    user_id: "1",
    group_id: null,
    status: WORKER_STATUS.QUEUED,
    prompt: "排查报错",
    ...overrides,
  })
}

test("worker store: 创建与追加指令", t => {
  const { store } = makeStore(t)
  const row = createTask(store)
  assert.equal(row.status, WORKER_STATUS.QUEUED)
  assert.equal(row.turns, 0)

  const updated = store.appendUserMessage("t1", "先看日志")
  assert.equal(updated.turns, 1)
  const { messages } = store.loadMessages(updated)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, "user")
  assert.equal(messages[0][HISTORY_TURN], 1)
  assert.equal(messages[0].content, "先看日志")
})

test("worker store: 保存上下文与 token", t => {
  const { store } = makeStore(t)
  createTask(store)
  store.saveState("t1", {
    messages: [
      { role: "user", content: "a", [HISTORY_TURN]: 1 },
      { role: "assistant", content: "b" },
    ],
    summary: "旧对话摘要",
    tokens: 123,
    turns: 2,
  })
  const row = store.get("t1")
  assert.equal(row.turns, 2)
  assert.equal(row.tokens, 123)
  assert.equal(row.context_summary, "旧对话摘要")
  const { messages, summary } = store.loadMessages(row)
  assert.equal(messages.length, 2)
  assert.equal(messages[0][HISTORY_TURN], 1)
  assert.equal(messages[1][HISTORY_TURN], 2)
  assert.equal(summary, "旧对话摘要")
})

test("worker store: 会话列表只显示活跃与未投递任务", t => {
  const { store } = makeStore(t)
  createTask(store)
  store.appendUserMessage("t1", "任务")
  assert.equal(store.listForSession({ self_id: "9", user_id: "1", group_id: null }).length, 1)

  store.update("t1", { status: WORKER_STATUS.DONE, result_summary: "完成" })
  assert.equal(store.listForSession({ self_id: "9", user_id: "1", group_id: null }).length, 1, "未投递的完成结果仍要展示")

  store.setDelivery("t1", "delivered", null)
  assert.equal(store.listForSession({ self_id: "9", user_id: "1", group_id: null }).length, 0, "投递后的完成结果不再展示")
  assert.equal(store.listForSession({ self_id: "9", user_id: "2", group_id: null }).length, 0)
})

test("worker store: 启动恢复与清理", async t => {
  const { store, database } = makeStore(t)
  createTask(store)
  store.update("t1", { status: WORKER_STATUS.RUNNING })
  assert.equal(store.countActive({ self_id: "9", user_id: "1", group_id: null }), 1)

  assert.equal(store.recover(), 1)
  assert.equal(store.get("t1").status, WORKER_STATUS.INTERRUPTED)
  assert.equal(store.countActive({ self_id: "9", user_id: "1", group_id: null }), 0)

  createTask(store, { task_id: "t2", status: WORKER_STATUS.DONE })
  database.prepare("UPDATE aigc_worker_task SET updated_at = ? WHERE task_id = ?").run(Date.now() - 10 * 86400000, "t2")
  assert.equal(await store.prune(1), 1)
  assert.equal(store.get("t2"), null)
})

test("worker store: 事务失败回滚", t => {
  const { store } = makeStore(t)
  assert.throws(
    () =>
      store.transaction(() => {
        createTask(store, { task_id: "tx" })
        throw new Error("boom")
      }),
    /boom/,
  )
  assert.equal(store.get("tx"), null)
})

test("worker store: 按会话清除与全部清除", async t => {
  const { store } = makeStore(t)
  createTask(store, { task_id: "g1", group_id: "100" })
  createTask(store, { task_id: "p1" })
  assert.equal(await store.deleteForSession({ self_id: "9", user_id: "1", group_id: "100" }), 1)
  assert.equal(store.get("g1"), null)
  assert.ok(store.get("p1"))
  assert.equal(await store.deleteAll(), 1)
  assert.equal(store.get("p1"), null)
})

test("worker store: 群会话按 group_id 隔离", t => {
  const { store } = makeStore(t)
  createTask(store, { task_id: "g1", group_id: "100" })
  createTask(store, { task_id: "p1" })
  assert.equal(store.listForSession({ self_id: "9", user_id: "1", group_id: "100" }).length, 1)
  assert.equal(store.listForSession({ self_id: "9", user_id: "1", group_id: null }).length, 1)
  assert.equal(store.countActive({ self_id: "9", user_id: "1", group_id: "100" }), 1)
  assert.equal(store.countActive({ self_id: "9", user_id: "1", group_id: "200" }), 0)
})

test("旧任务库补齐计划与插话字段，重复初始化保留原记录", t => {
  const { store, database } = makeStore(t)
  createTask(store)
  store.appendUserMessage("t1", "旧任务")
  database.exec("ALTER TABLE aigc_worker_task DROP COLUMN progress_json; ALTER TABLE aigc_worker_task DROP COLUMN pending_json")
  for (let i = 0; i < 2; i++) {
    const restored = new WorkerStore()
    restored.init({ database })
    const row = restored.get("t1")
    assert.equal(row.pending_json, "[]")
    assert.equal(row.progress_json, "{}")
    assert.equal(restored.loadMessages(row).messages[0].content, "旧任务")
  }
})
