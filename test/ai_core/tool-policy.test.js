import test from "node:test"
import assert from "node:assert/strict"
import tools, { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"
import { canUseWorker, createToolPolicy, frontToolPolicy, isWorkerEnabled, subagentAgents, subagentToolPolicy, workerToolPolicy } from "../../lib/ai_core/tools/tool-policy.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

test("tool policy: 前台按配置项挂载工具", () => {
  const config = { aigc: { front_tools: ["memory_search", "read"], worker: { enable: true } } }
  const policy = frontToolPolicy({ config })
  assert.equal(policy.allows("memory_search"), true)
  assert.equal(policy.allows("read"), true)
  assert.equal(policy.allows("worker_task"), true, "后台任务开启时自动挂载")
  assert.equal(policy.allows("write"), false, "未勾选工具不可用")

  // 旁听与注入轮沿用同一工具结构，派发限制由 worker_task 在 execute 层处理
  for (const flags of [{ isAmbient: true }, { isInjected: true, injectSource: "agent" }, { isInjected: true, injectSource: "schedule" }]) {
    const trigger = frontToolPolicy({ config, ...flags })
    for (const name of ["memory_search", "read", "worker_task"]) assert.equal(trigger.allows(name), true, `工具结构不随触发方式变化: ${JSON.stringify(flags)}`)
  }
})

test("tool policy: 前台默认工具与自动挂载", () => {
  const policy = frontToolPolicy({ config: { aigc: {} } })
  for (const name of ["media", "schedule_task"]) assert.equal(policy.allows(name), true)
  for (const name of ["memory_search", "memory_read", "memory_update"]) assert.equal(policy.allows(name), false, "记忆工具默认交给 memory 子代理")
  for (const name of ["read", "write", "pwsh", "web_search", "skill", "subagent", "worker_task"]) assert.equal(policy.allows(name), false)

  const withSkill = frontToolPolicy({ config: { aigc: { front_skills: ["demo"] } } })
  assert.equal(withSkill.allows("skill"), true, "配置技能时自动挂载")
  assert.equal(frontToolPolicy({ config: { aigc: { front_tools: ["skill"], front_skills: [] } } }).allows("skill"), false, "配置项中的 skill 被忽略")

  const withSubagent = frontToolPolicy({ config: { aigc: { subagents: [{ name: "scout", prompt: "检索资料" }] } } })
  assert.equal(withSubagent.allows("subagent"), true, "存在有效子代理时自动挂载")
  assert.equal(frontToolPolicy({ config: { aigc: { subagents: [{ name: "scout" }] } } }).allows("subagent"), false, "缺少提示词的子代理不生效")
  assert.equal(frontToolPolicy({ config: { aigc: { front_tools: ["subagent"] } } }).allows("subagent"), false, "配置项中的 subagent 被忽略")

  const withWorker = frontToolPolicy({ config: { aigc: { worker: { enable: true } } } })
  assert.equal(withWorker.allows("worker_task"), true, "后台任务开启时自动挂载")
  assert.equal(frontToolPolicy({ config: { aigc: { front_tools: ["worker_task"] } } }).allows("worker_task"), false, "配置项中的 worker_task 被忽略")
})

test("tool policy: 开关只接受严格布尔", () => {
  assert.equal(isWorkerEnabled({ aigc: { worker: { enable: true } } }), true)
  assert.equal(isWorkerEnabled({ aigc: { worker: { enable: 1 } } }), false)
  assert.equal(isWorkerEnabled({ aigc: { worker: { enable: "true" } } }), false)
})

test("tool policy: 后台任务默认仅 bot_owner，allow_others 放开", () => {
  const config = { aigc: { worker: { enable: true } } }
  assert.equal(canUseWorker(config, { isMaster: true }), true)
  assert.equal(canUseWorker(config, { isMaster: false }), false)
  assert.equal(canUseWorker(config, {}), false)

  const allowed = { aigc: { worker: { enable: true, allow_others: true } } }
  assert.equal(canUseWorker(allowed, { isMaster: false }), true)

  const disabled = { aigc: { worker: { allow_others: true } } }
  assert.equal(canUseWorker(disabled, { isMaster: false }), false, "未开启后台任务时不可用")

  const loose = { aigc: { worker: { enable: true, allow_others: "true" } } }
  assert.equal(canUseWorker(loose, { isMaster: false }), false, "allow_others 只接受严格布尔")
})

test("tool policy: 后台按配置项挂载工具", () => {
  const config = { aigc: { worker: { tools: ["read", "web_search"] } } }
  const policy = workerToolPolicy(config)
  assert.equal(policy.allows("read"), true)
  assert.equal(policy.allows("web_search"), true)
  assert.equal(policy.allows("write"), false)
  assert.equal(policy.allows("worker_finish"), true, "生命周期工具始终可用")
  assert.equal(policy.allows("request_input"), true)
  assert.equal(policy.allows("worker_task"), false)
  assert.equal(policy.allows("subagent"), false)

  const fallback = workerToolPolicy({ aigc: {} })
  assert.equal(fallback.allows("read"), true)
  assert.equal(fallback.allows("worker_finish"), true)
})

test("tool policy: 后台技能自动挂载 skill", () => {
  const worker = { aigc: { worker: { tools: ["skill"], skills: [] } } }
  assert.equal(workerToolPolicy(worker).allows("skill"), false, "配置项中的 skill 被忽略")
  const workerReady = { aigc: { worker: { tools: [], skills: ["demo"] } } }
  assert.equal(workerToolPolicy(workerReady).allows("skill"), true)
})

test("tool policy: 前后台仅在有对应分配的子代理时自动挂载", () => {
  for (const [scope, front, worker] of [
    [undefined, true, false],
    ["front", true, false],
    ["worker", false, true],
    ["all", true, true],
    ["typo", false, false],
  ]) {
    const config = { aigc: { subagents: [{ name: "scout", prompt: "检索", scope }] } }
    assert.equal(frontToolPolicy({ config }).allows("subagent"), front, String(scope))
    assert.equal(workerToolPolicy(config).allows("subagent"), worker, String(scope))
  }
})

test("tool policy: 手写后台工具名单不能强制挂载协调工具", () => {
  const policy = workerToolPolicy({ aigc: { worker: { tools: ["worker_task", "subagent", "read"], skills: [] } } })
  assert.equal(policy.allows("worker_task"), false)
  assert.equal(policy.allows("subagent"), false)
  assert.equal(policy.allows("read"), true)
})

test("tool policy: 子代理按配置挂载技能且不能使用调度工具", () => {
  const policy = subagentToolPolicy({ tools: ["web_search", "skill", "subagent", "worker_task", "read"] })
  assert.equal(policy.allows("web_search"), true)
  assert.equal(policy.allows("read"), true)
  assert.equal(policy.allows("skill"), false, "未配置技能时不挂载")
  assert.equal(policy.allows("subagent"), false)
  assert.equal(policy.allows("worker_task"), false)
  assert.equal(policy.allows("write"), false)

  const skilled = subagentToolPolicy({ tools: ["skill", "read"], skills: ["demo"] })
  assert.equal(skilled.allows("skill"), true)
  assert.equal(skilled.allows("read"), true)
})

test("tool policy: 子代理配置解析轮次、超时与技能", () => {
  const [parsed] = subagentAgents({
    subagents: [{ name: "scout", prompt: "检索", max_turns: 999, timeout_ms: 100, skills: ["demo", "demo", " "] }],
  })
  assert.equal(parsed.max_turns, 150)
  assert.equal(parsed.timeout_ms, 1000)
  assert.deepEqual(parsed.skills, ["demo"])

  const [defaults] = subagentAgents({ subagents: [{ name: "scout", prompt: "检索", max_turns: "无效", timeout_ms: 0 }] })
  assert.equal(defaults.max_turns, 15)
  assert.equal(defaults.timeout_ms, 180000)
  assert.deepEqual(defaults.skills, [])
  assert.equal(defaults.background, false)

  const [asyncAgent] = subagentAgents({ subagents: [{ name: "bg", prompt: "检索", background: true }] })
  assert.equal(asyncAgent.background, true)
  const [loose] = subagentAgents({ subagents: [{ name: "loose", prompt: "检索", background: "true", max_turns: 2 }] })
  assert.equal(loose.background, false, "background 只接受严格布尔")
  assert.equal(loose.max_turns, 10, "轮次下限为 10")
})

test("tool policy: ToolRegistry.execute 拒绝策略外工具", async () => {
  const registry = new ToolRegistry()
  registry.register({ name: "danger", description: "", execute: async () => "should not run" })
  const res = await registry.execute("danger", {}, { toolPolicy: createToolPolicy({ deny: ["danger"] }) })
  assert.match(res.error, /当前不可用/)
})

test("tool policy: execute 不能绕过执行层策略", async t => {
  const name = "test_policy_tool"
  tools.register({ name, description: "", parameters: { type: "object", properties: {} }, execute: async () => "should not run" })
  t.after(() => tools.unregister(name))

  const res = await tools.execute(name, {}, { event: { isMaster: true }, toolPolicy: createToolPolicy({ deny: [name] }) })
  assert.match(res.error, /当前不可用/)
  assert.doesNotMatch(String(res.result), /should not run/)
})
