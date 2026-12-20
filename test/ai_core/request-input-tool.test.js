import test from "node:test"
import assert from "node:assert/strict"
import tools from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/RequestInputTool.js"
import "../../lib/ai_core/tools/builtin/WorkerFinishTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

test("request_input: 提问并挂起任务", async () => {
  const state = { outcome: null }
  const tool = tools.tools.get("request_input")
  assert.ok(tool)
  const res = await tool.execute({ question: "改 dev 还是 prod？" }, { workerState: state })
  assert.match(res, /暂停/)
  assert.deepEqual(state.outcome, { status: "need_input", user_summary: "改 dev 还是 prod？", detail: "" })
})

test("request_input: 仅后台可用且问题不能为空", async () => {
  const tool = tools.tools.get("request_input")
  await assert.rejects(() => tool.execute({ question: "x" }, {}), /仅后台任务可用/)
  await assert.rejects(() => tool.execute({ question: " " }, { workerState: {} }), /question 不能为空/)
})

test("worker_finish: 只接受 done、incomplete 与 failed", async () => {
  const tool = tools.tools.get("worker_finish")
  const state = { outcome: null }
  await tool.execute({ status: "done", user_summary: "已完成" }, { workerState: state })
  assert.equal(state.outcome.status, "done")
  await assert.rejects(() => tool.execute({ status: "need_input", user_summary: "问" }, { workerState: { outcome: null } }), /done \/ incomplete \/ failed/)
})

test("worker 生命周期工具: 同一任务不能重复进入终态", async () => {
  const state = { outcome: null }
  const finish = tools.tools.get("worker_finish")
  const ask = tools.tools.get("request_input")
  await finish.execute({ status: "done", user_summary: "已完成" }, { workerState: state })
  await assert.rejects(() => finish.execute({ status: "failed", user_summary: "失败" }, { workerState: state }), /终态/)
  await assert.rejects(() => ask.execute({ question: "继续？" }, { workerState: state }), /终态/)
})
