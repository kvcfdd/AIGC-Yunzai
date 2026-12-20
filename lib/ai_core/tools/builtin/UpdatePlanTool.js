import tools from "../tool-registry.js"

tools.register({
  name: "update_plan",
  requiresWorker: true,
  description: "单独调用，提交完整计划并更新进度。保留已有步骤，可新增。完成时引用成功工具回执 check_id，无法自动核验的步骤填 evidence 说明核对依据。跳过须说明原因，最终按 incomplete 交付。",
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: {
          type: "object",
          properties: {
            step: { type: "string", description: "稳定且唯一的步骤名称，写明可核对的目标" },
            status: { type: "string", enum: ["pending", "in_progress", "completed", "skipped"] },
            check_id: { type: "integer", description: "任务状态中的成功工具回执编号" },
            evidence: { type: "string", description: "核对依据或跳过原因" },
          },
          required: ["step", "status"],
        },
      },
    },
    required: ["steps"],
  },
  execute: async (args, ctx) => {
    if (!ctx.workerState?.progress) throw new Error("仅后台父任务可更新计划")
    return ctx.workerState.progress.update(args.steps)
  },
})
