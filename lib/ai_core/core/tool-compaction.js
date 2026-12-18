import { RUNTIME_CONTEXT, HISTORY_SUMMARY } from "../llm/message-builders.js"
import { resolveWorkerConfig } from "../worker/config.js"

/** 前台上下文窗口上限，单位 k token */
export const DEFAULT_FRONT_CONTEXT_K = 100
/** 后台上下文窗口上限，单位 k token */
export const DEFAULT_WORKER_CONTEXT_K = 600
/** 子代理使用自己的窗口，未配置时不受调用方窗口开关影响 */
export const DEFAULT_SUBAGENT_CONTEXT_K = 700

/** 保留的最近轮数 */
export const CONTEXT_KEEP_TURNS = 10

/** 达到阈值时触发压缩，0 表示关闭
 *  @param {object} config 完整配置
 *  @param {"front"|"worker"|"subagent"} [profile]
 *  @param {number} [windowK] 当前子代理的窗口上限 */
export function contextThreshold(config, profile = "front", windowK) {
  if (profile === "subagent") return windowTokens(windowK, DEFAULT_SUBAGENT_CONTEXT_K)
  if (profile === "worker") return windowTokens(resolveWorkerConfig(config).context_window_k, DEFAULT_WORKER_CONTEXT_K)
  return windowTokens(config?.aigc?.front_context_window_k, DEFAULT_FRONT_CONTEXT_K)
}

function windowTokens(raw, fallback) {
  const value = typeof raw === "string" && raw.trim() ? Number(raw) : raw
  if (value === 0) return 0
  const k = Number.isFinite(value) && value > 0 ? value : fallback
  return Math.max(1, Math.floor(k * 1000))
}

/** 压缩时保留的最近轮数：1/10，至少 3 轮，最多 10 轮 */
export function keepTurnCount(totalTurns) {
  const total = Math.max(0, Math.floor(Number(totalTurns) || 0))
  return Math.max(3, Math.min(CONTEXT_KEEP_TURNS, Math.ceil(total / 10)))
}

function isCjkCode(cp) {
  return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)
}

function isEmojiCode(cp) {
  return cp === 0x200d || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f000 && cp <= 0x1faff)
}

/** 粗略 token 估算：CJK 1/字、其他 0.3/字符、emoji 2/个；宁可偏大 */
export function estimateTextTokens(text) {
  if (!text) return 0
  let cjk = 0
  let emoji = 0
  let other = 0
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0)
    if (isCjkCode(cp)) cjk++
    else if (isEmojiCode(cp)) emoji++
    else other++
  }
  return Math.ceil(cjk + emoji * 2 + other * 0.3)
}

/** 总输入 token 估算：消息 + 额外运行时上下文与工具定义
 *  用于 provider 未返回 usage 时的兜底，以及压缩后重新估算 */
export function estimateContextTokens(messages, extraText = "") {
  let total = estimateTextTokens(extraText)
  for (const m of messages || []) {
    if (!m) continue
    total += estimateTextTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))
    total += estimateTextTokens(m.reasoning_content)
    total += estimateTextTokens(m[RUNTIME_CONTEXT])
    total += estimateTextTokens(m[HISTORY_SUMMARY])
    if (m.tool_calls) total += estimateTextTokens(JSON.stringify(m.tool_calls))
    if (m.response_items) total += estimateTextTokens(JSON.stringify(m.response_items))
    total += (m.images?.length || 0) * 765
    total += (m.audios?.length || 0) * 500
    total += (m.videos?.length || 0) * 1000
    if (m.file_paths?.length) total += estimateTextTokens(m.file_paths.filter(Boolean).join("\n"))
  }
  return Math.ceil(total)
}

/** 收集工具调用组：assistant(tool_calls) + 紧随其后的 tool 结果 */
export function collectToolGroups(messages) {
  const groups = []
  const list = messages || []
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    if (m?.role !== "assistant" || !m.tool_calls?.length) continue
    const group = [i]
    let j = i + 1
    while (j < list.length && list[j]?.role === "tool") {
      group.push(j)
      j++
    }
    groups.push(group)
    i = j - 1
  }
  return groups
}

/** 选出要摘除的工具组：前 3/4，至少摘 1 组，保留最近 1/4 */
export function selectToolGroupsForCompaction(groups, keepRatio = 0.25) {
  if (!groups?.length) return { remove: [], keep: [] }
  const ratio = Math.min(Math.max(Number(keepRatio) || 0.25, 0), 1)
  const removeCount = Math.max(1, Math.floor(groups.length * (1 - ratio)))
  return { remove: groups.slice(0, removeCount), keep: groups.slice(removeCount) }
}
