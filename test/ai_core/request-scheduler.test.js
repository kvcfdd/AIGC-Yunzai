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

  // 上一请求已离场时，仍在转码的排队输入也必须感知中止。
  assert.equal(c.abort(e), false)
  assert.equal(c.abortedSince(e, mark), true)

  const later = c.abortMark(e)
  assert.equal(c.abortedSince(e, later), false)
  c.abortAll()
  assert.equal(c.abortedSince(e, later), true)
})

test("request-scheduler: 群结束时间按容量和过期清理", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 })
  const c = new RequestScheduler()
  for (let i = 0; i < 1200; i++) {
    const e = { self_id: "1", user_id: `g${i}` }
    const controller = new AbortController()
    c.set(e, { controller, isAmbient: false, injected: false, group_id: `g${i}`, done: Promise.resolve() })
    c.delete(e, controller)
  }
  assert.ok(c.groupFinishedAt.size <= 1000, `群结束记录超过上限：${c.groupFinishedAt.size}`)
  assert.ok(c.lastFinishedAt("g1199") > 0)
  t.mock.timers.tick(10 * 60 * 1000 + 1)
  const e = { self_id: "1", user_id: "2" }
  const controller = new AbortController()
  c.set(e, { controller, group_id: "new" })
  c.delete(e, controller)
  assert.equal(c.groupFinishedAt.size, 1)
  assert.equal(c.lastFinishedAt("g1199"), 0)
})

test("request-scheduler: 旧排队输入的中止状态不受时间、其他用户或新一批排队输入影响", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 })
  const c = new RequestScheduler()
  const e = { self_id: "1", user_id: "2" }
  const old = c.abortMark(e)
  c.abort(e)
  t.mock.timers.tick(3600001)
  for (let i = 0; i < 6000; i++) c.abort({ self_id: "1", user_id: `u${i}` })
  assert.equal(c.abortedSince(e, old), true)
  assert.equal(c.waiting.size, 0)
  const first = c.abortMark(e)
  const second = c.abortMark(e)
  assert.equal(c.abortedSince(e, old), true)
  c.releaseAbortMark(old)
  c.releaseAbortMark(first)
  assert.equal(c.abortedSince(e, second), false)
  c.releaseAbortMark(second)
  assert.equal(c.waiting.size, 0)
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
