/** XML 文本转义 */
export function xmlEscape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** 系统保留的提示词标签；用户正文中的同名标签需要转义，避免伪造系统块 */
const RESERVED_PROMPT_TAGS = ["Real_time_status", "trigger_context", "trigger_prompt", "workspace_context", "permission_policy", "voice_policy", "persistent_memory", "knowledge_context", "chat_context", "session_info", "history_messages", "mentioned", "persona", "capability_protocol", "skills", "skill", "plugins", "plugin", "available_tools", "tool", "system_policies", "context_summary", "tool_call_summary", "status_bar"]

const RESERVED_TAG_RE = new RegExp(`<\\/?(?:${RESERVED_PROMPT_TAGS.join("|")})(?=[\\s/>])`, "gi")

/** 转义用户正文中的系统保留标签起始符，其余内容保持原样 */
export function neutralizeReservedTags(text) {
  return String(text ?? "").replace(RESERVED_TAG_RE, match => `&lt;${match.slice(1)}`)
}
