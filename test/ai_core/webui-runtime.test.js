import assert from "node:assert/strict"
import { once } from "node:events"
import test from "node:test"
import compression from "compression"
import express from "express"
import { Chalk } from "chalk"
import { registerWebUI } from "../../lib/webui/index.js"
import { appendLog } from "../../lib/webui/logs.js"
import { power } from "../../lib/plugins/power.js"
import initRedis, { hostRedis } from "../../lib/config/redis.js"

globalThis.logger = Object.assign(new Chalk(), { info() {}, warn() {}, error() {}, logger: { mark() {}, error() {} } })
const { default: loader } = await import("../../lib/plugins/loader.js")
const { default: Runtime } = await import("../../lib/plugins/runtime.js")
const { Start, Restart } = await import("../../plugins/other/restart.js")
const { default: Login } = await import("../../plugins/system/webui-login.js")

async function setup(t, restart) {
  const app = Object.assign(express(), { skip_auth: [], quiet: [] })
  app.use(compression(), express.json(), express.urlencoded({ extended: false }))
  globalThis.Bot = { express: app, url: "http://localhost", stat: { online: 2 }, restart, getTimeDiff: () => "1 秒", makeLog() {} }
  const client = await initRedis(":memory:")
  const store = hostRedis()
  await client.set("webui:session:test", "1")
  t.after(() => {
    client.close()
    store.close()
    delete globalThis.redis
  })
  registerWebUI(Bot)
  const server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.close()
    server.closeAllConnections()
    power.start()
  })
  const url = `http://127.0.0.1:${server.address().port}/yunzai/api`
  const request = (path, options = {}) => fetch(url + path, { signal: AbortSignal.timeout(5000), ...options, headers: { cookie: "yunzai_webui_session=test", ...options.headers } })
  const action = action => request("/power", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) })
  return { request, action }
}

test("控制台的开关机和日志接口仅允许登录会话，拒绝表单和未支持的操作", async t => {
  const { request, action } = await setup(t)
  for (const path of ["/power", "/logs"]) assert.equal((await request(path, { headers: { cookie: "" } })).status, 401)
  assert.equal((await request("/power", { method: "POST", body: '{"action":"stop"}', headers: { cookie: "", "content-type": "application/json" } })).status, 401)
  assert.equal((await request("/power", { method: "POST", body: new URLSearchParams({ action: "stop" }) })).status, 400)
  assert.equal((await action("exit")).status, 400)
  assert.equal(power.state, "running")
})

test("插件切库及原始事务不影响控制台会话和一次性密钥", async t => {
  const { request } = await setup(t)
  await redis.set("webui:login:once", "1")
  await redis.select(1)
  await redis.sendCommand(["MULTI"])
  assert.equal((await request("/power")).status, 200)
  assert.equal((await request("/power", { headers: { cookie: "yunzai_webui_session=missing" } })).status, 401)
  const login = () => request("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "once" }) })
  assert.equal((await login()).status, 200)
  assert.equal((await login()).status, 401)
  assert.deepEqual(await redis.sendCommand(["EXEC"]), [])
  assert.equal(await redis.dbSize(), 0)
})

test("任务和智能体页面要求登录，写操作只接受 JSON，旧版本返回冲突", async t => {
  const { request } = await setup(t)
  Bot.aigc = { config: { aigc: { models: [{ name: "示例", model: "demo", api_keys: ["secret"] }], embeddings: { enable: false, model_config: "示例" } } }, schedule: { list: () => [], get: () => null } }
  for (const path of ["/tasks", "/schedules", "/sessions", "/models", "/skills", "/mcp", "/config/history"]) assert.equal((await request(path, { headers: { cookie: "" } })).status, 401)
  for (const path of ["/tasks/id", "/schedules/1", "/sessions", "/models", "/skills", "/mcp"]) assert.equal((await request(path, { method: "POST", body: new URLSearchParams({ action: "delete" }) })).status, 400)
  const res = await (await request("/models")).json()
  assert.equal(res.tasks[0].special, "")
  assert.doesNotMatch(JSON.stringify(res), /secret/)
  assert.deepEqual((await (await request("/schedules")).json()).tasks, [])
  const change = await request("/schedules/1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete" }) })
  assert.equal(change.status, 409)
  assert.equal((await change.json()).ok, false)
})

test("关机保留主人开机和控制台登录，聊天命令与 WebUI 共享状态", async t => {
  const { request, action } = await setup(t)
  const replies = []
  class Sample extends plugin {
    constructor() {
      super({ rule: [{ reg: /^#测试$/, fnc: "run" }] })
    }
    run() {
      this.reply("已响应")
    }
  }
  t.mock.method(Runtime, "init", () => {})
  for (const name of ["checkBlack", "checkLimit", "checkDisable"]) t.mock.method(loader, name, () => true)
  for (const name of ["count", "dealEvent", "reply"]) t.mock.method(loader, name, () => {})
  const previous = loader.priority
  loader.priority = [Start, Login, Sample].map(Plugin => ({ plugin: new Plugin(), class: Plugin }))
  t.after(() => (loader.priority = previous))
  const send = (msg, isMaster = true) => loader.deal({ post_type: "message", only_reply_at: true, msg, isMaster, isPrivate: true, user_id: "test", reply: text => replies.push(text) })
  assert.equal((await (await action("stop")).json()).power, "stopped")
  assert.equal((await action("stop")).status, 409)
  await send("#测试")
  await send("#开机", false)
  await send("#登录", false)
  assert.deepEqual(replies, [])
  await send("#登录")
  assert.equal(await redis.exists(`webui:login:${replies[0]}`), 1)
  await send("#开机")
  assert.equal((await (await request("/power")).json()).power, "running")
  await send("#测试")
  assert.equal(replies.at(-1), "已响应")
  await new Restart({ reply() {} }).stop()
  assert.equal((await (await request("/power")).json()).power, "stopped")
  assert.equal((await (await action("start")).json()).power, "running")
})

test("重启先响应，期间拒绝重复操作，关机状态能在启动时恢复", async t => {
  const done = Promise.withResolvers()
  let calls = 0
  const { action } = await setup(t, () => {
    calls++
    return done.promise
  })
  await action("stop")
  const stopped = power.stoppedAt
  const response = await action("restart")
  assert.equal(response.status, 202)
  assert.equal((await response.json()).power, "restarting")
  assert.equal((await action("restart")).status, 409)
  assert.equal((await action("start")).status, 409)
  assert.equal(calls, 1)
  done.resolve()
  await new Promise(resolve => setImmediate(resolve))
  power.start()
  await new Restart().restartMsg()
  assert.equal(power.stoppedAt, stopped)
  assert.equal(await redis.exists(power.restartKey), 0)
})

test("重启失败后释放操作锁并清除本次恢复标记", async t => {
  const { action } = await setup(t, async () => {
    throw new Error("模拟重启失败")
  })
  await action("stop")
  assert.equal((await action("restart")).status, 202)
  assert.equal((await action("start")).status, 200)
  assert.equal(await redis.exists(power.restartKey), 0)
})

test("实时日志去色后保留上游文本，限制缓存、增量补发，登出后关闭已有连接", async t => {
  const { request } = await setup(t)
  const write = (text, levelStr = "INFO") => appendLog({ startTime: new Date(), level: { levelStr }, data: [text] })
  for (let i = 0; i < 500; i++) write(String(i))
  const detail = "Authorization: Bearer test-only\napi_key=demo***1234 token: 42 请求结束"
  write(`\x1b[31m错误\x1b[0m\n${detail}`, "ERROR")
  const stream = async headers => {
    const res = await request("/logs", { headers })
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    assert.equal(res.headers.get("content-encoding"), null)
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ""
    return {
      async next() {
        while (!pending.includes("data: ") || !pending.endsWith("\n\n")) {
          const { value, done } = await reader.read()
          assert.ok(!done)
          pending += value
        }
        const block = pending
        pending = ""
        return { id: block.match(/id: (.+)/)?.[1], data: JSON.parse(block.match(/data: (.+)/)[1]), expired: block.includes("event: expired") }
      },
      close: () => reader.cancel(),
    }
  }
  const first = await stream()
  const history = await first.next()
  assert.equal(history.data.length, 500)
  assert.equal(history.data[0].message, "1")
  assert.equal(history.data.at(-1).level, "ERROR")
  assert.equal(history.data.at(-1).message, `错误\n${detail}`)
  await first.close()
  write("断线期间")
  const second = await stream({ "Last-Event-ID": history.id })
  assert.deepEqual(
    (await second.next()).data.map(item => item.message),
    ["断线期间"],
  )
  const login = new Login()
  login.e = { user_id: "test", isMaster: true, isPrivate: true, reply: key => write(`发送好友消息：${key}`) }
  await login.login()
  const key = await redis.get("webui:login:current:test")
  assert.ok(key)
  assert.equal((await second.next()).data[0].message, `发送好友消息：${key}`)
  await request("/logout", { method: "POST" })
  write("注销后的消息")
  assert.ok((await second.next()).expired)
  await second.close()
})
