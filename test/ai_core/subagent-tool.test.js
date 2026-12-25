import { RUNTIME_CONTEXT, STATUS_BAR } from "../../lib/ai_core/llm/message-builders.js"
import { userTextBlocks } from "../../lib/ai_core/llm/provider-utils.js"
import test from "node:test"
import assert from "node:assert/strict"
import tools from "../../lib/ai_core/tools/tool-registry.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import { activeSubagents, cancelSubagents } from "../../lib/ai_core/core/background-subagents.js"
import { frontToolPolicy, workerToolPolicy } from "../../lib/ai_core/tools/tool-policy.js"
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
  assert.match(call.messages.at(-1)[RUNTIME_CONTEXT], /<current_time>/)
  assert.deepEqual(
    call.opts.tools.map(item => item.function.name),
    ["read"],
    "技能与嵌套子代理不可用",
  )
})

test("subagent: 按各自窗口压缩工具结果，保留任务，不读写调用方上下文", async () => {
  const config = makeConfig([
    { ...agent, context_window_k: 0.5 },
    { ...agent, name: "off", context_window_k: 0 },
    { ...agent, name: "legacy" },
  ])
  config.aigc.front_context_window_k = 0
  const accesses = []
  const memory = {
    getSessionTokens: () => accesses.push("读"),
    setSessionTokens: () => accesses.push("写"),
    saveContextHistory: () => accesses.push("落盘"),
  }
  for (const [name, tokens, compress] of [
    ["scout", 600, true],
    ["off", 720000, false],
    ["legacy", 720000, true],
  ]) {
    const channels = []
    let lastRequest
    const llm = {
      chat: async (messages, { channel }) => {
        channels.push(channel)
        if (channel === "memory") return { content: "查到的要点" }
        if (channels.length === 1) return { tool_calls: [{ id: "c", function: { name: "read", arguments: "{}" } }], usage: { total_tokens: tokens } }
        lastRequest = messages
        return { content: "完成" }
      },
    }
    const result = await tools.tools.get("subagent").execute({ name, task: "核对资料" }, { event: { self_id: "9", user_id: "1" }, config, memory, llm, tools: fakeTools })
    assert.equal(result, "完成")
    assert.deepEqual(channels, compress ? ["subagent", "memory", "subagent"] : ["subagent", "subagent"])
    assert.equal(lastRequest[1].content, "核对资料")
    if (compress) assert.match(lastRequest.at(-1).content, /<tool_call_summary>\n查到的要点/)
    else assert.equal(lastRequest.at(-1).role, "tool")
  }
  assert.deepEqual(accesses, [])
})

test("subagent: 连续压缩合并旧摘要，后续工具轮保留摘要的轮次后缀", async () => {
  const config = makeConfig([{ ...agent, max_turns: 10, context_window_k: 1 }])
  const summaries = []
  const requests = []
  const llm = {
    chat: async (messages, { channel }) => {
      if (channel === "memory") {
        summaries.push(messages.at(-1).content)
        return { content: "进展" + summaries.length }
      }
      requests.push(messages.map(m => ({ ...m })))
      if (requests.length > 7) return { content: "完成" }
      return { tool_calls: [{ id: "call" + requests.length, function: { name: "read", arguments: "{}" } }], usage: { total_tokens: requests.length <= 6 ? 1100 : 100 } }
    },
  }
  await tools.tools.get("subagent").execute({ name: "scout", task: "多步查询" }, { config, llm, tools: fakeTools, event: { self_id: "9", user_id: "1" } })
  assert.equal(summaries.length, 6)
  assert.match(summaries[5], /进展5/)
  assert.doesNotMatch(summaries[5], /status_bar/)
  assert.equal(requests[4].at(-1)[STATUS_BAR], undefined)
  assert.match(requests[5].at(-1)[STATUS_BAR], /5\/10.*剩余轮次: 5/)
  const summary = requests[6].at(-1)
  assert.equal(requests[6].length, 3)
  assert.match(summary.content, /进展6/)
  assert.match(summary[STATUS_BAR], /6\/10.*剩余轮次: 4/)
  assert.deepEqual(
    userTextBlocks(summary).map(block => block.text),
    [summary[RUNTIME_CONTEXT], summary.content, summary[STATUS_BAR]],
  )
  assert.deepEqual(requests[7].slice(0, 3), requests[6])
  assert.match(requests[7].at(-1)[STATUS_BAR], /7\/10.*剩余轮次: 3/)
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
  assert.match(messages.at(-1)[RUNTIME_CONTEXT], /<workspace_context>/)
  assert.doesNotMatch(messages.at(-1)[RUNTIME_CONTEXT], /temp\/ 目录/)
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

  assert.match(callsLocal[0][0].content, /如果工具已经把内容直接发给了对方/)
})

test("subagent: 同一注册表按调用方生成描述和参数，执行时复查分配", async () => {
  const config = makeConfig([agent, { ...agent, name: "private", scope: "worker", description: "后台专用" }, { ...agent, name: "shared", scope: "all", background: true }])
  const front = frontToolPolicy({ config })
  const worker = workerToolPolicy(config)
  const definition = toolPolicy => tools.getDefinitions(["subagent"], { worker: toolPolicy === worker, toolPolicy, config })[0]?.function
  assert.deepEqual(definition(front).parameters.properties.name.enum, ["scout", "shared"])
  assert.doesNotMatch(definition(front).description, /后台专用/)
  assert.deepEqual(definition(worker).parameters.properties.name.enum, ["private", "shared"])
  assert.doesNotMatch(definition(worker).description, /scout|异步|注入/)
  assert.match(definition(front).description, /异步/)
  assert.ok(definition(front).parameters.properties.task_id)
  assert.equal(definition(worker).parameters.properties.task_id, undefined)
  const ctx = { config, event: { self_id: "9", user_id: "1" }, llm: provider, tools }
  const denied = await tools.execute("subagent", { name: "private", task: "x" }, { ...ctx, toolPolicy: front })
  assert.match(denied.error, /子代理不存在/)
  const workerCtx = { ...ctx, workerState: { taskId: "t" }, toolPolicy: worker }
  assert.match((await tools.execute("subagent", { name: "scout", task: "x" }, workerCtx)).error, /子代理不存在/)
  config.aigc.subagents = [agent]
  assert.equal(definition(worker), undefined)
  assert.ok((await tools.execute("subagent", { name: "shared", task: "x" }, workerCtx)).error)
})

test("subagent: 未配置或名称不存在时拒绝", async () => {
  const tool = tools.tools.get("subagent")
  const ctx = { event: { self_id: "9", user_id: "1" }, config: makeConfig([]), llm: provider, tools: fakeTools }
  await assert.rejects(() => tool.execute({ name: "scout", task: "x" }, ctx), /没有配置可用的子代理/)

  const single = { ...ctx, config: makeConfig([agent]) }
  await assert.rejects(() => tool.execute({ name: "nope", task: "x" }, single), /子代理不存在/)
  await assert.rejects(() => tool.execute({ name: "scout", task: " " }, single), /task 不能为空/)
})

test("subagent: 每个子代理使用自己的轮次上限", async () => {
  let toolCalls = 0
  let chats = 0
  const localProvider = {
    chat: async (_messages, opts) => {
      chats++
      if (!opts.tool_choice) return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c" + chats, function: { name: "probe", arguments: "{}" } }] }
      return { content: "完成", finishReason: "stop" }
    },
  }
  const localTools = {
    getDefinitions: () => [{ type: "function", function: { name: "probe", description: "", parameters: { type: "object", properties: {} } } }],
    execute: async name => {
      toolCalls++
      return { name, result: "ok" }
    },
    tools: new Map(),
  }
  const limited = { name: "limited", prompt: "执行", tools: ["probe"], max_turns: 10 }
  const ctx = { event: { self_id: "9", user_id: "1" }, config: makeConfig([limited]), llm: localProvider, tools: localTools, logger: globalThis.logger }
  const res = await tools.tools.get("subagent").execute({ name: "limited", task: "跑一下" }, ctx)

  assert.match(res, /^完成/)
  assert.match(res, /子代理达到工具轮次上限/)
  assert.equal(toolCalls, 10)
  assert.equal(chats, 11)
})

test("subagent: 每个子代理使用自己的超时时间", async () => {
  const slowProvider = {
    chat: async (_messages, { signal }) => {
      await new Promise((_, reject) => {
        if (signal.aborted) return reject(signal.reason)
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    },
  }
  const slow = { name: "slow", prompt: "等待", tools: [], timeout_ms: 1000 }
  const ctx = { event: { self_id: "9", user_id: "1" }, config: makeConfig([slow]), llm: slowProvider, tools: fakeTools, logger: globalThis.logger }
  await assert.rejects(() => tools.tools.get("subagent").execute({ name: "slow", task: "等" }, ctx), /超时或已中止/)
})

test("subagent: 后台取消能中断尚在加载技能的子代理，迟到的结果不会触发模型", async () => {
  const config = makeConfig([{ ...agent, scope: "worker", skills: ["demo"] }])
  const loading = Promise.withResolvers()
  const controller = new AbortController()
  let chats = 0
  const ctx = {
    config,
    signal: controller.signal,
    workerState: { taskId: "t" },
    event: { self_id: "9", user_id: "1" },
    skills: { list: () => loading.promise },
    tools,
    llm: {
      chat: async () => {
        chats++
        return { content: "完成" }
      },
    },
  }
  const pending = tools.execute("subagent", { name: "scout", task: "查证" }, ctx)
  controller.abort()
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve({ error: "仍在等待技能" })))])
  loading.resolve([])
  await pending
  assert.match(result.error, /超时或已中止/)
  assert.equal(chats, 0)
})

test("subagent: 按子代理技能配置挂载 skill 并注入技能目录", async () => {
  let captured
  const localProvider = {
    chat: async (messages, opts) => {
      captured = { messages, opts }
      return { content: "完成", finishReason: "stop" }
    },
  }
  const skilled = { name: "skilled", prompt: "按技能执行", tools: ["read"], skills: ["demo", "missing"] }
  const ctx = {
    event: { self_id: "9", user_id: "1" },
    config: makeConfig([skilled]),
    llm: localProvider,
    tools: fakeTools,
    skills: {
      list: async () => [
        { name: "demo", description: "示例技能" },
        { name: "other", description: "其他技能" },
      ],
    },
    logger: globalThis.logger,
  }
  const res = await tools.tools.get("subagent").execute({ name: "skilled", task: "按步骤做" }, ctx)

  assert.equal(res, "完成")
  assert.doesNotMatch(captured.messages[0].content, /<skill_protocol>/)
  assert.match(captured.messages[0].content, /<skills>/)
  assert.match(captured.messages[0].content, /<skill name="demo">示例技能<\/skill>/)
  assert.doesNotMatch(captured.messages[0].content, /other/)
  assert.deepEqual(
    captured.opts.tools.map(item => item.function.name),
    ["skill", "read"],
  )
})

async function waitNotice(notices, count = 1) {
  for (let i = 0; i < 100 && notices.length < count; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(notices.length, count)
}

test("subagent: 后台异步立即返回并在完成后注入结果", async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const notices = []
  const asyncProvider = {
    chat: async () => {
      started.resolve()
      await release.promise
      return { content: "后台结果", finishReason: "stop" }
    },
  }
  const backgroundAgent = { name: "bg", prompt: "后台查资料", tools: [], background: true }
  const ctx = {
    event: { self_id: "9", user_id: "1", isGroup: true, group_id: "100" },
    config: makeConfig([backgroundAgent]),
    llm: asyncProvider,
    tools: fakeTools,
    injectMessage: async params => {
      notices.push(params)
      return { accepted: true }
    },
    logger: globalThis.logger,
  }
  const res = await tools.tools.get("subagent").execute({ name: "bg", task: "查一下" }, ctx)

  assert.match(res, /已转交后台子代理/)
  await started.promise
  assert.equal(notices.length, 0)
  release.resolve()
  await waitNotice(notices)
  assert.equal(notices[0].source, "agent")
  assert.equal(notices[0].self_id, "9")
  assert.equal(notices[0].user_id, "1")
  assert.equal(notices[0].group_id, "100")
  assert.match(notices[0].agent_task.task_id, /^s_/)
  assert.equal(notices[0].agent_task.status, "done")
  assert.equal(notices[0].text, "后台结果")
})

test("subagent: 后台异步失败时注入失败通知", async () => {
  const notices = []
  const failProvider = {
    chat: async () => {
      throw new Error("网络中断")
    },
  }
  const backgroundAgent = { name: "bg", prompt: "后台查资料", tools: [], background: true }
  const ctx = {
    event: { self_id: "9", user_id: "1", isPrivate: true },
    config: makeConfig([backgroundAgent]),
    llm: failProvider,
    tools: fakeTools,
    injectMessage: async params => {
      notices.push(params)
      return { accepted: true }
    },
    logger: globalThis.logger,
  }
  const res = await tools.tools.get("subagent").execute({ name: "bg", task: "查一下" }, ctx)

  assert.match(res, /已转交后台子代理/)
  await waitNotice(notices)
  assert.equal(notices[0].agent_task.status, "failed")
  assert.match(notices[0].text, /网络中断/)
})

const background = { ...agent, scope: "all", background: true }
const group = { self_id: "9", user_id: "1", isGroup: true, group_id: "100" }
const delegate = (ctx, args) => tools.tools.get("subagent").execute({ name: background.name, task: "查询", ...args }, ctx)

test("subagent: 追加绑定会话和代理，失效 ID 不能重新派发，结束对话静默取消", async () => {
  const scheduler = new RequestScheduler()
  const started = Promise.withResolvers()
  const old = Promise.withResolvers()
  const notices = []
  const ctx = {
    event: group,
    config: makeConfig([background, { ...background, name: "other" }]),
    tools: fakeTools,
    llm: {
      chat: (_, { signal }) => {
        started.resolve(signal)
        return old.promise
      },
    },
    injectMessage: p => notices.push(p),
  }
  const result = await delegate(ctx)
  const signal = await started.promise
  const [{ id: task_id }] = activeSubagents(group)
  assert.ok(result.includes(task_id))
  for (const change of [{ self_id: "8" }, { user_id: "2" }, { group_id: "101" }, { isGroup: false }, { isMaster: true }, { _injected: true }]) {
    const event = { ...group, ...change }
    assert.deepEqual(activeSubagents(event), [])
    await assert.rejects(delegate({ ...ctx, event }, { task_id }), /无权追加/)
  }
  await assert.rejects(delegate(ctx, { name: "other", task_id }), /无权追加/)
  await assert.rejects(delegate({ ...ctx, isAmbient: true }, { task_id }), /无权追加/)
  await assert.rejects(delegate({ ...ctx, workerState: {} }, { task_id }), /仅前台/)
  await assert.rejects(delegate(ctx, { task_id: "s_00000000000000000000" }), /无权追加/)
  assert.match(await delegate({ ...ctx, isAmbient: true }), /旁听模式不能派发异步子代理/)
  assert.match(await delegate({ ...ctx, isAmbient: true }, { task_id: "   " }), /旁听模式不能派发异步子代理/)
  scheduler.abort({ ...group, group_id: "101" })
  assert.equal(signal.aborted, false)
  scheduler.abort(group)
  assert.equal(signal.aborted, true)
  old.resolve({ content: "旧结果" })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(notices, [])
  assert.deepEqual(activeSubagents(group), [])
  await assert.rejects(delegate(ctx, { task_id }), /已结束/)
})

test("subagent: 工具执行期间连续追加，工具只执行一次，按顺序补齐附件后再请求模型", async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const notices = []
  const requests = []
  let executions = 0
  const ctx = {
    event: group,
    config: makeConfig([background]),
    llm: {
      chat: async messages => {
        requests.push(messages)
        if (requests.length === 1) return { tool_calls: [{ id: "c", function: { name: "read", arguments: "{}" } }] }
        return { content: "已更新" }
      },
    },
    tools: {
      ...fakeTools,
      execute: async () => {
        executions++
        started.resolve()
        await release.promise
        return { result: "资料" }
      },
    },
    attachments: {
      hydrate: async message => {
        if (message.content === "无效附件") throw new Error("附件不可用")
        await new Promise(resolve => setImmediate(resolve))
        return { ...message, images: ["preview"] }
      },
    },
    injectMessage: p => notices.push(p),
  }
  await delegate(ctx)
  await started.promise
  const [{ id: task_id }] = activeSubagents(group)
  const attachments = ["img_" + "a".repeat(24)]
  await assert.rejects(delegate(ctx, { task_id, task: "无效附件", attachments }), /附件不可用/)
  const one = delegate(ctx, { task_id, task: "参考图", attachments })
  const two = delegate(ctx, { task_id, task: "仅看左边" })
  release.resolve()
  await Promise.all([one, two])
  await waitNotice(notices)
  assert.equal(executions, 1)
  assert.equal(requests.length, 2)
  assert.deepEqual(
    requests[1].slice(-3).map(m => m.content),
    ["资料", "参考图", "仅看左边"],
  )
  assert.deepEqual(requests[1].at(-2).images, ["preview"])
  assert.equal(notices[0].agent_task.task_id, task_id)
  assert.deepEqual(activeSubagents(group), [])
  await assert.rejects(delegate(ctx, { task_id }), /已结束/)
})

test("subagent: 后台异步任务有单会话与全局并发上限", async () => {
  const hang = { chat: () => new Promise(() => {}) }
  const makeCtx = event => ({
    event,
    config: makeConfig([background]),
    tools: fakeTools,
    llm: hang,
    injectMessage: async () => ({ accepted: true }),
  })
  const events = [group, group, group]
  for (const event of events) assert.match(await delegate(makeCtx(event)), /已转交/)
  await assert.rejects(delegate(makeCtx({ ...group })), /当前会话的后台子代理数量已达上限/)
  for (const event of events) cancelSubagents(event)
  await new Promise(resolve => setImmediate(resolve))

  const globalEvents = []
  try {
    for (let i = 0; i < 8; i++) {
      const event = { self_id: "9", user_id: "1", isGroup: true, group_id: String(200 + i) }
      globalEvents.push(event)
      assert.match(await delegate(makeCtx(event)), /已转交/)
    }
    await assert.rejects(delegate(makeCtx({ self_id: "9", user_id: "1", isGroup: true, group_id: "300" })), /后台子代理数量已达上限/)
  } finally {
    for (const event of globalEvents) cancelSubagents(event)
    await new Promise(resolve => setImmediate(resolve))
  }
})
