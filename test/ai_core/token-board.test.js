import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import template from "art-template"
import { globToRe } from "../../lib/redis/glob.js"
import { createClient } from "../../lib/redis/index.js"
import { formatUsageDate } from "../../lib/ai_core/llm/token-usage.js"

globalThis.plugin = class plugin {}

const { buildTokenBoard } = await import("../../plugins/system/token-board.js")
const render = view => template.render(readFileSync(new URL("../../plugins/system/resources/token-board.html", import.meta.url), "utf8"), view)

function fakeRedis(entries) {
  const data = new Map(Object.entries(entries))
  return {
    keys(pattern) {
      const re = globToRe(pattern)
      return [...data.keys()].filter(key => re.test(key))
    },
    hGetAll(key) {
      return data.get(key) || {}
    },
  }
}

const now = new Date(2026, 11, 2, 14, 30)
const day = offset => formatUsageDate(new Date(2026, 11, 2 - offset))
const usageKey = ({ date, channel = "main", user, group = "-", bot = "1" }) => `aigc:token:${date}:${bot}:${channel}:${user}:${group}`

function sampleRedis() {
  return fakeRedis({
    [usageKey({ date: day(0), user: "200", group: "300" })]: { input: "100", output: "20", cache_hit: "30" },
    [usageKey({ date: day(0), channel: "ambient", user: "201", group: "300" })]: { input: "50", output: "10" },
    [usageKey({ date: day(0), user: "200" })]: { input: "7", output: "3" },
    [usageKey({ date: day(1), channel: "subagent", user: "200", group: "301" })]: { input: "1000", output: "500" },
    [usageKey({ date: day(30), user: "200", group: "300" })]: { input: "9999", output: "9999" },
  })
}

test("群内统计每日只扫一次，跨页记录仅计入可见范围", async t => {
  const redis = createClient(":memory:")
  t.after(() => redis.close())
  for (let i = 0; i < 560; i++) redis.hSet(usageKey({ date: day(0), user: String(i), group: "300" }), { input: 1, output: 2 })
  redis.hSet(usageKey({ date: day(0), user: "200", group: "301" }), { input: 5 })
  redis.hSet(usageKey({ date: day(0), user: "210", group: "301" }), { input: 999 })
  const iterations = t.mock.method(redis, "scanIterator")
  const full = t.mock.method(redis, "keys")
  const view = await buildTokenBoard({ redis, user_id: "200", group_id: "300", now })
  assert.equal(view.scopes[0].d30.total, 8)
  assert.equal(view.scopes[1].d30.total, 1680)
  assert.equal(iterations.mock.callCount(), 30)
  assert.equal(full.mock.callCount(), 0)
})

test("群聊展示当前用户与本群消耗", async () => {
  const view = await buildTokenBoard({ redis: sampleRedis(), user_id: "200", group_id: "300", now })

  assert.equal(view.scopes.length, 2)
  const [user, group] = view.scopes
  assert.equal(user.label, "我的消耗")
  assert.equal(group.label, "本群消耗")
  assert.equal(view.empty, false)

  assert.equal(user.d30.total, 1630)
  assert.equal(user.d30.input, 1107)
  assert.equal(user.d30.output, 523)
  assert.equal(user.d30.cacheHit, 30)
  assert.equal(user.d30.totalText, "1,630")
  assert.equal(user.today.total, 130)
  assert.deepEqual(
    user.d30.channels.map(item => [item.label, item.total, item.todayText]),
    [
      ["主对话", 130, "130"],
      ["子代理", 1500, "0"],
    ],
  )

  assert.equal(group.d30.total, 180)
  assert.equal(group.today.total, 180)
  assert.deepEqual(
    group.d30.channels.map(item => [item.label, item.total, item.todayText]),
    [
      ["主对话", 120, "120"],
      ["群旁听", 60, "60"],
    ],
  )
})

test("私聊只展示当前用户", async () => {
  const view = await buildTokenBoard({ redis: sampleRedis(), user_id: "200", now })

  assert.equal(view.scopes.length, 1)
  assert.equal(view.scopes[0].d30.total, 1630)
  assert.equal(
    view.scopes.find(scope => scope.key === "total"),
    undefined,
  )
})

test("主人私聊额外展示全站总消耗", async () => {
  const view = await buildTokenBoard({ redis: sampleRedis(), user_id: "200", isMaster: true, now })

  assert.equal(view.scopes.length, 2)
  const total = view.scopes.find(scope => scope.key === "total")
  assert.equal(total.d30.total, 1690)
  assert.equal(total.today.total, 190)
  assert.deepEqual(
    total.d30.channels.map(item => [item.label, item.total]),
    [
      ["主对话", 130],
      ["群旁听", 60],
      ["子代理", 1500],
    ],
  )
})

test("大数字使用中文单位", async () => {
  const redis = fakeRedis({
    [usageKey({ date: day(0), user: "200" })]: { input: "123456", output: "0" },
  })
  const view = await buildTokenBoard({ redis, user_id: "200", now })
  assert.equal(view.scopes[0].d30.totalText, "12.3万")
})

test("没有记录时返回空看板", async () => {
  const view = await buildTokenBoard({ redis: fakeRedis({}), user_id: "200", group_id: "300", now })

  assert.equal(view.empty, true)
  assert.equal(view.scopes.length, 2)
  for (const scope of view.scopes) {
    assert.equal(scope.d30.total, 0)
    assert.deepEqual(scope.d30.channels, [])
    assert.equal(scope.activeDays, 0)
    assert.ok(scope.daily.every(day => day.total === 0 && day.height === 0))
  }
  const html = render(view)
  assert.equal(html.match(/近 30 天暂无 Token 用量记录/g)?.length, 1)
  assert.doesNotMatch(html, /class="bars"/)
})

test("趋势按本地日期补满 30 天，按范围独立统计，缓存命中不重复计入总量", async () => {
  const view = await buildTokenBoard({ redis: sampleRedis(), user_id: "200", group_id: "300", isMaster: true, now })
  assert.equal(view.startDate, "11/03")
  assert.equal(view.endDate, "12/02")
  assert.deepEqual(
    view.scopes.map(scope => scope.key),
    ["user", "group"],
  )
  const [user, group] = view.scopes
  assert.equal(user.activeDays, 2)
  assert.equal(user.peakDate, "12/01")
  assert.equal(user.peakText, "1,500")
  assert.deepEqual(
    user.daily.slice(-3).map(day => day.total),
    [0, 1500, 130],
  )
  assert.equal(group.activeDays, 1)
  assert.equal(group.peakDate, "12/02")
  assert.deepEqual(group.daily.at(-1), { total: 180, height: 100 })
  for (const scope of view.scopes) {
    assert.equal(scope.daily.length, 30)
    assert.equal(
      scope.daily.reduce((sum, day) => sum + day.total, 0),
      scope.d30.total,
    )
    assert.equal(scope.daily.at(-1).total, scope.today.total)
  }
})

test("跨年首尾日均纳入全站趋势，并列峰值显示最近一天", async () => {
  const redis = fakeRedis({
    [usageKey({ date: "2026-12-03", user: "200" })]: { input: 500 },
    [usageKey({ date: "2026-12-04", user: "200" })]: { input: 150 },
    [usageKey({ date: "2027-01-02", user: "210" })]: { input: 100, output: 50 },
  })
  const { scopes } = await buildTokenBoard({ redis, user_id: "200", isMaster: true, now: new Date(2027, 0, 2) })
  const [user, total] = scopes
  assert.equal(user.peakDate, "12/04")
  assert.equal(total.peakDate, "01/02")
  assert.equal(total.d30.total, 300)
  assert.equal(total.daily[0].total, 150)
  assert.equal(total.daily.at(-1).total, 150)
})

test("横条宽度使用真实用量占比，极小占比不会显示成零", async () => {
  const redis = fakeRedis({
    [usageKey({ date: day(0), user: "200" })]: { input: 99999 },
    [usageKey({ date: day(1), channel: "subagent", user: "200" })]: { output: 1 },
  })
  const view = await buildTokenBoard({ redis, user_id: "200", now })
  const [main, subagent] = view.scopes[0].d30.channels
  assert.equal(main.percentText, ">99.9%")
  assert.equal(subagent.percentText, "<0.1%")
  assert.equal(subagent.percent, 0.001)
  assert.ok(Math.abs(main.percent + subagent.percent - 100) < 1e-10)
})

test("个人无记录时仍展示群趋势，模板转义昵称并保留空日位置", async () => {
  const view = await buildTokenBoard({ redis: sampleRedis(), user_id: "999", group_id: "300", user_name: "<em>用户</em>", now })
  const html = render(view)
  assert.doesNotMatch(html, /<em>用户<\/em>|NaN|Infinity/)
  assert.match(html, /近 30 天暂无记录/)
  assert.equal(html.match(/class="bar /g)?.length, 30)
  assert.match(html, /66\.7%/)
  assert.match(html, /33\.3%/)
})
