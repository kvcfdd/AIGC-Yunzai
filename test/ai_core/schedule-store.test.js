import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { ScheduleStore, parseAt, validateCron } from "../../lib/ai_core/schedule/index.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

test("schedule: cron 与 at 校验", () => {
  assert.equal(validateCron("0 9 * * *"), "0 9 * * *")
  assert.throws(() => validateCron("0 9 * *"), /5 段/)
  assert.throws(() => validateCron("bad"), /5 段/)

  const at = parseAt("2099-01-01 09:30")
  assert.equal(at.getFullYear(), 2099)
  assert.equal(at.getMinutes(), 30)
  assert.throws(() => parseAt("2000-01-01 00:00"), /晚于/)
  assert.throws(() => parseAt("2027-02-30 10:00"), /有效时间/)
  assert.throws(() => parseAt("2099/01/01 10:00"), /格式/)
})

test("schedule: 旧库自动补齐通知分段字段并保留原任务", async t => {
  const database = new Database(":memory:")
  const store = new ScheduleStore()
  t.after(() => {
    store.shutdown()
    database.close()
  })
  await store.init({ database })
  const task = store.create({ self_id: "9", user_id: "1", prompt: "提醒", at: "2099-01-01 09:30" })
  store.shutdown()
  database.exec("ALTER TABLE aigc_schedule DROP COLUMN reply_json")
  await store.init({ database })
  assert.deepEqual(store.get(task.id), task)
})

test("schedule: 创建/列出/删除", async t => {
  const database = new Database(":memory:")
  const store = new ScheduleStore()
  t.after(() => {
    store.shutdown()
    database.close()
  })
  await store.init({ inject: async () => {}, database })

  const one = store.create({ self_id: "9", user_id: "1", group_id: "100", prompt: "提醒喝水", at: "2099-01-01 09:30" })
  assert.equal(one.prompt, "提醒喝水")
  assert.ok(one.next_run_at > Date.now())

  const recurring = store.create({ self_id: "9", user_id: "1", group_id: "100", prompt: "每日提醒", cron: "0 9 * * *" })
  assert.equal(recurring.cron, "0 9 * * *")
  assert.ok(recurring.next_run_at > Date.now())

  // 群只是投递上下文，可选的私聊任务同样归属该用户
  const privateTask = store.create({ self_id: "9", user_id: "1", prompt: "私聊提醒", at: "2099-01-01 10:00" })

  assert.deepEqual(
    store.list({ self_id: "9", user_id: "1" }).map(row => row.id),
    [one.id, recurring.id, privateTask.id],
  )
  assert.deepEqual(store.list({ self_id: "9", user_id: "2" }), [])
  assert.equal(store.list({ all: true }).length, 3)

  assert.equal(store.remove(one.id), true)
  assert.equal(store.get(one.id), null)
  assert.equal(store.remove(one.id), false)
})

test("schedule: 参数约束", async t => {
  const database = new Database(":memory:")
  const store = new ScheduleStore()
  t.after(() => {
    store.shutdown()
    database.close()
  })
  await store.init({ inject: async () => {}, database })

  const base = { self_id: "9", user_id: "1", prompt: "x" }
  assert.throws(() => store.create({ ...base, prompt: " ", at: "2099-01-01 09:00" }), /prompt/)
  assert.throws(() => store.create({ ...base, at: "2099-01-01 09:00", cron: "0 9 * * *" }), /二选一/)
  assert.throws(() => store.create({ ...base }), /二选一/)
  assert.throws(() => store.create({ ...base, at: "2000-01-01 09:00" }), /晚于/)
})

test("schedule: 触发时注入 source=schedule", async t => {
  const database = new Database(":memory:")
  const injected = []
  const store = new ScheduleStore()
  const savedBot = globalThis.Bot
  globalThis.Bot = { bots: { 9: {} } }
  t.after(() => {
    if (savedBot === undefined) delete globalThis.Bot
    else globalThis.Bot = savedBot
    store.shutdown()
    database.close()
  })
  await store.init({ inject: async params => injected.push(params), database })

  const row = store.create({ self_id: "9", user_id: "1", group_id: "100", prompt: "提醒喝水", at: "2099-01-01 09:30" })
  await store._fire(row.id)

  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0], { self_id: "9", user_id: "1", group_id: "100", text: "[定时任务] 提醒喝水", source: "schedule" })
  assert.equal(store.get(row.id), null, "一次性任务触发后删除")
})

test("schedule: 一次性任务投递失败保留重试，成功后删除", async t => {
  const database = new Database(":memory:")
  const injected = []
  const store = new ScheduleStore()
  const savedBot = globalThis.Bot
  globalThis.Bot = { bots: { 9: {} } }
  t.after(() => {
    if (savedBot === undefined) delete globalThis.Bot
    else globalThis.Bot = savedBot
    store.shutdown()
    database.close()
  })
  let result = { accepted: true, delivered: false, deliveryError: "failed" }
  await store.init({
    inject: async params => {
      injected.push(params)
      return result
    },
    database,
  })

  const row = store.create({ self_id: "9", user_id: "1", prompt: "提醒喝水", at: "2099-01-01 09:30" })
  await store._fire(row.id)
  let saved = store.get(row.id)
  assert.ok(saved, "投递失败不能删除一次性任务")
  assert.equal(saved.failures, 1)
  assert.ok(saved.next_run_at > Date.now())

  result = { accepted: true, delivered: true }
  await store._fire(row.id)
  saved = store.get(row.id)
  assert.equal(saved, null, "后续投递成功再删除")
  assert.equal(injected.length, 2)
})

test("schedule: 一次性任务投递达到重试上限后停止并保留记录", async t => {
  const database = new Database(":memory:")
  const injected = []
  const store = new ScheduleStore()
  const savedBot = globalThis.Bot
  globalThis.Bot = { bots: { 9: {} } }
  t.after(() => {
    if (savedBot === undefined) delete globalThis.Bot
    else globalThis.Bot = savedBot
    store.shutdown()
    database.close()
  })
  await store.init({
    inject: async params => {
      injected.push(params)
      return { accepted: false, reason: "trigger_rejected" }
    },
    database,
  })

  const row = store.create({ self_id: "9", user_id: "1", prompt: "提醒喝水", at: "2099-01-01 09:30" })
  for (let i = 0; i < 3; i++) await store._fire(row.id)
  const saved = store.get(row.id)
  assert.ok(saved)
  assert.equal(saved.failures, 3)
  assert.equal(saved.next_run_at, null)
  assert.equal(injected.length, 3)

  await store._fire(row.id)
  assert.equal(injected.length, 3, "达到上限后不再重复触发")
  const restored = new ScheduleStore()
  await restored.init({ inject: async () => {}, database })
  assert.ok(restored.get(row.id), "重启恢复后保留失败记录")
  restored.shutdown()
})

test("schedule: 失败重试任务停机超过 24 小时后恢复仍继续重试", async t => {
  const database = new Database(":memory:")
  const store = new ScheduleStore()
  const savedBot = globalThis.Bot
  globalThis.Bot = { bots: { 9: {} } }
  t.after(() => {
    if (savedBot === undefined) delete globalThis.Bot
    else globalThis.Bot = savedBot
    store.shutdown()
    database.close()
  })
  await store.init({ inject: async () => ({ accepted: true, delivered: true }), database })
  const row = store.create({ self_id: "9", user_id: "1", prompt: "提醒喝水", at: "2099-01-01 09:30" })
  const old = Date.now() - 25 * 3600 * 1000
  database.prepare("UPDATE aigc_schedule SET failures = ?, at = ?, next_run_at = ? WHERE id = ?").run(1, old, old, row.id)
  store.shutdown()

  const restored = new ScheduleStore()
  await restored.init({ inject: async () => ({ accepted: true, delivered: true }), database })
  const saved = restored.get(row.id)
  assert.ok(saved, "失败重试任务停机超期不应删除")
  assert.equal(saved.failures, 1)
  assert.ok(saved.next_run_at > Date.now(), "恢复后安排重试")
  restored.shutdown()
})
