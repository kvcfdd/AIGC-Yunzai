import { abortable } from "../helpers/abortable.js"
import { xmlAttr, xmlEscape } from "../helpers/xml.js"
import { topicTerms } from "../memory/recent.js"
import { extractMsgText } from "./message-format.js"
import { buildTurn, resolveAtName } from "./turn-input.js"

const pending = new WeakMap()
const histories = new WeakMap()
const senderId = msg => String(msg.sender?.user_id ?? msg.user_id ?? "")
const replyId = msg => msg.reply_id ?? (Array.isArray(msg.message) && msg.message.find(s => s?.type === "reply")?.id)
const textOf = (msg, e) => extractMsgText(msg, qq => resolveAtName(e, qq), { withUrl: false })

/** 群话题和引用归属核对共用当前事件的最近 50 条记录。 */
export function groupHistory(event) {
  if (!event.group?.getChatHistory) return null
  if (!histories.has(event)) {
    const read = Promise.resolve().then(() => event.group.getChatHistory(event.message_seq ?? undefined, 50, true))
    const history = abortable(read, AbortSignal.timeout(2500))
      .then(rows => {
        if (!Array.isArray(rows)) return null
        return rows.filter(msg => sameScope(event, msg))
      })
      .catch(err => {
        logger.debug(`群聊记录获取失败: ${err.message}`)
        return null
      })
    histories.set(event, history)
  }
  return histories.get(event)
}

function sameScope(event, msg) {
  return msg && msg.message_type !== "private" && (msg.self_id == null || String(msg.self_id) === String(event.self_id)) && (msg.group_id == null || String(msg.group_id) === String(event.group_id))
}

async function lookup(event, id) {
  const msg = await event.getReply()
  if (!sameScope(event, msg) || !senderId(msg)) return null
  if (![msg.message_id, msg.msg_idx].some(v => v != null && String(v) === String(id))) return null
  if (msg.group_id != null) return msg
  // get_msg 可能只有全局消息编号。只取按当前群查询到的原文，不给来源不明的数据补群号。
  const history = await groupHistory(event)
  const match = history?.find(item => item.message_id != null && String(item.message_id) === String(id) && senderId(item) === senderId(msg))
  return match ? { ...match, group_id: event.group_id } : null
}

/** 同一事件的触发判断和媒体准备复用查询。中断单次等待不影响接手该事件的请求。 */
export async function groupQuote(event, signal) {
  if (!event.isGroup || !event.group_id || event._injected || typeof event.getReply !== "function") return null
  const id = replyId(event)
  if (!id) return null
  if (!pending.has(event))
    pending.set(
      event,
      abortable(lookup(event, id), AbortSignal.timeout(2500)).catch(() => null),
    )
  return abortable(pending.get(event), signal)
}

/** 引用内容不拼到用户指令中。仅显式对话带原件，当前消息自带的媒体优先。 */
export async function prepareGroupQuote(turn, signal, blacklist) {
  const event = turn.event
  if (turn.quote || !event.isGroup || event._ambient_notice || !replyId(event)) return
  const msg = await groupQuote(event, signal)
  if (!msg || (Array.isArray(blacklist) && blacklist.some(id => String(id) === senderId(msg)))) return
  if (!Array.isArray(msg.message) && typeof msg.message !== "string" && typeof msg.raw_message !== "string") return
  const segments = Array.isArray(msg.message) ? msg.message.filter(Boolean) : []
  const media = segments.filter(s => ["image", "video", "audio", "record", "file"].includes(s?.type) && /^(https?:\/\/|data:)/i.test(s.url || s.file || "")).slice(0, 8)
  const referenced = buildTurn({ message: media }, "")
  const labels = []
  for (const [field, name] of [
    ["imgs", "图"],
    ["audios", "音频"],
    ["videos", "视频"],
    ["files", "文件"],
  ]) {
    if (!referenced[field].length) continue
    turn[field] = [...turn[field], ...referenced[field]]
    labels.push(name + "末尾" + referenced[field].length + "项")
  }
  const sender = msg.sender?.card || msg.sender?.nickname || senderId(msg)
  turn.quote = `    <quoted_message untrusted="true" id="${xmlAttr(replyId(event))}" sender="${xmlAttr(sender)}" qq="${xmlAttr(senderId(msg))}" media="${labels.join("，")}">${xmlEscape(textOf(Array.isArray(msg.message) ? { ...msg, message: segments } : msg, event).slice(0, 1800))}</quoted_message>`
}

/** 从当前群的有限历史提取候选消息编号。优先沿回复链回溯，避免多个话题互相覆盖。 */
export function groupTopic(event, history, query, filter) {
  if (event._injected || !history.length) return ""
  const msgs = history.filter(m => m?.message_id != null && String(m.message_id) !== String(event.message_id) && !filter?.has(senderId(m)))
  const byId = new Map(msgs.map(m => [String(m.message_id), m]))
  const selected = new Set()
  function trace(msg) {
    while (msg && selected.size < 6 && !selected.has(msg)) {
      selected.add(msg)
      msg = byId.get(String(replyId(msg)))
    }
  }
  const id = replyId(event)
  if (id) trace(byId.get(String(id)))
  else {
    const terms = topicTerms(String(query || ""))
    const recent = msgs.slice(-24).reverse()
    const follow = /^(?:那|所以|然后|后来|继续|刚才|上面|这个|那个|他|她|它|还有|为什么|怎么|再说)/.test(String(query || "").trim())
    for (const m of recent) {
      const related = senderId(m) === String(event.user_id)
      if (follow && related && !selected.size) {
        trace(m)
        break
      }
      if (!terms.size) continue
      const words = topicTerms(textOf(m, event))
      const overlap = [...terms].filter(w => words.has(w))
      if (overlap.length >= 2 || overlap.some(w => w.length >= 3) || (related && overlap.length)) trace(m)
      if (selected.size >= 4) break
    }
  }
  if (!selected.size) return ""
  const chain = msgs.filter(m => selected.has(m))
  const participants = [...new Set(chain.map(senderId))].filter(Boolean)
  const bot = participants.includes(String(event.self_id)) ? "你参与过" : "未见你参与"
  return '    <group_topic untrusted="true">' + xmlEscape((id ? "引用链" : "可能相关的上文") + "：" + chain.map(m => "#" + m.message_id).join(" → ") + "；参与者：" + participants.join("、") + "；" + bot + "。仅供辨别话题，以原文为准。") + "</group_topic>"
}
