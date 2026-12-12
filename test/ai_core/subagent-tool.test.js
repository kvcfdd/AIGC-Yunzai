import test from "node:test"
import assert from "node:assert/strict"
import tools from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/SubagentTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

const calls = []
const provider = {
  chat: async (messages, opts) => {
    calls.push({ messages, opts })
    return { content: "子代理结果", finishReason: "stop" }
  },
}

const fakeTools = {
  getDefinitions: () => [
    { type: "function", function: { name: "skill", description: "", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "read", description: "", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "subagent", description: "", parameters: { type: "object", properties: {} } } },
  ],
  execute: async name => ({ name, result: "ok" }),
  tools: new Map(),
}

function makeConfig(subagents) {
  return { aigc: { subagents, models: [{ name: "fake", model: "fake" }], model_config: "fake", adapter: "gemini" } }
}

const agent = { name: "scout", description: "查资料", prompt: "你负责检索资料。", tools: ["read", "skill", "subagent"] }

test("subagent: 同步执行并返回结果", async () => {
  const ctx = { event: { self_id: "9", user_id: "1" }, config: makeConfig([agent]), llm: provider, tools: fakeTools, logger: globalThis.logger }
  const tool = tools.tools.get("subagent")
  const res = await tool.execute({ name: "scout", task: "查一下 X" }, ctx)

  assert.equal(res, "子代理结果")
  const [call] = calls
  assert.match(call.messages[0].content, /<subagent_role>/)
  assert.match(call.messages[0].content, /你负责检索资料/)
  assert.equal(call.messages.at(-1).role, "user")
  assert.equal(call.messages.at(-1).content, "查一下 X")
  assert.match(call.messages.at(-1).runtime_context, /<current_time>/)
  assert.deepEqual(
    call.opts.tools.map(item => item.function.name),
    ["read"],
    "技能与嵌套子代理不可用",
  )
})

test("subagent: 使用自己的模型配置，留空回退全局", async () => {
  const ownCalls = []
  const ownProvider = {
    chat: async (messages, opts) => {
      ownCalls.push(opts)
      return { content: "完成", finishReason: "stop" }
    },
  }
  const config = makeConfig([{ ...agent, model_config: "cheap", adapter: "openai" }])
  config.aigc.models.push({ name: "cheap", model: "cheap-model" })
  const ctx = { event: { self_id: "9", user_id: "1" }, config, llm: ownProvider, tools: fakeTools, logger: globalThis.logger }
  await tools.tools.get("subagent").execute({ name: "scout", task: "查一下" }, ctx)

  assert.equal(ownCalls[0].modelConfig.name, "cheap")
  assert.equal(ownCalls[0].modelConfig.model, "cheap-model")
  assert.equal(ownCalls[0].modelConfig.adapter, "openai")

  const fallbackCalls = []
  const fallbackProvider = {
    chat: async (messages, opts) => {
      fallbackCalls.push(opts)
      return { content: "完成", finishReason: "stop" }
    },
  }
  const fallbackCtx = { ...ctx, config: makeConfig([agent]), llm: fallbackProvider }
  await tools.tools.get("subagent").execute({ name: "scout", task: "查一下" }, fallbackCtx)
  assert.equal(fallbackCalls[0].modelConfig.name, "fake")
  assert.equal(fallbackCalls[0].modelConfig.adapter, "gemini")
})

test("subagent: 继承当前会话的互动能力", async () => {
  const sent = []
  let seenEvent = null
  let step = 0
  const localProvider = {
    chat: async () => {
      step++
      if (step === 1) return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "probe", arguments: "{}" } }] }
      return { content: "互动完成", finishReason: "stop" }
    },
  }
  const localTools = {
    getDefinitions: () => [{ type: "function", function: { name: "probe", description: "", parameters: { type: "object", properties: {} } } }],
    execute: async (name, args, ctx) => {
      seenEvent = ctx.event
      await ctx.event.reply("poke")
      return { name, result: "ok" }
    },
    tools: new Map(),
  }
  const currentEvent = { self_id: "9", user_id: "1", isGroup: true, group_id: "100", reply: async message => sent.push(message) }
  const interactiveAgent = { name: "interactive", prompt: "执行互动", tools: ["probe"] }
  const ctx = { event: currentEvent, config: makeConfig([interactiveAgent]), llm: localProvider, tools: localTools, logger: globalThis.logger }
  const tool = tools.tools.get("subagent")
  const res = await tool.execute({ name: "interactive", task: "戳一下" }, ctx)

  assert.equal(res, "互动完成")
  assert.equal(seenEvent, currentEvent)
  assert.deepEqual(sent, ["poke"])
})

test("subagent: 工作区与会话提示跟随实际挂载的工具", async () => {
  const callsLocal = []
  const localProvider = {
    chat: async messages => {
      callsLocal.push(messages)
      return { content: "完成", finishReason: "stop" }
    },
  }
  const readTools = {
    getDefinitions: () => [{ type: "function", function: { name: "read", description: "", parameters: { type: "object", properties: {} } } }],
    execute: async name => ({ name, result: "ok" }),
    tools: new Map([["read", { name: "read", capabilities: ["workspace"] }]]),
  }
  const readAgent = { name: "reader", prompt: "读文件", tools: ["read"] }
  const ctx = { event: { self_id: "9", user_id: "1", isMaster: true }, config: makeConfig([readAgent]), llm: localProvider, tools: readTools, logger: globalThis.logger }
  await tools.tools.get("subagent").execute({ name: "reader", task: "看看目录" }, ctx)

  const messages = callsLocal[0]
  assert.match(messages[0].content, /<subagent_role>/)
  assert.doesNotMatch(messages[0].content, /工具已经直接作用于当前会话/)
  assert.match(messages.at(-1).runtime_context, /<workspace_context>/)
  assert.doesNotMatch(messages.at(-1).runtime_context, /temp\/ 目录/)
})

test("subagent: 挂载会话工具时才提示不要重复发送", async () => {
  const callsLocal = []
  const localProvider = {
    chat: async messages => {
      callsLocal.push(messages)
      return { content: "完成", finishReason: "stop" }
    },
  }
  const sessionTools = {
    getDefinitions: () => [{ type: "function", function: { name: "interact", description: "", parameters: { type: "object", properties: {} } } }],
    execute: async name => ({ name, result: "ok" }),
    tools: new Map([["interact", { name: "interact", requiresSession: true }]]),
  }
  const sessionAgent = { name: "talker", prompt: "互动", tools: ["interact"] }
  const ctx = { event: { self_id: "9", user_id: "1", isMaster: true }, config: makeConfig([sessionAgent]), llm: localProvider, tools: sessionTools, logger: globalThis.logger }
  await tools.tools.get("subagent").execute({ name: "talker", task: "戳一下" }, ctx)

  assert.match(callsLocal[0][0].content, /工具已经直接作用于当前会话/)
})

test("subagent: 未配置或名称不存在时拒绝", async () => {
  const tool = tools.tools.get("subagent")
  const ctx = { event: { self_id: "9", user_id: "1" }, config: makeConfig([]), llm: provider, tools: fakeTools }
  await assert.rejects(() => tool.execute({ name: "scout", task: "x" }, ctx), /没有配置可用的子代理/)

  const single = { ...ctx, config: makeConfig([agent]) }
  await assert.rejects(() => tool.execute({ name: "nope", task: "x" }, single), /子代理不存在/)
  await assert.rejects(() => tool.execute({ name: "scout", task: " " }, single), /task 不能为空/)
})
