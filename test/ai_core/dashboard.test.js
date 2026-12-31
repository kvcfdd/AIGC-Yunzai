import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { getDashboard, buildDateRange, formatDay, parseDay } from "../../lib/webui/dashboard.js"
import { createClient } from "../../lib/redis/index.js"

test("概览按批读取消息数和 Token，跨页、过期与跨机器人过滤均准确", async t => {
  const redis = createClient(":memory:")
  t.after(() => redis.close())
  for (let i = 0; i < 600; i++) redis.hSet(`aigc:token:2026-11-01:100:main:${i}:300`, { input: 1, output: 2, cache_hit: 1 })
  redis.set("aigc:token:2026-11-01:100:main:wrong:300", "bad")
  redis.hSet("aigc:token:2026-11-01:200:main:1:300", { input: 800 })
  redis.pExpireAt("aigc:token:2026-11-01:100:main:1:300", 1)
  redis.set("Yz:count:receive:msg:bot:100:2026:11:01", 10)
  const keys = t.mock.method(redis, "keys")
  const single = t.mock.method(redis, "hGetAll")
  const batches = t.mock.method(redis, "pipeline")
  const mget = t.mock.method(redis, "mGet")
  const data = await getDashboard({}, { from: "2026-11-01", to: "2026-11-02", bot: "100" }, { redis, cpuUsage: 0 })
  assert.equal(data.messages.totals.received, 10)
  assert.equal(data.tokens.totals.total, 1797)
  assert.equal(data.tokens.totals.cacheHit, 599)
  assert.equal(keys.mock.callCount(), 0)
  assert.equal(single.mock.callCount(), 0)
  assert.ok(batches.mock.callCount() > 1 && batches.mock.callCount() < 10)
  assert.ok(mget.mock.callCount() > 0)
})

class FakeRedis {
  constructor() {
    this.data = new Map()
  }
  set(key, value) {
    this.data.set(key, value)
  }
  get(key) {
    const value = this.data.get(key)
    return typeof value === "string" ? value : null
  }
  hGetAll(key) {
    const value = this.data.get(key)
    return value && typeof value === "object" ? value : {}
  }
  keys(pattern) {
    const prefix = String(pattern).replace(/\*$/, "")
    return [...this.data.keys()].filter(key => key.startsWith(prefix))
  }
}

function seed() {
  const redis = new FakeRedis()
  redis.set("Yz:count:receive:msg:bot:100:2026:11:01", "12")
  redis.set("Yz:count:send:msg:bot:100:2026:11:01", "7")
  redis.set("Yz:count:receive:msg:bot:100:2026:11:02", "8")
  redis.set("Yz:count:send:msg:bot:100:2026:11:02", "3")
  redis.set("Yz:count:receive:msg:total:2026:11:01", "30")
  redis.set("Yz:count:send:msg:total:2026:11:01", "20")
  redis.set("Yz:count:receive:msg:total:2026:11:02", "40")
  redis.set("Yz:count:send:msg:total:2026:11:02", "10")

  redis.set("aigc:token:2026-11-01:100:main:200:300", { input: "100", output: "20", cache_hit: "30" })
  redis.set("aigc:token:2026-11-01:100:memory:200:300", { input: "10", output: "5", cache_hit: "0" })
  redis.set("aigc:token:2026-11-02:100:main:200:300", { input: "50", output: "10", cache_hit: "20" })
  redis.set("aigc:token:2026-11-02:200:main:200:300", { input: "999", output: "999", cache_hit: "999" })
  return redis
}

test("通道名与对象内置属性同名时仍能独立汇总", async () => {
  const redis = new FakeRedis()
  redis.set("aigc:token:2026-11-01:100:toString:200:300", { input: "3" })
  const data = await getDashboard({}, { from: "2026-11-01", to: "2026-11-01" }, { redis, cpuUsage: 0 })
  assert.equal(data.tokens.series[0].channels.toString.input, 3)
})

test("dashboard: 日期工具", () => {
  assert.equal(formatDay(new Date(2026, 10, 2)), "2026-11-02")
  assert.equal(formatDay(parseDay("2026-11-02")), "2026-11-02")
  assert.equal(parseDay("2026-02-30"), null)
  assert.deepEqual(buildDateRange(parseDay("2026-11-03"), parseDay("2026-11-01")), ["2026-11-01", "2026-11-02", "2026-11-03"])
  assert.equal(buildDateRange(parseDay("2026-10-01"), parseDay("2026-11-02"), 7).length, 7)
  assert.equal(buildDateRange(parseDay("2026-01-01"), parseDay("2026-03-01")).length, 30)
})

test("dashboard: 按 bot 汇总消息与 Token", async () => {
  const redis = seed()
  const data = await getDashboard({ bots: {} }, { from: "2026-11-01", to: "2026-11-02", bot: "100" }, { redis, cpuUsage: 12.34 })

  assert.equal(data.range.days, 2)
  assert.equal(data.messages.totals.received, 20)
  assert.equal(data.messages.totals.sent, 10)
  assert.deepEqual(
    data.messages.series.map(item => [item.date, item.received, item.sent]),
    [
      ["2026-11-01", 12, 7],
      ["2026-11-02", 8, 3],
    ],
  )

  assert.equal(data.tokens.totals.input, 160)
  assert.equal(data.tokens.totals.output, 35)
  assert.equal(data.tokens.totals.cacheHit, 50)
  assert.deepEqual(data.tokens.users, [{ id: "200", total: 195 }])
  assert.deepEqual(data.tokens.groups, [{ id: "300", total: 195 }])
  assert.equal(data.tokens.totals.total, 195)
  assert.deepEqual(
    data.tokens.channels.map(item => item.channel),
    ["main", "memory"],
  )
  assert.equal(data.tokens.channels[0].total, 180)
  assert.equal(data.tokens.channels[1].total, 15)
  assert.equal(data.system.cpu.usage, 12.3)
})

test("dashboard: 不选 bot 时使用 total 统计键", async () => {
  const redis = seed()
  const data = await getDashboard({ bots: {} }, { from: "2026-11-01", to: "2026-11-02" }, { redis, cpuUsage: 0 })
  assert.equal(data.messages.totals.received, 70)
  assert.equal(data.messages.totals.sent, 30)
  // 不选 bot 时包含全部 token 键
  assert.equal(data.tokens.totals.input, 1159)
})

function mockSolver(t, platform = process.platform) {
  const stat = fs.promises.stat
  const binary = platform === "win32" ? "geetest-solver.exe" : "geetest-solver"
  t.mock.method(fs.promises, "stat", async (file, ...args) => {
    if (!String(file).startsWith("plugins/genshin/tools/")) return stat(file, ...args)
    if (file !== `plugins/genshin/tools/${binary}`) throw new Error("过码程序不存在")
    return { isFile: () => true }
  })
}

test("只有其他系统的过码程序时隐藏统计并跳过过码键查询", async t => {
  mockSolver(t, process.platform === "win32" ? "linux" : "win32")
  const redis = seed()
  redis.set("geetest:2026-11-01", "1:1:111")
  const get = t.mock.method(redis, "get")
  const keys = t.mock.method(redis, "keys")
  const data = await getDashboard({}, { from: "2026-11-01", to: "2026-11-02" }, { redis, cpuUsage: 0 })
  assert.equal(data.geetest, null)
  assert.equal(data.messages.totals.received, 70)
  assert.ok([...get.mock.calls, ...keys.mock.calls].every(call => !call.arguments[0].startsWith("geetest:")))
})

test("概览按日期汇总全部机器人的过码记录，平均耗时包含失败次数", async t => {
  mockSolver(t)
  const redis = new FakeRedis()
  redis.set("geetest:2026-12-23", "50:0:8000")
  redis.set("geetest:2026-12-24", "0:1:3000")
  redis.set("geetest:2026-12-25", "1:1:111")
  const { geetest } = await getDashboard({}, { from: "2026-12-24", to: "2026-12-25", bot: "100" }, { redis, cpuUsage: 0 })
  assert.deepEqual(geetest.totals, { success: 1, failed: 2, total: 3, averageMs: 1037 })
  assert.deepEqual(geetest.series, [
    { date: "2026-12-24", success: 0, failed: 1, total: 1, averageMs: 3000 },
    { date: "2026-12-25", success: 1, failed: 1, total: 2, averageMs: 55.5 },
  ])
})

test("概览忽略无效记录和零次记录", async t => {
  mockSolver(t)
  const redis = new FakeRedis()
  redis.set("geetest:2026-12-22", "0:0:300")
  redis.set("geetest:2026-12-23", "1:-2:3")
  redis.set("geetest:2026-12-24", "1:2:无效")
  redis.set("geetest:2026-12-25", "1:1:111")
  const { geetest } = await getDashboard({}, { from: "2026-12-21", to: "2026-12-25" }, { redis, cpuUsage: 0 })
  assert.deepEqual(geetest.totals, { success: 1, failed: 1, total: 2, averageMs: 55.5 })
  assert.equal(geetest.series.length, 1)
  const empty = await getDashboard({}, { from: "2026-12-21", to: "2026-12-24" }, { redis, cpuUsage: 0 })
  assert.deepEqual(empty.geetest, { totals: { success: 0, failed: 0, total: 0, averageMs: null }, series: [] })
})

test("dashboard: 机器人列表", async () => {
  const bot = {
    bots: {
      100: { adapter: { name: "OneBotv11" }, uin: 100, nickname: "小助手" },
      200: { adapter: { name: "GSUIDClient" }, info: { user_id: 200, nickname: "另一个" } },
      stdin: { adapter: { id: "stdin", name: "标准输入" }, uin: "stdin", nickname: "标准输入" },
    },
  }
  const data = await getDashboard(bot, { from: "2026-11-02", to: "2026-11-02" }, { redis: new FakeRedis(), cpuUsage: 0 })
  assert.deepEqual(
    data.system.bots.map(item => [item.self_id, item.nickname, item.adapter]),
    [
      ["100", "小助手", "OneBotv11"],
      ["200", "另一个", "GSUIDClient"],
    ],
  )
})
