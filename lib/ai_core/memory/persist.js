/** 落盘时无条件丢弃的媒体字段 —— 已由 applyMediaPathMarkers 转成文本标记
 *  file_paths 不在此列: 文件不内联，路径随 payload 落盘供历史回放 */
export const MEDIA_FIELDS = ["images", "image_paths", "videos", "video_paths", "audios", "audio_paths"]

/** 兼容拦截旧式字符串字段。请求标记即使误传到持久化层也不能成为历史。 */
export const REQUEST_ONLY_FIELDS = new Set(["runtime_context", "history_summary", "status_bar", "cache_break", "turn_start"])

/** 历史轮次标记 —— 仅内存使用；Symbol 不进入 payload、不落库，对象展开时会一并复制 */
export const HISTORY_TURN = Symbol("history_turn")
export const HISTORY_CREATED_AT = Symbol("history_created_at")
/** 单次模型响应的用量只写历史专列，避免进入消息正文或模型回放。 */
export const RESPONSE_TOKENS = Symbol("response_tokens")

/** 落盘前把媒体编码替换为 [xx](本地路径) 引用：
 *  用户消息按占位符顺序逐个替换，无路径的标为已过期；工具消息在文本后追加路径标记 */
export function applyMediaPathMarkers(m) {
  // 占位符可能带原始 URL（extractMsgText 提取为 [xx](url)），替换时一并吞掉避免双重标记；
  // 名称与路径都容忍括号: 原名(如「报告(1).md」)会被 safeFileBase 一路带进
  // 缓存路径，用 [^)]* 匹配只会取到第一个 )，占位符替换不成功、本地路径只能
  // 追加到文末，正文里反而留下原始 URL
  const kinds = [
    { list: m.images, paths: m.image_paths, label: "图片", re: /\[图片(?::\s*([^\]\n]*?))?\](?:\((?:[^()\n]|\([^()\n]*\))*\))?/g, hasName: true },
    { list: m.videos, paths: m.video_paths, label: "视频", re: /\[视频(?::\s*([^\]\n]*?))?\](?:\((?:[^()\n]|\([^()\n]*\))*\))?/g, hasName: true },
    { list: m.audios, paths: m.audio_paths, label: "语音", re: /\[语音(?::\s*([^\]\n]*?))?\](?:\((?:[^()\n]|\([^()\n]*\))*\))?/g, hasName: true },
  ]
  for (const { list, paths, label, re, hasName } of kinds) {
    if (!list?.length) continue
    const filePaths = (paths || []).filter(Boolean)
    let content = m.content || ""
    if (m.role === "user") {
      // 用户消息的占位符与媒体数组同序，逐个替换；无路径的标为已过期
      let idx = 0
      content = content.replace(re, (...args) => {
        const p = (paths || [])[idx++]
        const name = hasName ? args[1] : null
        if (!p) return name ? `[${label}: ${name} 已过期]` : `[${label}已过期]`
        return name ? `[${label}: ${name}](${p})` : `[${label}](${p})`
      })
      // 占位符少于媒体数，剩余路径追加到文本末尾
      const extra = (paths || []).slice(idx).filter(Boolean)
      if (extra.length) content += "\n" + extra.map(p => `[${label}](${p})`).join("\n")
    } else if (filePaths.length) {
      const markers = filePaths.map(p => `[${label}](${p})`).join("\n")
      content = content ? `${content}\n${markers}` : markers
    }
    m.content = content || null
  }
}

/** 工具结果落盘上限：超长时保留头尾，避免单条结果撑大数据库与后续上下文 */
export const TOOL_CONTENT_MAX = 8192
const TOOL_CONTENT_HEAD = 4089
const TOOL_CONTENT_TAIL = 1024

/** 超长工具结果 → 头 head + marker + 尾 tail；长度未超过 max 原样返回 */
export function truncateToolContent(content, { head = TOOL_CONTENT_HEAD, tail = TOOL_CONTENT_TAIL, max = head + tail + 3, marker = "..." } = {}) {
  if (typeof content !== "string") return content
  const limit = Math.max(0, Math.floor(Number(max) || 0))
  if (content.length <= limit) return content
  const omission = String(marker).slice(0, limit)
  const remaining = Math.max(0, limit - omission.length)
  const headLength = Math.min(Math.max(0, Math.floor(Number(head) || 0)), remaining)
  const tailLength = Math.min(Math.max(0, Math.floor(Number(tail) || 0)), remaining - headLength)
  return `${content.slice(0, headLength)}${omission}${tailLength ? content.slice(-tailLength) : ""}`
}

/** 落盘前裁剪工具返回内容，不影响当前轮已发送的完整结果 */
function clipToolContent(m) {
  if (m?.role !== "tool" || typeof m.content !== "string" || m.content.length <= TOOL_CONTENT_MAX) return
  const omitted = m.content.length - TOOL_CONTENT_HEAD - TOOL_CONTENT_TAIL
  m.content = truncateToolContent(m.content, { max: TOOL_CONTENT_MAX, marker: `...(已省略${omitted}字符)...` })
}

/** 群聊窗口按整轮裁剪，保留完整的工具返回文本。 */
export function prepareForPersist(m, { keepFullTools = false } = {}) {
  for (const key of REQUEST_ONLY_FIELDS) delete m[key]
  if (!keepFullTools) clipToolContent(m)
  // 有宿主附件标签时无需再暴露缓存路径。兼容尚未登记附件的旧消息与独立调用。
  if (!m.attachments?.length) applyMediaPathMarkers(m)
  for (const key of MEDIA_FIELDS) delete m[key]
}

/** 按历史轮次分组；无轮次标记的消息另起一组 */
export function groupMessagesByTurn(messages) {
  const groups = []
  for (const m of messages || []) {
    const turn = m?.[HISTORY_TURN]
    const last = groups.at(-1)
    if (!last || (turn == null ? last.turn != null : last.turn !== turn)) groups.push({ turn, messages: [] })
    groups.at(-1).messages.push(m)
  }
  return groups
}
