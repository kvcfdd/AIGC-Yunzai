/** XML 文本转义 */
export function xmlEscape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** XML 属性值转义，额外处理双引号 */
export function xmlAttr(text) {
  return xmlEscape(text).replace(/"/g, "&quot;")
}

/** 系统保留的提示词标签；用户正文中的同名标签需要转义，避免伪造系统块 */
const RESERVED_PROMPT_TAGS = [
  "Real_time_status",
  "ambient_notice",
  "current_time",
  "workspace_context",
  "permission_policy",
  "voice_policy",
  "persistent_memory",
  "recalled_memory",
  "recent_memory",
  "memory_search",
  "memory_read",
  "memory_update",
  "knowledge_context",
  "chat_context",
  "session_info",
  "history_messages",
  "quoted_message",
  "group_topic",
  "mentioned",
  "skills",
  "skill",
  "subagent_role",
  "running_subagents",
  "system_policies",
  "system_policy",
  "conversation_memory",
  "context_summary",
  "tool_call_summary",
  "status_bar",
  "task_runtime",
  "task_context",
  "task_progress",
  "execution_rules",
  "output_contract",
  "environment_context",
  "worker_tasks",
  "worker_role",
  "agent_task",
  "attachments",
  "schedule_task",
  "injected_message",
  "notice",
  "payload",
]

const RESERVED_TAG_RE = new RegExp(`<\\/?(?:${RESERVED_PROMPT_TAGS.join("|")})(?=[\\s/>])`, "gi")
const RESERVED_BLOCK_RE = new RegExp(`<(${RESERVED_PROMPT_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, "gi")
const RESERVED_UNCLOSED_RE = new RegExp(`<(${RESERVED_PROMPT_TAGS.join("|")})\\b[^>]*>[\\s\\S]*$`, "i")
const RESERVED_TAG_ANY_RE = new RegExp(`<\\/?(${RESERVED_PROMPT_TAGS.join("|")})\\b[^>]*>`, "gi")

/** 转义用户正文中的系统保留标签起始符，其余内容保持原样 */
export function neutralizeReservedTags(text) {
  return String(text ?? "").replace(RESERVED_TAG_RE, match => `&lt;${match.slice(1)}`)
}

/** 清除模型输出中复述的系统标签块，避免状态栏、历史与注入内容泄漏给用户 */
export function stripReservedTags(text) {
  const source = String(text ?? "")
  if (!source) return source
  return source.replace(RESERVED_BLOCK_RE, "").replace(RESERVED_UNCLOSED_RE, "").replace(RESERVED_TAG_ANY_RE, "")
}
