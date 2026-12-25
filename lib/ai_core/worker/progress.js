import { WORKER_MANDATORY_TOOLS } from "../tools/tool-policy.js"

export const RECHECK_HINT = "最近一批工具执行有失败。请用普通工具重新核实，整批成功后才能提交 done；只更新计划、暂停或续聊不会清除失败记录。无法核实时请提交 incomplete 或 failed。"

/** 只记录工具执行回执，不把工具输出、命令或用户数据复制进状态栏。 */
export function readProgress(row) {
  const { steps = [], checks = [], rounds = 0, lastBatchFailed = false } = JSON.parse(row.progress_json || "{}")
  return { steps, checks, rounds, lastBatchFailed }
}

export function planSummary({ steps }) {
  if (!steps.length) return ""
  const active = steps.find(s => s.status === "in_progress") || steps.find(s => s.status === "pending")
  return "进度 " + steps.filter(s => s.status === "completed").length + "/" + steps.length + (active ? "，当前：" + active.step : "")
}

export function createProgress(row) {
  const state = readProgress(row)
  function update(steps) {
    if (!Array.isArray(steps) || !steps.length || steps.length > 20) throw new Error("请提供 1 到 20 个计划步骤")
    const names = new Set()
    const next = steps.map(s => {
      const step = typeof s?.step === "string" ? s.step.trim() : ""
      const status = s?.status
      if (!step || step.length > 160 || names.has(step) || !["pending", "in_progress", "completed", "skipped"].includes(status)) throw new Error("步骤名称需唯一且不超过 160 字，状态必须有效")
      names.add(step)
      const evidence = typeof s.evidence === "string" ? s.evidence.trim() : ""
      const check_id = s.check_id
      if (check_id != null && !state.checks.some(c => c.id === check_id && c.ok)) throw new Error("请引用实际成功的工具结果")
      if (evidence.length > 300 || (status === "completed" && !check_id && !evidence) || (status === "skipped" && !evidence)) throw new Error("完成时提供成功工具结果编号或具体核对依据，跳过时说明原因，最多 300 字")
      return { step, status, ...(evidence ? { evidence } : {}), ...(check_id != null ? { check_id } : {}) }
    })
    if (next.filter(s => s.status === "in_progress").length > 1) throw new Error("只能有一个进行中的步骤")
    if (state.steps.some(s => !names.has(s.step))) throw new Error("请保留已有步骤，不再需要的步骤标记 skipped 并说明原因")
    state.steps = next
    return planSummary(state)
  }
  function record(results) {
    state.rounds++
    const operations = results.filter(result => !result.skipped && !WORKER_MANDATORY_TOOLS.includes(result.name))
    if (operations.length) state.lastBatchFailed = operations.some(r => r.is_error)
    for (const result of operations) {
      const id = (state.checks.at(-1)?.id || 0) + 1
      state.checks.push({ id, round: state.rounds, tool: result.name, ok: !result.is_error })
    }
    const used = new Set(state.steps.map(s => s.check_id))
    state.checks = state.checks.filter((c, i) => i >= state.checks.length - 40 || used.has(c.id))
  }
  function validate() {
    if (state.lastBatchFailed) throw new Error(RECHECK_HINT)
    if (state.steps.some(s => s.status !== "completed")) throw new Error("尚有未完成或跳过的步骤。请核实并更新计划，无法完成时提交 incomplete 或 failed。")
  }
  return { state, update, record, validate }
}
