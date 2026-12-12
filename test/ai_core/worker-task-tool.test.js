import test from "node:test"
import assert from "node:assert/strict"
import tools from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/WorkerTaskTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

function makeWorker() {
  return {
    start: async ({ prompt }) => ({ task_id: "t1", status: "running", prompt }),
    resume: async ({ taskId }) => ({ task_id: taskId, status: "running" }),
    status: async ({ taskId }) => ({ task_id: taskId, status: "done", result_detail: "d".repeat(13000), progress: { max_turns: 50, elapsed_ms: 1000, context_tokens: 100 } }),
    cancel: async ({ taskId }) => ({ task_id: taskId, status: "cancelled" }),
  }
}

function context(overrides = {}) {
  return { event: { self_id: "9", user_id: "1", isGroup: false, isMaster: true }, worker: makeWorker(), isAmbient: false, ...overrides }
}

test("worker_task: 四种动作", async () => {
  const tool = tools.tools.get("worker_task")
  assert.ok(tool)
  assert.equal(typeof tool.enabled(), "boolean")

  const start = JSON.parse(await tool.execute({ action: "start", prompt: "查日志" }, context()))
  assert.equal(start.task_id, "t1")
  assert.equal(start.status, "running")
  assert.equal(start.prompt, "查日志")

  const resume = JSON.parse(await tool.execute({ action: "resume", task_id: "t1", prompt: "继续" }, context()))
  assert.equal(resume.status, "running")

  const status = JSON.parse(await tool.execute({ action: "status", task_id: "t1" }, context()))
  assert.equal(status.task_id, "t1")
  assert.equal(status.result_detail.length, 12003, "detail 按存储上限截断并标记省略")
  assert.equal(status.result_detail.endsWith("..."), true)
  assert.equal(status.progress.max_turns, 50)

  const cancel = JSON.parse(await tool.execute({ action: "cancel", task_id: "t1" }, context()))
  assert.equal(cancel.status, "cancelled")
})

test("worker_task: 旁听与后台结果注入轮拦截返回，定时注入可以派发", async () => {
  const tool = tools.tools.get("worker_task")
  assert.match(await tool.execute({ action: "start", prompt: "x" }, context({ isAmbient: true })), /旁听模式/)
  assert.match(await tool.execute({ action: "start", prompt: "x" }, context({ event: { ...context().event, _injected: true, _inject_source: "agent" } })), /后台结果注入轮/)
  const schedule = JSON.parse(await tool.execute({ action: "start", prompt: "x" }, context({ event: { ...context().event, _injected: true, _inject_source: "schedule" } })))
  assert.equal(schedule.ok, true)
})

test("worker_task: 默认仅 bot_owner，allow_others 开启后其他用户可用", async () => {
  const tool = tools.tools.get("worker_task")
  const nonMaster = context({ event: { self_id: "9", user_id: "1", isGroup: false, isMaster: false } })
  assert.match(await tool.execute({ action: "start", prompt: "x" }, nonMaster), /权限不足/)

  const allowed = { ...nonMaster, config: { aigc: { worker: { enable: true, allow_others: true } } } }
  const res = JSON.parse(await tool.execute({ action: "start", prompt: "x" }, allowed))
  assert.equal(res.ok, true)

  const loose = { ...nonMaster, config: { aigc: { worker: { enable: true, allow_others: "true" } } } }
  assert.match(await tool.execute({ action: "start", prompt: "x" }, loose), /权限不足/, "开关只接受严格布尔")
})

test("worker_task: 参数校验", async () => {
  const tool = tools.tools.get("worker_task")
  await assert.rejects(() => tool.execute({ action: "wat" }, context()), /不支持的操作/)
  await assert.rejects(() => tool.execute({ action: "resume", prompt: "x" }, context()), /task_id/)
  await assert.rejects(() => tool.execute({ action: "start" }, context()), /prompt 不能为空/)
  await assert.rejects(() => tool.execute({ action: "resume", task_id: "t1" }, context()), /prompt 不能为空/)
  await assert.rejects(() => tool.execute({ action: "start", prompt: "x" }, context({ worker: null })), /未开启/)
})
