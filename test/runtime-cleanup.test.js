import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerHooks } from "node:module"
import { createClient } from "../lib/redis/index.js"
import initRedis, { hostRedis } from "../lib/config/redis.js"

globalThis.logger = { blue: s => s, red: s => s, cyan: s => s, mark() {}, error() {}, logger: { mark() {} } }
globalThis.Bot = { adapter: [], makeLog() {}, em() {}, sleep: async () => {}, sendMasterMsg() {}, fsStat: fs.existsSync, String }

// 只加载宿主方法，跳过日志、信号和真实配置的初始化。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "#miao") return { url: "data:text/javascript,export const Common = {}", shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith("/lib/config/init.js") || url.endsWith("/lib/plugins/runtime.js")) return { format: "module", source: "export default () => {}", shortCircuit: true }
    if (url.endsWith("/lib/config/config.js")) return { format: "module", source: "export default { bot: { log_object: {} }, server: {}, other: { autoFriend: 1, autoGroup: 1 } }", shortCircuit: true }
    return next(url, context)
  },
})
const { default: Yunzai } = await import("../lib/bot.js")
const { default: loader } = await import("../lib/plugins/loader.js")
const { default: cfg } = await import("../lib/config/config.js")
const { default: Connect } = await import("../lib/events/connect.js")
const { disPri } = await import("../plugins/system/disablePrivate.js")
const { Restart } = await import("../plugins/other/restart.js")
const { power } = await import("../lib/plugins/power.js")
const { friend, friendDeal } = await import("../plugins/system/friend.js")
const { invite, inviteDeal } = await import("../plugins/system/invite.js")
await import("../plugins/adapter/OneBotv11.js")
hooks.deregister()

test("并发上线、私聊提示与重启通知各发送一次，冷却到期可再次触发", async t => {
  const client = createClient(":memory:")
  const previous = globalThis.Bot
  let online = 0,
    tips = 0,
    restarted = 0
  globalThis.redis = client
  globalThis.Bot = {
    uin: [],
    getTimeDiff: () => "1 秒",
    sendMasterMsg() {
      restarted++
    },
  }
  cfg.bot.online_msg_exp = 1
  cfg.master = { 1: ["owner"] }
  cfg.package = { version: "test" }
  t.after(() => {
    delete cfg.master
    delete cfg.package
    delete cfg.bot.online_msg_exp
    delete globalThis.redis
    globalThis.Bot = previous
    client.close()
  })
  const connect = new Connect()
  const event = {
    self_id: 1,
    user_id: 2,
    reply() {
      tips++
    },
    bot: {
      pickFriend: () => ({
        sendMsg() {
          online++
        },
      }),
    },
  }
  const privatePlugin = new disPri()
  privatePlugin.e = event
  const restart = new Restart()
  await power.saveRestart({ time: Date.now() })
  const fire = () => Promise.all([connect.execute(event), privatePlugin.sendTips(), restart.restartMsg()])
  await Promise.all([fire(), fire(), fire()])
  assert.deepEqual([online, tips, restarted], [1, 1, 1])
  assert.ok(client.ttl("Yz:loginMsg:1") > 0 && client.ttl("Yz:disablePrivate:2") > 0)
  client.expire("Yz:loginMsg:1", 0)
  client.expire("Yz:disablePrivate:2", 0)
  await fire()
  assert.deepEqual([online, tips, restarted], [2, 2, 1])
})

test("宿主消息统计固定写入默认库，出错时保留整批回滚", async t => {
  const client = await initRedis(":memory:")
  const store = hostRedis()
  t.after(() => {
    delete globalThis.redis
    client.close()
    store.close()
  })
  const key = "Yz:count:receive:msg:group:3:total"
  await client.set(key, "非整数")
  await client.select(1)
  await assert.rejects(loader.saveCount({ self_id: 1, user_id: 2, group_id: 3 }, "receive:msg"))
  assert.equal(await client.dbSize(), 0)
  await client.select(0)
  assert.deepEqual(await client.keys("Yz:count:*"), [key])
  assert.equal(await client.get(key), "非整数")
})

test("一条群消息的统计共用一次提交，并保留每个消息段的次数", async t => {
  const client = createClient(":memory:")
  globalThis.redis = client
  cfg.bot.msg_type_count = true
  t.after(() => {
    delete cfg.bot.msg_type_count
    delete globalThis.redis
    client.close()
  })
  const multi = t.mock.method(client, "multi")
  const writes = t.mock.method(client, "incrBy")
  await loader.count({ self_id: 1, user_id: 2, group_id: 3 }, "receive", [{ type: "image" }, { type: "image" }])
  assert.equal(multi.mock.callCount(), 1)
  assert.equal(writes.mock.callCount(), 32)
  assert.equal(client.get("Yz:count:receive:image:group:3:total"), "2")
  assert.equal(client.get("Yz:count:receive:msg:user:2:total"), "1")
  assert.equal(client.keys("Yz:count:*").length, 32)
})

for (const isFriend of [true, false]) {
  test(`OneBot ${isFriend ? "好友申请" : "群邀请"}只有确认成功才通知并移除，失败可重试`, async t => {
    const messages = []
    const sendMsg = msg => messages.push(msg)
    t.mock.method(Bot, "sendMasterMsg", msg => sendMsg(msg.join("")))
    const adapter = Bot.adapter[0]
    adapter.timeout = 500
    const bot = { request_list: [], pickFriend: () => ({ sendMsg }) }
    const e = { bot, self_id: 1, user_id: 2, group_id: 3, nickname: "用户", group_name: "测试群", request_type: isFriend ? "friend" : "group", sub_type: isFriend ? "add" : "invite", flag: "f" }
    bot.setFriendAddRequest = adapter.setFriendAddRequest.bind(adapter, e)
    bot.setGroupAddRequest = adapter.setGroupAddRequest.bind(adapter, e)
    let result
    const ws = { sendMsg: ({ echo }) => queueMicrotask(() => adapter.message(JSON.stringify({ echo, ...result }))) }
    bot.sendApi = (...args) => (result instanceof Error ? Promise.reject(result) : adapter.sendApi(e, ws, ...args))
    adapter.makeRequest(e)
    const auto = Object.assign(isFriend ? new friend() : new invite(), { e })
    for (result of [new Error("请求超时"), { status: "failed", retcode: 100 }, { status: "ok", retcode: 100 }, { status: "failed", retcode: 0 }]) {
      messages.length = 0
      await auto.accept()
      assert.deepEqual(bot.request_list, [e])
      assert.equal(messages.length, 1)
      assert.match(messages[0], /自动同意失败/)
      assert.doesNotMatch(messages[0], /已自动同意|已同意加群/)
    }
    const manual = isFriend ? new friendDeal() : new inviteDeal()
    manual.e = { bot, msg: isFriend ? "#拒绝好友申请2" : "#拒绝群邀请3", reply: sendMsg }
    const reject = () => (isFriend ? manual.rejectFriend() : manual.rejectInvite())
    await reject()
    assert.match(messages.at(-1), /失败/)
    assert.deepEqual(bot.request_list, [e])
    result = { status: "ok", retcode: 0 }
    await reject()
    assert.match(messages.at(-1), /已拒绝/)
    assert.equal(bot.request_list.length, 0)
    adapter.makeRequest(e)
    messages.length = 0
    await auto.accept()
    assert.match(messages[0], /已自动同意/)
    assert.equal(messages.length, isFriend ? 1 : 2)
    assert.equal(bot.request_list.length, 0)
  })
}

test("文件被覆盖或耗尽下载次数时立即撤销定时器，旧回调不影响新文件", async t => {
  const bot = Object.assign(Object.create(Yunzai.prototype), { url: "http://localhost/", fs: Object.create(null), fsExpired: new Set() })
  const timers = new Set()
  t.mock.method(globalThis, "setTimeout", fn => {
    timers.add(fn)
    return fn
  })
  t.mock.method(globalThis, "clearTimeout", fn => timers.delete(fn))
  const put = (text, time = 60000) => bot.fileToUrl({ name: "file", buffer: Buffer.from(text) }, { time, times: 1 })
  await put("old")
  const [expireOld] = timers
  await put("new")
  assert.equal(timers.size, 1)
  assert.equal(timers.has(expireOld), false)
  expireOld()
  let received
  bot.fileSend({ path: "/file", res: { send: data => (received = data.toString()) } })
  assert.equal(received, "new")
  assert.equal(timers.size, 0)
  assert.equal(bot.fs.file, undefined)
  assert.ok(bot.fsExpired.has("file"))
  await put("permanent", 0)
  assert.equal(timers.size, 0)
  assert.equal(bot.fsExpired.has("file"), false)
})

test("覆盖上下文会结束旧等待，同一事件上的定时器互不影响", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const create = id => Object.assign(new plugin({ name: "测试" }), { e: { self_id: 1, user_id: id, group_id: 10 } })
  const before = create(2)
  const old = before.awaitContext(false, 1)
  const current = create(2)
  const active = current.awaitContext(false, 5)
  assert.equal(await old, false)
  current.setContext("another", false, 2)
  t.mock.timers.tick(2100)
  assert.deepEqual(current.getContext(), { resolveContext: current.e })
  const next = create(2)
  next.resolveContext(current.e)
  assert.equal(await active, next.e)
  assert.equal(current.getContext(), undefined)
  const group = current.awaitContext(true, 5)
  const member = create(3)
  member.resolveContext(current.e)
  assert.equal(await group, member.e)
  assert.equal(current.getContext(false, true), undefined)
  const cancelled = current.awaitContext(false, 0)
  current.finish("resolveContext")
  assert.equal(await cancelled, false)
  const expired = current.awaitContext(false, 1)
  t.mock.timers.tick(1000)
  assert.equal(await expired, false)
  assert.equal(current.getContext(), undefined)
})

test("插件首次加载、重复保存、回退和重新添加按内容复用模块", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-reload-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const instance = new loader.constructor()
  instance.dir = dir
  instance.watch = () => {}
  const key = "demo/entry.js"
  const filename = path.join(dir, key)
  fs.mkdirSync(path.dirname(filename))
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}')
  const write = version => fs.writeFileSync(filename, `export class Demo extends plugin { constructor() { super({name:"demo"}); this.version = ${version} } }`)
  write(1)
  const [file] = await instance.getPlugins()
  await instance.importPlugin(file)
  const first = instance.priority[0].class
  await instance.changePlugin(key)
  assert.equal(instance.priority[0].class, first)
  write(2)
  await instance.changePlugin(key)
  assert.equal(instance.priority[0].plugin.version, 2)
  write(1)
  await instance.changePlugin(key)
  assert.equal(instance.priority[0].class, first)
  instance.priority = []
  await instance.importPlugin(file)
  assert.equal(instance.priority[0].class, first)
})
