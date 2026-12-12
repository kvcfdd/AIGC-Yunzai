import tools from "../tool-registry.js"
import { truncateText } from "../../helpers/text.js"
import { WORKER_MAX_SUMMARY as MAX_QUESTION } from "../../worker/store.js"

tools.register({
  name: "request_input",
  requiresWorker: true,
  description: "后台任务向用户提问并暂停执行。任务存在歧义、缺少关键条件，或即将执行未授权的高危操作时调用；用户回复后任务继续。question 要写清需要用户回答或确认的内容；只在后台任务中可用。",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string", description: "需要用户回答或确认的问题" },
    },
    required: ["question"],
  },
  execute: async (args, ctx) => {
    if (!ctx?.workerState) throw new Error("request_input 仅后台任务可用")
    const question = String(args?.question || "").trim()
    if (!question) throw new Error("question 不能为空")
    if (ctx.workerState.outcome) throw new Error("任务已进入终态，不能重复结束")
    ctx.workerState.outcome = { status: "need_input", user_summary: truncateText(question, MAX_QUESTION), detail: "" }
    return "已向用户提问，任务暂停，等待用户回复"
  },
})
