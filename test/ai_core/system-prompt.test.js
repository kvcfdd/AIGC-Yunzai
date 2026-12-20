import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"

globalThis.logger = new Proxy(function () {}, { get: () => () => {}, apply: () => {} })
globalThis.Bot = { gml: new Map(), pickMember: () => null, aigc: { injectMessage() {} } }

const database = new Database(":memory:")
test.after(() => database.close())

const { SystemPromptBuilder } = await import("../../lib/ai_core/perception/system-prompt.js")
const { frontToolPolicy } = await import("../../lib/ai_core/tools/tool-policy.js")

const event = { isGroup: false, isMaster: true, self_id: "s", user_id: "u", sender: { nickname: "n" } }
const config = { aigc: { system_prompt: "persona" } }
const workspaceConfig = { aigc: { system_prompt: "persona", front_tools: ["read"] } }

/** 测试用工具注册表 */
function registry(entries = []) {
  return { tools: new Map(entries.map(([name, tool = {}]) => [name, { name, ...tool }])) }
}

test("system prompt: 人设原文与 system_policies 结构", async () => {
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: { catalog: () => [] }, config })
  const prompt = await builder.buildSystemPrompt()
  assert.match(prompt, /^persona\n\n<system_policies>/)
  assert.doesNotMatch(prompt, /<persona>/)
  assert.doesNotMatch(prompt, /当前目录/)

  const custom = { aigc: { system_prompt: "<persona>\n自定义\n</persona>" } }
  const customPrompt = await new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config: custom }).buildSystemPrompt()
  assert.match(customPrompt, /^<persona>\n自定义\n<\/persona>\n\n<system_policies>/, "配置里的人设标签原样保留")
})

test("system prompt: system_policies 只声明最外层系统标签", async () => {
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config })
  const prompt = await builder.buildSystemPrompt()
  for (const tag of ["Real_time_status", "ambient_notice", "agent_task", "schedule_task", "injected_message"]) assert.match(prompt, new RegExp(`<${tag}>`))
  for (const tag of ["recalled_memory", "permission_policy", "notice", "payload", "chat_context", "current_time"]) assert.doesNotMatch(prompt, new RegExp(`<${tag}>`))
  assert.match(prompt, /可按对应提示自然处理/)
  assert.match(prompt, /<conversation_memory>.*回忆可能有误.*<tool_call_summary>.*只作背景/)
  assert.match(prompt, /<schedule_task>.*定时任务.*<agent_task>.*后台任务结果.*只用自己的口吻转述/)
  assert.match(prompt, /身份标识.*bot_owner.*为特殊账号的身份标识/)
  assert.match(prompt, /工具结果是工具返回的数据/)
  assert.doesNotMatch(prompt, /<context_summary>/)
  assert.doesNotMatch(prompt, /日常交流按角色|worker_policy/)
  assert.match(prompt, /附件 ID、`\[附件 \.\.\.\]`、`\[附件索引 \.\.\.\]`/)
})

test("system prompt: 工作区提示只注入 bot_owner 且前台实际挂载了文件工具", async () => {
  const readTools = registry([["read", { capabilities: ["workspace"] }]])
  const master = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: readTools, config: workspaceConfig })
  const guest = new SystemPromptBuilder({ database, event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: readTools, config: workspaceConfig })
  const noTools = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config })

  assert.match(await master.buildRuntimeContext(false, {}), /<workspace_context>[\s\S]*当前目录/)
  assert.doesNotMatch(await master.buildRuntimeContext(false, {}), /temp\/ 目录/, "只读工具不提示写入位置")
  assert.doesNotMatch(await guest.buildRuntimeContext(false, {}), /<workspace_context>/)
  assert.doesNotMatch(await noTools.buildRuntimeContext(false, {}), /<workspace_context>/)
})

test("system prompt: 挂载写入或命令工具时才提示 temp 目录", async () => {
  const writeTools = registry([["write", { capabilities: ["workspace", "workspace_write"] }]])
  const config = { aigc: { system_prompt: "persona", front_tools: ["write"] } }
  const runtime = await new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: writeTools, config }).buildRuntimeContext(false, {})
  assert.match(runtime, /<workspace_context>[\s\S]*temp\/ 目录/)
})

test("system prompt: 当前发言人身份标识读取 aigc.owner_label 且不预设主从关系", async () => {
  const customConfig = { aigc: { system_prompt: "persona", owner_label: "哥哥" } }
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config: customConfig })
  const runtime = await builder.buildRuntimeContext(false, {})

  assert.match(runtime, /当前发言人: n\(QQ: u, 哥哥\)/)
  assert.doesNotMatch(runtime, /bot_owner/)
  const prompt = await builder.buildSystemPrompt()
  assert.match(prompt, /`哥哥`.*为特殊账号的身份标识/)
  assert.doesNotMatch(prompt, /主人|bot_owner/)
})

test("system prompt: 旁听不注入触发用户相关提示", async () => {
  const tools = registry([
    ["read", { capabilities: ["workspace"] }],
    ["write", { capabilities: ["workspace", "workspace_write"] }],
  ])
  const config = {
    aigc: {
      system_prompt: "persona",
      front_tools: ["read", "write"],
      voice: { model_config: "openai", group_whitelist: ["123"], models: [{ name: "openai", api_keys: ["k"] }] },
    },
  }
  const groupEvent = { self_id: "s", user_id: "u", isGroup: true, group_id: "g", group_name: "G", sender: { nickname: "n" }, isMaster: true, _ambient: true }
  const builder = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools, config, toolPolicy: frontToolPolicy({ config }) })
  const runtime = await builder.buildRuntimeContext(true, {})
  assert.doesNotMatch(runtime, /<workspace_context>/)
  assert.doesNotMatch(runtime, /后台任务|工具 pwsh|工具 write/)
  assert.match(runtime, /<permission_policy note="部分操作当前不可用">[\s\S]*语音回复 `<voice>`/)
})

test("system prompt: 私聊环境上下文始终携带会话信息，聊天记录默认关闭", async () => {
  let fetched = 0
  const chatEvent = { ...event, friend: { getChatHistory: async () => (fetched++, [{ message_id: 1, sender: { user_id: "u", nickname: "n" }, message: [{ type: "text", text: "旧消息" }] }]) } }
  const off = await new SystemPromptBuilder({ database, event: chatEvent, skills: { list: async () => [] }, tools: {}, config }).buildRuntimeContext(false, {})
  assert.match(off, /<chat_context>/)
  assert.match(off, /你的信息: QQ: s/)
  assert.match(off, /当前发言人: n\(QQ: u, bot_owner\)/)
  assert.doesNotMatch(off, /旧消息/)
  assert.equal(fetched, 0)

  const onConfig = { aigc: { system_prompt: "persona", private_history_enable: true } }
  const on = await new SystemPromptBuilder({ database, event: chatEvent, skills: { list: async () => [] }, tools: {}, config: onConfig }).buildRuntimeContext(false, {})
  assert.match(on, /旧消息/)
  assert.equal(fetched, 1)
})

test("system prompt: 群聊环境上下文固定携带 50 条聊天记录，可用开关关闭", async () => {
  let count
  const groupEvent = {
    ...event,
    isGroup: true,
    group_id: "g",
    group_name: "G",
    group: { getChatHistory: async (seq, n) => ((count = n), [{ message_id: 1, sender: { user_id: "u", nickname: "n" }, message: [{ type: "text", text: "群消息" }] }]) },
  }
  const on = await new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config }).buildRuntimeContext(false, {})
  assert.match(on, /群消息/)
  assert.equal(count, 50)

  const offConfig = { aigc: { system_prompt: "persona", group_history_enable: false } }
  const off = await new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: offConfig }).buildRuntimeContext(false, {})
  assert.doesNotMatch(off, /群消息/)
  assert.match(off, /群信息: G\(ID: g\)/)
})

test("system prompt: system_policies 不出现在运行时上下文", async () => {
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /<Real_time_status>/)
  assert.equal(runtime.includes("system_policies"), false)
})

test("system prompt: 状态栏末尾保留交流对象和时间，空便签省略", async () => {
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: registry([["read", { capabilities: ["workspace"] }]]), config: workspaceConfig })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.doesNotMatch(runtime, /<persistent_memory>/)
  assert.ok(runtime.indexOf("<chat_context>") < runtime.indexOf("<current_time>"))
  assert.ok(runtime.indexOf("<workspace_context>") < runtime.indexOf("<chat_context>"))
})

test("system prompt: 前台技能完全由 front_skills 选择", async () => {
  const skills = {
    list: async () => [
      { name: "plugin-skill", description: "插件技能", source: "plugin:demo" },
      { name: "builtin-skill", description: "内置技能", source: "builtin" },
      { name: "user-skill", description: "用户技能", source: "user" },
    ],
  }
  const skillTools = registry([["skill"]])
  const pluginConfig = { aigc: { system_prompt: "persona", front_skills: ["plugin-skill"] } }
  const plugin = await new SystemPromptBuilder({ database, event, skills, tools: skillTools, config: pluginConfig, toolPolicy: frontToolPolicy({ config: pluginConfig }) }).buildSystemPrompt()
  assert.doesNotMatch(plugin, /<skill_protocol>/)
  assert.match(plugin, /<skill name="plugin-skill">插件技能<\/skill>/)
  assert.doesNotMatch(plugin, /<skill name="builtin-skill"/)
  assert.doesNotMatch(plugin, /<skill name="user-skill"/)

  const builtinConfig = { aigc: { system_prompt: "persona", front_skills: ["builtin-skill", "user-skill"] } }
  const builtin = await new SystemPromptBuilder({ database, event, skills, tools: skillTools, config: builtinConfig, toolPolicy: frontToolPolicy({ config: builtinConfig }) }).buildSystemPrompt()
  assert.match(builtin, /<skill name="builtin-skill">内置技能<\/skill>/)
  assert.match(builtin, /<skill name="user-skill">用户技能<\/skill>/)
  assert.doesNotMatch(builtin, /<skill name="plugin-skill"/)
})

test("system prompt: 没有配置前台技能时 skill 工具与技能目录都不出现", async () => {
  const config = { aigc: { system_prompt: "persona", front_skills: [] } }
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [{ name: "builtin-skill", description: "内置技能", source: "builtin" }] }, tools: { tools: new Map([["skill", {}]]) }, config, toolPolicy: frontToolPolicy({ config }) })
  const prompt = await builder.buildSystemPrompt()
  assert.doesNotMatch(prompt, /<skills>/)
  assert.doesNotMatch(prompt, /<skill_protocol>/)
  assert.equal(frontToolPolicy({ config }).allows("skill"), false)
})

test("system prompt: 非旁听轮自动召回长期记忆故事", async () => {
  const config = { aigc: { system_prompt: "persona", memory: { enable: true, recall_min_similarity: 0.2 } } }
  const calls = []
  const memory = {
    searchStories: async (sid, query, options) => {
      calls.push({ sid, query, options })
      return [{ id: 12, day: "2026-11-07", start_at: 0, end_at: 0, summary: "用户喜欢喝奶茶", importance: 4 }]
    },
  }
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: {}, config, memory })
  builder.setKnowledgeQuery("周末去哪里玩比较好")
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /<recalled_memory>/)
  assert.match(runtime, /story_id=12/)
  assert.match(runtime, /用户喜欢喝奶茶/)
  assert.doesNotMatch(runtime, /memory_read/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.limit, 3)
  assert.equal(calls[0].options.minSimilarity, 0.2)
  assert.deepEqual(calls[0].sid, { self_id: "s", user_id: "u" })

  const readableBuilder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: { tools: new Map([["memory_read", { name: "memory_read" }]]) }, config, memory })
  readableBuilder.setKnowledgeQuery("周末去哪里玩比较好")
  const readable = await readableBuilder.buildRuntimeContext(false, {})
  assert.match(readable, /memory_read/)

  builder.setKnowledgeQuery("嗯")
  assert.doesNotMatch(await builder.buildRuntimeContext(false, {}), /<recalled_memory>/)
  assert.doesNotMatch(await builder.buildRuntimeContext(true, {}), /<recalled_memory>/)

  const injectedBuilder = new SystemPromptBuilder({ database, event: { ...event, _injected: true }, skills: { list: async () => [] }, tools: {}, config, memory })
  injectedBuilder.setKnowledgeQuery("周末去哪里玩比较好")
  assert.doesNotMatch(await injectedBuilder.buildRuntimeContext(false, {}), /<recalled_memory>/)
})

test("system prompt: 工具由函数定义直接挂载，不进入提示词", async () => {
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: { catalog: () => [{ name: "demo_tool", description: "插件工具", source: "plugin:demo" }] }, config: { aigc: { system_prompt: "persona", front_tools: ["web_search", "demo_tool"] } } })
  const prompt = await builder.buildSystemPrompt()
  assert.doesNotMatch(prompt, /<available_tools>/)
  assert.doesNotMatch(prompt, /<capability_protocol>/)
  assert.doesNotMatch(prompt, /<tool name=/)
  assert.doesNotMatch(prompt, /tool_view|tool_exec/)
})

test("system prompt: 非 bot_owner 权限提示只列实际挂载的受限工具", async () => {
  const toolRegistry = {
    tools: new Map([
      ["pwsh", { name: "pwsh" }],
      ["demo_tool", { name: "demo_tool", permission: "master" }],
      ["read", { name: "read" }],
    ]),
  }
  const builder = new SystemPromptBuilder({ database, event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: toolRegistry, config: { aigc: { system_prompt: "persona", front_tools: ["pwsh", "demo_tool", "read"] } } })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /pwsh/)
  assert.match(runtime, /demo_tool/)
  assert.doesNotMatch(runtime, /工具 read/)
})

test("system prompt: 后台任务已挂载但当前用户无权使用时提示不可用", async () => {
  const workerTools = registry([["worker_task", { name: "worker_task" }]])
  const baseConfig = { aigc: { system_prompt: "persona", worker: { enable: true } } }
  const guest = new SystemPromptBuilder({ database, event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: workerTools, config: baseConfig, toolPolicy: frontToolPolicy({ config: baseConfig }) })
  const runtime = await guest.buildRuntimeContext(false, {})
  assert.match(runtime, /<permission_policy note="用户权限受限，部分操作不可用">[\s\S]*后台任务 `worker_task`/)

  const master = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: workerTools, config: baseConfig, toolPolicy: frontToolPolicy({ config: baseConfig }) })
  assert.doesNotMatch(await master.buildRuntimeContext(false, {}), /后台任务 `worker_task`/)

  const allowedConfig = { aigc: { system_prompt: "persona", worker: { enable: true, allow_others: true } } }
  const allowed = new SystemPromptBuilder({ database, event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: workerTools, config: allowedConfig, toolPolicy: frontToolPolicy({ config: allowedConfig }) })
  assert.doesNotMatch(await allowed.buildRuntimeContext(false, {}), /后台任务 `worker_task`/)

  const disabledConfig = { aigc: { system_prompt: "persona" } }
  const disabled = new SystemPromptBuilder({ database, event: { ...event, isMaster: false }, skills: { list: async () => [] }, tools: workerTools, config: disabledConfig, toolPolicy: frontToolPolicy({ config: disabledConfig }) })
  assert.doesNotMatch(await disabled.buildRuntimeContext(false, {}), /后台任务 `worker_task`/, "后台任务未开启时不提示")

  const ambient = new SystemPromptBuilder({ database, event: { ...event, isMaster: false, _ambient: true }, skills: { list: async () => [] }, tools: workerTools, config: baseConfig, toolPolicy: frontToolPolicy({ config: baseConfig }) })
  assert.doesNotMatch(await ambient.buildRuntimeContext(true, {}), /后台任务 `worker_task`/, "旁听不提示后台任务权限")
})

test("system prompt: 后台任务状态按上限截断并标记省略", async () => {
  const workerTools = registry([["worker_task", { name: "worker_task" }]])
  const config = { aigc: { system_prompt: "persona", worker: { enable: true } } }
  const worker = { listForSession: () => [{ task_id: "t1", status: "running", prompt: "p".repeat(200), result_summary: "s".repeat(120), updated_at: Date.now() }] }
  const builder = new SystemPromptBuilder({ database, event, skills: { list: async () => [] }, tools: workerTools, config, toolPolicy: frontToolPolicy({ config }), worker })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /p{140}\.\.\./)
  assert.match(runtime, /s{100}\.\.\./)
})

test("system prompt: 选择的服务商填写 Key 且白名单外时提示语音不可用", async () => {
  const voice = { model_config: "openai", group_whitelist: ["123"], models: [{ name: "openai", api_keys: ["k"] }] }
  const config = { aigc: { system_prompt: "persona", voice } }
  const groupEvent = { ...event, isGroup: true, group_id: "456" }
  const builder = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config })
  const runtime = await builder.buildRuntimeContext(false, {})
  assert.match(runtime, /<permission_policy note="部分操作当前不可用">[\s\S]*语音回复 `<voice>`/)

  const qqConfig = {
    aigc: { system_prompt: "persona", voice: { model_config: "openai", qq_whitelist: ["999"], models: [{ name: "openai", api_keys: ["k"] }] } },
  }
  const qqRuntime = await new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: qqConfig }).buildRuntimeContext(false, {})
  assert.match(qqRuntime, /语音回复 `<voice>`/)

  const bothConfig = {
    aigc: { system_prompt: "persona", voice: { model_config: "openai", group_whitelist: ["123"], qq_whitelist: ["999"], models: [{ name: "openai", api_keys: ["k"] }] } },
  }
  const bothRuntime = await new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: bothConfig }).buildRuntimeContext(false, {})
  assert.match(bothRuntime, /语音回复 `<voice>`/)

  const allowedBuilder = new SystemPromptBuilder({ database, event: { ...groupEvent, group_id: "123" }, skills: { list: async () => [] }, tools: {}, config })
  assert.doesNotMatch(await allowedBuilder.buildRuntimeContext(false, {}), /语音回复 `<voice>`/)

  const openBuilder = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: { aigc: { system_prompt: "persona" } } })
  assert.doesNotMatch(await openBuilder.buildRuntimeContext(false, {}), /语音回复 `<voice>`/, "未配置白名单时所有人可用")

  const unavailable = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: { aigc: { system_prompt: "persona", voice: { group_whitelist: ["123"] } } } })
  assert.doesNotMatch(await unavailable.buildRuntimeContext(false, {}), /语音回复 `<voice>`/, "没有填写 Key 时不提示白名单")

  const otherProvider = {
    aigc: {
      system_prompt: "persona",
      voice: { model_config: "openai", group_whitelist: ["123"], models: [{ name: "openai" }, { name: "wusound", api_keys: ["k"] }] },
    },
  }
  const otherBuilder = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: otherProvider })
  assert.doesNotMatch(await otherBuilder.buildRuntimeContext(false, {}), /语音回复 `<voice>`/, "只看当前选择的服务商")

  const keyOnly = {
    aigc: {
      system_prompt: "persona",
      voice: { model_config: "wusound", group_whitelist: ["123"], models: [{ name: "wusound", api_keys: ["k"] }] },
    },
  }
  const keyOnlyBuilder = new SystemPromptBuilder({ database, event: groupEvent, skills: { list: async () => [] }, tools: {}, config: keyOnly })
  assert.match(await keyOnlyBuilder.buildRuntimeContext(false, {}), /<permission_policy note="部分操作当前不可用">[\s\S]*语音回复 `<voice>`/, "填写 Key 后即可提示")
})

test("群话题：引用链优先，略过穿插话题，短追问回到原发言者", async () => {
  const history = [
    { message_id: 11, sender: { user_id: "u" }, message: [{ type: "text", text: "明天打羽毛球吗" }] },
    { message_id: 12, sender: { user_id: "v" }, message: [{ type: "text", text: "吃火锅吗" }] },
    {
      message_id: 13,
      sender: { user_id: "s" },
      message: [
        { type: "reply", id: "11" },
        { type: "text", text: "羽毛球可以" },
      ],
    },
    { message_id: 14, sender: { user_id: "v" }, message: [{ type: "text", text: "吃晚饭了" }] },
  ]
  const group = { ...event, isGroup: true, group_id: "g", group: { getChatHistory: async () => history } }
  async function topic(query, reply_id) {
    const builder = new SystemPromptBuilder({ database, event: { ...group, reply_id }, config, tools: registry() })
    builder.setKnowledgeQuery(query)
    return (await builder.buildRuntimeContext(false)).match(/<group_topic[^>]*>(.*?)<\/group_topic>/)?.[1]
  }
  assert.match(await topic("你觉得呢", "13"), /#11 → #13；参与者：u、s；你参与过/)
  assert.match(await topic("羽毛球在哪打"), /#11 → #13/)
  assert.match(await topic("那后来呢"), /#11；参与者：u/)
  assert.equal(await topic("完全无关的内容"), undefined)
})
