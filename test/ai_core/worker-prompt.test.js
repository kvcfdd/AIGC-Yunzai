import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { SystemPromptBuilder } from "../../lib/ai_core/perception/system-prompt.js"
import { frontToolPolicy, workerToolPolicy } from "../../lib/ai_core/tools/tool-policy.js"
import { buildWorkerPrompt, buildWorkerRuntimeContext, buildWorkerRuntimeUpdate } from "../../lib/ai_core/worker/prompt.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { bots: { 9: { nickname: "bot" } } }

const database = new Database(":memory:")
test.after(() => database.close())

const event = { self_id: "9", user_id: "1", isGroup: false, isPrivate: true, isMaster: true, sender: { nickname: "u" } }

function makeConfig() {
  return { aigc: { worker: { enable: true, tools: ["read"] }, memory: { enable: false } }, master: {} }
}

function makeBuilder({ worker = null, event: customEvent = event, toolPolicy = null, config = makeConfig(), skills = { list: async () => [] } } = {}) {
  const tools = {
    tools: new Map([
      ["subagent", {}],
      ["worker_task", {}],
      ["skill", {}],
      ["read", { capabilities: ["workspace"] }],
    ]),
  }
  return new SystemPromptBuilder({ database, event: customEvent, skills, tools, config, toolPolicy: toolPolicy || frontToolPolicy({ config }), worker })
}

test("worker prompt: 前台没有文件工具时不注入工作区提示", async () => {
  const runtime = await makeBuilder().buildRuntimeContext(false)
  assert.doesNotMatch(runtime, /<workspace_context>/)
})

test("worker prompt: 实时状态包含当前会话后台任务并转义目标", async () => {
  const worker = { listForSession: () => [{ task_id: "t1", status: "running", prompt: "<script>alert(1)</script>", progress: "进度 1/2，当前：检查配置", result_summary: "已找到线索", updated_at: Date.now() }] }
  const runtime = await makeBuilder({ worker }).buildRuntimeContext(false)
  assert.match(runtime, /<worker_tasks untrusted="true">/)
  assert.match(runtime, /<task id="t1" status="执行中"/)
  assert.match(runtime, /任务：&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(runtime, /进度：1\/2，当前：检查配置/)
  assert.match(runtime, /结果：已找到线索/)
  assert.doesNotMatch(runtime, /<script>/)
})

test("worker prompt: 前台提示词不注入子代理和后台协作提示，不列工具目录", async () => {
  const config = makeConfig()
  config.aigc.subagents = [{ name: "scout", prompt: "检索资料" }]
  const prompt = await makeBuilder({ config }).buildSystemPrompt()
  assert.doesNotMatch(prompt, /<worker_policy>|subagent|worker_task/)
  assert.doesNotMatch(prompt, /<available_tools>/)
  assert.doesNotMatch(prompt, /tool_view|tool_exec/)
})

test("worker prompt: 工作区提示跟随前台文件工具配置", async () => {
  const withRead = makeConfig()
  withRead.aigc.front_tools = ["read", "worker_task"]
  const master = await makeBuilder({ config: withRead }).buildRuntimeContext(false)
  assert.match(master, /<workspace_context>/)

  const guest = await makeBuilder({ config: withRead, event: { ...event, isMaster: false } }).buildRuntimeContext(false)
  assert.doesNotMatch(guest, /<workspace_context>/)
})

test("worker prompt: 系统提示词只含稳定的执行规则", async () => {
  const prompt = await buildWorkerPrompt({ skills: { list: async () => [] } })
  assert.match(prompt, /<worker_role>/)
  assert.match(prompt, /<environment_context>[\s\S]*OS: /)
  assert.match(prompt, /<environment_context>[\s\S]*Root: /)
  assert.match(prompt, /<environment_context>[\s\S]*Shell: /)
  assert.match(prompt, /<environment_context>[\s\S]*Node: /)
  assert.doesNotMatch(prompt, /时区/)
  assert.doesNotMatch(prompt, /Proxy:/)
  assert.match(prompt, /<execution_rules>/)
  assert.match(prompt, /<output_contract>/)
  assert.match(prompt, /<system_policies>/)
  assert.match(prompt, /request_input/)
  assert.doesNotMatch(prompt, /<persona>/)
  assert.doesNotMatch(prompt, /\[NO_REPLY\]/)
  assert.doesNotMatch(prompt, /<available_tools>/)
  assert.doesNotMatch(prompt, /t1|排查配置报错/, "任务信息不进入系统提示词")
  assert.doesNotMatch(prompt, /文件放置/, "没有写入工具时不提示临时目录")
  assert.match(prompt, /`<context_summary>`、`<tool_call_summary>`/)
  assert.match(prompt, /`<status_bar>` 是系统附加的工具轮次与上限提示/)
  assert.match(prompt, /“任务目标：”“用户补充：”前缀的用户消息/)
  assert.match(prompt, /status 填 done[\s\S]*status 填 failed/)

  const writable = await buildWorkerPrompt({ skills: { list: async () => [] }, mounted: { names: new Set(), capabilities: new Set(["workspace_write"]) } })
  assert.match(writable, /文件放置[\s\S]*temp\//)
})

test("worker prompt: 挂载 read 与 media_load 时给出文档读取提示", async () => {
  const prompt = await buildWorkerPrompt({ skills: { list: async () => [] }, mounted: { names: new Set(["read", "media_load"]), capabilities: new Set(["workspace"]) } })
  assert.match(prompt, /用 read 的 file_path 传入已授权的 file_ 附件 ID 或文件路径阅读文档/)
  assert.match(prompt, /用 media_load 按 ID 加载图片、视频或音频/)
  const noRead = await buildWorkerPrompt({ skills: { list: async () => [] }, mounted: { names: new Set(["media_load"]), capabilities: new Set() } })
  assert.doesNotMatch(noRead, /用 read 的 file_path/)
})

test("worker prompt: 配置本地代理时注入 Proxy 行", async () => {
  const prompt = await buildWorkerPrompt({ skills: { list: async () => [] }, config: { aigc: { proxy: "http://127.0.0.1:7890" } } })
  assert.match(prompt, /  Proxy: http:\/\/127\.0\.0\.1:7890/)
})

test("worker runtime: 按实际挂载注入工作区与任务信息", () => {
  const mounted = { names: new Set(["read"]), capabilities: new Set(["workspace"]), hasSession: false }
  const runtime = buildWorkerRuntimeContext({ task_id: "t1", prompt: "排查配置报错\n背景：刚更新过 config" }, mounted)
  assert.match(runtime, /<task_context task_id="t1">/)
  assert.match(runtime, /<task>排查配置报错\n背景：刚更新过 config<\/task>/)
  assert.match(runtime, /<workspace_context>/)
  assert.doesNotMatch(runtime, /temp\/ 目录/, "只有读工具时不提示写入位置")
  assert.doesNotMatch(runtime, /<permission_policy/)

  const noWorkspace = buildWorkerRuntimeContext({ task_id: "t0", prompt: "查资料" }, { names: new Set(["web_search"]), capabilities: new Set(), hasSession: false })
  assert.doesNotMatch(noWorkspace, /<workspace_context>/)
})

test("worker runtime: 计划与工具结果以可读标签注入而不是原始 JSON", () => {
  const mounted = { names: new Set(["update_plan"]), capabilities: new Set(), hasSession: false }
  const runtime = buildWorkerRuntimeContext({ task_id: "t1", prompt: "核对配置" }, mounted, {
    steps: [{ step: "核对", status: "in_progress", evidence: '路径 "a"' }],
    checks: [{ id: 1, tool: "probe", ok: true }],
    rounds: 3,
    lastBatchFailed: false,
  })
  assert.match(runtime, /<task_progress untrusted="true">/)
  assert.match(runtime, /<step name="核对" status="in_progress" evidence="路径 &quot;a&quot;"\/>/)
  assert.match(runtime, /<check id="1" tool="probe" ok="true"\/>/)
  assert.doesNotMatch(runtime, /"rounds"/)
})

test("worker runtime: 动态更新只携带计划与回执，不重复任务说明", () => {
  assert.equal(buildWorkerRuntimeUpdate({}), "")
  const update = buildWorkerRuntimeUpdate({
    steps: [{ step: "核对", status: "in_progress" }],
    checks: [{ id: 1, tool: "probe", ok: false }],
    lastBatchFailed: true,
  })
  assert.match(update, /^<task_runtime>/)
  assert.match(update, /普通工具重新核实/)
  assert.match(update, /<step name="核对" status="in_progress"\/>/)
  assert.match(update, /<check id="1" tool="probe" ok="false"\/>/)
  assert.match(update, /<current_time>/)
  assert.doesNotMatch(update, /<task_context|<task>/)
})

test("worker runtime: 普通用户任务同样不继承会话权限", () => {
  const mounted = { names: new Set(["write"]), capabilities: new Set(["workspace", "workspace_write"]), hasSession: false }
  const runtime = buildWorkerRuntimeContext({ task_id: "t2", prompt: "读日志" }, mounted)
  assert.match(runtime, /<task_context task_id="t2">/)
  assert.match(runtime, /<workspace_context>/)
  assert.match(runtime, /temp\/ 目录/)
  assert.doesNotMatch(runtime, /<permission_policy/)
})

test("worker runtime: 任务信息转义后注入", () => {
  const runtime = buildWorkerRuntimeContext({ task_id: 't"1', prompt: "<script>alert(1)</script> a&b" })
  assert.match(runtime, /task_id="t&quot;1"/)
  assert.match(runtime, /&lt;script&gt;alert\(1\)&lt;\/script&gt; a&amp;b/)
  assert.doesNotMatch(runtime, /<script>/)
})

test("worker prompt: 前台技能由 front_skills 选择，未配置时不挂载 skill", async () => {
  const skillList = async () => [
    { name: "plugin-skill", description: "插件技能", source: "plugin:demo" },
    { name: "builtin-skill", description: "内置技能", source: "builtin" },
  ]
  const offloadedConfig = makeConfig()
  offloadedConfig.aigc.front_tools = ["skill"]
  offloadedConfig.aigc.front_skills = []
  const offloaded = makeBuilder({ config: offloadedConfig, skills: { list: skillList } })
  const offloadedPrompt = await offloaded.buildSystemPrompt()
  assert.doesNotMatch(offloadedPrompt, /<skills>/)
  assert.doesNotMatch(offloadedPrompt, /<skill_protocol>/)
  assert.equal(frontToolPolicy({ config: offloadedConfig }).allows("skill"), false)

  const keptConfig = makeConfig()
  keptConfig.aigc.front_tools = []
  keptConfig.aigc.front_skills = ["plugin-skill"]
  const kept = makeBuilder({ config: keptConfig, skills: { list: skillList } })
  const keptPrompt = await kept.buildSystemPrompt()
  assert.doesNotMatch(keptPrompt, /<skill_protocol>/)
  assert.match(keptPrompt, /<skills>/)
  assert.match(keptPrompt, /<skill name="plugin-skill">插件技能<\/skill>/)
  assert.doesNotMatch(keptPrompt, /<skill name="builtin-skill"/)
})

test("worker prompt: 后台技能由 worker.skills 选择，未配置时不挂载 skill", async () => {
  const skills = {
    list: async () => [
      { name: "builtin-skill", description: "内置技能", source: "builtin" },
      { name: "user-skill", description: "用户技能", source: "user" },
      { name: "plugin-skill", description: "插件技能", source: "plugin:demo" },
    ],
  }
  const withSkill = { names: new Set(["skill"]), capabilities: new Set(), hasSession: false }
  const withoutSkill = { names: new Set(["read"]), capabilities: new Set(["workspace"]), hasSession: false }

  const config = { aigc: { worker: { tools: ["skill"], skills: ["builtin-skill", "user-skill"] } } }
  assert.equal(workerToolPolicy(config).allows("skill"), true)
  const prompt = await buildWorkerPrompt({ skills, mounted: withSkill, skillNames: ["builtin-skill", "user-skill"] })
  assert.doesNotMatch(prompt, /<skill_protocol>/)
  assert.match(prompt, /<skills>/)
  assert.match(prompt, /<skill name="builtin-skill">内置技能<\/skill>/)
  assert.match(prompt, /<skill name="user-skill">用户技能<\/skill>/)
  assert.doesNotMatch(prompt, /<skill name="plugin-skill"/)

  const pluginConfig = { aigc: { worker: { tools: ["skill"], skills: ["plugin-skill"] } } }
  assert.equal(workerToolPolicy(pluginConfig).allows("skill"), true)
  const pluginPrompt = await buildWorkerPrompt({ skills, mounted: withSkill, skillNames: ["plugin-skill"] })
  assert.match(pluginPrompt, /<skill name="plugin-skill">插件技能<\/skill>/)

  const noneConfig = { aigc: { worker: { tools: ["skill"], skills: [] } } }
  assert.equal(workerToolPolicy(noneConfig).allows("skill"), false)
  const denied = await buildWorkerPrompt({ skills, mounted: withoutSkill, skillNames: [] })
  assert.doesNotMatch(denied, /<skills>/)
  assert.doesNotMatch(denied, /<skill_protocol>/)

  const noTool = await buildWorkerPrompt({ skills, mounted: withoutSkill, skillNames: ["builtin-skill"] })
  assert.doesNotMatch(noTool, /<skills>/)
})

test("worker prompt: 旁听模式不注入后台任务且禁止派发", async () => {
  const worker = { listForSession: () => [{ task_id: "t1", status: "running", prompt: "任务", updated_at: Date.now() }] }
  const config = makeConfig()
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config, toolPolicy: frontToolPolicy({ config }), worker })
  const runtime = await builder.buildRuntimeContext(true)
  assert.doesNotMatch(runtime, /<worker_tasks>/)
  assert.doesNotMatch(await builder.buildSystemPrompt(), /<worker_policy>/)
})
