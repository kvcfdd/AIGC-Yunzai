import tools from "../tool-registry.js"
import { isMaster } from "../workspace.js"
import { formatDate } from "../../helpers/time.js"

const ACTIONS = new Set(["create", "list", "delete"])

function formatTime(ms) {
  const n = Number(ms)
  return Number.isFinite(n) && n > 0 ? formatDate(new Date(n), "compact").slice(0, 16) : "?"
}

function describeTask(row) {
  const failed = !row.cron && !row.next_run_at && Number(row.failures) > 0
  const when = row.cron ? `cron ${row.cron} / 下次 ${formatTime(row.next_run_at)}` : `一次性 ${formatTime(row.at)}${failed ? "，投递失败" : ""}`
  return `- #${row.id} [${when}]: ${String(row.prompt).replace(/\s+/g, " ").slice(0, 100)}`
}

tools.register({
  name: "schedule_task",
  requiresSession: true,
  description: "用途：创建、查看或删除定时任务。使用时机：用户要求稍后提醒、定期执行或延迟触发某个任务时。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS], description: "create=创建，list=查看，delete=删除" },
      prompt: { type: "string", description: "到点后交给你的任务说明" },
      cron: { type: "string", description: "cron 表达式：分 时 日 月 周" },
      at: { type: "string", description: "一次性执行时间，YYYY-MM-DD HH:mm" },
      id: { type: "number", description: "要删除的任务 ID" },
      all: { type: "boolean", description: "true=查看所有会话的任务" },
    },
    required: ["action"],
  },
  execute: async (args, ctx) => {
    if (ctx?.isAmbient) throw new Error("旁听模式不能操作定时任务")
    const schedule = ctx?.schedule
    if (!schedule) throw new Error("当前运行环境不支持定时任务")

    const event = ctx?.event
    if (!event?.self_id || !event?.user_id) throw new Error("无法确定当前会话")

    const action = String(args?.action || "")
      .trim()
      .toLowerCase()
    if (!ACTIONS.has(action)) throw new Error(`不支持的操作: ${action}`)

    const master = isMaster(ctx)
    const owner = { self_id: String(event.self_id), user_id: String(event.user_id) }
    const groupId = event.isGroup ? String(event.group_id) : null

    if (action === "create") {
      const row = schedule.create({ ...owner, group_id: groupId, prompt: args?.prompt, cron: args?.cron, at: args?.at })
      return `已创建定时任务 #${row.id}，下次执行: ${formatTime(row.next_run_at)}`
    }

    if (action === "list") {
      const rows = schedule.list({ ...owner, all: master && args?.all === true })
      return rows.length ? rows.map(describeTask).join("\n") : "当前没有定时任务。"
    }

    const id = Number(args?.id)
    if (!Number.isInteger(id) || id <= 0) throw new Error("请提供有效的任务 id")
    const row = schedule.get(id)
    if (!row) throw new Error(`任务 #${id} 不存在`)
    const sameOwner = String(row.self_id) === owner.self_id && String(row.user_id) === owner.user_id
    if (!master && !sameOwner) throw new Error("权限不足：只能删除自己的定时任务")
    schedule.remove(id)
    return `已删除定时任务 #${id}`
  },
})
