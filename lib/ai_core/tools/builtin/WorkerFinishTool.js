import { ATTACHMENT_IDS, attachmentIds } from "../../media/attachment-refs.js"
import tools from "../tool-registry.js"
import { truncateText } from "../../helpers/text.js"
import { WORKER_MAX_DETAIL, WORKER_MAX_SUMMARY } from "../../worker/store.js"

const STATUSES = new Set(["done", "incomplete", "failed"])

tools.register({
  name: "worker_finish",
  requiresWorker: true,
  description: "后台任务结束工具。单独调用。完成任务输出 done，部分完成填 incomplete，无法完成输出 failed。user_summary 是给前台转述的客观简报或失败原因；需要用户补充信息时改用 request_input；只在后台任务中可用。",
  parameters: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...STATUSES], description: "done=完成，incomplete=部分完成，failed=失败" },
      user_summary: { type: "string", description: "给前台转述的客观简报或失败原因" },
      attachments: { ...ATTACHMENT_IDS, description: "done 时交付的成品 ID，取自工具结果里的“[附件 ...]”标记。只选需要发送给用户的结果，按交付顺序排列。" },
      detail: { type: "string", description: "可选完整细节，保存在任务记录中供 status 查询" },
    },
    required: ["status", "user_summary"],
  },
  execute: async (args, ctx) => {
    if (!ctx?.workerState) throw new Error("worker_finish 仅后台任务可用")
    const status = String(args?.status || "")
      .trim()
      .toLowerCase()
    if (!STATUSES.has(status)) throw new Error("status 必须是 done / incomplete / failed")
    const summary = String(args?.user_summary || "").trim()
    if (!summary) throw new Error("user_summary 不能为空")
    if (status === "done") ctx.workerState.progress?.validate()
    const ids = attachmentIds(args.attachments)
    if (ids.length) {
      if (status !== "done" || !ctx.workerState.taskId || !ctx.attachments) throw new Error("只能在任务成功时交付本任务的附件")
      await ctx.attachments.resolve(ids, ctx.event, ctx.workerState.taskId)
      ctx.signal?.throwIfAborted()
    }
    if (ctx.workerState.outcome) throw new Error("任务已进入终态，不能重复结束")
    const detail = String(args?.detail || "").trim()
    ctx.workerState.outcome = { status, ...(ids.length ? { attachments: ids } : {}), user_summary: truncateText(summary, WORKER_MAX_SUMMARY), detail: truncateText(detail, WORKER_MAX_DETAIL) }
    return "任务已结束"
  },
})
