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
cfg.aigc = { enable: true, private_chat_enable: true, model_config: "test", adapter: "gemini", models: [{ name: "test", model: "test" }], front_tools: ["schedule_task"], worker: { enable: true, tools: [] } }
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
