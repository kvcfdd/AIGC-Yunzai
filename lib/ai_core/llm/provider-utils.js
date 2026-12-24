import { formatMsgTime } from "../helpers/time.js"
import { neutralizeReservedTags } from "../helpers/xml.js"
import { CURRENT_TURN, RUNTIME_CONTEXT, HISTORY_SUMMARY, STATUS_BAR } from "./message-builders.js"
import { AigcError } from "./errors.js"
import { nextApiKey } from "./api-keys.js"
import { isRetryableError, isTimeoutError, isUserAbortError, sleepWithSignal, describeErrorCode } from "./retry.js"

/** 单次请求超时 300 秒 */
export const REQUEST_TIMEOUT_MS = 300_000
/** 失败重试间隔 5~10 秒随机 */
const RETRY_DELAY_MIN_MS = 5_000
const RETRY_DELAY_MAX_MS = 10_000

/** API Key 脱敏: 前 5 位 + *** + 末 4 位，过短返回 ? */
export function maskKey(key) {
  if (typeof key !== "string" || key.length <= 8) return "?"
  return `${key.slice(0, 5)}***${key.slice(-4)}`
}

/** 当前轮正文不带时间前缀，历史回放附加分钟级时间与会话前缀。只有宿主已处理的正文可以带系统标签。 */
export function textWithContext(msg) {
  const body = msg.pre_sanitized ? String(msg.content || "") : neutralizeReservedTags(msg.content)
  if (!msg.time || msg[CURRENT_TURN]) return body
  const time = formatMsgTime(msg.time).slice(0, 16)
  if (msg.group_speaker != null) {
    const speaker = msg.group_speaker ? "[" + neutralizeReservedTags(msg.group_speaker.replace(/[\r\n\[\]]/g, " ")) + "] " : ""
    return "[" + time + "]" + speaker + body
  }
  const group = msg.chat_type === "群聊" && msg.group_name ? " " + String(msg.group_name).replace(/[\r\n\[\]]/g, " ") : ""
  const label = msg.chat_type ? " " + msg.chat_type + group : ""
  return "[" + time + neutralizeReservedTags(label) + "] " + body
}

/** 单段系统提示的协议在出站时追加前台回忆。Anthropic 单独保留静态段的缓存断点。 */
export function systemText(msg) {
  return [msg.content, msg[HISTORY_SUMMARY]].filter(Boolean).join("\n\n")
}

/** 任务交接在首条 user 上。前台最新发言依次是临时环境、正文，再由适配器追加媒体。 */
export function userTextBlocks(msg, type = "text") {
  const blocks = []
  if (msg[HISTORY_SUMMARY]) blocks.push({ type, text: msg[HISTORY_SUMMARY] })
  if (msg[RUNTIME_CONTEXT]) blocks.push({ type, text: msg[RUNTIME_CONTEXT] })
  if (msg.content) blocks.push({ type, text: textWithContext(msg) })
  if (msg[STATUS_BAR]) blocks.push({ type, text: msg[STATUS_BAR] })
  return blocks
}

/** 展开可能被切段包裹的媒体数组 */
export function flatten(list) {
  return (list || []).flatMap(x => (Array.isArray(x) ? x : [x])).filter(Boolean)
}

/** 是否为可发送的真实媒体（data URI 或 http(s) URL）；[xx异常] 等失败占位符返回 false */
export function isRealMedia(uri) {
  return typeof uri === "string" && (uri.startsWith("data:") || /^https?:\/\//i.test(uri))
}

/**
 * 按通道轮询 key 并执行请求。
 *
 * call(apiKey) 只负责发请求并返回原始响应；响应解析放在返回后由调用方处理，
 * 避免解析/编程错误被 isRetryableError 当作网络错误反复重试。
 * 成功时返回 { result, apiKey }，便于调用方记录实际使用的 key。
 */
export async function runWithRetry({ label, keys, channel, attempts, timeout, signal, call }) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    const apiKey = nextApiKey(keys, channel)
    try {
      return { result: await call(apiKey), apiKey }
    } catch (err) {
      if (signal?.aborted || isUserAbortError(err)) throw new DOMException("Aborted", "AbortError")
      if (isTimeoutError(err)) err = new AigcError("TIMEOUT", `请求超时[${timeout / 1000}秒]`)
      if (!isRetryableError(err)) throw err

      lastError = err
      if (attempt < attempts - 1) {
        const delay = RETRY_DELAY_MIN_MS + Math.floor(Math.random() * (RETRY_DELAY_MAX_MS - RETRY_DELAY_MIN_MS + 1))
        logger.warn(`${label} API 调用失败 (key ${maskKey(apiKey)}): ${err.message}${describeErrorCode(err)}，${Math.round(delay / 1000)}秒后重试...`)
        await sleepWithSignal(delay, signal)
      }
    }
  }

  // 最终抛出的错误也带上错误码，便于上层日志定位
  if (lastError) {
    const meta = describeErrorCode(lastError)
    if (meta) {
      try {
        lastError.message = `${lastError.message}${meta}`
      } catch {}
    }
  }
  throw lastError
}
