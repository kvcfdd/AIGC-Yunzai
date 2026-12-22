import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import db from "../../lib/db.js"
import cfg from "../../lib/config/config.js"
import { readProfileNotes, updatePersistentMemory } from "../../lib/ai_core/memory/persistent-store.js"
import { openSubagent } from "../../lib/ai_core/core/background-subagents.js"

// 真实调度、注入和命令入口共用内存库，模型与消息出口由测试控制。
const database = new Database(":memory:")
db.open = () => database
cfg.db = { storage: ":memory:" }
cfg.aigc = { enable: true, private_chat_enable: true, model_config: "test", adapter: "gemini", models: [{ name: "test", model: "test" }], front_tools: ["schedule_task", "media"], worker: { enable: true, tools: [] } }
globalThis.segment = { file: (file, name) => ({ type: "file", file, name }) }
globalThis.plugin = class {}
globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, cyan: s => s, red: s => s }
const sent = []
globalThis.Bot = {
  bots: { 9: {} },
  prepareEvent(e) {
    e.sender = { nickname: "测试" }
    e.reply = async text => {
      sent.push(text)
      return true
    }
  },
}
const ai = await import("../../lib/ai_core/index.js")
const { AigcFallback } = await import("../../plugins/system/aigc.js")
Bot.aigc = ai
ai.worker.init({ database })
await ai.schedule.init({ database, inject: ai.injectMessage })
test.after(() => {
  ai.schedule.shutdown()
  database.close()
})

test("同一会话的定时任务在模型生成和准备期间连续合并，成功后每条任务都结算", { timeout: 5000 }, async t => {
  const owner = { self_id: "9", user_id: "1" }
  const started = Promise.withResolvers()
  const prompts = []
  t.mock.method(ai.provider, "chat", async (messages, { signal }) => {
    prompts.push(messages.filter(m => m.inject_source === "schedule").map(m => m.content))
    if (prompts.length === 1) {
      started.resolve()
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }
    return { content: "喝水、开会、取快递" }
  })
  const a = ai.schedule.create({ ...owner, prompt: "喝水", at: "2099-01-01 09:30" })
  const b = ai.schedule.create({ ...owner, prompt: "开会", at: "2099-01-01 09:30" })
  const c = ai.schedule.create({ ...owner, prompt: "取快递", cron: "30 9 * * *" })
  const first = ai.schedule._fire(a.id)
  await started.promise
  await Promise.all([first, ai.schedule._fire(b.id), ai.schedule._fire(c.id)])
  assert.deepEqual(
    prompts.at(-1).map(text => text.match(/\[定时任务\] ([^<]+)/)[1]),
    ["喝水", "开会", "取快递"],
  )
  assert.deepEqual(sent, ["喝水、开会、取快递"])
  assert.equal(ai.schedule.get(a.id), null)
  assert.equal(ai.schedule.get(b.id), null)
  assert.ok(ai.schedule.get(c.id).last_run_at)
  assert.ok(ai.schedule.get(c.id).next_run_at)
  ai.schedule.remove(c.id)
})

test("定时任务经后台结果和通用注入连续交接，只发送一次且一次性任务正常结算", { timeout: 5000 }, async t => {
  const owner = { self_id: "9", user_id: "5" }
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const prompts = []
  const before = sent.length
  t.mock.method(ai.provider, "chat", async (messages, { signal }) => {
    prompts.push(messages.filter(m => m.role === "user").map(m => m.inject_source))
    if (prompts.length > 2) return { content: "合并通知" }
    const started = prompts.length === 1 ? first : second
    started.resolve()
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const task = ai.schedule.create({ ...owner, prompt: "开会", at: "2099-01-01 09:30" })
  const fired = ai.schedule._fire(task.id)
  await first.promise
  const worker = ai.injectMessage({ ...owner, source: "agent", text: "文档整理完成", agent_task: { task_id: "w_1", status: "done" } })
  await second.promise
  const [, a, b] = await Promise.all([fired, worker, ai.injectMessage({ ...owner, text: "补充通知" })])
  assert.deepEqual(prompts.at(-1), ["schedule", "agent", "inject"])
  assert.deepEqual(sent.slice(before), ["合并通知"])
  assert.equal(ai.schedule.get(task.id), null)
  assert.ok(a.delivered && b.delivered)
})

test("定时任务在工具阶段追加其他注入后再次合并，所有调用方都拿到最终失败原因", { timeout: 5000 }, async t => {
  const toolStarted = Promise.withResolvers()
  const release = Promise.withResolvers()
  const generating = Promise.withResolvers()
  const inject = text => ai.injectMessage({ self_id: "9", user_id: "4", source: "schedule", text })
  const tool = t.mock.method(ai.tools.tools.get("schedule_task"), "execute", () => {
    toolStarted.resolve()
    return release.promise
  })
  let calls = 0
  t.mock.method(ai.provider, "chat", async (messages, { signal }) => {
    if (++calls === 1) return { tool_calls: [{ id: "list", function: { name: "schedule_task", arguments: '{"action":"list"}' } }] }
    if (calls === 2) {
      generating.resolve()
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }
    return { blocked: true }
  })
  const first = inject("查日程")
  await toolStarted.promise
  const second = ai.injectMessage({ self_id: "9", user_id: "4", text: "提醒喝水" })
  await new Promise(resolve => setImmediate(resolve))
  release.resolve("日程已查")
  await generating.promise
  const results = await Promise.all([first, second, inject("提醒开会")])
  assert.equal(tool.mock.callCount(), 1)
  for (const result of results) assert.deepEqual(result, { accepted: true, result: false, delivered: false, deliveryError: "blocked" })
})

const at = "2099-01-01 09:30"
const call = (name, args) => ({ tool_calls: [{ id: "action", function: { name, arguments: JSON.stringify(args) } }] })
const sendFile = () => call("media", { action: "send", source: ["skills/skill-authoring/SKILL.md"], type: "file" })

test("一次性任务通过工具发文件后静默，重复触发和并发调度均只发送一次", async t => {
  const before = sent.length
  const task = ai.schedule.create({ self_id: "9", user_id: "11", prompt: "发送文件", at })
  t.mock.method(ai.provider, "chat", async messages => (messages.at(-1).role === "user" ? sendFile() : { content: "[NO_REPLY]" }))
  await Promise.all([ai.schedule._fire(task.id), ai.schedule._fire(task.id)])
  assert.equal(ai.schedule.get(task.id), null)
  assert.deepEqual(
    sent.slice(before).map(m => m.name),
    ["SKILL.md"],
  )
})

test("写操作后模型失败，停机恢复和再次触发都不能重复创建任务", async t => {
  const owner = { self_id: "9", user_id: "12" }
  const task = ai.schedule.create({ ...owner, prompt: "创建下次提醒", at })
  const child = "下次提醒"
  t.mock.method(ai.provider, "chat", async messages => (messages.at(-1).role === "user" ? call("schedule_task", { action: "create", prompt: child, at }) : { failed: true }))
  await ai.schedule._fire(task.id)
  const saved = ai.schedule.get(task.id)
  assert.equal(saved.next_run_at, null)
  assert.equal(saved.failures, 1)
  ai.schedule.shutdown()
  await ai.schedule.init({ database, inject: ai.injectMessage })
  await ai.schedule._fire(task.id)
  assert.equal(ai.schedule.list(owner).filter(row => row.prompt === child).length, 1)
  for (const row of ai.schedule.list(owner)) ai.schedule.remove(row.id)
})

test("一次性任务已执行后分段发送失败，重启后只补发失败段", async t => {
  const owner = { self_id: "9", user_id: "13" }
  const task = ai.schedule.create({ ...owner, prompt: "生成提醒并通知", at })
  const replies = []
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", e => {
    prepare(e)
    e.reply = async msg => {
      replies.push(msg)
      return replies.length !== 2
    }
  })
  const timer = setTimeout
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timer(fn, ms >= 1000 && ms < 2000 ? 0 : ms, ...args))
  const original = cfg.aigc
  cfg.aigc = { ...original, auto_split_max_chars: 100 }
  t.after(() => {
    cfg.aigc = original
  })
  const provider = t.mock.method(ai.provider, "chat", async messages => (messages.at(-1).role === "user" ? call("schedule_task", { action: "create", prompt: "实际提醒", at }) : { content: "第一段\n第二段\n第三段" }))
  await ai.schedule._fire(task.id)
  assert.ok(ai.schedule.get(task.id).next_run_at > Date.now())
  ai.schedule.shutdown()
  await ai.schedule.init({ database, inject: ai.injectMessage })
  await ai.schedule._fire(task.id)
  assert.equal(provider.mock.callCount(), 2)
  assert.deepEqual(replies, ["第一段", "第二段", "第三段", "第二段"])
  assert.equal(ai.schedule.get(task.id), null)
  assert.equal(ai.schedule.list(owner).length, 1)
  for (const row of ai.schedule.list(owner)) ai.schedule.remove(row.id)
})

test("合并的定时通知失败后共用一份补发内容，并发补发不重跑模型", { timeout: 5000 }, async t => {
  const owner = { self_id: "9", user_id: "14" }
  const a = ai.schedule.create({ ...owner, prompt: "提醒甲", at })
  const b = ai.schedule.create({ ...owner, prompt: "提醒乙", at })
  const replies = []
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", e => {
    prepare(e)
    e.reply = async text => replies.push(text) > 1
  })
  const provider = t.mock.method(ai.provider, "chat", async () => ({ content: "合并提醒甲乙" }))
  const fire = () => Promise.all([ai.schedule._fire(a.id), ai.schedule._fire(b.id)])
  await fire()
  assert.ok(ai.schedule.get(a.id).reply_json)
  assert.equal(ai.schedule.get(a.id).reply_json, ai.schedule.get(b.id).reply_json)
  await fire()
  assert.deepEqual(replies, ["合并提醒甲乙", "合并提醒甲乙"])
  assert.equal(provider.mock.callCount(), 1)
  assert.deepEqual(ai.schedule.list(owner), [])
})

test("明确拒发可重试，工具已送达后模型失败则停止重放", async t => {
  const task = ai.schedule.create({ self_id: "9", user_id: "15", prompt: "发送文件", at })
  let attempts = 0
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", e => {
    prepare(e)
    e.reply = async () => ++attempts > 1
  })
  t.mock.method(ai.provider, "chat", async messages => (messages.at(-1).role === "user" ? sendFile() : { failed: true }))
  await ai.schedule._fire(task.id)
  assert.ok(ai.schedule.get(task.id).next_run_at > Date.now())
  await ai.schedule._fire(task.id)
  assert.equal(ai.schedule.get(task.id).next_run_at, null)
  await ai.schedule._fire(task.id)
  assert.equal(attempts, 2)
  ai.schedule.remove(task.id)
})

test("一次性任务发送失败后重试成功并静默，按投递成功结算", async t => {
  const task = ai.schedule.create({ self_id: "9", user_id: "20", prompt: "发送文件", at })
  let attempts = 0
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", e => {
    prepare(e)
    e.reply = async () => ++attempts > 1
  })
  const responses = [sendFile(), sendFile(), { content: "[NO_REPLY]" }]
  t.mock.method(ai.provider, "chat", async () => responses.shift())
  await ai.schedule._fire(task.id)
  assert.equal(attempts, 2)
  assert.equal(ai.schedule.get(task.id), null)
})

test("同批发送有一项成功或平台回执超时，都不能重跑一次性任务", async t => {
  const prepare = Bot.prepareEvent
  const results = [false, true, { error: [new Error("请求超时")] }]
  t.mock.method(Bot, "prepareEvent", e => {
    prepare(e)
    e.reply = async () => results.shift()
  })
  t.mock.method(ai.provider, "chat", async messages => {
    if (messages.at(-1).role !== "user") return { failed: true }
    const batch = sendFile()
    if (results.length === 3) batch.tool_calls.push({ ...batch.tool_calls[0], id: "second" })
    return batch
  })
  for (const user_id of ["18", "19"]) {
    const task = ai.schedule.create({ self_id: "9", user_id, prompt: "发送报表", at })
    await ai.schedule._fire(task.id)
    assert.equal(ai.schedule.get(task.id).next_run_at, null)
    ai.schedule.remove(task.id)
  }
  assert.deepEqual(results, [])
})

test("只读工具后模型失败可重试，周期任务直接发送后静默也正常结算", async t => {
  const owner = { self_id: "9", user_id: "16" }
  const task = ai.schedule.create({ ...owner, prompt: "查看提醒", at })
  const cron = ai.schedule.create({ ...owner, prompt: "每天发文件", cron: "30 9 * * *" })
  const responses = [call("schedule_task", { action: "list" }), { failed: true }, sendFile(), { content: "[NO_REPLY]" }]
  t.mock.method(ai.provider, "chat", async () => responses.shift())
  await ai.schedule._fire(task.id)
  assert.ok(ai.schedule.get(task.id).next_run_at > Date.now())
  assert.equal(ai.schedule.get(task.id).reply_json, null)
  await ai.schedule._fire(cron.id)
  assert.ok(ai.schedule.get(cron.id).last_run_at)
  assert.ok(ai.schedule.get(cron.id).next_run_at)
  assert.equal(ai.schedule.get(cron.id).reply_json, null)
  assert.equal(responses.length, 0)
  for (const row of ai.schedule.list(owner)) ai.schedule.remove(row.id)
})

test("同步子代理只读时允许重试，写入前已持久化防重状态", async t => {
  const owner = { self_id: "9", user_id: "17" }
  const original = cfg.aigc
  cfg.aigc = { ...original, subagents: [{ name: "helper", prompt: "管理提醒", tools: ["schedule_task"] }] }
  t.after(() => {
    cfg.aigc = original
  })
  const task = ai.schedule.create({ ...owner, prompt: "检查并创建提醒", at })
  const create = ai.schedule.create.bind(ai.schedule)
  let protectedBeforeCreate = false
  t.mock.method(ai.schedule, "create", params => {
    protectedBeforeCreate = ai.schedule.get(task.id).next_run_at === null
    return create(params)
  })
  let action = "list"
  t.mock.method(ai.provider, "chat", async (messages, { channel }) => {
    const user = messages.at(-1).role === "user"
    if (channel === "subagent") return user ? call("schedule_task", { action, prompt: "子任务", at }) : { content: "已处理" }
    return user ? call("subagent", { name: "helper", task: "管理提醒" }) : { failed: true }
  })
  await ai.schedule._fire(task.id)
  assert.ok(ai.schedule.get(task.id).next_run_at > Date.now())
  action = "create"
  await ai.schedule._fire(task.id)
  assert.equal(protectedBeforeCreate, true)
  assert.equal(ai.schedule.get(task.id).next_run_at, null)
  assert.equal(ai.schedule.list(owner).length, 2)
  for (const row of ai.schedule.list(owner)) ai.schedule.remove(row.id)
})

test("清除个人和全部记忆保留后台任务，结束对话按会话范围清理", { timeout: 5000 }, async t => {
  const event = { self_id: "9", user_id: "2", isPrivate: true, isMaster: true }
  const other = { ...event, user_id: "3" }
  const command = (name, msg) => AigcFallback.prototype[name].call({ e: { ...event, msg }, reply: async () => true })
  const started = Promise.withResolvers()
  t.mock.method(ai.provider, "chat", async (_, { signal }) => {
    started.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const task = await ai.worker.start({ event, prompt: "整理文档" })
  const signal = await started.promise
  const subagent = openSubagent({ name: "测试" }, "查资料", { event })
  ai.worker.store.create({ ...other, task_id: "other", status: "done", prompt: "旧任务" })
  await updatePersistentMemory({ scope: "user", event, content: "喜欢红茶" })
  await updatePersistentMemory({ scope: "user", event: other, content: "喜欢绿茶" })

  await command("clearMemory", "#清除记忆")
  assert.equal(readProfileNotes("user", event), "")
  assert.match(readProfileNotes("user", other), /绿茶/)
  assert.equal(ai.worker.store.get(task.task_id)?.status, "running")
  await command("clearMemory", "#清除全部记忆")
  assert.equal(readProfileNotes("user", other), "")
  assert.equal(ai.worker.store.get(task.task_id)?.status, "running")
  assert.equal(ai.worker.store.get("other")?.status, "done")
  assert.equal(signal.aborted, false)
  assert.equal(subagent.controller.signal.aborted, false)

  await command("clearConv", "#结束对话")
  assert.equal(signal.aborted, true)
  assert.equal(subagent.controller.signal.aborted, true)
  assert.equal(ai.worker.store.get(task.task_id), null)
  assert.equal(ai.worker.store.get("other")?.status, "done")
  await command("clearAllConv", "#结束全部对话")
  assert.equal(ai.worker.store.get("other"), null)
})
