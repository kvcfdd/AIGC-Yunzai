import { ATTACHMENT_IDS } from "../../media/attachment-refs.js"
import cfg from "../../../config/config.js"
import { INJECT_SOURCE } from "../../perception/injected-event.js"
import tools from "../tool-registry.js"
import { canUseWorker, isWorkerEnabled } from "../tool-policy.js"
import { ownerLabel } from "../../helpers/owner.js"
import { truncateText } from "../../helpers/text.js"
import { WORKER_MAX_DETAIL } from "../../worker/store.js"

const ACTIONS = new Set(["start", "append", "pause", "resume", "status", "cancel"])
const STATUS_LABELS = { queued: "排队中", running: "执行中", paused: "已暂停", need_input: "等待用户回答", done: "已完成", failed: "失败", incomplete: "结果不完整", cancelled: "已取消", interrupted: "执行中断" }
/** 给工具返回补上中文状态，模型无需自行查状态表 */
function withStatusLabel(row) {
  if (!row || typeof row !== "object" || !row.status) return row
  return { ...row, status_label: STATUS_LABELS[row.status] || String(row.status) }
}

tools.register(
  {
    name: "worker_task",
    description:
      "用途：把需要多步执行、耗时较长或需要专门工具的工作交给后台任务，完成后结果会自动回到当前对话，由你用自己的口吻转述。后台是一个独立执行任务的智能体，按自己的配置使用工具、技能与子代理，适合读写文件、运行命令、排查代码、联网检索、资料整理、批量处理等需要多步完成的工作；它不能直接和用户聊天或发送消息，需要用户知道的内容写进任务目标。start 立即返回 task_id，不需要轮询；用户补充或纠正执行中、排队中的任务时用 append 传入原 task_id 和补充要求，不要重新派发；pause 在当前这批工具执行完后生效；resume 继续任务或回答后台提问；status 查看任务状态、进度与工具记录，工具调用成功只说明工具执行过，任务是否满足要求仍需看结果；cancel 取消任务或停止尚未送达的结果通知。任务状态：queued=排队中，running=执行中，paused=已暂停，need_input=等待用户回答，done=已完成，failed=失败，incomplete=结果不完整，cancelled=已取消，interrupted=执行中断。start 时 prompt 要自包含，写清目标、必要背景、已确认的限制、每个附件的用途和期望结果，目标放在最前面；append 或 resume 时 prompt 填写用户回答或补充要求。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "start=新建，append=追加，pause=暂停，resume=继续，status=查看状态与进度，cancel=取消任务或停止尚未送达的结果通知" },
        attachments: { ...ATTACHMENT_IDS, description: "start / append / resume 时可选。" + ATTACHMENT_IDS.description },
        task_id: { type: "string", description: "任务 ID；除 start 外必填" },
        prompt: { type: "string", description: "自包含的任务说明；start 写清目标、背景、限制、附件用途与期望结果，append 或 resume 填写用户回答或补充要求；start / append 时必填，暂停后可直接 resume" },
      },
      required: ["action"],
    },
    execute: async (args, ctx) => {
      const worker = ctx?.worker
      if (!worker) throw new Error("后台任务未开启")
      if (ctx.isAmbient) return "旁听模式不能派发后台任务，请直接处理当前消息。"
      if (ctx.event?._injected && ctx.event._inject_source === INJECT_SOURCE.AGENT) return "收到后台任务结果时不能派发新的后台任务，请直接转述结果或回复用户。"
      const event = ctx?.event
      if (!event?.self_id || !event?.user_id) throw new Error("无法确定当前会话")
      // 默认仅主人可派发；开启 allow_others 后其他用户也可使用，后台执行仍保持内部权限
      const config = ctx?.config || cfg
      if (!canUseWorker(config, event)) return `权限不足：后台任务仅身份标识为 ${ownerLabel(config)} 的账号可使用`

      const action = String(args?.action || "")
        .trim()
        .toLowerCase()
      if (!ACTIONS.has(action)) throw new Error(`不支持的操作: ${action}`)

      const input = args.attachments === undefined ? {} : { attachments: args.attachments }
      if (action === "start") {
        const prompt = String(args?.prompt || "").trim()
        if (!prompt) throw new Error("prompt 不能为空")
        const row = await worker.start({ event, prompt, ...input })
        return JSON.stringify({ ok: true, ...withStatusLabel(row) })
      }

      const taskId = String(args?.task_id || "").trim()
      if (!taskId) throw new Error("请提供 task_id")

      if (action === "pause") return JSON.stringify({ ok: true, ...withStatusLabel(await worker.pause({ event, taskId })) })
      if (action === "resume" || action === "append") {
        const prompt = String(args?.prompt || "").trim()
        if (!prompt && (action === "append" || (await worker.status({ event, taskId })).status !== "paused")) throw new Error("prompt 不能为空")
        const row = await worker[action]({ event, taskId, prompt, ...input })
        return JSON.stringify({ ok: true, ...withStatusLabel(row) })
      }

      if (action === "status") {
        const row = await worker.status({ event, taskId })
        return JSON.stringify({ ok: true, ...withStatusLabel(row), result_detail: truncateText(row?.result_detail || "", WORKER_MAX_DETAIL) })
      }

      const row = await worker.cancel({ event, taskId })
      return JSON.stringify({ ok: true, ...withStatusLabel(row) })
    },
  },
  { enabled: () => isWorkerEnabled(cfg) },
)
