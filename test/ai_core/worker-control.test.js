import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { RUNTIME_CONTEXT, STATUS_BAR } from "../../lib/ai_core/llm/message-builders.js"
import { convertMessages as openai } from "../../lib/ai_core/llm/openai/adapter.js"
import { createWorkerManager } from "../../lib/ai_core/worker/manager.js"
import "../../lib/ai_core/tools/builtin/UpdatePlanTool.js"
import registry, { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/WorkerFinishTool.js"
import "../../lib/ai_core/tools/builtin/RequestInputTool.js"
import "../../lib/ai_core/tools/builtin/WorkerTaskTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
const event = { self_id: "9", user_id: "1", isMaster: true, isPrivate: true }
const call = (name, args = {}) => ({ id: name, function: { name, arguments: JSON.stringify(args) } })
const finish = () => ({ tool_calls: [call("worker_finish", { status: "done", user_summary: "已核对" })] })
function setup(t, chat, probe = async () => "ok", workerOverrides = {}) {
  const database = new Database(":memory:")
  const tools = new ToolRegistry()
  for (const name of ["worker_finish", "request_input", "update_plan"]) tools.register(registry.tools.get(name))
  tools.register({ name: "probe", execute: probe })
  const config = { aigc: { model_config: "test", adapter: "gemini", models: [{ name: "test", model: "test" }], worker: { enable: true, tools: ["probe"], max_concurrent: 1, ...workerOverrides } } }
  const notices = []
  const manager = createWorkerManager({
    provider: { chat },
    tools,
    config,
    inject: async msg => {
      notices.push(msg)
      return { accepted: true, delivered: true }
    },
  })
  manager.init({ database })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(r => setImmediate(r))
    database.close()
  })
  const act = async (action, task_id, prompt) => JSON.parse(await registry.tools.get("worker_task").execute({ action, task_id, prompt }, { event, config, worker: manager }))
  async function wait(taskId, status) {
    for (let i = 0; i < 100; i++) {
      const task = await act("status", taskId)
      if (task.status === status) return task
      await new Promise(r => setTimeout(r, 5))
    }
    assert.fail(JSON.stringify(await act("status", taskId)))
  }
  return { manager, act, wait, notices, database }
}
test("后台纯文本不能确认完成", async t => {
  const { act, wait } = setup(t, async () => ({ content: "准备开始执行" }))
  const task = await act("start", null, "排查")
  const row = await wait(task.task_id, "incomplete")
  assert.match(row.error, /worker_finish/)
})

test("计划独立保存，未完成步骤和伪造回执阻止交付，确认与操作不能混发", async t => {
  let i = 0,
    effects = 0
  const replies = [{ tool_calls: [call("request_input", { question: "确认?" }), call("probe")] }, { tool_calls: [call("update_plan", { steps: [{ step: "核对", status: "in_progress" }] })] }, finish(), { tool_calls: [call("update_plan", { steps: [{ step: "核对", status: "completed", check_id: 7 }] })] }, { tool_calls: [call("probe")] }, { tool_calls: [call("update_plan", { steps: [{ step: "核对", status: "completed", check_id: 1 }] })] }, finish()]
  const errors = []
  const { act, wait } = setup(
    t,
    async messages => {
      if (messages.at(-1).is_error) errors.push(messages.at(-1).content)
      return replies[i++] || { content: "错误" }
    },
    async () => {
      effects++
      return "ok"
    },
  )
  const task = await act("start", null, "核对")
  const row = await wait(task.task_id, "done")
  assert.equal(effects, 1)
  assert.equal(errors.length, 3)
  assert.equal(row.progress.steps[0].check_id, 1)
  assert.equal(row.progress.checks[0].tool, "probe")
})

test("模型阶段追加中断旧请求，工具阶段暂停不丢结果，恢复保持补充顺序", async t => {
  const model = Promise.withResolvers(),
    tool = Promise.withResolvers(),
    release = Promise.withResolvers()
  let calls = 0
  const seen = []
  const { act, wait, manager, notices } = setup(
    t,
    async (messages, opts) => {
      seen.push(messages.map(m => m.content).join("|"))
      if (++calls === 1) {
        model.resolve(opts.signal)
        return new Promise(() => {})
      }
      if (calls === 2) return { tool_calls: [call("probe")] }
      return finish()
    },
    async () => {
      tool.resolve()
      await release.promise
      return "核对工具返回"
    },
  )
  const { task_id: id } = await act("start", null, "初始任务")
  const signal = await model.promise
  await assert.rejects(manager.append({ event: { ...event, user_id: 2 }, taskId: id, prompt: "别人的指令" }), /无权/)
  await act("append", id, "第一次补充")
  await tool.promise
  assert.ok(signal.aborted)
  assert.match(seen[1], /第一次补充/)
  await act("append", id, "第二次补充")
  await act("pause", id)
  release.resolve()
  await wait(id, "paused")
  assert.equal(notices.length, 0)
  await act("resume", id, "继续执行")
  await wait(id, "done")
  assert.match(seen[2], /第一次补充.*核对工具返回.*第二次补充.*继续执行/s)
  assert.equal(notices.length, 1)
})

test("工具失败不能和同批成功相互抵消，保留部分完成状态", async t => {
  let calls = 0
  const { act, wait } = setup(
    t,
    async () => {
      if (++calls === 1) return { tool_calls: [call("probe", { fail: true }), { ...call("probe"), id: "second" }] }
      if (calls === 2) return finish()
      return { tool_calls: [call("worker_finish", { status: "incomplete", user_summary: "失败一项" })] }
    },
    async args => {
      if (args.fail) throw new Error("失败")
      return "成功"
    },
  )
  const task = await act("start", null, "检查两项")
  const row = await wait(task.task_id, "incomplete")
  assert.deepEqual(
    row.progress.checks.map(c => c.ok),
    [false, true],
  )
  assert.equal(row.result_summary, "失败一项")
})

test("排队时暂停与恢复：补充只消费一次、不能跨群干预、释放槽位后复用原任务", async t => {
  const entered = Promise.withResolvers()
  let latest
  const { manager, act, wait } = setup(t, async messages => {
    if (messages.some(m => m.content?.includes("占用槽位"))) {
      entered.resolve()
      return new Promise(() => {})
    }
    latest = messages
      .filter(m => m.role === "user")
      .map(m => m.content)
      .join("|")
    return finish()
  })
  const busy = await manager.start({ event: { ...event, user_id: "busy" }, prompt: "占用槽位" })
  await entered.promise
  const { task_id: id, status } = await act("start", null, "初始")
  assert.equal(status, "queued")
  await assert.rejects(manager.pause({ event: { ...event, isGroup: true, group_id: "g" }, taskId: id }), /无权/)
  await act("append", id, "补充一")
  await act("append", id, "补充二")
  await act("pause", id)
  await wait(id, "paused")
  await manager.cancel({ event: { ...event, user_id: "busy" }, taskId: busy.task_id })
  await act("resume", id)
  const row = await wait(id, "done")
  assert.equal(row.progress.pending_inputs, 0)
  assert.match(latest, /初始.*补充一.*补充二.*继续暂停的任务/s)
  assert.deepEqual(latest.match(/补充[一二]/g), ["补充一", "补充二"])
})

test("计划暂停后重新初始化仍可查询，续聊复用步骤和回执", async t => {
  let step = 0
  const started = Promise.withResolvers()
  const { manager, act, wait, database } = setup(t, async () => {
    if (++step === 1) return { tool_calls: [call("update_plan", { steps: [{ step: "复核", status: "in_progress" }] })] }
    if (step === 2) return { tool_calls: [call("probe")] }
    started.resolve()
    return new Promise(() => {})
  })
  const { task_id: id } = await act("start", null, "检查")
  await started.promise
  await act("pause", id)
  await wait(id, "paused")
  const tools = new ToolRegistry()
  for (const name of ["worker_finish", "update_plan"]) tools.register(registry.tools.get(name))
  let next = 0
  const other = createWorkerManager({ tools, config: { aigc: { model_config: "test", adapter: "gemini", models: [{ name: "test", model: "test" }], worker: { enable: true } } }, provider: { chat: async () => (++next === 1 ? { tool_calls: [call("update_plan", { steps: [{ step: "复核", status: "completed", check_id: 1 }] })] } : finish()) }, inject: async () => ({ accepted: true, delivered: true }) })
  other.init({ database })
  const row = await other.status({ event, taskId: id })
  assert.equal(row.status, "paused")
  assert.equal(row.progress.steps[0].status, "in_progress")
  assert.match(manager.listForSession({ event })[0].progress, /复核/)
  await other.resume({ event, taskId: id })
  assert.equal((await wait(id, "done")).progress.steps[0].status, "completed")
})

test("失败后暂停提问与更新计划都不能代替核验，成功重查后可提交", async t => {
  const actions = [{ tool_calls: [call("probe", { fail: true })] }, { tool_calls: [call("request_input", { question: "继续吗" })] }, { tool_calls: [call("update_plan", { steps: [{ step: "核验", status: "completed", evidence: "已调整计划" }] })] }, finish(), { tool_calls: [call("probe")] }, finish()]
  const requests = []
  const { act, wait } = setup(
    t,
    async messages => {
      requests.push(messages)
      return actions.shift() || { content: "意外结束" }
    },
    async args => {
      if (args.fail) throw new Error("执行出错")
      return "核验通过"
    },
  )
  const { task_id: id } = await act("start", null, "核验")
  await wait(id, "need_input")
  await act("resume", id, "继续")
  const row = await wait(id, "done")
  const env = i => requests[i].find(m => m[RUNTIME_CONTEXT])[RUNTIME_CONTEXT]
  const latestUpdate = i => requests[i].findLast(m => m[STATUS_BAR])?.[STATUS_BAR] || ""
  assert.match(env(2), /普通工具重新核实/)
  assert.match(requests[4].at(-1).content, /整批成功后才能提交 done/)
  assert.match(latestUpdate(1), /普通工具重新核实/)
  assert.doesNotMatch(latestUpdate(5), /普通工具重新核实/)
  assert.equal(row.progress.lastBatchFailed, false)
  assert.match(requests[0][0].content, /\d+\. 多步骤任务先单独调用 update_plan/)
})

test("后台多轮请求保持旧消息与工具定义前缀不变以复用缓存", async t => {
  const requests = []
  let calls = 0
  const { act, wait } = setup(t, async (messages, opts) => {
    requests.push({ messages: openai(messages), tools: opts?.tools || null })
    if (++calls < 3) return { tool_calls: [call("probe")] }
    return finish()
  })
  const task = await act("start", null, "缓存前缀")
  await wait(task.task_id, "done")
  assert.equal(requests.length, 3)
  for (let i = 1; i < requests.length; i++) {
    assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages)
    assert.deepEqual(requests[i].tools, requests[i - 1].tools)
  }
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /<task_progress/)
  const toolText = requests[1].messages
    .at(-1)
    .content.map(part => part.text)
    .join("\n")
  assert.match(toolText, /<task_progress[\s\S]*<check id="1" tool="probe" ok="true"\/>/)
})

test("后台提交时超过窗口仍立即交付，续聊才压缩已保存的上下文", async t => {
  const calls = []
  const { act, wait, notices, manager } = setup(
    t,
    async (messages, { channel }) => {
      calls.push(channel)
      if (channel === "memory") return { content: "上一轮已核对完成" }
      return { ...finish(), usage: { total_tokens: 12000 } }
    },
    undefined,
    { context_window_k: 10 },
  )
  const { task_id: id } = await act("start", null, "核对")
  const row = await wait(id, "done")
  assert.equal(row.delivery_status, "delivered")
  assert.equal(notices[0].text, "已核对")
  assert.deepEqual(calls, ["worker"])
  assert.equal(manager.store.loadMessages(manager.store.get(id)).messages.at(-1).name, "worker_finish")
  await act("resume", id, "继续核对")
  await wait(id, "done")
  assert.deepEqual(calls, ["worker", "memory", "worker"])
  assert.equal(manager.store.get(id).context_summary, "上一轮已核对完成")
})

test("暂停可中止正在进行的上下文压缩模型请求", async t => {
  const summaryStarted = Promise.withResolvers()
  let summarySignal
  let calls = 0
  const { act, wait } = setup(
    t,
    async (messages, opts) => {
      if (opts.channel === "memory") {
        summarySignal = opts.signal
        summaryStarted.resolve()
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
        })
      }
      calls++
      if (calls === 1) return { tool_calls: [call("probe")], usage: { total_tokens: 1000 } }
      return finish()
    },
    async () => "ok",
    { context_window_k: 0.01 },
  )
  const { task_id: id } = await act("start", null, "检查")
  await summaryStarted.promise
  await act("pause", id)
  const row = await wait(id, "paused")
  assert.equal(row.status, "paused")
  assert.ok(summarySignal?.aborted, "暂停应中止压缩摘要请求")
})
