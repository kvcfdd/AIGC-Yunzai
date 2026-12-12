import test from "node:test"
import assert from "node:assert/strict"
import { globToRe } from "../../lib/redis/glob.js"
import { formatUsageDate } from "../../lib/ai_core/llm/token-usage.js"

globalThis.plugin = class plugin {}

const { buildTokenBoard } = await import("../../plugins/system/token-board.js")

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
  }
})
