import cfg from "../../config/config.js"
import common from "../../common/common.js"
import voice from "./voice.js"
import { parseReplyParts, sanitizeVoiceText, stripVoiceTags, stripVoiceEmotionTags, toMessageSegments } from "./reply-format.js"

/**
 * 输出适配器 — 把结构化回复转换为 QQ 消息并发送。
 *
 * @param {object} opts
 * @param {object} opts.event   当前消息事件
 * @param {Function} opts.reply 发送函数 (msg, quote) => Promise
 * @param {object} [opts.config] 配置对象，默认 cfg
 */
export function createReplySender({ event, reply, config = cfg }) {
  const send = (msg = "", quote = false) => {
    if (event && !event.isGroup) quote = false
    return reply(toMessageSegments(stripVoiceTags(msg), event), quote)
  }

  /** 发送结果判定：加载器发送失败会返回 { error }，不能只看 false */
  const sentOk = res => res !== false && !res?.error

  /** 按解析后的消息段发送：文字直发，语音转 TTS（解析层保证文字与语音二选一） */
  async function sendParts(parts, quote = true) {
    let quoted = false
    for (let i = 0; i < parts.length; i++) {
      const { type, text } = parts[i]
      if (!text) continue
      if (type === "voice") {
        // 转语音前清洗文本：只移除 XML 标签，保留换行与标点
        const clean = sanitizeVoiceText(text)
        if (!clean) continue
        // 语音不可用或转换失败时降级为文本，同步移除情绪标签
        const fallback = async () => {
          const plain = stripVoiceEmotionTags(text)
          if (!plain) return
          const shouldQuote = !quoted && quote
          if (sentOk(await send(plain, shouldQuote))) quoted = true
        }
        try {
          if (voice.available(config) && voice.allowed(event, config)) {
            const audio = await voice.tts(clean, config)
            if (sentOk(await event.reply(segment.record(audio)))) quoted = true
            else await fallback()
          } else {
            await fallback()
          }
        } catch (err) {
          logger.error(`语音转换失败，降级为文本: ${err.message}`)
          await fallback()
        }
      } else {
        const shouldQuote = !quoted && quote
        if (sentOk(await send(text, shouldQuote))) quoted = true
      }
      if (i < parts.length - 1) await new Promise(r => setTimeout(r, Math.random() * 1000 + 1000))
    }
    return quoted
  }

  /** 以合并转发方式发送本轮过程轨迹（思维链/工具调用/工具结果/中间输出） */
  async function sendTurnTrace(sections) {
    if (!sections?.length) return
    const msg = await common.makeForwardMsg(
      event,
      sections.map(text => ({ type: "text", data: { text } })),
    )
    return reply(msg)
  }

  const parse = (text, opts = {}) => parseReplyParts(text, { ...opts, allowVoice: voice.allowed(event, config) })

  return { send, sendParts, sendTurnTrace, parseReplyParts: parse }
}
