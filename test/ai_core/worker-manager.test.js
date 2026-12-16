import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { createWorkerManager } from "../../lib/ai_core/worker/manager.js"
import registry, { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/SubagentTool.js"
import "../../lib/ai_core/tools/builtin/WorkerFinishTool.js"
import "../../lib/ai_core/tools/builtin/RequestInputTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

/** 测试用配置 */
function makeConfig(worker = {}) {
  return {
    aigc: {
      enable: true,
      model_config: "fake",
      adapter: "gemini",
      max_tool_rounds: 30,
      models: [{ name: "fake", model: "fake", max_output_tokens: 1_000 }],
      worker: { enable: true, max_turns: 10, timeout_ms: 30_000, max_concurrent: 2, max_per_user: 1, retention_days: 7, ...worker },
    },
    master: {},
  }
}

/** 测试用工具集 */
function makeTools({ finish } = {}) {
  return {
    getDefinitions: () => [],
    isNative: () => true,
    catalog: () => [],
    tools: new Map(),
    execute: async (name, args, ctx) => {
      if (name === "worker_finish") {
        ctx.workerState.outcome = { status: args.status, user_summary: args.user_summary, detail: args.detail || "" }
        return { name, result: "任务已结束" }
      }
      if (name === "request_input") {
        ctx.workerState.outcome = { status: "need_input", user_summary: args.question, detail: "" }
        return { name, result: "已向用户提问，任务暂停" }
      }
      if (finish) return finish(name, args, ctx)
      return { name, result: "ok" }
    },
  }
}

function makeSkills() {
  return { list: async () => [] }
}

/** 简单的通知队列，避免测试里轮询投递状态 */
function makeInbox() {
  const items = []
  const waiters = []
  return {
    push(item) {
      const waiter = waiters.shift()
      if (waiter) waiter(item)
      else items.push(item)
    },
    next() {
      if (items.length) return Promise.resolve(items.shift())
      return new Promise(resolve => waiters.push(resolve))
    },
  }
}

async function waitFor(fn, predicate, timeout = 1500) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = await fn()
    if (predicate(value)) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error("waitFor timeout")
}

const privateEvent = { self_id: "9", user_id: "1", isGroup: false, isPrivate: true, isMaster: false }

test("worker: 同步收取子代理结果，子代理按自身清单使用无状态工具，禁止嵌套派发、会话、插件和生命周期工具", async t => {
  const database = new Database(":memory:")
  t.after(() => database.close())
  const tools = new ToolRegistry()
  for (const name of ["worker_finish", "request_input", "subagent"]) tools.register(registry.tools.get(name))
  const executed = []
  const probes = { lookup: { source: "mcp:demo" }, direct: { requiresSession: true }, plugin: { source: "plugin:demo" }, lifecycle: { requiresWorker: true }, forbidden: {}, worker_task: {} }
  for (const [name, attrs] of Object.entries(probes)) {
    tools.register({
      name,
      ...attrs,
      execute: async () => {
        executed.push(name)
        return "调用成功"
      },
    })
  }
  const names = [...tools.tools.keys()]
  const config = makeConfig({ tools: [] })
  config.aigc.subagents = [{ name: "helper", scope: "all", background: true, prompt: "核实", tools: names }]
  const calls = []
  const call = (name, args = {}) => ({ id: "id_" + name, function: { name, arguments: JSON.stringify(args) } })
  const provider = {
    chat: async (messages, { channel, tools }) => {
      calls.push({ channel, messages, names: tools.map(d => d.function.name) })
      if (channel === "worker") {
        if (messages.at(-1).role === "user") return { tool_calls: [call("subagent", { name: "helper", task: "查证" })] }
        return { tool_calls: [call("worker_finish", { status: "done", user_summary: "汇总：" + messages.at(-1).content })] }
      }
      if (messages.at(-1).role === "user") return { tool_calls: names.map(name => call(name, { status: "failed", user_summary: "越权结束", question: "越权提问" })) }
      return { content: "核实完毕" }
    },
  }
  const notices = []
  const manager = createWorkerManager({ provider, tools, config, inject: async params => notices.push(params) })
  manager.init({ database })
  const { task_id: taskId } = await manager.start({ event: privateEvent, prompt: "汇总" })
  await waitFor(
    () => notices.length,
    count => count > 0,
  )
  assert.deepEqual(
    calls.map(item => item.channel),
    ["worker", "subagent", "subagent", "worker"],
  )
  assert.match(calls[0].messages[0].content, /subagent/)
  assert.match(calls[1].messages[0].content, /后台任务/)
  assert.deepEqual(calls[1].names, ["lookup", "forbidden"])
  assert.deepEqual(executed, ["lookup", "forbidden"])
  const rejected = calls[2].messages.filter(m => m.is_error).map(m => m.name)
  assert.deepEqual(
    rejected,
    names.filter(name => name !== "lookup" && name !== "forbidden"),
  )
  assert.equal(notices.length, 1)
  assert.equal(notices[0].agent_task.task_id, taskId)
  assert.equal(notices[0].text, "汇总：核实完毕")
})

test("worker: 续聊后再次进入同一终态，旧回执不能确认新一轮投递", async t => {
  const database = new Database(":memory:")
  t.after(() => database.close())
  const inbox = makeInbox()
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "已完成" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    inject: () => {
      const delivery = Promise.withResolvers()
      inbox.push(delivery)
      return delivery.promise
    },
  })
  manager.init({ database })
  const event = privateEvent
  const { task_id: taskId } = await manager.start({ event, prompt: "第一轮" })
  const first = await inbox.next()
  await manager.resume({ event, taskId, prompt: "第二轮" })
  const second = await inbox.next()
  first.resolve({ accepted: true, delivered: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await manager.status({ event, taskId })).delivery_status, "pending")
  second.resolve({ accepted: true, delivered: false, deliveryError: "未发出" })
  await new Promise(resolve => setImmediate(resolve))
  const task = await manager.status({ event, taskId })
  assert.equal(task.delivery_status, "failed")
  assert.equal(task.delivery_error, "未发出")
})

test("worker: 完成任务并投递结果", async t => {
  const database = new Database(":memory:")
  const inbox = makeInbox()
  let scans = 0
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "已定位到问题：配置文件第 3 行", finishReason: "stop" }) },
    tools: makeTools(),
    skills: {
      list: async () => {
        scans++
        return []
      },
    },
    config: makeConfig(),
    logger: globalThis.logger,
    inject: params => {
      inbox.push(params)
      return Promise.resolve({ accepted: true })
    },
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "排查配置报错" })
  assert.ok(started.task_id)
  assert.equal(started.task_id.startsWith("t_"), true)

  const notice = await inbox.next()
  assert.equal(scans, 0, "未挂载技能时不读取技能目录")
  assert.match(notice.text, /配置文件第 3 行/)
  assert.equal(notice.source, "agent")
  assert.equal(notice.agent_task.task_id, started.task_id)
  assert.equal(notice.agent_task.status, "done")

  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "done" && value.delivery_status === "delivered",
  )
  assert.match(row.result_summary, /配置文件第 3 行/)
  assert.equal(typeof row.progress?.created_at, "number")
  assert.equal(row.progress.max_turns, 10)
  assert.equal(row.progress.timeout_ms, 30_000)
  assert.equal(row.progress.elapsed_ms >= 0, true)
  assert.equal(row.progress.context_tokens >= 0, true)
})

test("worker: need_input 后 resume 继续执行", async t => {
  const database = new Database(":memory:")
  const inbox = makeInbox()
  const calls = []
  const replies = [
    {
      content: "",
      finishReason: "tool_calls",
      tool_calls: [{ id: "call_1", function: { name: "request_input", arguments: JSON.stringify({ question: "改 dev 还是 prod？" }) } }],
    },
    { content: "已改为 prod，超时 10s", finishReason: "stop" },
  ]
  const manager = createWorkerManager({
    provider: {
      chat: async messages => {
        calls.push(messages)
        return replies.shift() || { content: "已完成", finishReason: "stop" }
      },
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: params => {
      inbox.push(params)
      return Promise.resolve({ accepted: true })
    },
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "改配置" })
  const question = await inbox.next()
  assert.equal(question.agent_task.status, "need_input")
  assert.match(question.text, /dev 还是 prod/)

  const waiting = await manager.status({ event: privateEvent, taskId: started.task_id })
  assert.equal(waiting.status, "need_input")

  await manager.resume({ event: privateEvent, taskId: started.task_id, prompt: "改 prod，超时 10s" })
  const done = await inbox.next()
  assert.equal(done.agent_task.status, "done")
  assert.match(done.text, /已改为 prod/)

  const resumed = calls[1]
  const callIndex = resumed.findIndex(m => m.role === "assistant" && m.tool_calls?.some(tc => tc.id === "call_1"))
  assert.ok(callIndex > 0, "续聊请求应包含之前的 assistant 工具调用")
  assert.equal(resumed[callIndex + 1]?.role, "tool", "挂起前必须闭环工具调用")
  assert.equal(resumed[callIndex + 1]?.tool_call_id, "call_1")
  assert.equal(resumed.at(-1)?.role, "user", "续聊消息追加在已闭环的工具调用之后")
})

test("worker: done 后 resume 追加 user 消息继续", async t => {
  const database = new Database(":memory:")
  const inbox = makeInbox()
  const calls = []
  const replies = [
    { content: "第一段完成", finishReason: "stop" },
    { content: "第二段完成", finishReason: "stop" },
  ]
  const manager = createWorkerManager({
    provider: {
      chat: async messages => {
        calls.push(messages)
        return replies.shift() || { content: "完成", finishReason: "stop" }
      },
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: params => {
      inbox.push(params)
      return Promise.resolve({ accepted: true })
    },
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "第一段任务" })
  const first = await inbox.next()
  assert.equal(first.agent_task.status, "done")

  await manager.resume({ event: privateEvent, taskId: started.task_id, prompt: "顺便把超时改成 10s" })
  const second = await inbox.next()
  assert.equal(second.agent_task.status, "done")

  const resumed = calls[1]
  assert.equal(resumed.at(-1)?.role, "user")
  assert.match(resumed.at(-1)?.content || "", /顺便把超时改成 10s/)
  assert.ok(!resumed.at(-2)?.tool_calls, "已完成的任务没有未闭环工具调用")
})

test("worker: 任务只能由创建会话查看和取消", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => new Promise(() => {}) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "慢任务" })
  await assert.rejects(() => manager.status({ event: { ...privateEvent, user_id: "2" }, taskId: started.task_id }), /不存在或无权访问/)
  await assert.rejects(() => manager.status({ event: { ...privateEvent, group_id: "100", isGroup: true, isPrivate: false }, taskId: started.task_id }), /不存在或无权访问/)
})

test("worker: 取消运行中的任务", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: {
      chat: (messages, opts) =>
        new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true })
        }),
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "需要取消的任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "running",
  )
  const cancelled = await manager.cancel({ event: privateEvent, taskId: started.task_id })
  assert.equal(cancelled.status, "cancelled")
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "cancelled",
  )
  assert.equal(row.status, "cancelled")
})

test("worker: 结束对话取消该会话任务", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => new Promise(() => {}) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "慢任务" })
  const count = manager.cancelByUser({ event: privateEvent })
  assert.equal(count, 1)
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "cancelled",
  )
  assert.equal(row.status, "cancelled")
})

test("worker: ensureReady 在 init 失败后补做恢复", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  const original = manager.store.recover
  let calls = 0
  manager.store.recover = (...args) => {
    calls++
    if (calls === 1) throw new Error("recover failed")
    return original.apply(manager.store, args)
  }
  t.after(async () => {
    manager.store.recover = original
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  assert.throws(() => manager.init({ database }), /recover failed/)
  assert.deepEqual(manager.listForSession({ event: privateEvent }), [])
  assert.equal(calls, 2, "ensureReady 应重新执行 init/recover")
})

test("worker: 轮次用尽标记 incomplete", async t => {
  const database = new Database(":memory:")
  const inbox = makeInbox()
  let calls = 0
  const manager = createWorkerManager({
    provider: {
      chat: async (_messages, opts) => {
        calls++
        if (opts?.tool_choice === "none") return { content: "部分结果", finishReason: "stop" }
        return { content: "", finishReason: "tool_calls", tool_calls: [{ id: `c${calls}`, function: { name: "probe", arguments: "{}" } }] }
      },
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig({ max_turns: 10 }),
    logger: globalThis.logger,
    inject: params => {
      inbox.push(params)
      return Promise.resolve({ accepted: true })
    },
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "多轮任务" })
  const notice = await inbox.next()
  assert.equal(notice.agent_task.status, "incomplete")
  assert.match(notice.text, /部分结果/)
  const row = await manager.status({ event: privateEvent, taskId: started.task_id })
  assert.equal(row.status, "incomplete")
})

test("worker: 创建任务失败时回滚并释放名额", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const original = manager.store.appendUserMessage
  manager.store.appendUserMessage = () => {
    throw new Error("append failed")
  }
  try {
    await assert.rejects(() => manager.start({ event: privateEvent, prompt: "任务" }), /创建后台任务失败/)
  } finally {
    manager.store.appendUserMessage = original
  }
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM aigc_worker_task").get().n, 0, "失败后不应留下 queued 记录")

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  assert.ok(started.task_id, "回滚后名额应已释放")
})

test("worker: 单会话并发限制", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => new Promise(() => {}) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig({ max_per_user: 1 }),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  await manager.start({ event: privateEvent, prompt: "第一个任务" })
  await assert.rejects(() => manager.start({ event: privateEvent, prompt: "第二个任务" }), /已有后台任务/)
})

test("worker: 前台未发送回复时标记投递失败", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true, delivered: false, deliveryError: "empty" }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "done" && value.delivery_status === "failed",
  )
  assert.equal(row.delivery_status, "failed")
})

test("worker: 续聊也遵守单会话并发限制", async t => {
  const database = new Database(":memory:")
  const replies = [{ content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "request_input", arguments: JSON.stringify({ question: "要继续吗？" }) } }] }]
  const manager = createWorkerManager({
    provider: {
      chat: async () =>
        replies.shift() ||
        new Promise((resolve, reject) => {
          setTimeout(() => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), 60_000).unref?.()
        }),
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig({ max_per_user: 1 }),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const first = await manager.start({ event: privateEvent, prompt: "任务 A" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: first.task_id }),
    value => value.status === "need_input",
  )

  const second = await manager.start({ event: privateEvent, prompt: "任务 B" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: second.task_id }),
    value => value.status === "running",
  )

  await assert.rejects(() => manager.resume({ event: privateEvent, taskId: first.task_id, prompt: "继续" }), /已有后台任务/)
})

test("worker: 每轮工具结束后落盘", async t => {
  const database = new Database(":memory:")
  let calls = 0
  const manager = createWorkerManager({
    provider: {
      chat: async (messages, opts) => {
        calls++
        if (calls === 1) return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "probe", arguments: "{}" } }] }
        await new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true })
        })
      },
    },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "多轮任务" })
  const saved = await waitFor(
    () => manager.store.loadMessages(manager.store.get(started.task_id)),
    value => value.messages.at(-1)?.role === "tool",
  )
  assert.equal(saved.messages.at(-1).content, "ok")
  await manager.cancel({ event: privateEvent, taskId: started.task_id })
})

test("worker: 合成事件只保留身份，不继承会话交互能力", async t => {
  const database = new Database(":memory:")
  let step = 0
  const seen = {}
  const manager = createWorkerManager({
    provider: {
      chat: async () => {
        step++
        if (step === 1) return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "probe_session", arguments: "{}" } }] }
        return { content: "完成", finishReason: "stop" }
      },
    },
    tools: makeTools({
      finish: async (name, args, ctx) => {
        if (name !== "probe_session") return { name, result: "ok" }
        seen.self = ctx.event.self_id
        seen.user = ctx.event.user_id
        seen.groupId = ctx.event.group_id
        seen.group = !!ctx.event.group
        seen.reply = typeof ctx.event.reply
        seen.master = ctx.event.isMaster
        return { name, result: "ok" }
      },
    }),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const event = { self_id: "9", user_id: "1", isGroup: true, group_id: "100", isMaster: false }
  const started = await manager.start({ event, prompt: "边界任务" })
  await waitFor(
    () => manager.status({ event, taskId: started.task_id }),
    value => value.status === "done",
  )
  assert.equal(seen.self, "9")
  assert.equal(seen.user, "1")
  assert.equal(seen.groupId, "100")
  assert.equal(seen.group, false)
  assert.equal(seen.reply, "undefined")
  assert.equal(seen.master, true, "后台是内部执行器，不继承会话权限")
})

test("worker: 中断时丢弃没有结果的 tool_call", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: {
      chat: async messages => {
        if (messages.some(m => m.role === "tool")) return { content: "完成", finishReason: "stop" }
        return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "slow", arguments: "{}" } }] }
      },
    },
    tools: {
      getDefinitions: () => [],
      isNative: () => true,
      catalog: () => [],
      tools: new Map(),
      execute: async (name, args, ctx) => {
        if (name === "slow") {
          await new Promise((resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true })
          })
        }
        return { name, result: "ok" }
      },
    },
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "慢工具任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "running",
  )
  await new Promise(resolve => setTimeout(resolve, 30))
  await manager.cancel({ event: privateEvent, taskId: started.task_id })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "cancelled",
  )

  const row = manager.store.get(started.task_id)
  const { messages } = manager.store.loadMessages(row)
  assert.equal(messages.at(-1)?.role, "user", "中断后不应留下没有结果的 tool_call")
})

test("worker: 被合并中止的投递保持 pending 而不是 failed", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true, delivered: false, deliveryError: "aborted" }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "done" && value.delivery_status === "pending",
  )
  assert.equal(row.delivery_status, "pending")
})

test("worker: cancel 可忽略终态任务的未投递提示", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: false, reason: "trigger_rejected" }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "done" && value.delivery_status === "failed",
  )

  const dismissed = await manager.cancel({ event: privateEvent, taskId: started.task_id })
  assert.equal(dismissed.status, "done", "取消终态任务只忽略投递，不改变结果状态")
  assert.equal(dismissed.delivery_status, "delivered")
})

test("worker: 结束对话清除该会话任务数据", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "done",
  )
  const removed = await manager.clearByUser({ event: privateEvent })
  assert.equal(removed, 1)
  assert.equal(manager.store.get(started.task_id), null)
})

test("worker: retention 为 0 时不清理", async t => {
  const database = new Database(":memory:")
  const config = makeConfig({ retention_days: 0 })
  config.bot = { context_retention_days: 0 }
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config,
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  manager.store.create({ task_id: "old", self_id: "9", user_id: "1", group_id: null, status: "done", prompt: "旧任务" })
  database.prepare("UPDATE aigc_worker_task SET updated_at = ? WHERE task_id = ?").run(Date.now() - 10 * 86400000, "old")
  assert.equal(await manager.prune(), 0)
  assert.ok(manager.store.get("old"))
})

test("worker: retention 为 0 时不跟随 bot 保留期", async t => {
  const database = new Database(":memory:")
  const config = makeConfig({ retention_days: 0 })
  config.bot = { context_retention_days: 30 }
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "完成结果", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config,
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  manager.store.create({ task_id: "old", self_id: "9", user_id: "1", group_id: null, status: "done", prompt: "旧任务" })
  database.prepare("UPDATE aigc_worker_task SET updated_at = ? WHERE task_id = ?").run(Date.now() - 40 * 86400000, "old")
  assert.equal(await manager.prune(), 0)
  assert.ok(manager.store.get("old"))
})

test("worker: 重复 init 不把运行中的任务标记为中断", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => new Promise(() => {}) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "慢任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "running",
  )
  manager.init()
  const row = await manager.status({ event: privateEvent, taskId: started.task_id })
  assert.equal(row.status, "running")
})

test("worker: [NO_REPLY] 视为失败而不是完成", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: { chat: async () => ({ content: "[NO_REPLY]", finishReason: "stop" }) },
    tools: makeTools(),
    skills: makeSkills(),
    config: makeConfig(),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const started = await manager.start({ event: privateEvent, prompt: "任务" })
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: started.task_id }),
    value => value.status === "failed",
  )
  assert.match(row.result_summary, /没有返回结果/)
})

test("worker: 取消不感知 signal 的工具后仍释放并发槽位", async t => {
  const database = new Database(":memory:")
  const manager = createWorkerManager({
    provider: {
      chat: async messages => {
        const text = messages.map(m => m.content || "").join("\n")
        if (text.includes("挂起任务")) return { content: "", finishReason: "tool_calls", tool_calls: [{ id: "c1", function: { name: "hang", arguments: "{}" } }] }
        return { content: "第二个任务完成", finishReason: "stop" }
      },
    },
    tools: {
      getDefinitions: () => [],
      tools: new Map(),
      execute: async name => {
        if (name === "hang") return new Promise(() => {})
        return { name, result: "ok" }
      },
    },
    skills: makeSkills(),
    config: makeConfig({ max_concurrent: 1, max_per_user: 1 }),
    logger: globalThis.logger,
    inject: async () => ({ accepted: true }),
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    database.close()
  })

  const first = await manager.start({ event: privateEvent, prompt: "挂起任务" })
  await waitFor(
    () => manager.status({ event: privateEvent, taskId: first.task_id }),
    value => value.status === "running",
  )
  await manager.cancel({ event: privateEvent, taskId: first.task_id })

  const second = await manager.start({ event: privateEvent, prompt: "第二个任务" })
  const row = await waitFor(
    () => manager.status({ event: privateEvent, taskId: second.task_id }),
    value => value.status === "done",
  )
  assert.equal(row.status, "done")
})
