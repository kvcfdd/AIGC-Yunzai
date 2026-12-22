// 媒体发送和异步派发在各自的执行入口登记，同步子代理沿用当前事件检查实际调用。
const READ_ONLY = new Set(["read", "glob", "grep", "web_search", "web_fetch", "media_load", "sticker_list", "user_info", "memory_read", "memory_search", "kb_search", "skill"])

export function protectScheduledTool(delivery, tool, args) {
  if (tool.source === "builtin") {
    if (READ_ONLY.has(tool.name) || tool.name === "media" || tool.name === "subagent") return
    const action = String(args?.action || "")
      .trim()
      .toLowerCase()
    if (action === "list" && (tool.name === "schedule_task" || tool.name === "group_notice")) return
    if (action === "status" && tool.name === "worker_task") return
  }
  protectScheduledEffect(delivery)
}

export function protectScheduledEffect(delivery) {
  if (!delivery?.scheduled) return
  for (const attempt of delivery.schedules) {
    if (!delivery.effectStarted) attempt.protect()
    attempt.effects++
  }
  delivery.effectStarted = true
}

/** 只有实际发送到会话的工具输出才计入静默轮回执。 */
export async function sendToolReply(event, send) {
  const delivery = event?._delivery
  if (!delivery?.scheduled) return send()
  protectScheduledEffect(delivery)
  try {
    const result = await send()
    if (result === false || result === null || result?.error) {
      delivery.directFailed = true
      // 明确拒发只撤销本次计数。异常回执可能来自超时，其他并发调用也可能已经生效。
      if (result === false) for (const attempt of delivery.schedules) attempt.effects--
    } else {
      delivery.directSent = true
      delivery.directFailed = false
    }
    return result
  } catch (err) {
    delivery.directFailed = true
    throw err
  }
}

/** 一次性任务先保存待发送的分段。合并的任务用同一个编号标识这份通知。 */
export function sendReplyParts(event, sender, parts, quote) {
  const attempts = event._delivery?.schedules
  if (!attempts?.length) return sender.sendParts(parts, quote)
  if (!parts.length) return { ok: true, sent: 0 }
  const pending = new Set(parts)
  const batch = attempts.flatMap(attempt => attempt.rows)
  const save = () => attempts[0].saveReply(batch, [...pending])
  save()
  return sender.sendParts(parts, quote, part => {
    pending.delete(part)
    save()
  })
}
