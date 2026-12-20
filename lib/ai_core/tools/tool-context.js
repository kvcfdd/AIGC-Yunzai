/** 构建工具执行上下文 — 工具只依赖这里注入的服务，不直接 import 全局单例 */
export function createToolContext({ event, signal, services, userId, isAmbient, requestedAt = 0, toolPolicy = null }) {
  return {
    event,
    user_id: userId ?? event?.user_id,
    signal,
    isAmbient: !!isAmbient,
    requestedAt: Number(requestedAt) || 0,
    toolPolicy,
    worker: services.worker,
    attachments: services.attachments,
    attachmentDelivery: services.attachmentDelivery,
    workerState: services.workerState,
    config: services.config,
    database: services.database,
    memory: services.memory,
    llm: services.provider,
    tools: services.tools,
    schedule: services.schedule,
    skills: services.skills,
    skillNames: services.skillNames,
    redis: services.redis,
    logger: services.logger,
    bot: services.bot ?? globalThis.Bot,
    injectMessage: services.injectMessage ?? (params => globalThis.Bot.aigc.injectMessage(params)),
    sendQueue: services.sendQueue,
    enqueueSend: typeof services.sendQueue === "function" && event ? task => services.sendQueue(event, task) : null,
  }
}
