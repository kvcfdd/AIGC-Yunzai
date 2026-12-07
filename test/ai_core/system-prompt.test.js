import test from "node:test"
import assert from "node:assert/strict"

globalThis.logger = new Proxy(function () {}, { get: () => () => {}, apply: () => {} })
globalThis.Bot = { gml: new Map(), pickMember: () => null, aigc: { injectMessage() {} } }

const { SystemPromptBuilder } = await import("../../lib/ai_core/perception/system-prompt.js")

const event = { isGroup: false, isMaster: true, self_id: "s", user_id: "u", sender: { nickname: "n" } }
const config = { aigc: { system_prompt: "persona" } }

test("system prompt: persona 与 system_policies 结构", async () => {
  const builder = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const prompt = await builder.buildSystemPrompt()
  assert.match(prompt, /<persona>\npersona\n<\/persona>/)
  assert.match(prompt, /<system_policies>/)
  assert.doesNotMatch(prompt, /当前目录/)
  assert.ok(prompt.indexOf("<system_policies>") > prompt.indexOf("<persona>"))
})

test("system prompt: 工作区提示只注入 bot_owner 的运行时上下文", async () => {
  const master = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const guest = new SystemPromptBuilder({ event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })

  assert.doesNotMatch(await guest.buildSystemPrompt(), /当前目录/)
  assert.match(await master.buildRuntimeContext(false, {}), /<workspace_context>[\s\S]*当前目录/)
  assert.doesNotMatch(await guest.buildRuntimeContext(false, {}), /<workspace_context>/)
})

test("system prompt: system_policies 不出现在运行时上下文", async () => {
  const builder = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /<Real_time_status>/)
  assert.equal(runtime.includes("system_policies"), false)
})

test("system prompt: 状态栏背景资料在前，触发提示在后", async () => {
  const builder = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.ok(runtime.indexOf("<persistent_memory>") < runtime.indexOf("<chat_context>"))
  assert.ok(runtime.indexOf("<chat_context>") < runtime.indexOf("<trigger_context"))
  assert.ok(runtime.indexOf("<trigger_context") < runtime.indexOf("<workspace_context>"))
})

test("system prompt: 工具目录不再按总长度截断", async () => {
  const catalog = Array.from({ length: 100 }, (_, i) => ({ name: `tool_${i}`, description: "d".repeat(240) }))
  const builder = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => catalog }, config })
  const prompt = await builder.buildSystemPrompt()
  assert.ok(prompt.length > 16_000)
  assert.match(prompt, /<tool name="tool_99">/)
})

test("system prompt: 工具描述 250 字内保留，超出截断到 240 并标注省略数", async () => {
  const catalog = [
    { name: "keep", description: "x".repeat(250) },
    { name: "cut", description: "y".repeat(251) },
  ]
  const builder = new SystemPromptBuilder({ event, skills: { list: async () => [] }, tools: { catalog: () => catalog }, config })
  const prompt = await builder.buildSystemPrompt()
  assert.ok(prompt.includes(`<tool name="keep">${"x".repeat(250)}</tool>`))
  assert.ok(prompt.includes(`<tool name="cut">${"y".repeat(240)}(已省略11字符)</tool>`))
})

test("system prompt: 插件工具与技能直接合并并带归属", async () => {
  const builder = new SystemPromptBuilder({
    event,
    skills: {
      list: async () => [
        { name: "plugin-skill", description: "插件技能", source: "plugin:demo" },
        { name: "builtin-skill", description: "内置技能", source: "builtin" },
        { name: "user-skill", description: "用户技能", source: "user" },
      ],
    },
    tools: {
      catalog: () => [
        { name: "demo_tool", description: "插件工具", source: "plugin:demo", permission: "all" },
        { name: "builtin_tool", description: "内置工具", source: "builtin", permission: "all" },
      ],
    },
    config,
  })
  const prompt = await builder.buildSystemPrompt()

  assert.match(prompt, /<skill name="builtin-skill">内置技能<\/skill>/)
  assert.match(prompt, /<skill name="user-skill">用户技能<\/skill>/)
  assert.match(prompt, /<skill name="plugin-skill" plugin="demo">插件技能<\/skill>/)
  assert.match(prompt, /<tool name="builtin_tool">内置工具<\/tool>/)
  assert.match(prompt, /<tool name="demo_tool" plugin="demo">插件工具<\/tool>/)
  assert.doesNotMatch(prompt, /<plugins>/)
  assert.doesNotMatch(prompt, /plugin_view/)
  assert.ok(prompt.indexOf('name="builtin_tool"') < prompt.indexOf('name="demo_tool"'))
  assert.ok(prompt.indexOf('name="builtin-skill"') < prompt.indexOf('name="user-skill"'))
  assert.ok(prompt.indexOf('name="user-skill"') < prompt.indexOf('name="plugin-skill"'))
})

test("system prompt: 没有插件工具时不包含插件提示", async () => {
  const builder = new SystemPromptBuilder({
    event,
    skills: { list: async () => [{ name: "builtin-skill", description: "内置技能", source: "builtin" }] },
    tools: { catalog: () => [{ name: "builtin_tool", description: "内置工具", source: "builtin" }] },
    config,
  })
  const prompt = await builder.buildSystemPrompt()

  assert.match(prompt, /<capability_protocol>/)
  assert.match(prompt, /<tool name="builtin_tool">内置工具<\/tool>/)
  assert.doesNotMatch(prompt, /plugin_view/)
  assert.doesNotMatch(prompt, /<plugins>/)
  assert.doesNotMatch(prompt, /插件/)
})

test("system prompt: 非 bot_owner 权限提示包含插件工具", async () => {
  const builder = new SystemPromptBuilder({
    event: { ...event, isMaster: false },
    skills: { list: async () => [] },
    tools: {
      catalog: () => [
        { name: "pwsh", description: "", source: "builtin", permission: "master" },
        { name: "demo_tool", description: "", source: "plugin:demo", permission: "master" },
      ],
    },
    config,
  })
  const runtime = await builder.buildRuntimeContext(false, {})

  assert.match(runtime, /pwsh/)
  assert.match(runtime, /demo_tool/)
  assert.doesNotMatch(runtime, /工具 read/)
})

test("system prompt: 语音白名单外提示语音不可用", async () => {
  const config = { aigc: { system_prompt: "persona", voice: { group_whitelist: ["123"] } } }
  const groupEvent = { ...event, isGroup: true, group_id: "456" }
  const builder = new SystemPromptBuilder({ event: groupEvent, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /<voice_policy available="false">/)
  assert.match(runtime, /语音回复 `<voice>` 不可用/)

  const allowedBuilder = new SystemPromptBuilder({ event: { ...groupEvent, group_id: "123" }, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  assert.doesNotMatch(await allowedBuilder.buildRuntimeContext(false, {}), /<voice_policy/)

  const openBuilder = new SystemPromptBuilder({ event: groupEvent, skills: { list: async () => [] }, tools: { catalog: () => [] }, config: { aigc: { system_prompt: "persona" } } })
  assert.doesNotMatch(await openBuilder.buildRuntimeContext(false, {}), /<voice_policy/, "未配置白名单时所有人可用")
})

test("system prompt: 有工具时包含 capability_protocol", async () => {
  const builder = new SystemPromptBuilder({
    event,
    skills: { list: async () => [] },
    tools: { catalog: () => [{ name: "web_search", description: "Search the web." }] },
    config,
  })
  const prompt = await builder.buildSystemPrompt()
  assert.match(prompt, /<capability_protocol>/)
  assert.match(prompt, /<tool name="web_search">Search the web\.<\/tool>/)
})
