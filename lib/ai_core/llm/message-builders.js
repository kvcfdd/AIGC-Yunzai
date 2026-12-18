import { neutralizeReservedTags, stripReservedTags, xmlEscape } from "../helpers/xml.js"

/** 输出校验 — 清除学舌的引用前缀 */
export function stripQuotePrefix(text) {
  if (typeof text !== "string" || !text) return text
  return text.replace(/^\[引用[^\]]*\]\s*/, "").trim()
}

/** 清洗返回正文和 Responses 原始回放项。跨分片的标签也要按完整正文处理。 */
export function sanitizeAssistantResponse(res, allowTools) {
  const original = res.content || ""
  const quoted = stripQuotePrefix(original)
  const cleaned = stripReservedTags(quoted).trim()
  if (cleaned !== quoted) logger.warn("模型输出包含系统保留标签，已清除")
  res.content = cleaned
  if (!allowTools) res.tool_calls = undefined
  if (!res.response_items?.length) return

  let replaced = false
  res.response_items = res.response_items.flatMap(item => {
    if (item.type === "function_call" && !allowTools) return []
    if (item.type !== "message" || original === cleaned) return [item]
    // 原始分片可能包含已移除的文本，保留首条消息的 id 和其他非文本项。
    if (replaced || !cleaned) return []
    replaced = true
    return [{ ...item, content: [{ type: "output_text", text: cleaned }] }]
  })
}

/**
 * 从 provider 响应构建待持久化的 assistant 消息对象
 */
export function buildAssistantMessage(res) {
  return {
    role: "assistant",
    content: res.content || null,
    ...(res.tool_calls && { tool_calls: res.tool_calls }),
    ...(res.reasoning_content && {
      reasoning_content: res.reasoning_content,
    }),
    ...(res.reasoning_parts && { reasoning_parts: res.reasoning_parts }),
    // Responses API: stateless 回放需要原始 output items（含 id/call_id/encrypted_content）
    ...(res.response_items && { response_items: res.response_items }),
  }
}

/** 标记接收临时环境的当前发言，历史回放与当前发言使用相同的时间格式。 */
export const CURRENT_TURN = Symbol("current_turn")

/** 工具结果里的状态栏
 *  同样是 Symbol：适配器读取后作为独立组件发出，但不进入 payload、不落库 */
export const STATUS_BAR = Symbol("status_bar")

/** 仅用于请求副本。原始正文保持不变，JSON 和 SQLite payload 不会枚举这些字段。 */
export const RUNTIME_CONTEXT = Symbol("runtime_context")
export const HISTORY_SUMMARY = Symbol("history_summary")

/** 只创建一份请求数组，按需复制被标记的消息。运行环境、摘要包装和缓存断点都不落库。 */
export function buildRequestMessages({ systemMsg, history, pending, summary, runtimeContext, profile = "front" }) {
  const messages = [systemMsg, ...history, ...pending]
  if (runtimeContext) {
    const current = messages.findLastIndex(m => m.role === "user" && m[CURRENT_TURN])
    const index = current >= 0 ? current : messages.findLastIndex(m => m.role === "user")
    if (index >= 0) messages[index] = { ...messages[index], [RUNTIME_CONTEXT]: runtimeContext }
  }
  // 前台把共同经历附在静态人设之后。任务交接仍放在首条用户消息，不进入系统指令。
  if (summary && profile === "front") {
    messages[0] = { ...systemMsg, [HISTORY_SUMMARY]: "<conversation_memory>\n" + xmlEscape(summary) + "\n</conversation_memory>" }
  } else if (summary) {
    const index = messages.findIndex(m => m.role === "user")
    if (index >= 0) messages[index] = { ...messages[index], [HISTORY_SUMMARY]: "<context_summary>\n" + neutralizeReservedTags(summary) + "\n</context_summary>" }
  }
  // Anthropic 的缓存断点在历史末尾，本轮起点在第一条新消息，工具期间插话不改变起点。
  const end = history.length
  if (end) messages[end] = { ...messages[end], cache_break: true }
  if (pending.length) messages[end + 1] = { ...messages[end + 1], turn_start: true }
  return messages
}

/** 文件缓存路径标记 —— 文件不内联，只给出本地路径 */
export function filePathNote(msg) {
  const paths = (msg.file_paths || []).filter(p => typeof p === "string" && p)
  if (!paths.length) return ""
  return paths.map(p => `[文件已缓存](${p})`).join("\n")
}

/**
 * 构建 user 消息的公共元数据
 */
export function buildUserMessageMeta(e) {
  const meta = {
    time: Date.now(),
    chat_type: e.isGroup ? "群聊" : "私聊",
    [CURRENT_TURN]: true,
  }
  if (e.isGroup) {
    meta.group_name = e.group_name || ""
    if (e.group_id) meta.group_id = String(e.group_id)
  }
  if (e.message_id != null) meta.message_id = String(e.message_id)
  // 合成注入来源随 user 消息落盘，历史回放/检索可区分系统注入与用户发言
  if (e._injected) meta.inject_source = e._inject_source || "inject"
  if (e._agent_task?.task_id) meta.agent_task_id = e._agent_task.task_id
  if (e._agent_task?.status) meta.agent_task_status = e._agent_task.status
  return meta
}
