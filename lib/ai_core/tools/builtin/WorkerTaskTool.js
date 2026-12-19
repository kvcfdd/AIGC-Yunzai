import { ATTACHMENT_IDS } from "../../media/attachment-refs.js"
import cfg from "../../../config/config.js"
import { INJECT_SOURCE } from "../../perception/injected-event.js"
import tools from "../tool-registry.js"
import { canUseWorker, isWorkerEnabled } from "../tool-policy.js"
import { ownerLabel } from "../../helpers/owner.js"
import { truncateText } from "../../helpers/text.js"
import { WORKER_MAX_DETAIL } from "../../worker/store.js"

const ACTIONS = new Set(["start", "resume", "status", "cancel"])

tools.register(
  {
    name: "worker_task",
    description:
      "用途：仅在已决定承接需要多步执行的任务时使用。可用于读改文件、运行命令、排查代码或长时间检索。start 立即返回 task_id，不等待任务完成，完成后结果会自动注入当前对话，不需要轮询；resume 用 task_id 继续任务或回答后台提问；status 查看任务状态与进度；cancel 可取消任务或忽略已结束任务的未投递提示。任务状态：queued=排队中，running=执行中，need_input=等待用户回答，done=已完成，failed=失败，incomplete=结果不完整，cancelled=已取消，interrupted=执行中断。start 时 prompt 要自包含，写清目标、必要背景、已确认的限制、每个附件的用途和期望结果，目标放在最前面；resume 时 prompt 填写用户回答或补充要求。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "start=新建，resume=继续，status=查看状态与进度，cancel=取消或忽略未投递提示" },
        attachments: { ...ATTACHMENT_IDS, description: "start / resume 时可选。" + ATTACHMENT_IDS.description },
        task_id: { type: "string", description: "任务 ID；resume / status / cancel 时必填" },
        prompt: { type: "string", description: "自包含的任务说明；start 写清目标、背景、限制、附件用途与期望结果，resume 填写用户回答或补充要求；start / resume 时必填" },
      },
      required: ["action"],
    },
    execute: async (args, ctx) => {
      const worker = ctx?.worker
      if (!worker) throw new Error("后台任务未开启")
      if (ctx.isAmbient) return "旁听模式不能派发后台任务，请直接处理当前消息。"
      if (ctx.event?._injected && ctx.event._inject_source === INJECT_SOURCE.AGENT) return "后台结果注入轮不能派发后台任务，请直接转述后台结果或回复用户。"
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
        return JSON.stringify({ ok: true, ...row })
      }

      const taskId = String(args?.task_id || "").trim()
      if (!taskId) throw new Error("请提供 task_id")

      if (action === "resume") {
        const prompt = String(args?.prompt || "").trim()
        if (!prompt) throw new Error("prompt 不能为空")
        const row = await worker.resume({ event, taskId, prompt, ...input })
        return JSON.stringify({ ok: true, ...row })
      }

      if (action === "status") {
        const row = await worker.status({ event, taskId })
        return JSON.stringify({ ok: true, ...row, result_detail: truncateText(row?.result_detail || "", WORKER_MAX_DETAIL) })
      }

      const row = await worker.cancel({ event, taskId })
      return JSON.stringify({ ok: true, ...row })
    },
  },
  { enabled: () => isWorkerEnabled(cfg) },
)
