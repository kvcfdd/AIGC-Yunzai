import { buildAssistantMessage, sanitizeAssistantResponse, CURRENT_TURN, STATUS_BAR } from "../llm/message-builders.js"
import { REPLAY_MODEL } from "../llm/model-config.js"
import { createToolContext } from "../tools/tool-context.js"
import { addUsage, emptyUsage } from "../llm/usage.js"
import { clampInt } from "../helpers/number.js"
import { abortable } from "../helpers/abortable.js"
import { createContextWindow } from "./context-window.js"
import { executeToolBatch } from "./tool-batch.js"

/** 工具轮次上限 */
export const getMaxToolRounds = aigc => clampInt(aigc?.max_tool_rounds, 30, 10, 150)

/** 各适配器表示“输出被截断”的 finishReason */
const TRUNCATED_FINISH_REASONS = new Set(["length", "max_tokens", "model_context_window_exceeded", "incomplete", "budget_exceeded", "max_output_tokens"])
const isTruncated = res => TRUNCATED_FINISH_REASONS.has(String(res?.finishReason || "").toLowerCase())

/** 每批工具只计一轮，按本批执行后的剩余轮次提示。 */
export function toolRoundStatusBar(channel, round, maxRounds) {
  const current = round + 1
  const remaining = Math.max(0, maxRounds - current)
  const nearLimit = remaining <= (channel === "subagent" ? 5 : 10)
  if (!nearLimit && current !== 1) return ""

  const lines = [`工具轮次: ${current}/${maxRounds}，剩余轮次: ${remaining}`]
  if (current === 1 && remaining > 0) lines.push("每轮可并行调用多个工具。")
  if (remaining === 0) {
    const finishAction = channel === "worker" ? "直接输出最终任务简报，本轮结束后任务会按未完整完成处理" : channel === "subagent" ? "给出最终结果" : "回复用户"
    lines.push(`你已达到最大工具轮次 (${maxRounds} 轮)。请立即基于已获取的所有信息${finishAction}，不要再调用任何工具。如果信息不足，如实说明已掌握的情况即可。`)
  }
  return `<status_bar>\n${lines.join("\n")}\n</status_bar>`
}

/**
 * 工具调用循环：LLM 回复 → tool_calls 则执行并回传 → 文本则返回。
 * 采用 "API 增量请求，本地全量累积" 架构:
 *  - localPending[]  实际发送给模型并写入实际上下文的记录
 *  - fullPending[]   本轮完整记录，写入只增不减的历史表供定时总结使用
 *  - apiMessages[]   每轮实际发送给 API 的消息
 */
export async function runToolLoop(options) {
  // 每次循环独享临时资源。暂停、异常和取消也会触发释放。
  await using resources = new AsyncDisposableStack()
  const toolState = { resources, channel: options.channel, agentName: options.agentName, injected: !!options.runtime?.injected }
  const { provider, tools, toolServices, event, userMessages, carryMessages, carryFullMessages, buildRuntimeContext, buildRuntimeUpdate, channel, modelConfig, signal, hasSkills = false, onRound, runtime, toolPolicy = null } = options
  const maxRounds = clampInt(options.maxRounds, 30, 0, 150)
  const getToolDefs = () =>
    tools.getDefinitions(null, { worker: !!toolServices?.workerState, config: toolServices?.config, toolPolicy }).filter(t => {
      // 注入的工具实现可能忽略第二个参数，模型可见性也要受策略约束。
      if (t.function?.name === "skill" && !hasSkills) return false
      if (toolPolicy && !toolPolicy.allows(t.function?.name)) return false
      return true
    })

  // 本地全量记录 — 本轮结束时原子写入 SQLite；carryMessages 是上一请求被中断时
  // 已经产生的本轮上下文（user/工具调用/工具返回），中断重发时继续沿用
  const localPending = [...(carryMessages || []), ...userMessages]
  const fullPending = [...(carryFullMessages || carryMessages || []), ...userMessages]
  // 压缩摘要模型调用也登记到 modelController，暂停与追加时能中止等待中的摘要请求
  const summaryProvider = runtime?.interruptOnAppend
    ? {
        ...provider,
        chat: (messages, opts = {}) => {
          const controller = new AbortController()
          runtime.modelController = controller
          const combined = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal
          return abortable(
            Promise.resolve().then(() => provider.chat(messages, { ...opts, signal: combined })),
            combined,
          ).finally(() => {
            if (runtime.modelController === controller) runtime.modelController = null
          })
        },
      }
    : provider
  const context = createContextWindow({ ...options, provider: summaryProvider }, localPending)
  // 只登记一次。压缩与追加都原地修改这两份数组，打断时调度器始终读到最新内容。
  if (runtime) {
    runtime.localPending = localPending
    runtime.fullPending = fullPending
    runtime.maxRounds = maxRounds
    runtime.rounds = 0
  }
  // 只给最后一次真实发言保留当前轮标记，避免插话或工具摘要错领动态环境。
  const syncCurrentTurnUser = () => {
    const lastUser = localPending.findLastIndex(m => m?.role === "user")
    for (let i = 0; i < lastUser; i++) {
      if (localPending[i]?.role === "user") delete localPending[i][CURRENT_TURN]
    }
  }
  syncCurrentTurnUser()
  // 本轮所有 API 调用的 token 用量合计
  const usage = emptyUsage()

  const setPhase = phase => {
    if (runtime) runtime.phase = phase
  }
  // 工具或压缩期间可能连续收到多条插话。等媒体补齐后一次性并入，再统计 token。
  const settleAppends = async pending => {
    try {
      await pending
    } catch (err) {
      logger.warn(`追加消息处理失败: ${err.message}`)
    }
    if (runtime.appendPending === pending) runtime.appendPending = null
    signal?.throwIfAborted()
  }
  const flushAppends = async () => {
    while (runtime?.appendPending) await settleAppends(runtime.appendPending)
    const inputs = runtime?.appendMessages?.splice(0)
    if (!inputs?.length) return
    const list = runtime.prepareAppends ? await runtime.prepareAppends(inputs) : inputs
    signal?.throwIfAborted()
    context.append(list)
    fullPending.push(...list)
    runtime.commitAppends?.(list.length, { ...context.snapshot(), localPending })
    syncCurrentTurnUser()
    if (runtime.pendingRuntimeContext) {
      context.setRuntimeContext(runtime.pendingRuntimeContext)
      runtime.pendingRuntimeContext = null
    } else if (typeof buildRuntimeContext === "function") {
      try {
        context.setRuntimeContext(await buildRuntimeContext())
      } catch (err) {
        logger.warn(`环境上下文刷新失败，沿用上一次: ${err.message}`)
      }
    }
  }

  const finish = (type, res) => {
    setPhase(type === "text" || type === "final" || runtime?.interruptOnAppend ? "persisting" : "model")
    const result = { type, res, usage, localPending, fullPending, ...context.finish(type) }
    toolState.completed = type === "text" || type === "final"
    return result
  }

  // 工具轮耗尽后额外请求一次纯文本。两种请求共用压缩、用量统计和输出清洗。
  for (let round = 0; round <= maxRounds;) {
    signal?.throwIfAborted()
    const final = round === maxRounds
    const toolDefs = getToolDefs()
    await flushAppends()
    signal?.throwIfAborted()
    if (runtime?.pauseRequested) return finish("paused", {})
    try {
      await context.beforeRequest(toolDefs, setPhase)
    } catch (err) {
      signal?.throwIfAborted()
      if (runtime?.pauseRequested) return finish("paused", {})
      if (runtime?.appendMessages?.length) continue
      throw err
    }
    await flushAppends()
    signal?.throwIfAborted()
    if (runtime?.pauseRequested) return finish("paused", {})
    const opts = { signal, channel, modelConfig }
    if (!final || toolDefs.length) opts.tools = toolDefs
    if (final) opts.tool_choice = "none"

    setPhase("model")
    // Worker 与异步子代理只中止尚未产生副作用的模型请求。工具批次仍需闭环，重问不消耗工具轮次。
    let res
    if (runtime?.interruptOnAppend) {
      if (runtime.appendMessages.length) continue
      const controller = new AbortController()
      runtime.modelController = controller
      opts.signal = AbortSignal.any([signal, controller.signal])
      try {
        res = await abortable(provider.chat(context.requestMessages(), opts), opts.signal)
      } catch (err) {
        signal.throwIfAborted()
        if (controller.signal.aborted) continue
        throw err
      } finally {
        runtime.modelController = null
      }
      while (runtime.appendPending) await settleAppends(runtime.appendPending)
      signal.throwIfAborted()
      if (runtime.pauseRequested) return finish("paused", {})
      if (runtime.appendMessages.length) continue
    } else {
      res = await provider.chat(context.requestMessages(), opts)
    }
    addUsage(usage, res.usage)
    signal?.throwIfAborted()

    if (res.blocked) return finish("blocked", res)
    if (res.failed) return finish("failed", res)

    const allowTools = !final && !isTruncated(res)
    if (!allowTools && res.tool_calls?.length) logger.warn(`${final ? "已要求纯文本回复" : "模型输出被截断"}，已丢弃 ${res.tool_calls.length} 个工具调用`)
    sanitizeAssistantResponse(res, allowTools)
    if (!allowTools && !res.content) return finish("failed", res)

    // 服务端未给 tool_call id 时补一个，保证 assistant 与 tool 消息能对上
    if (res.tool_calls?.length) {
      for (let i = 0; i < res.tool_calls.length; i++) {
        if (!res.tool_calls[i].id) res.tool_calls[i].id = `call_${round}_${i}_${Date.now().toString(36)}`
      }
    }

    const assistantMsg = buildAssistantMessage(res)
    // 在生成时标记来源，打断交接后仍能识别前一次请求留下的工具过程。
    if (runtime?.groupReplayKey) assistantMsg[REPLAY_MODEL] = runtime.groupReplayKey
    context.appendAssistant(assistantMsg, res.usage)
    fullPending.push(assistantMsg)

    if (!res.tool_calls?.length) {
      if (res.content) return finish(final ? "final" : "text", res)
      logger.warn("空响应")
      return finish("empty", res)
    }

    const closing = channel === "worker" && res.tool_calls.length === 1 && ["worker_finish", "request_input"].includes(res.tool_calls[0].function?.name)
    setPhase(closing ? "finishing" : "tools")
    // 本批调用绑定产生它的会话。中间输出只记入历史，工具执行期间到达的插话只影响下一轮。
    const ctx = createToolContext({ event: runtime?.event || event, signal, services: toolServices, isAmbient: channel === "ambient" || runtime?.isAmbient === true, requestedAt: runtime?.requestedAt, toolPolicy, toolState })

    const results = await executeToolBatch(res.tool_calls, tools, ctx)
    if (runtime?.groupReplayKey) for (const result of results) result[REPLAY_MODEL] = runtime.groupReplayKey
    let workerUpdate = ""
    if (toolServices?.workerState?.progress) {
      toolServices.workerState.progress.record(results)
      if (typeof buildRuntimeUpdate === "function") workerUpdate = await buildRuntimeUpdate()
    }
    const statusBar = [workerUpdate, toolRoundStatusBar(channel, round, maxRounds)].filter(Boolean).join("\n\n")
    if (statusBar) results.at(-1)[STATUS_BAR] = statusBar
    context.append(results)
    fullPending.push(...results)
    if (runtime) runtime.rounds = round + 1

    // 工具轮完整闭环后再保存快照，后台任务可在重启后续聊。
    try {
      onRound?.({ ...context.snapshot(), localPending: [...localPending], fullPending: [...fullPending] })
    } catch (err) {
      logger.warn(`工具轮结束回调失败: ${err.message}`)
    }

    const outcome = toolServices?.workerState?.outcome
    if (outcome) return finish("worker", { content: outcome.user_summary || "", finishReason: "worker_finish", outcome })

    setPhase("model")
    round++
  }
}
