/** 工具之间仅传宿主签发的有序引用，严禁把 URL、路径或 Base64 当成附件 ID。 */
export const MAX_ATTACHMENTS = 10
export const ATTACHMENT_TYPES = { image: "img", video: "vid", audio: "aud", file: "file" }
export const ATTACHMENT_IDS = {
  type: "array",
  items: { type: "string" },
  maxItems: MAX_ATTACHMENTS,
  description: "按需要的顺序传入本会话的附件 ID（img_、vid_、aud_、file_），顺序与任务说明中的附件用途一致，例如改图时先传底图再传参考图。不要传路径、URL 或 Base64。",
}

export function isAttachmentId(value) {
  return typeof value === "string" && /^(?:img|vid|aud|file)_[a-f0-9]{24}$/.test(value)
}

export function attachmentIds(ids = []) {
  if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS) throw new Error(`attachments 必须是最多 ${MAX_ATTACHMENTS} 个有效附件 ID 的数组`)
  const list = [...ids]
  if (!list.every(isAttachmentId)) throw new Error("请使用有效的附件 ID")
  if (new Set(list).size !== list.length) throw new Error("附件 ID 重复")
  return list
}

/** 压缩模型可能漏掉或改写 ID。仅从结构化消息和上次宿主附加的索引保留最近一批。 */
export function summaryAttachments(messages, previous = "") {
  const index = previous.match(/(?:^|\n)\[附件索引 ([a-z0-9_ ]+)\]$/)?.[1]?.split(" ") || []
  const ids = [...index, ...messages.flatMap(m => m.attachments || [])].filter(isAttachmentId)
  return [...new Set(ids.reverse())].slice(0, MAX_ATTACHMENTS).reverse()
}

export function withAttachmentIndex(text, ids) {
  if (!ids.length) return text
  return text.replace(/\n?\[附件索引 [a-z0-9_ ]+\]$/, "") + "\n[附件索引 " + ids.join(" ") + "]"
}
