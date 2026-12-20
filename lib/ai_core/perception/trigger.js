import cfg from "../../config/config.js"
import { groupQuote } from "./group-topic.js"
import { getUserMessageText } from "./turn-input.js"

/** 群内请求结束后的一段静默期 */
const AMBIENT_SETTLE_MS = 10_000

/** 旁听模式提示 */
const AMBIENT_NOTICE = "旁听中...（请在群聊话题与你相关、或非常适合接话接梗时简短发言；若无话可说，请直接输出 [NO_REPLY] 保持沉默。）"

/** 取原始发言文本，只拼接文本段并跳过 @ 段，避免插件层命令标准化改写前缀；没有文本段时回退到事件文本 */
function getRawText(event) {
  if (Array.isArray(event.message)) {
    const text = event.message
      .filter(seg => seg?.type === "text")
      .map(seg => seg.text || "")
      .join("")
      .trim()
    if (text) return text
  }
  return String(event.msg || getUserMessageText(event)).trim()
}

/**
 * 感知层触发判定 — 开关/黑白名单/旁听概率与关键词/前缀过滤。
 *
 * @param {object} opts
 * @param {object} opts.event      QQ 消息事件
 * @param {object} opts.scheduler 请求调度器
 * @param {object} [opts.aigc]     AIGC 配置，默认读取 cfg.aigc
 * @returns {Promise<{accepted: boolean, isAmbient?: boolean, userMsg?: string}>}
 */
export async function evaluateTrigger({ event, scheduler, aigc = cfg.aigc || {} }) {
  if (aigc?.enable === false) return { accepted: false }

  if (event.isPrivate && aigc?.private_chat_enable === false && !event.isMaster) return { accepted: false }

  // 仅真好友私聊触发，协议端会把公众号推送当成私聊上报
  if (event.isPrivate && !event._injected) {
    const fl = event.bot?.fl
    if (fl && !fl.has(event.user_id)) return { accepted: false }
  }

  // 黑名单检查
  const blacklist = aigc?.qq_blacklist
  if (blacklist?.length) {
    const uid = String(event.user_id)
    for (const qq of blacklist) {
      if (String(qq) === uid) return { accepted: false }
    }
  }

  // 前缀过滤按原始发言判断，群 @ 消息的前缀在 at 段之后；注入消息是系统触发，不受此限
  const prefixFilter = Array.isArray(aigc?.prefix_filter) ? aigc.prefix_filter.filter(prefix => typeof prefix === "string" && prefix) : []
  if (prefixFilter.length && !event._injected) {
    const raw = getRawText(event)
    if (prefixFilter.some(prefix => raw.startsWith(prefix))) return { accepted: false }
  }

  let isAmbient = false
  let replying = false

  if (event.isGroup) {
    const whitelist = aigc?.group_whitelist
    if (whitelist?.length) {
      const gid = String(event.group_id)
      if (!whitelist.some(g => String(g) === gid)) return { accepted: false }
    }

    const gid = String(event.group_id)

    // 注入消息是系统显式触发，不进入 @ 或旁听门控
    if (!event._injected) {
      if (event.atBot) {
        if (scheduler.abortAmbient(gid)) logger.info(`群 ${gid} 用户 ${event.user_id} @触发，已中止群内旁听请求`)
      } else {
        const ambient = aigc?.proactive_group_chat
        const probability = Math.min(Math.max(Number(ambient?.probability) || 0, 0), 100)
        const names = Array.isArray(ambient?.keywords) ? ambient.keywords : []
        const text = names.length ? getUserMessageText(event).toLowerCase() : ""
        const keyword = names.find(name => typeof name === "string" && name.trim() && text.includes(name.trim().toLowerCase()))

        const busy = () => scheduler.hasActive?.(gid) || Date.now() - (scheduler.lastFinishedAt?.(gid) || 0) < AMBIENT_SETTLE_MS
        if (busy()) return { accepted: false }
        if (!keyword && ambient?.reply_to_bot === true) {
          const quote = await groupQuote(event)
          if (busy()) return { accepted: false }
          replying = quote && String(quote.sender?.user_id ?? quote.user_id) === String(event.self_id)
        }
        if (!keyword && !replying && probability <= 0) return { accepted: false }

        if (!keyword && !replying && Math.random() * 100 >= probability) return { accepted: false }
        logger.info(`群 ${gid} 旁听中...`)

        isAmbient = true
      }
    }
  }

  let userMsg
  if (isAmbient) {
    userMsg = `<ambient_notice>\n  ${AMBIENT_NOTICE}${replying ? " 群友正在引用你的消息，结合上下文判断是否需要回应。" : ""}\n</ambient_notice>`
    event._ambient_notice = true
    event._ambient = true
  } else {
    userMsg = getUserMessageText(event)
    if (!userMsg) return { accepted: false }
  }

  return { accepted: true, isAmbient, userMsg }
}
