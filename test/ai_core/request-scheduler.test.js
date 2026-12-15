import test from "node:test"
import assert from "node:assert/strict"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"

test("request-scheduler: 按用户存取并条件删除", () => {
  const c = new RequestScheduler()
  const e = { self_id: "1", user_id: "2" }
  const controller = new AbortController()
  const req = { controller, isAmbient: false, injected: false, pendingTurns: [], group_id: null, done: Promise.resolve() }
  c.set(e, req)
  assert.equal(c.get(e), req)
  assert.equal(c.requestKey(e), "1:2")

  c.delete(e, new AbortController())
  assert.equal(c.get(e), req, "非同一 controller 不应删除")

  c.delete(e, controller)
  assert.equal(c.get(e), undefined)
})

test("request-scheduler: hasActive 按群判断进行中的请求", () => {
  const c = new RequestScheduler()
  const e = { self_id: "1", user_id: "2" }
  assert.equal(c.hasActive("g1"), false)

  const controller = new AbortController()
  c.set(e, { controller, isAmbient: true, injected: false, group_id: "g1", done: Promise.resolve() })
  assert.equal(c.hasActive("g1"), true)
  assert.equal(c.hasActive("g2"), false)
  assert.equal(c.lastFinishedAt("g1"), 0)

  c.delete(e, controller)
  assert.equal(c.hasActive("g1"), false)
  assert.ok(c.lastFinishedAt("g1") > 0, "请求结束后记录时间")

  // 私聊请求不记录群结束时间
  const e2 = { self_id: "1", user_id: "3" }
  const c2 = new AbortController()
  c.set(e2, { controller: c2, isAmbient: false, injected: false, group_id: null, done: Promise.resolve() })
  c.delete(e2, c2)
  assert.equal(c.lastFinishedAt("g1") > 0, true)
})

test("request-scheduler: abort / abortAmbient / abortAll", () => {
  const c = new RequestScheduler()
  const e1 = { self_id: "1", user_id: "2" }
  const e2 = { self_id: "1", user_id: "3" }
  const c1 = new AbortController()
  const c2 = new AbortController()
  const c3 = new AbortController()
  c.set(e1, { controller: c1, isAmbient: true, injected: false, group_id: "g1", done: Promise.resolve() })
  c.set(e2, { controller: c2, isAmbient: true, injected: false, group_id: "g1", done: Promise.resolve() })

  assert.equal(c.abortAmbient("g2"), false)
  assert.equal(c.abortAmbient("g1"), true)
  assert.equal(c1.signal.aborted, true)
  assert.equal(c2.signal.aborted, false)

  c.set({ self_id: "1", user_id: "4" }, { controller: c3, isAmbient: false, injected: false, group_id: null, done: Promise.resolve() })
  const keys = c.abortAll()
  assert.deepEqual(keys.sort(), ["1:2", "1:3", "1:4"])
  assert.equal(c3.signal.aborted, true)
})

test("request-scheduler: 排队输入可通过中止标记感知结束对话", () => {
  const c = new RequestScheduler()
  const e = { self_id: "1", user_id: "2" }
  const mark = c.abortMark(e)
  assert.equal(c.abortedSince(e, mark), false)

  // 没有已注册请求时 abort 也要留下标记，覆盖仍在排队的输入
  assert.equal(c.abort(e), false)
  assert.equal(c.abortedSince(e, mark), true)

  const later = c.abortMark(e)
  assert.equal(c.abortedSince(e, later), false)
  c.abortAll()
  assert.equal(c.abortedSince(e, later), true)
})

test("request-scheduler: 中止唤醒原排队者，落盘期间新输入仍等待释放", async () => {
  const scheduler = new RequestScheduler()
  const event = { self_id: 1, user_id: 2 }
  const controller = new AbortController()
  scheduler.set(event, { controller, phase: "persisting", injected: false })
  const first = scheduler.plan(event)
  assert.equal(first.action, "wait")
  scheduler.abort(event)
  await first.ready
  const next = scheduler.plan(event)
  assert.equal(next.action, "wait")
  assert.notEqual(next.ready, first.ready)
  scheduler.delete(event, controller)
  await next.ready
  assert.equal(scheduler.plan(event).action, "start")
})
