import { randomUUID, createHash } from "node:crypto"
import { runningSubagents, cancelSubagent } from "../ai_core/core/background-subagents.js"
import { formatDate } from "../ai_core/helpers/time.js"
import { WORKER_ACTIVE_STATUSES, WORKER_RUNNING_STATUSES, WORKER_NON_RESUMABLE_STATUSES } from "../ai_core/worker/store.js"
import { HttpError } from "./store.js"

const requestIds = new WeakMap()
function requestId(request) {
  if (!requestIds.has(request)) requestIds.set(request, "f_" + randomUUID())
  return requestIds.get(request)
}

function liveTask(id, kind, runtime, owner, created_at, prompt) {
  const last = runtime.localPending?.at(-1)
  return {
    id,
    kind,
    self_id: String(owner.self_id),
    user_id: String(owner.user_id),
    group_id: owner.group_id || null,
    created_at,
    prompt: String(prompt || "").slice(0, 300),
    status: "running",
    phase: runtime.phase || "preparing",
    rounds: runtime.rounds,
    maxRounds: runtime.maxRounds,
    tools: runtime.phase === "tools" ? last?.tool_calls?.map(call => call.function?.name) : [],
    checks: runtime.fullPending
      ?.filter(m => m.role === "tool")
      .slice(-40)
      .map(m => ({ tool: m.name, ok: !m.is_error })),
    actions: runtime.phase === "persisting" || runtime.controller?.signal.aborted || runtime.injected ? [] : ["cancel"],
  }
}

function workerActions(task, enabled) {
  const names = []
  if (enabled && WORKER_RUNNING_STATUSES.includes(task.status) && !task.pausing && !["persisting", "finishing"].includes(task.phase)) names.push("pause", "append")
  if (enabled && !WORKER_NON_RESUMABLE_STATUSES.includes(task.status)) names.push("resume")
  if (WORKER_ACTIVE_STATUSES.includes(task.status)) names.push("cancel")
  return names
}

function workerEvent(row) {
  return { self_id: row.self_id, user_id: row.user_id, group_id: row.group_id, isGroup: !!row.group_id }
}

export async function getTasks({ worker, requestScheduler }, selected) {
  const tasks = []
  for (const request of requestScheduler.requests.values()) {
    const text = request.fullPending?.findLast(m => m.role === "user")?.content || request.event.msg
    tasks.push(liveTask(requestId(request), request.isAmbient ? "ambient" : request.injected ? "inject" : "front", request, request.event, request.requestedAt, text))
  }
  for (const agent of runningSubagents()) tasks.push(liveTask(agent.id, "subagent", agent.runtime, agent, agent.startedAt, agent.name + " · " + agent.task))
  const enabled = worker.enabled()
  for (const row of worker.store.listForConsole()) {
    const task = { ...row, id: row.task_id, kind: "worker", ...worker.runningProgress(row.task_id) }
    task.actions = workerActions(task, enabled)
    tasks.push(task)
  }
  const current = tasks.find(t => t.id === selected) || tasks[0]
  if (current?.kind === "worker") {
    const detail = await worker.status({ event: workerEvent(current), taskId: current.id })
    Object.assign(current, detail, { checks: detail.progress.checks, steps: detail.progress.steps })
  }
  return { tasks, selected: current?.id }
}

export async function controlTask({ worker, requestScheduler }, id, { action, prompt, turns, status }) {
  if (action === "cancel") {
    if (id.startsWith("s_") && cancelSubagent(id)) return
    for (const run of requestScheduler.requests.values()) {
      if (requestIds.get(run) === id && !run.injected && run.phase !== "persisting") return requestScheduler.cancelRequest(run)
    }
  }
  const row = worker.store.get(id)
  if (!row || row.turns !== turns || row.status !== status) throw new HttpError(409, "任务状态已变化，请刷新后再试")
  if (!workerActions({ ...row, ...worker.runningProgress(id) }, worker.enabled()).includes(action)) throw new HttpError(400, "当前任务不支持此操作")
  try {
    await worker[action]({ event: workerEvent(row), taskId: id, prompt: typeof prompt === "string" ? prompt : "" })
  } catch (err) {
    throw new HttpError(409, err.message)
  }
}

function revision(row) {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex")
}

export function getSchedules(schedule) {
  const tasks = schedule.list({ all: true }).map(row => {
    const { reply_json, ...task } = row
    return { ...task, revision: revision(row), pending: !!reply_json, running: schedule.isRunning(row.id), localAt: row.at ? formatDate(new Date(row.at)).replace(" ", "T") : "" }
  })
  tasks.sort((a, b) => (a.next_run_at || 0) - (b.next_run_at || 0))
  return { tasks, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

export function changeSchedule(schedule, id, input) {
  const row = schedule.get(id)
  if (!row || revision(row) !== input.revision || schedule.isRunning(id)) throw new HttpError(409, "任务已变化或正在执行，请刷新后再试")
  if (input.action === "delete") return schedule.remove(id)
  if (input.action !== "edit" || typeof input.prompt !== "string") throw new HttpError(400, "无效的定时任务操作")
  try {
    schedule.edit(id, input)
  } catch (err) {
    throw new HttpError(400, err.message)
  }
}
