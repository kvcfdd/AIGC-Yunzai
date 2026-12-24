import { randomUUID } from "node:crypto"
import { abortable } from "../helpers/abortable.js"
import { sessionOf } from "../helpers/session.js"
import { truncateText } from "../helpers/text.js"

// 只保留运行中的前台异步委派。结果一旦定稿就不再接受追加，也不能通过旧 ID 重新派发。
const running = new Map()
export const MAX_BACKGROUND_SUBAGENTS = 8
export const MAX_BACKGROUND_PER_SESSION = 3

function sessionKey(event) {
  return JSON.stringify(sessionOf(event))
}

export function openSubagent(agent, task, ctx) {
  const session = sessionKey(ctx.event)
  let sessionCount = 0
  for (const entry of running.values()) if (entry.session === session) sessionCount++
  if (running.size >= MAX_BACKGROUND_SUBAGENTS) throw new Error("后台子代理数量已达上限，请等待现有任务完成后再派发")
  if (sessionCount >= MAX_BACKGROUND_PER_SESSION) throw new Error("当前会话的后台子代理数量已达上限，请等待现有任务完成后再派发")
  const id = `s_${randomUUID().replaceAll("-", "").slice(0, 20)}`
  const controller = new AbortController()
  const runtime = { appendMessages: [], interruptOnAppend: true }
  const entry = {
    id,
    name: agent.name,
    startedAt: Date.now(),
    task: truncateText(task.replace(/\s+/g, " "), 120),
    session,
    master: !!ctx.event.isMaster,
    ambient: !!ctx.isAmbient,
    controller,
    runtime,
    close: () => running.delete(id),
  }
  running.set(id, entry)
  return entry
}

function accessible(entry, session, event) {
  return entry && entry.session === session && entry.master === !!event.isMaster && !entry.ambient && !event._injected && entry.runtime.phase !== "persisting" && !entry.controller.signal.aborted
}

export function activeSubagents(event) {
  if (!running.size || event._injected) return []
  const session = sessionKey(event)
  return Array.from(running.values())
    .filter(entry => accessible(entry, session, event))
    .slice(-5)
    .map(({ id, name, task }) => ({ id, name, task }))
}

export async function appendSubagent(id, name, task, ids, ctx) {
  const entry = running.get(id)
  if (ctx.workerState || ctx.isAmbient || !accessible(entry, sessionKey(ctx.event), ctx.event) || entry.name !== name) throw new Error("异步子代理任务已结束、不存在或无权追加，请核对当前会话的任务 ID。")
  const { runtime, controller } = entry
  const taskSignal = runtime.signal || controller.signal
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, taskSignal]) : taskSignal
  // 并行工具调用按登记顺序补齐附件。单次校验失败不把半条指令交给模型。
  const prepare = async () => {
    signal.throwIfAborted()
    const user = { role: "user", content: task }
    const message = ids.length ? await abortable(ctx.attachments.hydrate({ ...user, attachments: ids }, { event: ctx.event, signal }), signal) : user
    signal.throwIfAborted()
    if (!running.has(id)) throw new Error("异步子代理任务已结束")
    runtime.appendMessages.push(message)
    runtime.modelController?.abort()
  }
  const pending = (runtime.appendPending || Promise.resolve()).then(prepare)
  runtime.appendPending = pending.catch(() => {})
  await pending
  return `已向异步子代理「${name}」追加要求，完成后将自动回传结果。`
}

export function cancelSubagents(event) {
  if (!running.size) return
  const session = event && sessionKey(event)
  for (const entry of running.values()) {
    if (session && entry.session !== session) continue
    entry.close()
    entry.controller.abort()
  }
}

/** 控制台只跟踪尚未结束的异步任务。 */
export function runningSubagents() {
  return Array.from(running.values(), ({ id, name, startedAt, session, task, runtime }) => ({ id, name, startedAt, ...JSON.parse(session), task, runtime }))
}

export function cancelSubagent(id) {
  const entry = running.get(id)
  if (!entry || entry.runtime.phase === "persisting") return false
  entry.close()
  entry.controller.abort()
  return true
}
