import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { INJECT_SOURCE, createInjectedEvent } from "../../lib/ai_core/perception/injected-event.js"
import { buildUserMessageMeta } from "../../lib/ai_core/llm/message-builders.js"
import { SystemPromptBuilder } from "../../lib/ai_core/perception/system-prompt.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {}, cyan: s => s, red: s => s }
globalThis.Bot = { bots: { 9: {} }, prepareEvent: e => e }

const database = new Database(":memory:")
test.after(() => database.close())

function makeBuilder(event) {
  return new SystemPromptBuilder({
    event,
    skills: { list: async () => [] },
    tools: {},
    config: { aigc: {}, master: {} },
    database,
  })
}

test("worker inject: 合成事件携带后台任务元数据并包装正文", async () => {
  const event = await createInjectedEvent({ self_id: "9", user_id: "1", text: "后台结果", source: INJECT_SOURCE.AGENT, agent_task: { task_id: "t1", status: "done", extra: "x" } }, {})
  assert.equal(event._inject_source, INJECT_SOURCE.AGENT)
  assert.equal(event._inject_pre_sanitized, true)
  assert.deepEqual(event._agent_task, { task_id: "t1", status: "done" })
  assert.equal(event._agent_task.extra, undefined)
  assert.match(event.msg, /^<agent_task task_id="t1" status="done">/)
  assert.match(event.msg, /<payload>后台结果<\/payload>/)
})

test("worker inject: 任务元数据随 user 消息落盘", () => {
  const meta = buildUserMessageMeta({ _injected: true, _inject_source: INJECT_SOURCE.AGENT, _agent_task: { task_id: "t1", status: "need_input" } })
  assert.equal(meta.agent_task_id, "t1")
  assert.equal(meta.agent_task_status, "need_input")
})

test("worker inject: need_input 与 done 使用不同转述提示", async () => {
  const base = { self_id: "9", user_id: "1", text: "内容", source: INJECT_SOURCE.AGENT }
  const question = await createInjectedEvent({ ...base, agent_task: { task_id: "t1", status: "need_input" } }, {})
  assert.match(question.msg, /后台任务提问/)
  assert.match(question.msg, /不要替用户回答/)
  assert.match(question.msg, /worker_task resume/)

  const done = await createInjectedEvent({ ...base, agent_task: { task_id: "t1", status: "done" } }, {})
  assert.match(done.msg, /后台任务完成结果/)
  assert.match(done.msg, /不要改写/)

  const incomplete = await createInjectedEvent({ ...base, agent_task: { task_id: "t1", status: "incomplete" } }, {})
  assert.match(incomplete.msg, /未完整完成/)
  assert.match(incomplete.msg, /不要编造/)

  const runtime = await makeBuilder({ self_id: "9", user_id: "1", isGroup: false, isPrivate: true, sender: { nickname: "u" }, _injected: true, _inject_source: INJECT_SOURCE.AGENT, _agent_task: { task_id: "t1", status: "done" } }).buildRuntimeContext(false)
  assert.doesNotMatch(runtime, /后台任务完成结果/, "注入提示不再进入状态栏")
})
