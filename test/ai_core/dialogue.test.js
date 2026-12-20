import cfg from "../../lib/config/config.js"
import test from "node:test"
import assert from "node:assert/strict"
import { createDialogue } from "../../lib/ai_core/core/dialogue.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"
import { RUNTIME_CONTEXT, CURRENT_TURN, STATUS_BAR } from "../../lib/ai_core/llm/message-builders.js"

cfg.db = { storage: ":memory:" }

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { gml: new Map(), pickMember: () => null, aigc: { injectMessage() {} }, makeForwardMsg: async forwardMsg => forwardMsg.map(item => item.message?.data?.text ?? "") }
globalThis.segment = { at: qq => ({ type: "at", qq }), record: file => ({ type: "record", file }) }

test("dialogue: 技能目录只按需读取一次，提示词和工具使用同一次选择结果", async () => {
  const tools = new ToolRegistry()
  tools.register({ name: "skill", execute: async () => "" })
  const event = { self_id: "s", user_id: "skills", isPrivate: true, message: [] }
  const config = { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini", front_skills: [] } }
  let scans = 0
  const seen = []
  const dialogue = createDialogue({
    provider: {
      chat: async (msgs, opts) => {
        seen.push([msgs[0].content.includes('<skill name="demo">'), opts.tools.map(t => t.function.name)])
        return { content: "完成" }
      },
    },
    memory: { sessionKey: () => ({}), getMessages: async () => ({}), appendRound: async () => {} },
    tools,
    skills: { list: async () => (++scans === 1 ? [{ name: "demo", description: "示例" }] : []) },
    config,
    scheduler: new RequestScheduler(),
  })
  const args = { event, userMsg: "测试", reply: async () => true }
  await dialogue.run(args)
  assert.equal(scans, 0)
  config.aigc.front_skills = ["demo"]
  await dialogue.run(args)
  assert.equal(scans, 1)
  assert.deepEqual(seen, [
    [false, []],
    [true, ["skill"]],
  ])
})

test("dialogue: 连续打断预处理时按到达顺序继承所有输入，只让最后一个请求进入模型", async () => {
  const started = Promise.withResolvers()
  const seen = []
  const stored = []
  const dialogue = createDialogue({
    provider: {
      chat: async (messages, { signal }) => {
        seen.push(messages.filter(m => m.role === "user").map(m => m.content))
        if (seen.length === 1) {
          started.resolve()
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
        }
        return { content: "完成" }
      },
    },
    memory: { sessionKey: () => ({}), getMessages: async () => ({}), appendRound: async (_, msgs) => stored.push(msgs.map(m => m.content)) },
    tools: { getDefinitions: () => [] },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
  })
  const run = userMsg => dialogue.run({ event: { self_id: "s", user_id: "burst", isPrivate: true, message: [] }, userMsg, reply: async () => true })
  const first = run("一")
  await started.promise
  await Promise.all([first, run("二"), run("三"), run("四")])
  assert.deepEqual(seen, [["一"], ["一", "二", "三", "四"]])
  assert.deepEqual(stored, [["一", "二", "三", "四", "完成"]])
})

test("dialogue: 单轮文本回复落盘并发送", async () => {
  const calls = { appended: 0, sent: [] }
  const provider = {
    async chat() {
      return { content: "你好" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {
      calls.appended++
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } },
    redis: {},
  })

  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }
  const reply = async (msg, quote) => {
    calls.sent.push({ msg, quote })
  }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply })

  assert.equal(calls.appended, 1)
  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0].msg, "你好")
  assert.equal(calls.sent[0].quote, false, "私聊强制不引用")
})

test("dialogue: 落盘后到达的打断不再阻止发送", async () => {
  const calls = { appended: 0, sent: [] }
  const provider = {
    async chat() {
      return { content: "最终回复" }
    },
  }
  let dialogue
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {
      calls.appended++
      dialogue.abort(event)
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async msg => calls.sent.push(msg) })

  assert.equal(calls.appended, 1)
  assert.deepEqual(calls.sent, ["最终回复"], "落盘即本轮结束，之后的打断不影响发送")
})

test("dialogue: 中间输出写入历史但不发送，终稿按分条发送", async () => {
  let round = 0
  const provider = {
    async chat() {
      round++
      if (round === 1)
        return {
          content: "先查一下\n\n马上来",
          tool_calls: [{ id: "c1", type: "function", function: { name: "noop", arguments: "{}" } }],
        }
      return { content: "最终回复\n\n补充一句" }
    },
  }
  const stored = []
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (_, msgs) => stored.push(msgs),
  }
  const tools = { getDefinitions: () => [], execute: async () => ({ result: "工具结果" }) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", auto_split_max_chars: 200 } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    group_id: "g",
    isGroup: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }
  const sent = []
  const reply = async (msg, quote) => sent.push({ msg, quote })

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply })

  assert.deepEqual(
    sent.map(c => c.msg),
    ["最终回复", "补充一句"],
    "中间文本不对外发送，终稿按连续换行分条",
  )
  assert.deepEqual(
    sent.map(c => c.quote),
    [false, false],
    "10 秒内返回的终稿不引用",
  )
  assert.ok(
    stored[0].some(m => m.role === "assistant" && m.content === "先查一下\n\n马上来" && m.tool_calls?.length),
    "中间文本正常入库",
  )
})

test("dialogue: 中间输出与终稿同文时不发中间输出，历史保留两条", async t => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const responses = []
  const stored = []
  const dialogue = createDialogue({
    provider: { chat: async () => responses.shift() },
    memory: { sessionKey: () => "s:u", getMessages: async () => ({}), appendRound: async (_, msgs) => stored.push(msgs) },
    tools: {
      getDefinitions: () => [],
      execute: async () => {
        now += 10_001
        return { result: "ok" }
      },
    },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", auto_split_max_chars: 200 } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "u", group_id: "g", isGroup: true, message: [] }
  const sent = []
  responses.push({ content: "已收到", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }, { content: "已收到" })
  assert.equal(await dialogue.run({ event, userMsg: "hi", reply: async (msg, quote) => sent.push({ msg, quote }) }), true)
  assert.deepEqual(sent, [{ msg: "已收到", quote: true }], "中间输出不发送，慢工具后的终稿引用触发消息")
  assert.equal(stored[0].filter(m => m.role === "assistant" && m.content === "已收到").length, 2, "中间输出与终稿都写入历史")
})

test("dialogue: 群聊终稿分条跨过 10 秒时只发一组，开始发送时超过 10 秒才引用首段", async t => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const timeout = setTimeout
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms < 1000 || ms >= 2000) return timeout(fn, ms, ...args)
    now += ms
    return timeout(fn, 0, ...args)
  })
  const event = { self_id: "s", user_id: "u", group_id: "g", isGroup: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" } }
  for (const elapsed of [9999, 10_000, 10_001]) {
    const dialogue = createDialogue({
      provider: {
        async chat() {
          now += elapsed
          return { content: "答复上段\n\n答复下段" }
        },
      },
      memory: { sessionKey: () => "s:u", getMessages: async () => ({}), appendRound: async () => {} },
      tools: { getDefinitions: () => [] },
      skills: { list: async () => [] },
      scheduler: new RequestScheduler(),
      config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", auto_split_max_chars: 200 } },
      redis: {},
    })
    const sent = []
    const reply = async (msg, quote) => sent.push({ msg, quote })
    await dialogue.run({ event, userMsg: "hi", reply })
    assert.deepEqual(sent, [
      { msg: "答复上段", quote: elapsed > 10_000 },
      { msg: "答复下段", quote: false },
    ])
  }
})

test("dialogue: 工具执行中插话后按插话时刻重新计时", async () => {
  const realNow = Date.now
  try {
    let now = realNow()
    Date.now = () => now
    let releaseTool
    const toolGate = new Promise(resolve => (releaseTool = resolve))
    let toolStarted
    const toolStartedP = new Promise(resolve => (toolStarted = resolve))
    let calls = 0
    const provider = {
      async chat() {
        calls++
        if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }
        return { content: "最终回复" }
      },
    }
    const tools = {
      getDefinitions: () => [],
      execute: async name => {
        toolStarted()
        await toolGate
        return { name, result: "工具结果" }
      },
    }
    const memory = {
      sessionKey: () => ({ self_id: "s", user_id: "u" }),
      getMessages: async () => ({ messages: [], summary: "" }),
      appendRound: async () => {},
    }
    const skills = { list: async () => [], get: async () => null }
    const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
    const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
    const event = { self_id: "s", user_id: "u", group_id: "g", isGroup: true, message: [{ type: "text", text: "第一条" }], msg: "第一条", sender: { nickname: "U" } }
    const sent = []
    const reply = async (msg, quote) => sent.push({ msg, quote })

    const first = dialogue.run({ event: { ...event }, userMsg: "第一条", isAmbient: false, reply })
    await toolStartedP
    now += 30_000
    await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第二条" }], msg: "第二条" }, userMsg: "第二条", isAmbient: false, reply })
    releaseTool()
    await first

    assert.deepEqual(sent, [{ msg: "最终回复", quote: false }], "插话后 10 秒内返回，按插话时刻计时不引用")
  } finally {
    Date.now = realNow
  }
})

test("dialogue: 工具执行中追加消息不打断本轮", async () => {
  let release
  const gate = new Promise(resolve => (release = resolve))
  let started
  const startedP = new Promise(resolve => (started = resolve))
  let calls = 0
  const provider = {
    async chat() {
      calls++
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }
      return { content: "最终回复" }
    },
  }
  const tools = {
    getDefinitions: () => [],
    execute: async name => {
      started()
      await gate
      return { name, result: "工具结果" }
    },
  }
  let appended
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      appended = msgs
    },
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "第一条" }],
    msg: "第一条",
    sender: { nickname: "U" },
  }
  const sent = []
  const reply = async msg => sent.push(msg)

  const first = dialogue.run({ event: { ...event }, userMsg: "第一条", isAmbient: false, reply })
  await startedP
  const secondResult = await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第二条" }], msg: "第二条" }, userMsg: "第二条", isAmbient: false, reply })
  assert.equal(secondResult, false, "追加消息不启动新请求")
  release()
  await first

  assert.equal(calls, 2, "没有打断重发")
  assert.equal(sent.length, 1)
  assert.equal(sent[0], "最终回复")
  assert.deepEqual(
    appended.map(m => m.role),
    ["user", "assistant", "tool", "user", "assistant"],
  )
  assert.equal(appended[3].content, "第二条")
})

test("dialogue: 模型生成中插话打断旧请求，用旧+新输入和新环境上下文重发", async () => {
  let calls = 0
  const seen = []
  let started
  const startedP = new Promise(resolve => (started = resolve))
  const provider = {
    async chat(messages, opts) {
      calls++
      seen.push(messages)
      if (calls === 1) {
        started()
        await new Promise((resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"))
          if (opts.signal.aborted) abort()
          else opts.signal.addEventListener("abort", abort, { once: true })
        })
      }
      return { content: "最终回复" }
    },
  }
  let appended
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      appended = msgs
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "第一条" }],
    msg: "第一条",
    sender: { nickname: "U" },
  }
  const sent = []
  const reply = async msg => sent.push(msg)

  const first = dialogue.run({ event: { ...event }, userMsg: "第一条", isAmbient: false, reply })
  await startedP
  await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第二条" }], msg: "第二条" }, userMsg: "第二条", isAmbient: false, reply })
  const firstResult = await first

  assert.equal(firstResult, false, "旧请求被中止且不发送")
  assert.equal(calls, 2, "旧模型请求中止后重新发起一次")
  assert.deepEqual(
    seen[1].filter(m => m.role === "user").map(m => m.content),
    ["第一条", "第二条"],
    "新请求包含旧+新 user",
  )
  assert.ok(seen[1].findLast(m => m.role === "user")?.[RUNTIME_CONTEXT], "新请求带新的环境上下文")
  assert.equal(sent.length, 1)
  assert.equal(sent[0], "最终回复")
  assert.deepEqual(
    appended.map(m => m.role),
    ["user", "user", "assistant"],
  )
  assert.equal(appended[0].content, "第一条")
  assert.equal(appended[1].content, "第二条")
})

test("dialogue: 工具返回后的模型请求中插话也会打断，保留工具上下文并追加新 user", async () => {
  let calls = 0
  const seen = []
  let secondStarted
  const secondStartedP = new Promise(resolve => (secondStarted = resolve))
  const provider = {
    async chat(messages, opts) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }
      if (calls === 2) {
        secondStarted()
        await new Promise((resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"))
          if (opts.signal.aborted) abort()
          else opts.signal.addEventListener("abort", abort, { once: true })
        })
      }
      return { content: "最终回复" }
    },
  }
  let appended
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      appended = msgs
    },
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "f", parameters: {} } }],
    execute: async name => ({ name, result: "工具结果" }),
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "第一条" }],
    msg: "第一条",
    sender: { nickname: "U" },
  }
  const sent = []
  const reply = async msg => sent.push(msg)

  const first = dialogue.run({ event: { ...event }, userMsg: "第一条", isAmbient: false, reply })
  await secondStartedP
  await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第二条" }], msg: "第二条" }, userMsg: "第二条", isAmbient: false, reply })
  const firstResult = await first

  assert.equal(firstResult, false, "旧请求被中止且不发送")
  assert.equal(calls, 3, "工具后的第二次模型请求被中止，新请求重新发起")
  assert.ok(
    seen[1].some(m => m.role === "tool"),
    "旧请求的第二次模型请求带工具结果",
  )
  const carriedUsers = seen[2].filter(m => m.role === "user")
  assert.deepEqual(
    carriedUsers.map(m => m.content),
    ["第一条", "第二条"],
    "新请求包含旧 user 和新 user",
  )
  assert.equal(carriedUsers[0][CURRENT_TURN], undefined, "被合并的旧 user 不保留当前轮标记")
  assert.equal(carriedUsers[1][CURRENT_TURN], true, "最新 user 携带环境上下文")
  assert.ok(
    seen[2].some(m => m.role === "tool"),
    "旧工具结果保留在新请求中",
  )
  assert.ok(
    seen[2].some(m => m.role === "assistant" && m.tool_calls?.length),
    "旧工具调用保留在新请求中",
  )
  assert.equal(sent.length, 1)
  assert.equal(sent[0], "最终回复")
  assert.deepEqual(
    appended.map(m => m.role),
    ["user", "assistant", "tool", "user", "assistant"],
  )
  assert.equal(appended[0].content, "第一条")
  assert.equal(appended[3].content, "第二条")
})

test("dialogue: 工具阶段插话后模型阶段再插话，保留工具上下文且只保留最新环境", async () => {
  let calls = 0
  const seen = []
  let toolStarted
  const toolStartedP = new Promise(resolve => (toolStarted = resolve))
  let releaseTool
  const toolGate = new Promise(resolve => (releaseTool = resolve))
  let secondStarted
  const secondStartedP = new Promise(resolve => (secondStarted = resolve))
  const provider = {
    async chat(messages, opts) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }
      if (calls === 2) {
        secondStarted()
        await new Promise((resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"))
          if (opts.signal.aborted) abort()
          else opts.signal.addEventListener("abort", abort, { once: true })
        })
      }
      return { content: "最终回复" }
    },
  }
  let appended
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      appended = msgs
    },
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "f", parameters: {} } }],
    execute: async name => {
      toolStarted()
      await toolGate
      return { name, result: "工具结果" }
    },
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "第一条" }],
    msg: "第一条",
    sender: { nickname: "U" },
  }
  const sent = []
  const reply = async msg => sent.push(msg)

  const first = dialogue.run({ event: { ...event }, userMsg: "第一条", isAmbient: false, reply })
  await toolStartedP
  const secondResult = await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第二条" }], msg: "第二条" }, userMsg: "第二条", isAmbient: false, reply })
  assert.equal(secondResult, false, "工具阶段追加不启动新请求")
  releaseTool()
  await secondStartedP
  await dialogue.run({ event: { ...event, message: [{ type: "text", text: "第三条" }], msg: "第三条" }, userMsg: "第三条", isAmbient: false, reply })
  const firstResult = await first

  assert.equal(firstResult, false, "旧请求被中止且不发送")
  assert.equal(calls, 3, "工具后的模型请求被中止，新请求重新发起")
  assert.deepEqual(
    seen[2].filter(m => m.role === "user").map(m => m.content),
    ["第一条", "第二条", "第三条"],
    "新请求保留旧 user 和工具阶段插入的 user",
  )
  assert.ok(
    seen[2].some(m => m.role === "tool"),
    "旧工具结果保留",
  )
  const users = seen[2].filter(m => m.role === "user")
  assert.equal(users.find(m => m.content === "第二条")?.[RUNTIME_CONTEXT], undefined, "旧插入 user 的环境不保留")
  assert.ok(users.find(m => m.content === "第三条")?.[RUNTIME_CONTEXT], "最新 user 带新环境")
  assert.equal(sent.length, 1)
  assert.equal(sent[0], "最终回复")
  assert.deepEqual(
    appended.map(m => m.role),
    ["user", "assistant", "tool", "user", "user", "assistant"],
  )
  assert.equal(appended[3].content, "第二条")
  assert.equal(appended[4].content, "第三条")
})

test("dialogue: 正常结束不中止 signal，后台子代理可继续", async () => {
  let seen
  const provider = {
    async chat(messages, opts) {
      seen = opts.signal
      return { content: "ok" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async () => {} })

  assert.ok(seen, "provider 收到本轮 signal")
  assert.equal(seen.aborted, false, "正常结束后 signal 不中止")
})

test("dialogue: 本轮异常结束中止 signal", async () => {
  let seen
  const provider = {
    async chat(messages, opts) {
      seen = opts.signal
      throw new Error("boom")
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async () => {} })

  assert.ok(seen, "provider 收到本轮 signal")
  assert.equal(seen.aborted, true, "异常结束后 signal 被中止")
})

test("dialogue: [NO_REPLY] 不发送正文也不转发过程", async () => {
  const calls = { sent: [], appended: 0 }
  const provider = {
    async chat() {
      return {
        content: "[NO_REPLY]",
        reasoning_content: "不需要回复",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0, reasoning_tokens: 0 },
      }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {
      calls.appended++
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", show_thinking: true } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async (msg, quote) => calls.sent.push({ msg, quote }) })

  assert.equal(calls.appended, 1, "[NO_REPLY] 仍完整落盘")
  assert.equal(calls.sent.length, 0, "[NO_REPLY] 不发送任何消息")
})

test("dialogue: 旁听不转发过程", async () => {
  const calls = { sent: [] }
  const provider = {
    async chat() {
      return {
        content: "路过说一句",
        reasoning_content: "旁听思考",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0, reasoning_tokens: 0 },
      }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getGroupMessages: () => [],
    appendGroupRound() {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", show_thinking: true } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const event = {
    self_id: "s",
    user_id: "u",
    group_id: "g",
    group: { getChatHistory: async () => [event] },
    isGroup: true,
    message: [{ type: "text", text: "闲聊" }],
    msg: "闲聊",
    sender: { nickname: "U" },
  }

  await dialogue.run({ event, userMsg: "闲聊", isAmbient: true, reply: async (msg, quote) => calls.sent.push({ msg, quote }) })

  assert.equal(calls.sent.length, 1, "旁听只发正文，不转发过程")
  assert.equal(calls.sent[0].msg, "路过说一句")
})

test("dialogue: 注入唤醒不转发过程，普通对话转发", async () => {
  const calls = { sent: [] }
  const provider = {
    async chat() {
      return {
        content: "你好",
        reasoning_content: "思考",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0, reasoning_tokens: 0 },
      }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini", show_thinking: true } }
  const reply = async (msg, quote) => {
    calls.sent.push({ msg, quote })
  }
  const baseEvent = {
    self_id: "s",
    user_id: "u",
    isGroup: false,
    isPrivate: true,
    message: [{ type: "text", text: "hi" }],
    msg: "hi",
    sender: { nickname: "U" },
  }

  const normal = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  await normal.run({ event: { ...baseEvent }, userMsg: "hi", isAmbient: false, reply })
  const forwarded = calls.sent.find(c => Array.isArray(c.msg))
  assert.ok(forwarded, "普通对话应转发过程")
  assert.equal(forwarded.msg[0], "思考")
  assert.ok(forwarded.msg.at(-1).startsWith("Token: "))

  calls.sent.length = 0
  const injected = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  await injected.run({ event: { ...baseEvent, _injected: true, _inject_source: "agent" }, userMsg: "hi", isAmbient: false, reply })
  assert.equal(calls.sent.length, 1, "注入唤醒只发正文，不转发过程")
  assert.equal(calls.sent[0].msg, "你好")
})

test("dialogue: 跨群消息排队，不继承另一群的工具结果或回复目标", async () => {
  let releaseTool
  const toolGate = new Promise(resolve => (releaseTool = resolve))
  let toolStarted
  const toolStartedP = new Promise(resolve => (toolStarted = resolve))
  let calls = 0
  const seen = []
  const provider = {
    async chat(messages) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }
      return { content: "最终回复" }
    },
  }
  let persisted
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      persisted = msgs
    },
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "slow", parameters: {} } }],
    execute: async name => {
      toolStarted()
      await toolGate
      return { name, result: "工具结果" }
    },
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const sentA = []
  const sentB = []
  const mkEvent = (gid, text) => ({ self_id: "s", user_id: "u", group_id: gid, group_name: gid, isGroup: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } })

  const first = dialogue.run({ event: mkEvent("gA", "第一条"), userMsg: "第一条", isAmbient: false, reply: async msg => sentA.push(msg) })
  await toolStartedP
  const next = dialogue.run({ event: mkEvent("gB", "第二条"), userMsg: "第二条", isAmbient: false, reply: async msg => sentB.push(msg) })
  assert.equal(calls, 1)
  releaseTool()
  await Promise.all([first, next])
  assert.equal(calls, 3)
  assert.deepEqual(sentA, ["最终回复"])
  assert.deepEqual(sentB, ["最终回复"])
  assert.deepEqual(
    persisted.map(m => m.role),
    ["user", "assistant"],
  )
  assert.equal(
    seen[1].some(m => m.content === "第二条"),
    false,
  )
  assert.equal(
    seen[2].some(m => m.content === "第一条" || m.role === "tool"),
    false,
  )
  assert.match(seen[2].find(m => m.content === "第二条")[RUNTIME_CONTEXT], /gB/)
})

test("dialogue: 追加消息与工具返回同时发生时消息不丢失", async () => {
  let releaseTool
  const toolGate = new Promise(resolve => (releaseTool = resolve))
  let toolStarted
  const toolStartedP = new Promise(resolve => (toolStarted = resolve))
  let calls = 0
  const seen = []
  const provider = {
    async chat(messages) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }
      return { content: "最终回复" }
    },
  }
  let persisted
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      persisted = msgs
    },
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "slow", parameters: {} } }],
    execute: async name => {
      toolStarted()
      await toolGate
      return { name, result: "工具结果" }
    },
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const mkEvent = (gid, text) => ({ self_id: "s", user_id: "u", group_id: gid, group_name: gid, isGroup: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } })

  const first = dialogue.run({ event: mkEvent("gA", "第一条"), userMsg: "第一条", isAmbient: false, reply: async () => {} })
  await toolStartedP
  // 不 await 追加调用，紧接着放行工具，制造 drain 与追加入队的竞态
  const appended = dialogue.run({ event: mkEvent("gA", "第二条"), userMsg: "第二条", isAmbient: false, reply: async () => {} })
  releaseTool()
  await Promise.all([first, appended])

  assert.deepEqual(
    persisted.filter(m => m.role === "user").map(m => m.content),
    ["第一条", "第二条"],
    "追加消息没有被 drain 竞态丢掉",
  )
  assert.ok(
    seen[1].some(m => m.content === "第二条"),
    "下一次模型请求包含追加消息",
  )
})

test("dialogue: 旁听触发不打断进行中的对话，也不继承其上下文", async () => {
  let release
  const gate = new Promise(resolve => (release = resolve))
  let started
  const startedP = new Promise(resolve => (started = resolve))
  let calls = 0
  const seen = []
  const provider = {
    async chat(messages) {
      calls++
      seen.push(messages)
      started()
      await gate
      return { content: "主对话回复" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const sent = []
  const reply = async msg => sent.push(msg)
  const privateEvent = { self_id: "s", user_id: "u", isPrivate: true, message: [{ type: "text", text: "私密内容" }], msg: "私密内容", sender: { nickname: "U" } }
  const groupEvent = { self_id: "s", user_id: "u", group_id: "g", isGroup: true, message: [{ type: "text", text: "群聊内容" }], msg: "群聊内容", sender: { nickname: "U" } }

  const first = dialogue.run({ event: privateEvent, userMsg: "私密内容", isAmbient: false, reply })
  await startedP
  const ambient = await dialogue.run({ event: groupEvent, userMsg: "旁听消息", isAmbient: true, reply })
  assert.equal(ambient, false, "旁听触发直接跳过")
  assert.equal(calls, 1, "没有发起旁听请求")
  assert.equal(
    seen[0].some(m => String(m.content || "").includes("旁听消息")),
    false,
    "主对话请求未被旁听消息污染",
  )
  release()
  await first
  assert.deepEqual(sent, ["主对话回复"], "主对话未被打断")
})

test("dialogue: 工具执行中同群多次插话均合并进本轮", async () => {
  let releaseTool
  const toolGate = new Promise(resolve => (releaseTool = resolve))
  let toolStarted
  const toolStartedP = new Promise(resolve => (toolStarted = resolve))
  let calls = 0
  const seen = []
  const provider = {
    async chat(messages) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "slow", arguments: "{}" } }] }
      return { content: "最终回复" }
    },
  }
  let persisted
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async (sid, msgs) => {
      persisted = msgs
    },
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "slow", parameters: {} } }],
    execute: async name => {
      toolStarted()
      await toolGate
      return { name, result: "工具结果" }
    },
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const reply = async () => {}
  const mkEvent = (gid, text) => ({ self_id: "s", user_id: "u", group_id: gid, group_name: gid, isGroup: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } })

  const first = dialogue.run({ event: mkEvent("gA", "第一条"), userMsg: "第一条", isAmbient: false, reply })
  await toolStartedP
  const same = await dialogue.run({ event: mkEvent("gA", "第二条"), userMsg: "第二条", isAmbient: false, reply })
  assert.equal(same, false, "同群消息追加")
  const third = await dialogue.run({ event: mkEvent("gA", "第三条"), userMsg: "第三条", isAmbient: false, reply })
  assert.equal(third, false, "同群第三条也追加")
  releaseTool()
  await first

  assert.equal(calls, 2, "两次追加都没有打断本轮")
  assert.deepEqual(
    persisted.filter(m => m.role === "user").map(m => m.content),
    ["第一条", "第二条", "第三条"],
    "两条追加消息都保留",
  )
  assert.deepEqual(
    persisted.map(m => m.role),
    ["user", "assistant", "tool", "user", "user", "assistant"],
  )
  assert.equal(seen[1].find(m => m.content === "第一条")[CURRENT_TURN], undefined, "已暂存 user 恢复前缀")
  assert.equal(seen[1].find(m => m.content === "第二条")[CURRENT_TURN], undefined, "较早的追加 user 恢复前缀")
  assert.equal(seen[1].find(m => m.content === "第三条")[CURRENT_TURN], true, "最新 user 携带环境上下文")
})

test("dialogue: 打断合并时丢弃旧请求的轮次状态栏", async () => {
  let calls = 0
  const seen = []
  let secondStarted
  const secondStartedP = new Promise(resolve => (secondStarted = resolve))
  const provider = {
    async chat(messages, opts) {
      calls++
      seen.push(messages)
      if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] }
      if (calls === 2) {
        secondStarted()
        await new Promise((resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"))
          if (opts.signal.aborted) abort()
          else opts.signal.addEventListener("abort", abort, { once: true })
        })
      }
      return { content: "最终回复" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = {
    getDefinitions: () => [{ type: "function", function: { name: "f", parameters: {} } }],
    execute: async name => ({ name, result: "工具结果" }),
  }
  const skills = { list: async () => [], get: async () => null }
  const config = { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } }
  const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: new RequestScheduler(), config, redis: {} })
  const reply = async () => {}
  const mkEvent = (gid, text) => ({ self_id: "s", user_id: "u", group_id: gid, group_name: gid, isGroup: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } })

  const first = dialogue.run({ event: mkEvent("gA", "第一条"), userMsg: "第一条", isAmbient: false, reply })
  await secondStartedP
  const second = dialogue.run({ event: mkEvent("gA", "第二条"), userMsg: "第二条", isAmbient: false, reply })
  await Promise.all([first, second])

  const carriedTool = seen[2].find(m => m.role === "tool")
  assert.ok(carriedTool, "新请求保留工具结果")
  assert.equal(carriedTool.content, "工具结果")
  assert.equal(carriedTool[STATUS_BAR], undefined, "旧状态栏不随合并进入新请求")
})

test("dialogue: 使用 API 返回的输入 token 与摘要上下文", async () => {
  const seen = []
  const appendCalls = []
  const provider = {
    async chat(messages, opts) {
      seen.push(messages)
      return { content: "ok", usage: { prompt_tokens: 1000 } }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "trim" }),
    getMessages: async (_self_id, _user_id) => ({ messages: [{ role: "user", content: "旧消息" }], summary: "旧摘要" }),
    getContextModelMessages: async () => [{ role: "user", content: "旧消息" }],
    appendRound: async (_sid, msgs, opts) => {
      appendCalls.push({ msgs, opts })
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } },
    redis: {},
  })

  const text = "你好"
  const event = { self_id: "s", user_id: "trim", isGroup: false, isPrivate: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } }
  const reply = async () => {}

  await dialogue.run({ event, userMsg: text, isAmbient: false, reply })

  assert.ok(
    seen[0].some(m => m.role === "user" && m.content.includes("旧消息")),
    "请求保留加载的上下文历史",
  )
  assert.ok(
    seen[0].some(m => m.role === "user"),
    "请求保留 user 消息",
  )
  assert.equal(appendCalls.length, 1)
  assert.ok(appendCalls[0].opts.contextMsgs, "实际上下文以 localPending 落盘")
})

test("dialogue: 轮末压缩在回复之后触发，下一轮先等待压缩", async () => {
  const events = []
  let compaction = null
  const provider = {
    async chat() {
      return { content: "ok", usage: { prompt_tokens: 1000 } }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "post" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => events.push("persist"),
    awaitCompaction: async () => {
      if (compaction) events.push("await")
      return compaction
    },
    beginCompaction: (_s, _u, promise) => {
      events.push("begin")
      compaction = promise
      return promise
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], front_context_window_k: 0.5, model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "post", isGroup: false, isPrivate: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" } }
  const reply = async () => events.push("reply")

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply })
  assert.deepEqual(events, ["begin", "persist", "reply"], "落盘前先登记压缩屏障，落盘后压缩，回复不等待压缩")

  events.length = 0
  await dialogue.run({ event, userMsg: "again", isAmbient: false, reply })
  assert.equal(events[0], "await", "下一轮先等待压缩完成")
})

test("dialogue: 落盘期间触发的新对话也等待压缩结束", async () => {
  const persisting = Promise.withResolvers()
  const releasePersist = Promise.withResolvers()
  let persistCalls = 0
  let getMessagesCalls = 0
  let pendingCompaction = null
  const inputs = []
  const history = []
  const provider = {
    async chat(messages) {
      inputs.push(messages.filter(m => m.role !== "system").map(m => m.content))
      return { content: "ok", usage: { prompt_tokens: 1000 } }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "barrier" }),
    getMessages: async () => {
      getMessagesCalls++
      return { messages: history.slice(), summary: "" }
    },
    appendRound: async (_sid, msgs) => {
      persistCalls++
      if (persistCalls === 1) {
        persisting.resolve()
        await releasePersist.promise
      }
      history.push(...msgs)
    },
    beginCompaction: (_s, _u, promise) => {
      pendingCompaction = Promise.resolve(promise)
    },
    awaitCompaction: () => pendingCompaction || Promise.resolve(),
    setSessionTokens: () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], front_context_window_k: 100, model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "barrier", isGroup: false, isPrivate: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" } }
  const reply = async () => {}

  const sending = Promise.withResolvers()
  const runA = dialogue.run({ event, userMsg: "A", isAmbient: false, reply: () => sending.promise })
  await persisting.promise
  const before = getMessagesCalls

  const runB = dialogue.run({ event, userMsg: "B", isAmbient: false, reply })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(getMessagesCalls, before, "压缩屏障未放行时不读取上下文")

  releasePersist.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(getMessagesCalls, before + 1, "下一轮不需要等待上一轮的消息发送完成")
  sending.resolve(true)
  await Promise.all([runA, runB])
  assert.equal(getMessagesCalls, before + 1, "压缩结束后新对话才进入")
  assert.deepEqual(inputs, [["A"], ["A", "ok", "B"]], "已落盘的上一轮不可作为打断内容再次携带")
  assert.deepEqual(
    history.map(m => m.content),
    ["A", "ok", "B", "ok"],
  )
})

test("dialogue: 落盘失败释放屏障并清空本次用量基线，下一轮从原历史继续", async () => {
  let barrier
  let tokens = 0
  const seen = []
  const memory = {
    sessionKey: () => ({}),
    getMessages: async () => ({ messages: [] }),
    beginCompaction: (_, __, p) => {
      barrier = p
    },
    awaitCompaction: () => barrier,
    setSessionTokens: (_, __, n) => {
      tokens = n
    },
    getSessionTokens: () => tokens,
    appendRound: async () => {
      if (seen.length === 1) throw new Error("写入失败")
    },
  }
  const dialogue = createDialogue({
    provider: {
      chat: async msgs => {
        seen.push(msgs.filter(m => m.role === "user").map(m => m.content))
        return { content: "已完成", usage: { total_tokens: 1000 } }
      },
    },
    memory,
    tools: { getDefinitions: () => [] },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
  })
  const run = userMsg => dialogue.run({ event: { self_id: "s", user_id: "persist", isPrivate: true, message: [] }, userMsg, reply: async () => true })
  await run("第一次")
  await barrier
  assert.equal(tokens, 0)
  await run("第二次")
  assert.deepEqual(seen, [["第一次"], ["第二次"]])
  assert.equal(tokens, 1000)
})

test("dialogue: 旁听不写入主会话 token 计数", async () => {
  let writes = 0
  const provider = {
    async chat() {
      return { content: "ok", usage: { prompt_tokens: 1000 } }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "ambient" }),
    getGroupMessages: () => [],
    appendGroupRound() {},
    getSessionTokens: () => 999,
    setSessionTokens: () => {
      writes++
    },
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "ambient", group_id: "g", group_name: "G", isGroup: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" } }

  event.group = { getChatHistory: async () => [event] }
  assert.equal(await dialogue.run({ event, userMsg: "hi", isAmbient: true, reply: async () => true }), true)
  assert.equal(writes, 0, "旁听不覆盖主会话 token 计数")
})

test("dialogue: 轮末压缩不阻塞回复", async () => {
  let release
  const hanging = new Promise(r => {
    release = r
  })
  let replied = false
  let begun = false
  const provider = {
    async chat() {
      return { content: "ok", usage: { prompt_tokens: 1000 } }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "nonblock" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
    beginCompaction: () => {
      begun = true
      return hanging
    },
    awaitCompaction: () => (begun ? hanging : Promise.resolve()),
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], front_context_window_k: 0.5, model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "nonblock", isGroup: false, isPrivate: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" } }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async () => (replied = true) })
  assert.equal(replied, true, "回复不被压缩阻塞")
  release()
})

test("dialogue: 不同会话的注入消息排队，不跨会话合并", async () => {
  const calls = { sentA: [], sentB: [], seen: [] }
  let releaseA
  const gateA = new Promise(resolve => (releaseA = resolve))
  let startedA
  const startedAP = new Promise(resolve => (startedA = resolve))
  const provider = {
    async chat(messages) {
      calls.seen.push(messages)
      if (messages.some(m => m.content === "A任务")) {
        startedA()
        await gateA
        return { content: "A结果" }
      }
      return { content: "B结果" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const mkEvent = (gid, text) => ({ self_id: "s", user_id: "u", group_id: gid, group_name: gid, isGroup: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" }, _injected: true, _inject_source: "agent" })

  const first = dialogue.run({ event: mkEvent("gA", "A任务"), userMsg: "A任务", isAmbient: false, reply: async msg => calls.sentA.push(msg) })
  await startedAP
  const second = dialogue.run({ event: mkEvent("gB", "B任务"), userMsg: "B任务", isAmbient: false, reply: async msg => calls.sentB.push(msg) })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(calls.sentB, [], "第二个会话应等待第一个注入结束")
  releaseA()
  await Promise.all([first, second])

  assert.deepEqual(calls.sentA, ["A结果"])
  assert.deepEqual(calls.sentB, ["B结果"])
  const bMessages = calls.seen.find(messages => messages.some(m => m.content === "B任务"))
  assert.equal(
    bMessages.some(m => m.content === "A任务"),
    false,
    "B 请求不应携带 A 会话的注入内容",
  )
})

test("dialogue: 发送返回 error 时投递标记为未发送", async () => {
  const provider = {
    async chat() {
      return { content: "你好" }
    },
  }
  const memory = {
    sessionKey: () => ({ self_id: "s", user_id: "u" }),
    getMessages: async () => ({ messages: [], summary: "" }),
    appendRound: async () => {},
  }
  const tools = { getDefinitions: () => [], execute: async () => ({}) }
  const skills = { list: async () => [], get: async () => null }
  const dialogue = createDialogue({
    provider,
    memory,
    tools,
    skills,
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "test", model: "test-model" }], model_config: "test", adapter: "gemini" } },
    redis: {},
  })
  const event = { self_id: "s", user_id: "u", isGroup: false, isPrivate: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" }, _delivery: { sent: false, error: null } }

  await dialogue.run({ event, userMsg: "hi", isAmbient: false, reply: async () => ({ error: [new Error("send failed")] }) })
  assert.equal(event._delivery.sent, false)
  assert.equal(event._delivery.error, "not_sent")
})

test("dialogue: 模型阶段与准备阶段连续抢占，携带消息的引用背景不丢失", async () => {
  const entered = Promise.withResolvers()
  const requests = []
  const dialogue = createDialogue({
    provider: {
      chat: async (messages, { signal }) => {
        requests.push(messages)
        if (requests.length === 1) {
          entered.resolve()
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
        }
        return { content: "收到" }
      },
    },
    memory: { sessionKey: () => ({}), getMessages: async () => ({}), appendRound: async () => {} },
    tools: { getDefinitions: () => [] },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
  })
  const run = (userMsg, extra = {}) => dialogue.run({ event: { self_id: "s", user_id: "u", group_id: "g", isGroup: true, message: [], ...extra }, userMsg, reply: async () => true })
  const first = run("X", { reply_id: "7", getReply: async () => ({ message_id: "7", group_id: "g", sender: { user_id: "u" }, message: "最初的引用" }) })
  await entered.promise
  await Promise.all([first, run("A"), run("B")])
  const users = requests.at(-1).filter(m => m.role === "user")
  assert.deepEqual(
    users.map(m => m.content),
    ["X", "A", "B"],
  )
  assert.match(users.at(-1)[RUNTIME_CONTEXT], /最初的引用/)
})

for (const [name, second] of [
  ["模型请求失败", () => ({ failed: true })],
  ["模型连接异常", () => Promise.reject(new Error("连接中断"))],
]) {
  test(`dialogue: 工具执行后${name}仍落盘已执行的工具记录`, async () => {
    let calls = 0
    let retryMessages
    const stored = []
    const sent = []
    const dialogue = createDialogue({
      provider: {
        chat: async messages => {
          calls++
          if (calls === 1) return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] }
          if (calls === 2) return second()
          retryMessages = messages
          return { content: "已恢复" }
        },
      },
      memory: {
        sessionKey: () => ({ self_id: "s", user_id: "u" }),
        getMessages: async () => ({ messages: stored[0] || [], summary: "" }),
        appendRound: async (_, messages) => {
          stored.push(messages)
        },
      },
      tools: { getDefinitions: () => [], execute: async () => ({ result: "工具结果" }) },
      skills: { list: async () => [] },
      scheduler: new RequestScheduler(),
      config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
    })
    const event = { self_id: "s", user_id: "u", isPrivate: true, message: [{ type: "text", text: "执行操作" }], msg: "执行操作", sender: { nickname: "U" } }
    await dialogue.run({ event, userMsg: "执行操作", reply: async (msg, quote) => sent.push({ msg, quote }) })
    assert.equal(stored.length, 1, "失败轮次只落盘一次")
    assert.deepEqual(
      stored[0].map(m => m.role),
      ["user", "assistant", "tool"],
    )
    assert.equal(stored[0][0].content, "执行操作")
    assert.equal(stored[0][2].content, "工具结果")
    assert.match(sent[0].msg, /请求失败|休息/)
    await dialogue.run({ event, userMsg: "继续", reply: async (msg, quote) => sent.push({ msg, quote }) })
    assert.equal(stored.length, 2)
    assert.ok(
      retryMessages.some(m => m.role === "tool" && m.content === "工具结果"),
      "下一轮仍能读到上次工具执行记录",
    )
    assert.equal(sent.at(-1).msg, "已恢复")
  })
}

test("dialogue: 分条回复部分失败不算投递成功", async t => {
  const timeout = setTimeout
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => timeout(fn, ms >= 1000 && ms < 2000 ? 0 : ms, ...args))
  let parts = 0
  const dialogue = createDialogue({
    provider: { chat: async () => ({ content: "第一段\n\n第二段" }) },
    memory: { sessionKey: () => "s:u", getMessages: async () => ({}), appendRound: async () => {} },
    tools: { getDefinitions: () => [] },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini", auto_split_max_chars: 200 } },
  })
  const event = { self_id: "s", user_id: "u", isGroup: false, isPrivate: true, message: [{ type: "text", text: "hi" }], msg: "hi", sender: { nickname: "U" }, _delivery: { sent: false, error: null } }
  const result = await dialogue.run({
    event,
    userMsg: "hi",
    reply: async () => (++parts === 2 ? { error: [new Error("第二段发送失败")] } : true),
  })
  assert.equal(result, false)
  assert.equal(parts, 2)
  assert.equal(event._delivery.sent, false)
  assert.equal(event._delivery.error, "partial_sent")
})

test("dialogue: 同一用户连续回复按轮次有序发送", async () => {
  const aStarted = Promise.withResolvers()
  const bStored = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  const order = []
  const dialogue = createDialogue({
    provider: { chat: async messages => ({ content: messages.some(m => m.content === "A") ? "答复A" : "答复B" }) },
    memory: {
      sessionKey: () => ({ self_id: "s", user_id: "order" }),
      getMessages: async () => ({ messages: [], summary: "" }),
      appendRound: async (_, messages) => {
        if (messages.some(m => m.content === "B")) bStored.resolve()
      },
    },
    tools: { getDefinitions: () => [] },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
  })
  const mkEvent = text => ({ self_id: "s", user_id: "order", isPrivate: true, message: [{ type: "text", text }], msg: text, sender: { nickname: "U" } })
  const replyA = async () => {
    order.push("A")
    aStarted.resolve()
    await releaseA.promise
    return true
  }
  const replyB = async () => {
    order.push("B")
    return true
  }
  const first = dialogue.run({ event: mkEvent("A"), userMsg: "A", reply: replyA })
  await aStarted.promise
  const second = dialogue.run({ event: mkEvent("B"), userMsg: "B", reply: replyB })
  await bStored.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ["A"], "上一轮发送未完成时下一轮不插队")
  releaseA.resolve()
  await Promise.all([first, second])
  assert.deepEqual(order, ["A", "B"])
})

test("dialogue: 工具直接发送进入同一会话发送队列", async () => {
  const aStarted = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  const toolStarted = Promise.withResolvers()
  const order = []
  const dialogue = createDialogue({
    provider: {
      chat: async messages => {
        const last = messages.at(-1)
        if (last.role === "user" && last.content === "A") return { content: "答复A" }
        if (last.role === "user" && last.content === "B") return { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "send_tool", arguments: "{}" } }] }
        return { content: "答复B" }
      },
    },
    memory: { sessionKey: () => ({ self_id: "s", user_id: "queue" }), getMessages: async () => ({ messages: [], summary: "" }), appendRound: async () => {} },
    tools: {
      getDefinitions: () => [],
      execute: async (name, args, ctx) => {
        toolStarted.resolve()
        await ctx.enqueueSend(() => ctx.event.reply("工具消息"))
        return { result: "已发送" }
      },
    },
    skills: { list: async () => [] },
    scheduler: new RequestScheduler(),
    config: { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } },
  })
  const mkEvent = text => ({
    self_id: "s",
    user_id: "queue",
    isPrivate: true,
    message: [{ type: "text", text }],
    msg: text,
    sender: { nickname: "U" },
    reply: async msg => {
      order.push(String(msg))
      return true
    },
  })
  const replyA = async () => {
    order.push("A")
    aStarted.resolve()
    await releaseA.promise
    return true
  }
  const replyB = async () => {
    order.push("答复B")
    return true
  }
  const first = dialogue.run({ event: mkEvent("A"), userMsg: "A", reply: replyA })
  await aStarted.promise
  const second = dialogue.run({ event: mkEvent("B"), userMsg: "B", reply: replyB })
  await toolStarted.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ["A"], "工具发送也等待上一轮回复发送完成")
  releaseA.resolve()
  await Promise.all([first, second])
  assert.deepEqual(order, ["A", "工具消息", "答复B"])
})
