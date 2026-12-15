/** 后台任务和附件共用同一会话边界，私聊不得沿用群号。 */
export function sessionOf(event) {
  const self_id = String(event?.self_id || "")
  const user_id = String(event?.user_id || "")
  if (!self_id || !user_id) throw new Error("无法确定当前会话")
  if (event.isGroup && (event.group_id == null || String(event.group_id).trim() === "")) throw new Error("群会话缺少 group_id")
  return { self_id, user_id, group_id: event.isGroup ? String(event.group_id) : null }
}
