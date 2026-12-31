import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import template from "art-template"
import { createClient } from "../../lib/redis/index.js"
import { buildStatusBoard, statusText } from "../../plugins/system/lib/status-board.js"

const now = new Date(2027, 0, 1, 8, 30)
const event = { msg: "#状态", user_id: 12, group_id: 34, self_id: 56, isMaster: true }
const render = data => template.render(readFileSync(new URL("../../plugins/system/resources/status.html", import.meta.url), "utf8"), data)

function database(t) {
  const redis = createClient(":memory:")
  t.after(() => redis.close())
  for (const [key, value] of Object.entries({
    "receive:msg:total:2026:12:31": 300,
    "receive:msg:total:2027:01:01": 1250,
    "send:msg:total:2027:01:01": 100,
    "receive:msg:user:12:2027:01:01": 6,
    "receive:msg:user:12:2027:01": 17,
    "receive:msg:user:12:2027": 38,
    "receive:msg:user:12:total": 49,
    "receive:msg:user:12:2026:12": 16,
    "receive:msg:user:12:2026": 27,
    "receive:msg:user:12:2026:12:31": 9,
    "receive:msg:user:12:2026:12:30": 2,
    "receive:msg:user:99:2027:01:01": 875,
    "receive:msg:group:34:2027:01:01": 15,
    "send:msg:group:34:2027:01:01": 4,
    "send:image:bot:56:2027:01:01": 7,
  }))
    redis.set("Yz:count:" + key, String(value))
  return redis
}

test("状态总览复用系统采样，仅查七天总量，不扫描用户数据或暴露主机信息", async t => {
  const redis = database(t)
  const bot = {
    stat: { online: 2 },
    uin: ["stdin", 56, 57],
    bots: {
      stdin: { adapter: { id: "stdin" } },
      56: { adapter: { name: "OneBotv11" }, nickname: "<b>云崽</b>", stat: { start_time: now.getTime() / 1000 - 3600 } },
      57: { adapter: { name: "QQBot" }, ws: { readyState: 3 } },
    },
  }
  const resources = { cpu: { usage: null, cores: 8 }, memory: { usage: 45.26, total: 1e10, used: 4.5e9, process: { rss: 1024 ** 3 } }, node: "v24", platform: "win32 10.0", arch: "x64", hostname: "private-host", uptime: { process: 7200, system: 90000 } }
  const view = await buildStatusBoard(event, { redis: { get: redis.get }, now, bot, resources, loader: { priority: [{}], task: [] }, version: "1.0" })
  assert.equal(view.system.cpu.text, "—")
  assert.equal(view.system.memory.text, "45.3%")
  assert.equal(view.system.accountCount, 2)
  assert.deepEqual(
    view.system.accounts.map(a => a.elapsed),
    ["1 小时 0 分", "已断开"],
  )
  assert.equal(view.chart.series.length, 7)
  assert.equal(view.chart.series.at(-2).label, "12/31")
  assert.equal(view.chart.received, "1,250")
  assert.equal(view.chart.sent, "100")
  assert.doesNotMatch(JSON.stringify(view), /private-host/)
  assert.doesNotMatch(render(view), /<b>云崽|NaN|Infinity/)
  assert.match(statusText(view), /进程 1 GB|进程 1\.0 GB/)
})

test("普通用户无法通过参数查询他人和全站数据，跨年时按当月和当年取值", async t => {
  const redis = database(t)
  const e = { ...event, msg: "#统计 用户 99 机器人 56 群 888 日期 20261231", isMaster: false }
  const view = await buildStatusBoard(e, { redis, now })
  assert.equal(view.system, undefined)
  assert.deepEqual(
    view.sections.map(s => s.label),
    ["我的消息", "本群消息"],
  )
  assert.deepEqual(
    view.sections[0].rows.map(row => row.receive),
    ["6", "9", "2", "17", "38", "49"],
  )
  assert.equal(view.sections[1].rows[0].send, "4")
  assert.equal(view.chart.received, "6")
  assert.doesNotMatch(statusText(view), /875|CPU|插件|1,250/)
  assert.doesNotMatch(render(view), /系统资源|接入账号|Node.js|875/)
  const privateView = await buildStatusBoard({ ...e, msg: "#状态 详情", group_id: null }, { redis, now })
  assert.equal(privateView.sections.length, 1)
  assert.equal(privateView.sections[0].label, "我的消息")
})

test("主人消息统计支持按机器人、用户、群、消息类型以及三种日期格式筛选", async t => {
  const redis = database(t)
  for (const date of ["01", "0101", "2027-01-01"]) {
    const view = await buildStatusBoard({ ...event, msg: `#状态   机器人 56  消息 image 日期 ${date}` }, { now, redis })
    assert.equal(view.date, "2027-01-01")
    assert.equal(view.type, "image")
    assert.equal(view.chart, undefined)
    assert.deepEqual(view.sections[0].rows, [{ label: "2027-01-01", receive: "0", send: "7" }])
    assert.doesNotMatch(render(view), /近 7 天收发/)
  }
  const view = await buildStatusBoard({ ...event, msg: "#统计 用户 99 群 34" }, { now, redis })
  assert.deepEqual(
    view.sections.map(s => s.rows[0].receive),
    ["875", "15"],
  )
  for (const msg of ["#统计 日期 0230", "#状态 日期", "#统计 日期 20270229", "#统计 消息 *"]) {
    assert.ok((await buildStatusBoard({ ...event, msg }, { now, redis: {} })).error)
  }
})

test("消息统计批量读取每日收发计数", async t => {
  const redis = database(t)
  const bulk = t.mock.method(redis, "mGet")
  const single = t.mock.method(redis, "get")
  const view = await buildStatusBoard({ ...event, msg: "#统计 用户 99 群 34" }, { redis, now })
  assert.ok(view.sections.length > 0)
  assert.ok(bulk.mock.callCount() > 0)
  assert.equal(single.mock.callCount(), 0)
})

test("主人总表对用户数、群聊数按周期去重，能续读 SQLite 字符串游标", async t => {
  const db = database(t)
  let starts = 0
  const redis = {
    get: db.get,
    scan(cursor, options) {
      if (cursor === 0) starts++
      return db.scan(cursor, { ...options, COUNT: 2 })
    },
  }
  const view = await buildStatusBoard({ ...event, msg: "#统计" }, { now, redis })
  assert.equal(starts, 4)
  assert.equal(view.sections.length, 6)
  assert.deepEqual(
    view.sections[1].rows.map(r => r.receive),
    ["2", "1", "1", "1", "1", "1"],
  )
  assert.equal(view.sections[2].rows[0].send, "1")
  assert.equal(view.sections[0].rows[0].receive, view.chart.received)
})

test("无消息时不绘制空坐标轴，纯文字仍保留统计范围", async () => {
  const view = await buildStatusBoard({ ...event, isMaster: false, group_id: null }, { redis: { get: () => null }, now })
  assert.equal(view.chart.empty, true)
  assert.match(render(view), /近 7 天暂无消息记录/)
  assert.match(statusText(view), /累计  收 0  发 0/)
})
