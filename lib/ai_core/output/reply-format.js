import { faceId } from "../helpers/face.js"
import { stripReservedTags } from "../helpers/xml.js"
import { stripQuotePrefix } from "../llm/message-builders.js"

export { stripQuotePrefix }

/** LLM 回复 → QQ 消息段: @name/@QQ 转为 at，[表情名] 转为表情 */
export function toMessageSegments(text, event) {
  if (typeof text !== "string" || !text) return text

  const parts = []
  let last = 0
  // @mention: 前面有无空格均可，后面必须空格或结尾；face: [中文/A-Z]
  const re = /(\s?)@([\p{Script=Han}\w]+)(?=\s|$)|\[([\p{Script=Han}\w]+)\]/gu
  let m
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ type: "text", data: { text: text.slice(last, m.index) } })
    if (m[2]) {
      const target = m[2]
      if (/^\d+$/.test(target)) {
        if (m[1]) parts.push({ type: "text", data: { text: m[1] } })
        parts.push(segment.at(target))
      } else {
        let qq = null
        try {
          if (event?.isGroup) {
            const ml = Bot.gml?.get(event.group_id)
            if (ml)
              for (const [id, info] of ml) {
                if (info.card === target || info.nickname === target) {
                  qq = id
                  break
                }
              }
          }
        } catch {}
        if (qq) {
          if (m[1]) parts.push({ type: "text", data: { text: m[1] } })
          parts.push(segment.at(qq))
        } else parts.push({ type: "text", data: { text: m[0] } })
      }
    } else if (m[3]) {
      const id = faceId(m[3])
      parts.push(id >= 0 ? { type: "face", id } : { type: "text", data: { text: m[0] } })
    }
    last = m.index + m[0].length
  }
  if (!parts.length) return text
  if (last < text.length) parts.push({ type: "text", data: { text: text.slice(last) } })
  return parts
}

/** 自动分条：存在空行时按空行切分，否则按换行切分 */
const BLANK_LINE_SPLIT_RE = /\n\s*\n/
const LINE_BREAK_SPLIT_RE = /\n/
/** 代码块围栏 */
const CODE_FENCE_RE = /(^|\n)\s*(?:```|~~~)/
/** 代码行特征：缩进代码块、常见语句开头、箭头函数或括号/分号结尾 */
const CODE_LINE_RE = /^(?: {4,}\S|\s*(?:import|export|const|let|var|function|class|def|async|await|return|if|for|while|switch|try|catch|throw|#include|package|public|private|SELECT|INSERT|UPDATE|DELETE|CREATE)\b|.*(?:=>|[{};])\s*$)/
/** 语音段 */
const VOICE_TAG_RE = /<voice>([\s\S]*?)<\/voice>/gi
/** 文本中残留的 voice 标签，发送前清除避免泄漏给用户 */
const RESIDUAL_VOICE_TAG_RE = /<\/?voice>/gi
/** 语音情绪标签 */
const VOICE_EMOTION_RE = /\{\{[\s\S]*?\}\}/g
/** 表情包段 */
const STICKER_TAG_RE = /<sticker>([\s\S]*?)<\/sticker>/gi
/** 文本中残留的 sticker 标签，发送前清除避免泄漏给用户 */
const RESIDUAL_STICKER_TAG_RE = /<\/?sticker>/gi
/** 语音/表情包标签按出现顺序解析，标签只允许并列，不支持嵌套 */
const PART_TAG_RE = /<(voice|sticker)>([\s\S]*?)<\/\1>/gi

/** 清除残留的 voice 标签，避免模型输出原样泄漏 */
export function stripVoiceTags(text) {
  return typeof text === "string" ? text.replace(RESIDUAL_VOICE_TAG_RE, "") : text
}

/** 语音降级为文本时移除情绪标签，纯文本回复保持原样 */
export function stripVoiceEmotionTags(text) {
  return typeof text === "string" ? text.replace(VOICE_EMOTION_RE, "").trim() : text
}

/** 粗略判断回复是否为代码，避免自动分条把代码切散 */
function looksLikeCode(text) {
  if (CODE_FENCE_RE.test(text)) return true
  const lines = text.split("\n").filter(line => line.trim())
  if (lines.length < 2) return false
  const codeLines = lines.filter(line => CODE_LINE_RE.test(line)).length
  return codeLines >= 2 && codeLines / lines.length >= 0.5
}

/** 文本段清理与自动分条 */
function buildTextParts(text, maxChars) {
  const cleaned = stripReservedTags(stripVoiceTags(text)).replace(RESIDUAL_STICKER_TAG_RE, "").trim()
  if (!cleaned) return []
  const limit = Number(maxChars)
  const splitRe = BLANK_LINE_SPLIT_RE.test(cleaned) ? BLANK_LINE_SPLIT_RE : LINE_BREAK_SPLIT_RE
  const pieces = Number.isFinite(limit) && limit > 0 && cleaned.length < limit && !looksLikeCode(cleaned) ? cleaned.split(splitRe) : [cleaned]
  return pieces
    .map(piece => piece.trim())
    .filter(Boolean)
    .map(piece => ({ type: "text", text: piece }))
}

/** 嵌套的 voice/sticker 标签不参与解析，只保留其中的文字 */
function stripNestedTags(text) {
  return text.replace(/<\/?(?:voice|sticker)>/gi, "")
}

/**
 * 解析 LLM 回复 → 消息段 [{ type: "text"|"voice"|"sticker", text?, name? }]
 *  - 文本、语音、表情包按出现顺序依次排列，可以混排
 *  - voice/sticker 标签不能嵌套，嵌套时只保留外层标签的文字内容
 *  - allowVoice 为 false 时语音不可用，语音内容按文本发送，表情包照常解析
 *  - maxChars 大于 0 时，非代码且短于该长度的纯文本自动分条，有空行按空行切分，否则按换行切分；0 表示关闭
 *  - 空内容返回空数组
 */
export function parseReplyParts(text, { maxChars = 0, allowVoice = true } = {}) {
  if (typeof text !== "string") return []

  // 语音不可用时只去掉标签，语音块内的情绪标签与嵌套标签一并移除；纯文本保持原样
  const source = allowVoice ? text : text.replace(VOICE_TAG_RE, (_, inner) => stripVoiceEmotionTags(stripNestedTags(inner)))

  // 文本、语音、表情包按出现顺序解析
  const parts = []
  const re = allowVoice ? new RegExp(PART_TAG_RE.source, "gi") : new RegExp(STICKER_TAG_RE.source, "gi")
  let last = 0
  let m
  while ((m = re.exec(source)) !== null) {
    if (m.index > last) parts.push(...buildTextParts(source.slice(last, m.index), maxChars))
    const kind = allowVoice ? m[1].toLowerCase() : "sticker"
    const inner = stripReservedTags(stripNestedTags(allowVoice ? m[2] : m[1])).trim()
    if (inner) {
      if (kind === "voice") parts.push({ type: "voice", text: inner })
      else parts.push({ type: "sticker", name: inner })
    }
    last = m.index + m[0].length
  }
  if (last < source.length) parts.push(...buildTextParts(source.slice(last), maxChars))
  return parts
}

/** 语音合成前清洗文本：只移除 XML 标签，保留换行与标点，让合成断句与停顿更自然 */
export function sanitizeVoiceText(text) {
  if (typeof text !== "string") return ""
  // 标签不跨行匹配，避免正文中的孤立尖括号吞掉多行内容
  return text.replace(/<[^>\n]*>/g, "").trim()
}
