import { createProgress, readProgress, planSummary } from "./progress.js"
import { sessionOf } from "../helpers/session.js"
import { abortable } from "../helpers/abortable.js"
import { attachmentIds } from "../media/attachment-refs.js"
import { randomUUID } from "node:crypto"
import { prepareWorkerPrompt, buildWorkerRuntimeContext } from "./prompt.js"
import { WorkerStore, WORKER_ACTIVE_STATUSES, WORKER_CANCELLED_STATUSES, WORKER_DELIVERABLE_STATUSES, WORKER_FINISHED_STATUSES, WORKER_MAX_DETAIL, WORKER_MAX_SUMMARY, WORKER_NON_RESUMABLE_STATUSES, WORKER_STATUS } from "./store.js"
import { resolveWorkerConfig } from "./config.js"
import { getMaxToolRounds, runToolLoop } from "../core/tool-loop.js"
import { resolveModelConfig } from "../llm/model-config.js"
import { runWithUsageContext } from "../llm/token-usage.js"
import { INJECT_SOURCE } from "../perception/injected-event.js"
import { mountedTools } from "../tools/tool-registry.js"
import { isWorkerEnabled, workerToolPolicy } from "../tools/tool-policy.js"
import { workerSkillNames } from "../tools/skills/index.js"
import { neutralizeReservedTags } from "../helpers/xml.js"
import { truncateText } from "../helpers/text.js"
import { isNoReply } from "../helpers/no-reply.js"

const MAX_PROMPT = 8000
const CANCELLED_STATUSES = new Set(WORKER_CANCELLED_STATUSES)
const DELIVERABLE_STATUSES = new Set(WORKER_DELIVERABLE_STATUSES)
const NON_RESUMABLE = new Set(WORKER_NON_RESUMABLE_STATUSES)

/** 初始指令：自包含的任务说明直接交给后台执行器 */
function initialInstruction(prompt) {
  return `任务目标：\n${neutralizeReservedTags(prompt)}`
}

/** 续聊指令：用户回答或补充要求；挂起前工具调用已闭环，直接追加 user 消息即可 */
function resumeInstruction(prompt) {
  return `用户补充：\n${neutralizeReservedTags(prompt)}`
}

/** 后台任务管理器 — 负责任务生命周期、工具循环、持久化与结果投递 */
export function createWorkerManager({ provider, tools, skills, config, logger = globalThis.logger, inject, schedule = null } = {}) {
  const store = new WorkerStore()
  const { attachments } = store
  const runs = new Map()
  const controls = new Map()
  const queue = []
  let active = 0
  let ready = false

  const aigc = () => config?.aigc || {}
  const workerConfig = () => resolveWorkerConfig(config)
  const enabled = () => isWorkerEnabled(config)
  const maxConcurrent = () => Math.max(1, Math.min(Number(workerConfig().max_concurrent) || 2, 5))
  const maxPerUser = () => Math.max(1, Math.min(Number(workerConfig().max_per_user) || 1, 3))
  const timeoutMs = () => Math.max(30_000, Number(workerConfig().timeout_ms) || 1_800_000)
  const maxTurns = () => getMaxToolRounds({ max_tool_rounds: workerConfig().max_turns ?? aigc().max_tool_rounds })

  function ensureReady() {
    if (ready) return
    init()
  }

  /** 启动初始化：建表并恢复上次进程遗留的任务；已初始化时直接返回 */
  function init({ database } = {}) {
    if (ready) return 0
    store.init({ database })
    const recovered = store.recover()
    ready = true
    if (recovered) logger.info(`后台任务恢复: ${recovered} 个未完成任务标记为中断`)
    return recovered
  }

  function checkCapacity(session) {
    if (store.countActive(session) >= maxPerUser()) throw new Error("当前会话已有后台任务在运行，请等待完成或取消")
  }

  function validatePrompt(prompt) {
    const text = String(prompt || "").trim()
    if (!text) throw new Error("prompt 不能为空")
    if (text.length > MAX_PROMPT) throw new Error(`prompt 不能超过 ${MAX_PROMPT} 字符`)
    return text
  }

  function requireTask(event, taskId) {
    const id = String(taskId || "").trim()
    if (!id) throw new Error("task_id 不能为空")
    const row = store.get(id)
    const session = sessionOf(event)
    if (!row || row.self_id !== session.self_id || row.user_id !== session.user_id || row.group_id !== session.group_id) throw new Error("任务不存在或无权访问")
    return row
  }

  function publicTask(row, { detail = false } = {}) {
    if (!row) return null
    const task = {
      task_id: row.task_id,
      status: row.status,
      prompt: row.prompt,
      result_summary: row.result_summary || "",
      error: row.error || "",
      delivery_status: row.delivery_status || "pending",
      updated_at: row.updated_at,
    }
    if (row.status === WORKER_STATUS.DONE) {
      const ids = attachments.results(row.task_id)
      if (ids.length) task.attachments = ids
    }
    if (!detail) return task

    const created = Number(row.created_at) || 0
    const finished = WORKER_FINISHED_STATUSES.includes(row.status) || CANCELLED_STATUSES.has(row.status)
    const end = finished ? Number(row.updated_at) || Date.now() : Date.now()
    return {
      ...task,
      result_detail: row.result_detail || "",
      delivery_error: row.delivery_error || "",
      progress: {
        ...readProgress(row),
        pause_requested: !!runs.get(row.task_id)?.pauseRequested,
        pending_inputs: JSON.parse(row.pending_json).length,
        created_at: created,
        elapsed_ms: created ? Math.max(0, end - created) : 0,
        context_tokens: Number(row.tokens) || 0,
        max_turns: maxTurns(),
        timeout_ms: timeoutMs(),
      },
    }
  }

  /** 后台工具执行使用的合成事件；后台是前台的内部执行器，不继承会话权限 */
  function createEvent(row) {
    const groupId = row.group_id ? String(row.group_id) : null
    return {
      self_id: String(row.self_id),
      user_id: String(row.user_id),
      ...(groupId ? { group_id: groupId, message_type: "group", isGroup: true, isPrivate: false } : { message_type: "private", isPrivate: true, isGroup: false }),
      isMaster: true,
      _internal: true,
      msg: "",
      message: [],
    }
  }

  /** 后台任务独立的 token 计数与上下文快照；不影响主会话 */
  function createMemory(taskId, row) {
    let tokens = Number(row.tokens) || 0
    return {
      getSessionTokens: () => tokens,
      setSessionTokens: (_selfId, _userId, value) => {
        tokens = Math.max(0, Math.floor(Number(value) || 0))
        store.setTokens(taskId, tokens)
      },
      saveContextHistory: (_selfId, _userId, messages, summary = "") => store.saveContext(taskId, messages, summary),
    }
  }

  /** 结果投递；绝不 await，避免与前台请求调度器互相等待 */
  function notify(taskId) {
    const latest = store.get(taskId)
    if (!latest || CANCELLED_STATUSES.has(latest.status) || latest.delivery_status !== "pending") return
    if (!DELIVERABLE_STATUSES.has(latest.status)) return
    const markDelivery = (status, error = null) => {
      try {
        store.setDeliveryIfPending(latest, status, error)
      } catch (err) {
        logger.warn(`后台任务 ${latest.task_id} 投递状态写入失败: ${err.message}`)
      }
    }
    if (typeof inject !== "function") {
      markDelivery("failed", "注入器未初始化")
      return
    }
    const text = truncateText(String(latest.result_summary || latest.error || "任务结束").trim(), WORKER_MAX_SUMMARY)
    const params = {
      self_id: latest.self_id,
      user_id: latest.user_id,
      group_id: latest.group_id || undefined,
      text,
      source: INJECT_SOURCE.AGENT,
      agent_task: { task_id: latest.task_id, status: latest.status },
    }
    const ids = attachments.results(taskId)
    if (ids.length) params.agent_task.attachments = ids
    Promise.resolve()
      .then(() => inject(params))
      .then(res => {
        if (res && res.accepted === false) {
          markDelivery("failed", res.reason || "注入被拒绝")
          return
        }
        if (res && res.accepted === true && res.delivered === false) {
          const error = res.deliveryError || "前台未发送回复"
          markDelivery(error === "aborted" ? "pending" : "failed", error)
          return
        }
        markDelivery("delivered", null)
      })
      .catch(err => markDelivery("failed", err?.message || String(err)))
  }

  /** 开始新任务；只创建记录并排队，立即返回 */
  async function start({ event, prompt, attachments: input } = {}) {
    ensureReady()
    if (!enabled()) throw new Error("后台任务未开启")
    const text = validatePrompt(prompt)
    const session = sessionOf(event)
    const ids = attachmentIds(input)
    if (ids.length) await attachments.resolve(ids, event)
    checkCapacity(session)

    const taskId = `t_${randomUUID().replaceAll("-", "").slice(0, 20)}`
    try {
      store.transaction(() => {
        store.create({ task_id: taskId, ...session, prompt: text })
        attachments.grant(taskId, ids, event)
        store.appendUserMessage(taskId, initialInstruction(text), ids)
      })
    } catch (err) {
      throw new Error(`创建后台任务失败: ${err.message}`)
    }
    logger.info(`后台任务 ${taskId} 创建: ${text.slice(0, 80)}`)
    enqueueOrFail(taskId)
    return publicTask(store.get(taskId))
  }

  /** 续聊或回答后台任务的问题 */
  async function resume({ event, taskId, prompt, attachments: input } = {}) {
    ensureReady()
    if (!enabled()) throw new Error("后台任务未开启")
    const ids = attachmentIds(input)
    if (ids.length) await attachments.resolve(ids, event)
    const row = requireTask(event, taskId)
    if (NON_RESUMABLE.has(row.status)) throw new Error("任务正在执行或已取消，无法继续")
    checkCapacity(row)
    const text = validatePrompt(row.status === WORKER_STATUS.PAUSED && !prompt ? "继续暂停的任务" : prompt)

    try {
      store.transaction(() => {
        store.update(row.task_id, { status: WORKER_STATUS.QUEUED, error: null, result_summary: null, result_detail: null, delivery_status: "pending", delivery_error: null })
        attachments.setResults(row.task_id, [])
        attachments.grant(row.task_id, ids, event)
        store.appendUserMessage(row.task_id, resumeInstruction(text), ids)
      })
    } catch (err) {
      throw new Error(`续聊后台任务失败: ${err.message}`)
    }
    logger.info(`后台任务 ${row.task_id} 续聊: ${text.slice(0, 80)}`)
    enqueueOrFail(row.task_id)
    return publicTask(store.get(row.task_id))
  }

  function editableTask(event, taskId) {
    ensureReady()
    if (!enabled()) throw new Error("后台任务未开启")
    const row = requireTask(event, taskId)
    const run = runs.get(row.task_id)
    if (row.status === WORKER_STATUS.QUEUED) return { row }
    if (row.status !== WORKER_STATUS.RUNNING || !run || run.phase === "persisting" || run.phase === "finishing" || run.controller.signal.aborted || run.pauseRequested) throw new Error("任务未在执行或正在收尾，请查询状态后再续聊")
    return { row, run }
  }

  /** 同一任务的补充和暂停顺序执行，避免附件校验期间后来的文字先入队。 */
  async function control(args, apply) {
    const { row, run: activeRun } = editableTask(args.event, args.taskId)
    const previous = controls.get(row.task_id)
    const run = async () => {
      const ids = attachmentIds(args.attachments)
      if (ids.length) await attachments.resolve(ids, args.event)
      const current = editableTask(args.event, row.task_id)
      if (current.row.turns !== row.turns) throw new Error("任务已进入下一轮，请重新确认补充要求")
      return apply(args, current, ids)
    }
    const operation = previous ? previous.then(run, run) : run()
    controls.set(row.task_id, operation)
    // 模型先返回时也要等已登记的附件校验，校验失败由调用方处理。
    if (activeRun)
      activeRun.appendPending = operation.then(
        () => {},
        () => {},
      )
    try {
      return await operation
    } finally {
      if (controls.get(row.task_id) === operation) controls.delete(row.task_id)
    }
  }

  /** 插话先落盘，再通知循环。模型请求可重问，已启动的工具必须先结束。 */
  function append({ event, prompt }, { row, run }, ids) {
    const content = resumeInstruction(validatePrompt(prompt))
    const message = { role: "user", content, ...(ids.length ? { attachments: ids } : {}) }
    const pending = JSON.parse(row.pending_json)
    if (pending.length >= 32) throw new Error("待处理补充已达上限，请等当前批次结束")
    store.transaction(() => {
      attachments.grant(row.task_id, ids, event)
      store.update(row.task_id, { pending_json: JSON.stringify([...pending, message]) })
    })
    run?.appendMessages.push(message)
    run?.modelController?.abort()
    return publicTask(store.get(row.task_id), { detail: true })
  }

  function pause(_args, { row, run }) {
    if (run) {
      run.pauseRequested = true
      run.modelController?.abort()
    } else {
      const index = queue.indexOf(row.task_id)
      if (index >= 0) queue.splice(index, 1)
      store.update(row.task_id, { status: WORKER_STATUS.PAUSED })
    }
    return publicTask(store.get(row.task_id), { detail: true })
  }

  /** 查询任务状态与结果 */
  async function status({ event, taskId } = {}) {
    ensureReady()
    return publicTask(requireTask(event, taskId), { detail: true })
  }

  function cancelRow(row, reason) {
    if (!row) return null
    if (WORKER_FINISHED_STATUSES.includes(row.status)) {
      if (row.delivery_status !== "delivered") store.setDelivery(row.task_id, "delivered", reason)
      return publicTask(store.get(row.task_id))
    }
    if (!WORKER_ACTIVE_STATUSES.includes(row.status)) return publicTask(row)
    store.update(row.task_id, { status: WORKER_STATUS.CANCELLED, error: reason, delivery_status: "delivered", delivery_error: null })
    runs.get(row.task_id)?.controller.abort()
    logger.info(`后台任务 ${row.task_id} 取消: ${reason}`)
    return publicTask(store.get(row.task_id))
  }

  /** 取消任务 */
  async function cancel({ event, taskId } = {}) {
    ensureReady()
    return cancelRow(requireTask(event, taskId), "用户取消")
  }

  /** 结束对话时取消该会话的后台任务 */
  function cancelByUser({ event } = {}) {
    ensureReady()
    if (!event) return 0
    const rows = store.listActiveForSession(sessionOf(event))
    for (const row of rows) cancelRow(row, "用户结束对话")
    return rows.length
  }

  /** 结束全部对话时取消所有后台任务 */
  function cancelAll() {
    ensureReady()
    const rows = store.listActive()
    for (const row of rows) cancelRow(row, "管理员结束全部对话")
    return rows.length
  }

  /** 结束对话时取消并清除该会话的后台任务数据 */
  async function clearByUser({ event } = {}) {
    ensureReady()
    if (!event) return 0
    cancelByUser({ event })
    return store.deleteForSession(sessionOf(event))
  }

  /** 结束全部对话时清除所有后台任务数据 */
  async function clearAll() {
    cancelAll()
    return store.deleteAll()
  }

  /** 当前会话待展示的任务，供前台实时状态注入 */
  function listForSession({ event, limit = 5 } = {}) {
    ensureReady()
    if (!event) return []
    return store.listForSession({ ...sessionOf(event), limit }).map(({ progress_json, ...row }) => ({ ...row, progress: planSummary(readProgress({ progress_json })) }))
  }

  /** 清理过期任务记录；留空跟随 bot.context_retention_days，0 或负数表示不限制 */
  async function prune() {
    ensureReady()
    const raw = workerConfig().retention_days
    const workerDays = raw === undefined || raw === null || String(raw).trim() === "" ? NaN : Number(raw)
    const botDays = Number(config?.bot?.context_retention_days)
    const days = Number.isFinite(workerDays) ? workerDays : Number.isFinite(botDays) ? botDays : 7
    const count = await store.prune(days)
    await store.pruneAttachments(Number.isFinite(botDays) ? botDays : 7)
    return count
  }

  /** 入队失败时把记录标记为终态，避免 queued 记录永久占用并发名额 */
  function enqueueOrFail(taskId) {
    try {
      queue.push(taskId)
      drain()
    } catch (err) {
      try {
        const error = truncateText(`任务入队失败: ${err?.message || err}`, WORKER_MAX_SUMMARY)
        store.update(taskId, { status: WORKER_STATUS.FAILED, error, result_summary: error, delivery_status: "delivered" })
      } catch {}
      throw err
    }
  }

  function drain() {
    while (active < maxConcurrent() && queue.length) {
      const taskId = queue.shift()
      const row = store.get(taskId)
      if (!row || row.status !== WORKER_STATUS.QUEUED) continue
      active++
      runTask(taskId)
        .catch(err => {
          const error = truncateText(String(err?.message || err), WORKER_MAX_SUMMARY)
          logger.error(`后台任务 ${taskId} 异常: ${error}`)
          try {
            if (store.get(taskId)?.status === WORKER_STATUS.CANCELLED) return
            store.update(taskId, { status: WORKER_STATUS.FAILED, error, result_summary: error })
            notify(taskId)
          } catch (saveErr) {
            logger.warn(`后台任务 ${taskId} 失败状态写入失败: ${saveErr.message}`)
          }
        })
        .finally(() => {
          active--
          drain()
        })
    }
  }

  async function runTask(taskId) {
    const row = store.get(taskId)
    if (!row || row.status !== WORKER_STATUS.QUEUED) return
    store.update(taskId, { status: WORKER_STATUS.RUNNING, error: null })
    const current = store.get(taskId)
    const state = store.loadMessages(current)
    const messages = state.messages || []
    const last = messages.at(-1)
    if (last?.role !== "user") {
      const error = "任务没有待执行的指令"
      store.update(taskId, { status: WORKER_STATUS.FAILED, error, result_summary: error })
      logger.warn(`后台任务 ${taskId} 失败: ${error}`)
      notify(taskId)
      return
    }

    // 暂停或重启后可能有多条连续的用户指令，恢复尚未进入工具批次的原件。
    const boundary = messages.findLastIndex(m => m.role !== "user") + 1
    const history = messages.slice(0, boundary)
    const progress = createProgress(current)
    const workerState = { outcome: null, taskId, progress }
    const controller = new AbortController()
    const runtime = { controller, requestedAt: Number(current.created_at) || Date.now(), interruptOnAppend: true, appendMessages: JSON.parse(current.pending_json) }
    const pendingControl = controls.get(taskId)
    if (pendingControl)
      runtime.appendPending = pendingControl.then(
        () => {},
        () => {},
      )
    runs.set(taskId, runtime)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs())
    timer.unref?.()
    const releaseRun = () => {
      activeRun = false
      clearTimeout(timer)
      runs.delete(taskId)
    }

    let result = null
    let failure = null
    let activeRun = true
    try {
      // 提示词构建也可能卡在技能目录 I/O，必须纳入超时与取消范围
      const modelConfig = resolveModelConfig(workerConfig(), aigc())
      const toolPolicy = workerToolPolicy(config)
      const mounted = mountedTools(tools, toolPolicy, { worker: true, config })
      const { systemPrompt, hasSkills } = await abortable(prepareWorkerPrompt({ skills, mounted, skillNames: workerSkillNames(config), config }), controller.signal)
      const syntheticEvent = createEvent(current)
      const hydrate = message => (message.attachments?.length ? abortable(attachments.hydrate(message, { event: syntheticEvent, taskId, signal: controller.signal }), controller.signal) : message)
      runtime.prepareAppends = async list => {
        const messages = []
        for (const item of list) messages.push(await hydrate(item))
        return messages
      }
      const userMessages = await runtime.prepareAppends(messages.slice(boundary))
      runtime.commitAppends = (count, snapshot) => {
        controller.signal.throwIfAborted()
        store.transaction(() => {
          store.saveState(taskId, { messages: [...snapshot.baseMessages, ...snapshot.localPending], summary: snapshot.historySummary, tokens: snapshot.contextTokens, turns: current.turns })
          store.update(taskId, { pending_json: JSON.stringify(JSON.parse(store.get(taskId).pending_json).slice(count)) })
        })
      }
      const memory = createMemory(taskId, current)
      const toolServices = {
        config,
        memory,
        provider,
        tools,
        skills,
        schedule,
        redis: globalThis.redis,
        logger,
        bot: globalThis.Bot,
        worker: null,
        attachments,
        workerState,
      }
      const runtimeContext = () => buildWorkerRuntimeContext(current, mounted, progress.state)

      if (store.get(taskId)?.status === WORKER_STATUS.CANCELLED) {
        releaseRun()
        return
      }

      result = await abortable(
        runWithUsageContext(syntheticEvent, () =>
          runToolLoop({
            provider,
            tools,
            toolServices,
            event: syntheticEvent,
            userMessages,
            history,
            historySummary: state.summary,
            systemPrompt,
            runtimeContext: runtimeContext(),
            buildRuntimeContext: runtimeContext,
            maxRounds: maxTurns(),
            channel: "worker",
            modelConfig,
            signal: controller.signal,
            hasSkills,
            contextCompaction: { profile: "worker", trackSession: true, persistPending: true },
            onRound: snapshot => {
              try {
                if (!activeRun) return
                const latest = store.get(taskId)
                if (!latest || latest.status === WORKER_STATUS.CANCELLED) return
                store.saveState(taskId, {
                  messages: [...(snapshot.baseMessages || []), ...(snapshot.localPending || [])],
                  summary: snapshot.historySummary || "",
                  tokens: snapshot.contextTokens,
                  turns: current.turns,
                  progress: progress.state,
                })
              } catch (err) {
                logger.warn(`后台任务 ${taskId} 轮次落盘失败: ${err.message}`)
              }
            },
            toolPolicy,
            runtime,
          }),
        ),
        controller.signal,
      )
    } catch (err) {
      failure = err
    }

    if (failure) {
      releaseRun()
      const latest = store.get(taskId)
      if (latest?.status === WORKER_STATUS.CANCELLED) return
      const aborted = failure?.name === "AbortError" || controller.signal.aborted
      const error = truncateText(String(timedOut ? `任务超时（${timeoutMs()}ms）` : aborted ? "任务已中止" : failure?.message || failure), WORKER_MAX_SUMMARY)
      store.update(taskId, { status: WORKER_STATUS.FAILED, error, result_summary: error })
      logger.warn(`后台任务 ${taskId} 失败: ${error}`)
      notify(taskId)
      return
    }

    try {
      if (result.type === "paused") {
        if (store.get(taskId)?.status === WORKER_STATUS.RUNNING) store.update(taskId, { status: WORKER_STATUS.PAUSED })
        return
      }
      const outcome = workerState.outcome
      let status = WORKER_STATUS.DONE
      let summary = ""
      let detail = ""
      let error = ""

      if (outcome) {
        if (outcome.status === "need_input") status = WORKER_STATUS.NEED_INPUT
        else if (outcome.status === "incomplete") status = WORKER_STATUS.INCOMPLETE
        else if (outcome.status === "failed") status = WORKER_STATUS.FAILED
        summary = String(outcome.user_summary || "").trim()
        detail = String(outcome.detail || "").trim()
        if (status === WORKER_STATUS.FAILED) error = summary || "任务失败"
      } else if (result?.type === "text" || result?.type === "final") {
        summary = String(result?.res?.content || "").trim()
        if (!summary) {
          status = WORKER_STATUS.FAILED
          error = "任务没有返回结果"
          summary = error
        } else if (isNoReply(summary)) {
          status = WORKER_STATUS.FAILED
          error = "后台任务没有返回结果"
          summary = error
        } else {
          status = WORKER_STATUS.INCOMPLETE
          error = result.type === "final" ? "思考轮次达到上限，结果可能不完整" : "未调用 worker_finish，无法确认任务已完成"
        }
      } else if (result?.type === "blocked") {
        status = WORKER_STATUS.FAILED
        error = `内容被安全策略拦截: ${result?.res?.finishReason || "blocked"}`
        summary = error
      } else if (result?.type === "failed") {
        status = WORKER_STATUS.FAILED
        error = "模型请求失败"
        summary = error
      } else if (result?.type === "empty") {
        status = WORKER_STATUS.FAILED
        error = "模型没有返回内容"
        summary = error
      } else {
        status = WORKER_STATUS.FAILED
        error = "任务未正常结束"
        summary = error
      }

      const savedMessages = [...(result?.baseMessages || history), ...(result?.localPending || [])]
      store.saveState(taskId, { messages: savedMessages, summary: result?.historySummary || state.summary || "", tokens: result?.contextTokens, turns: current.turns, progress: progress.state })
      if (store.get(taskId)?.status === WORKER_STATUS.CANCELLED) return
      // 落盘后执行轮末压缩；压缩同样受任务超时与取消控制，避免终态和并发槽被额外模型调用拖住
      if (typeof result?.deferredCompact === "function") {
        try {
          await abortable(result.deferredCompact(), controller.signal)
        } catch (err) {
          if (!timedOut && !controller.signal.aborted) logger.warn(`后台任务 ${taskId} 轮末压缩失败: ${err.message}`)
        }
      }
      if (timedOut) {
        const timeoutError = `任务超时（${timeoutMs()}ms）`
        store.update(taskId, { status: WORKER_STATUS.FAILED, error: timeoutError, result_summary: timeoutError })
        logger.warn(`后台任务 ${taskId} 失败: ${timeoutError}`)
        notify(taskId)
        return
      }
      if (store.get(taskId)?.status === WORKER_STATUS.CANCELLED) return
      store.transaction(() => {
        if (status === WORKER_STATUS.DONE && outcome?.attachments?.length) attachments.setResults(taskId, outcome.attachments)
        store.update(taskId, { status, result_summary: truncateText(summary, WORKER_MAX_SUMMARY) || null, result_detail: truncateText(detail, WORKER_MAX_DETAIL) || null, error: truncateText(error, WORKER_MAX_SUMMARY) || null })
      })
      logger.info(`后台任务 ${taskId} ${status}: ${summary.slice(0, 80)}`)
      notify(taskId)
    } finally {
      releaseRun()
    }
  }

  return {
    init,
    enabled,
    start,
    append: (args = {}) => control(args, append),
    pause: (args = {}) => control(args, pause),
    resume,
    status,
    cancel,
    cancelByUser,
    cancelAll,
    clearByUser,
    clearAll,
    listForSession,
    prune,
    store,
    attachments,
  }
}
