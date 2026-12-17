/** 同一份异步结果可能分条回复或并发发图。只在首次发送成功后记为已提醒。 */
export function withGroupMention(reply, userId) {
  const target = String(userId)
  const isTarget = part => part?.type === "at" && String(part.qq ?? part.data?.qq) === target
  const sent = result => result !== false && !result?.error
  let mentioned = false
  let pending = Promise.resolve()

  async function send(message, ...args) {
    const parts = Array.isArray(message) ? message : [message]
    const body = parts.filter(part => !isTarget(part))
    if (mentioned) {
      if (body.length === parts.length) return reply(message, ...args)
      return body.length ? reply(body, ...args) : false
    }
    const at = segment.at(userId)
    if (body.length !== parts.length) {
      const first = parts.findIndex(isTarget)
      const result = await reply(
        parts.filter((part, index) => index === first || !isTarget(part)),
        ...args,
      )
      mentioned = sent(result)
      return result
    }
    // 语音、文件和合并转发等必须单独发送，成功后再补提醒，不能改变媒体消息结构。
    if (body.some(part => typeof part !== "string" && !["text", "face", "at", "image"].includes(part?.type))) {
      const result = await reply(message, ...args)
      if (sent(result)) {
        try {
          mentioned = sent(await reply([at, " 任务结果已发出。"]))
        } catch (err) {
          logger.warn(`异步子代理群聊提醒失败: ${err.message}`)
        }
      }
      return result
    }
    const result = await reply([at, " ", ...body], ...args)
    mentioned = sent(result)
    return result
  }

  return (...args) => {
    const result = pending.then(() => send(...args))
    pending = result.catch(() => {})
    return result
  }
}
