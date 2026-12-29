import { RECENT_TOPIC } from "../memory/recent.js"
import cfg from "../../config/config.js"
import { buildUserMessageMeta, STATUS_BAR } from "../llm/message-builders.js"
import { modelReplayKey, resolveModelConfig } from "../llm/model-config.js"
import { runWithUsageContext } from "../llm/token-usage.js"
import { prepareGroupQuote } from "../perception/group-topic.js"
import { buildTurn } from "../perception/turn-input.js"
import { SystemPromptBuilder } from "../perception/system-prompt.js"
import { MediaResolver, mediaResolved } from "../perception/media-resolver.js"
import { createReplySender } from "../output/reply-sender.js"
import { buildTurnTrace } from "../output/turn-trace.js"
import { frontToolPolicy } from "../tools/tool-policy.js"
import { getMaxToolRounds, runToolLoop } from "./tool-loop.js"
import { isNoReply } from "../helpers/no-reply.js"
import { sendToolReply, sendReplyParts } from "../schedule/delivery.js"

const mediaResolver = new MediaResolver()

/** 请求耗时超过该阈值才引用触发消息，快速回复不引用 */
const QUOTE_AFTER_MS = 10_000

/**
 * 单轮对话编排 — 请求合并/排队 → 媒体预处理 → 系统提示词 → 工具循环 → 落盘 → 输出。
 *
 * @param {object} deps
 * @param {object} deps.provider   LLM provider
 * @param {object} deps.memory     记忆层
 * @param {object} deps.tools      工具注册中心
 * @param {object} deps.skills     技能仓库
 * @param {object} deps.scheduler 请求调度器
 * @param {object} [deps.config]   配置对象
 */
export function createDialogue({ provider, memory, tools, skills, scheduler, schedule, worker = null, config = cfg, logger = globalThis.logger, redis = globalThis.redis, database = null }) {
  const toolServices = {
    config,
    memory,
    provider,
    tools,
    schedule,
    skills,
    worker,
    attachments: worker?.attachments,
    redis,
    logger,
    database,
    bot: globalThis.Bot,
    injectMessage: params => globalThis.Bot.aigc.injectMessage(params),
    sendQueue: (event, task) => sendToolReply(event, () => enqueueSend(event, task)),
  }
  const sendQueues = new Map()

  /** 同一用户的消息按轮次顺序发送，推理仍可在上一轮发送完成前继续 */
  function enqueueSend(event, task) {
    const key = `${event?.self_id ?? ""}:${event?.user_id ?? ""}`
    const previous = sendQueues.get(key) || Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch(() => {})
    sendQueues.set(key, tail)
    tail.finally(() => {
      if (sendQueues.get(key) === tail) sendQueues.delete(key)
    })
    return run
  }

  /** 逐 turn 解析媒体 —— 正式触发与排队期预转码共用; 已解析(data URI)直接复用 */
  async function resolveTurnMedia(t, signal) {
    await prepareGroupQuote(t, signal, config.aigc?.qq_blacklist)
    if (t.imgs.length && !mediaResolved(t.imgRes)) t.imgRes = await mediaResolver.resolveImages(t.imgs, signal)
    if (t.videos.length && !mediaResolved(t.vidRes)) t.vidRes = await mediaResolver.resolveVideo(t.videos, signal)
    if (t.audios.length && !mediaResolved(t.audRes)) t.audRes = await mediaResolver.resolveAudio(t.audios, signal)
    if (t.files.length && !mediaResolved(t.fileRes)) t.fileRes = await mediaResolver.resolveFiles(t.files, signal)
  }

  /** 仅在正式进入上下文时登记原件，排队预转码期间不产生会话授权。 */
  async function prepareInput(t, signal) {
    await resolveTurnMedia(t, signal)
    const message = toUserMessage(t)
    if (t.event?._agent_task?.attachments?.length) message.attachments = t.event._agent_task.attachments
    if (toolServices.attachments && (t.imgRes || t.vidRes || t.audRes || t.fileRes)) {
      await toolServices.attachments.annotate(message, { event: t.event, signal, logger })
    }
    return message
  }

  /** 单个 turn → user 消息 */
  function toUserMessage(t) {
    return {
      role: "user",
      content: t.text,
      ...(t.query !== t.text ? { [RECENT_TOPIC]: t.query } : {}),
      ...(t.event?._inject_pre_sanitized || t.event?._ambient_notice ? { pre_sanitized: true } : {}),
      ...buildUserMessageMeta(t.event),
      ...(t.imgRes ? { images: t.imgRes.uris, image_paths: t.imgRes.paths } : {}),
      ...(t.vidRes ? { videos: t.vidRes.uris, video_paths: t.vidRes.paths } : {}),
      ...(t.audRes ? { audios: t.audRes.uris, audio_paths: t.audRes.paths } : {}),
      ...(t.fileRes?.file_paths?.length ? { file_paths: t.fileRes.file_paths } : {}),
    }
  }

  /** 合并的注入消息共享最终回执，连续打断时逐轮传回原调用方。 */
  async function waitForDelivery(event, done) {
    if (!event._delivery) return false
    const delivery = await done
    event._delivery.sent = !!delivery?.sent
    event._delivery.error = delivery?.sent ? null : delivery?.error || "not_sent"
    return event._delivery.sent
  }

  /** 在工具或压缩阶段同步登记插话，再按到达顺序补齐媒体与环境 */
  async function appendInput(request, { turn, sender, context, requestedAt }) {
    const { event } = turn
    const { signal } = request.controller
    const appended = toUserMessage(turn)
    request.appendMessages.push(appended)
    request.event = event
    request.requestedAt = requestedAt
    request.sender = sender
    context.quotes = request.contextBuilder.quotes
    request.contextBuilder = context
    request.group_id = event.isGroup ? String(event.group_id) : null
    const settle = async () => {
      if (signal.aborted) return
      try {
        Object.assign(appended, await prepareInput(turn, signal))
        if (turn.quote) context.quotes.add(turn.quote)
      } catch (err) {
        logger.debug(`追加消息的媒体转码失败: ${err.message}`)
      }
      if (signal.aborted) return
      try {
        request.pendingRuntimeContext = await context.buildRuntimeContext(false, { signal })
      } catch (err) {
        request.pendingRuntimeContext = null
        logger.warn(`追加消息的环境上下文获取失败: ${err.message}`)
      }
    }
    request.appendPending = request.appendPending ? request.appendPending.then(settle, settle) : settle()
    logger.info(`用户 ${event.user_id} 工具执行/压缩中追加一条消息`)
    return waitForDelivery(event, request.done)
  }

  /** 群内 @ 同时写入个人会话与群窗口，旁听只写群窗口。 */
  function saveRound(event, sid, request, fullPending, localPending, contextTokens = 0) {
    request.persisted = true
    if (event.isGroup && event.group_id != null && !request.injected && (request.isAmbient || event.atBot)) {
      try {
        memory.appendGroupRound(event, fullPending, request.isAmbient)
      } catch (err) {
        logger.warn(`群聊上下文写入失败: ${err.message}`)
      }
    }
    if (request.isAmbient) return
    const recentSid = !request.injected && config.aigc?.memory?.enable === true ? sid : null
    return memory.appendRound(sid, fullPending, { contextMsgs: localPending, recentSid, contextTokens })
  }

  /** 落盘与轮末压缩共用一个屏障。静默轮也写入历史，回复无需等待压缩。 */
  async function finishTextReply({ result, event, sid, request }) {
    const { controller, sender, isAmbient, injected: isInjected, requestedAt } = request
    const { res, localPending, fullPending = localPending } = result
    const text = (res.content || "").trim()
    controller.signal.throwIfAborted()
    const silent = !text || isNoReply(text)
    const parts = silent ? [] : sender.parseReplyParts(text, { maxChars: config.aigc?.auto_split_max_chars })

    const compaction = !isAmbient && typeof result.deferredCompact === "function" ? Promise.withResolvers() : null
    if (compaction) memory.beginCompaction?.(event.self_id, event.user_id, compaction.promise)
    try {
      const saved = await saveRound(event, sid, request, fullPending, localPending, result.contextTokens)
      if (!isAmbient && saved?.contextAppendFailed) {
        // 下一轮从历史表重新播种，旧基线不再代表实际上下文
        memory.setSessionTokens?.(event.self_id, event.user_id, 0)
      }
    } catch (err) {
      compaction?.resolve()
      if (!isAmbient) memory.setSessionTokens?.(event.self_id, event.user_id, 0)
      throw err
    }

    scheduler.delete(event, controller)
    if (compaction) {
      Promise.resolve()
        .then(result.deferredCompact)
        .catch(err => logger.warn(`轮末上下文压缩失败: ${err.message}`))
        .finally(compaction.resolve)
    }
    if (silent) {
      if (event._delivery?.directSent && !event._delivery.directFailed) {
        event._delivery.sent = true
        return true
      }
      if (event._delivery) event._delivery.error = "silent"
      return false
    }

    const outcome = await enqueueSend(event, async () => {
      // 注入触发/旁听不转发过程，只发正文；轨迹是可选信息，发送失败不能阻断正文
      if (config.aigc?.show_thinking && !isInjected && !isAmbient) {
        try {
          const trace = buildTurnTrace(fullPending, { usage: result.usage })
          if (trace.length) await sender.sendTurnTrace(trace)
        } catch (err) {
          logger.warn(`本轮过程轨迹发送失败: ${err.message}`)
        }
      }
      if (result.type === "final") logger.warn("工具轮次超限，降级回复成功")
      const quote = !isAmbient && Date.now() - requestedAt > QUOTE_AFTER_MS
      if (!parts.length) return { ok: false, sent: 0, failed: 0, quoted: false }
      return sendReplyParts(event, sender, parts, quote)
    })
    if (event?._delivery) {
      if (outcome.ok) event._delivery.sent = true
      else event._delivery.error = outcome.sent > 0 ? "partial_sent" : "not_sent"
    }
    return outcome.ok
  }

  /** 对外入口 — 为本轮所有模型调用绑定用量归属 */
  async function run(args) {
    return runWithUsageContext(args?.event, () => runTurn(args))
  }

  async function runTurn({ event, userMsg, isAmbient = false, reply }) {
    const pending = event._delivery?.schedules?.[0]?.parts
    if (pending) {
      const sender = createReplySender({ event, reply, config })
      const outcome = await enqueueSend(event, () => sendReplyParts(event, sender, pending, false))
      event._delivery.sent = outcome.ok
      event._delivery.error = outcome.ok ? null : outcome.sent ? "partial_sent" : "not_sent"
      return outcome.ok
    }
    const requestedAt = Date.now()
    const turn = buildTurn(event, userMsg)
    turn.event = event
    const isInjected = !!event?._injected
    const sender = createReplySender({ event, reply, config })
    const toolPolicy = frontToolPolicy({ config })
    const context = new SystemPromptBuilder({ event, skills, tools, config, toolPolicy, worker, memory, database })
    context.setKnowledgeQuery(turn.query)

    const done = Promise.withResolvers()
    let turns = [turn]
    let carryMessages = null
    let carryFullMessages = null
    let merged = false
    for (;;) {
      const { action, current, ready } = scheduler.plan(event, isAmbient)
      if (action === "start") break
      if (action === "ignore") return false
      if (action === "wait") {
        logger.info(`用户 ${event.user_id} 的${isInjected ? "注入任务" : "输入"}排队等待上一请求结束`)
        const mark = scheduler.abortMark(event)
        try {
          await resolveTurnMedia(turn).catch(err => logger.debug(`排队期间媒体转码失败，入场后重试: ${err.message}`))
          await ready
          if (scheduler.abortedSince(event, mark)) return false
        } finally {
          scheduler.releaseAbortMark(mark)
        }
        continue
      }

      if (isInjected && current.event?._delivery?.schedules && event._delivery?.schedules) {
        current.event._delivery.schedules.push(...event._delivery.schedules)
        current.event._delivery.scheduled ||= event._delivery.scheduled
        event._delivery = current.event._delivery
      }
      if (action === "append") return appendInput(current, { turn, sender, context, requestedAt })

      // 打断与注册新请求之间不能 await。尚未解析的 turn 交给新请求处理，
      // 复制外层对象以免旧请求的异步转码结果覆盖新结果。
      // 调度器已排除需单独投递的请求。交接的所有注入共享最终回执，来源可不同。
      if (current.injected) current.mergedInto = done.promise
      current.controller.abort()
      if (!current.isAmbient) {
        merged = true
        context.quotes = new Set(current.contextBuilder.quotes)
        if (current.localPending?.length) {
          carryMessages = [...current.localPending]
          carryFullMessages = [...current.fullPending]
          for (const m of carryMessages) if (m?.[STATUS_BAR]) delete m[STATUS_BAR]
        } else {
          carryMessages = current.carryMessages
          carryFullMessages = current.carryFullMessages
          turns = [...current.pendingTurns.map(t => ({ ...t })), turn]
        }
      }
      break
    }

    const controller = new AbortController()
    const request = {
      controller,
      isAmbient,
      injected: isInjected,
      requestedAt,
      pendingTurns: turns,
      carryMessages,
      carryFullMessages,
      event,
      sender,
      contextBuilder: context,
      group_id: event.isGroup ? String(event.group_id) : null,
      done: done.promise,
      appendMessages: [],
      attachmentDelivery: event._agent_task?.attachments?.length ? { sending: new Set(), sent: new Set() } : null,
      phase: "model",
      persisted: false,
    }
    scheduler.set(event, request)

    const label = isAmbient ? "主动插话" : "对话"
    const inputCount = turns.length + (carryMessages || []).filter(m => m.role === "user").length
    const sid = memory.sessionKey(event.self_id, event.user_id)
    const notify = (text, quote = true) => enqueueSend(event, () => request.sender.send(text, quote))

    /** 工具已经执行但后续模型失败时，把本轮用户输入与工具结果落盘，避免重试重复产生副作用 */
    async function persistPartialTurn() {
      if (request.persisted || !request.fullPending?.some(m => m.role === "tool")) return
      try {
        await saveRound(event, sid, request, request.fullPending, request.localPending || request.fullPending)
        // 失败轮次的 token 基线不再可信，下一轮按冷启动重新估算
        if (!isAmbient) memory.setSessionTokens?.(event.self_id, event.user_id, 0)
      } catch (err) {
        logger.warn(`工具执行记录落盘失败: ${err.message}`)
      }
    }

    try {
      logger.info(`用户 ${event.user_id} ${merged ? `合并请求 (共${inputCount}条输入)` : `发起${label}`}`)

      const { systemPrompt, hasSkills } = await context.prepareSystemPrompt()
      controller.signal.throwIfAborted()
      const channel = isAmbient ? "ambient" : "main"
      const selection = isAmbient ? config.aigc?.proactive_group_chat : config.aigc
      const modelConfig = resolveModelConfig(selection, config.aigc)
      if (event.isGroup && !isInjected) request.groupReplayKey = modelReplayKey(modelConfig)
      let history = []
      let historySummary = ""
      if (!isAmbient) {
        // 上一轮的轮末压缩完成后才能读取上下文，避免读到压缩中间态
        await memory.awaitCompaction?.(event.self_id, event.user_id)
        controller.signal.throwIfAborted()
        const loaded = await memory.getMessages(event.self_id, event.user_id)
        history = loaded?.messages || []
        historySummary = loaded?.summary || ""
      }
      controller.signal.throwIfAborted()
      if (!isAmbient && event.isGroup) {
        for (const t of turns) {
          await prepareGroupQuote(t, controller.signal, config.aigc?.qq_blacklist)
          if (t.quote) context.quotes.add(t.quote)
        }
      }
      const runtimeContext = await context.buildRuntimeContext(isAmbient, { signal: controller.signal })
      controller.signal.throwIfAborted()
      if (isAmbient) {
        // 历史轮次无法替代群里刚刚发生的对话。
        if (!context.hasGroupHistory) return false
        history = memory.getGroupMessages(event.self_id, event.group_id, config.aigc?.qq_blacklist, request.groupReplayKey)
      }
      // 逐 turn 解析媒体 —— 排队期已解析(data URI)的直接复用，避免重复下载/编码；
      // 被中断请求留下的占位结果([图像异常]等)需重新解析
      const userMessages = []
      for (const t of turns) {
        controller.signal.throwIfAborted()
        userMessages.push(await prepareInput(t, controller.signal))
      }

      controller.signal.throwIfAborted()
      const maxRounds = getMaxToolRounds(config.aigc)

      const result = await runToolLoop({
        provider,
        tools,
        toolServices: { ...toolServices, attachmentDelivery: request.attachmentDelivery },
        event,
        userMessages,
        carryMessages,
        carryFullMessages,
        history,
        historySummary,
        systemPrompt,
        runtimeContext,
        buildRuntimeContext: () => (request.contextBuilder || context).buildRuntimeContext(isAmbient, { signal: controller.signal }),
        maxRounds,
        channel,
        modelConfig,
        signal: controller.signal,
        hasSkills,
        contextCompaction: isAmbient ? null : { trackSession: true },
        runtime: request,
        toolPolicy,
      })

      if (result.type === "blocked") {
        request.phase = "persisting"
        await persistPartialTurn()
        logger.warn(`安全拦截  ${result.res?.finishReason}`)
        if (event?._delivery) event._delivery.error = "blocked"
        if (isAmbient || isInjected) return false
        return notify("内容被安全策略拦截", true)
      }

      if (result.type === "empty") {
        request.phase = "persisting"
        await persistPartialTurn()
        if (event?._delivery) event._delivery.error = "empty"
        return
      }

      if (result.type === "failed") {
        request.phase = "persisting"
        await persistPartialTurn()
        logger.error(`全部失败`)
        if (event?._delivery) event._delivery.error = "failed"
        if (!controller.signal.aborted) controller.abort()
        if (isAmbient || isInjected) return false
        return notify("请求失败", true)
      }

      return await finishTextReply({ result, event, sid, request })
    } catch (err) {
      // 部分适配器在中止后抛出普通错误，仍应静默结束旧请求。
      const interrupted = controller.signal.aborted || err?.name === "AbortError"
      controller.abort()
      if (interrupted) {
        if (request.mergedInto) return await waitForDelivery(event, request.mergedInto)
        if (event?._delivery) event._delivery.error = "aborted"
        logger.info(`用户 ${event.user_id} 打断`)
        return false
      }
      request.phase = "persisting"
      await persistPartialTurn()
      if (err?.code === "UNSUPPORTED_MEDIA") {
        if (event?._delivery) event._delivery.error = err.code
        logger.error(`${label}媒体能力配置错误: ${err.message}`)
        if (!isAmbient && !isInjected) await notify("当前模型不支持该媒体类型，请关闭对应的 media 开关", true)
        return
      }
      if (err?.code === "UNSUPPORTED_ADAPTER" || err?.code === "MODEL_CONFIG_NOT_FOUND" || err?.code === "MODEL_REQUIRED" || err?.code === "INVALID_INCLUDE") {
        if (event?._delivery) event._delivery.error = err.code
        logger.error(`${label}模型配置错误: ${err.message}`)
        if (!isAmbient && !isInjected) await notify("模型配置错误，请检查 aigc.models / model_config / adapter 配置", true)
        return
      }
      if (event?._delivery) event._delivery.error = err?.message || "error"
      logger.error(`${label}异常: ${err.message}`)
      // 定时注入请求失败静默处理, 不打扰用户
      if (!isAmbient && !isInjected) await notify("我有些累了，请让我休息一会儿", true)
    } finally {
      const delivery = event?._delivery
      // 成品通知单独排队。全部原件发送成功才能确认投递，纯文本回复不能代替附件回执。
      if (delivery && request.attachmentDelivery) {
        delivery.sent = event._agent_task.attachments.every(id => request.attachmentDelivery.sent.has(id))
        delivery.error = delivery.sent ? null : delivery.error === "aborted" ? "aborted" : "attachments_not_sent"
      }
      scheduler.delete(event, controller)
      done.resolve(delivery)
    }
  }

  return {
    run,
    abort: event => scheduler.abort(event),
    abortAll: () => scheduler.abortAll(),
    scheduler,
  }
}
