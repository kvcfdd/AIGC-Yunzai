import { faceName } from "../helpers/face.js"
import { groupRole } from "../helpers/group-role.js"
import { DEFAULT_OWNER_LABEL } from "../helpers/owner.js"
import { dateStr } from "../helpers/time.js"
import { xmlEscape } from "../helpers/xml.js"
import { classifyFileExt } from "../media/ingest.js"

/** 单条合并转发最多展开的节点数 */
const FORWARD_MAX_NODES = 12

/**
 * 格式化群聊消息时间戳 → 显示用时间字符串 "YYYY-MM-DD HH:mm"
 */
export function formatHistoryTime(timestamp) {
  if (!timestamp) return ""
  const msgTime = new Date(timestamp * 1000)
  const pad = n => String(n).padStart(2, "0")
  return `${dateStr(msgTime)} ${pad(msgTime.getHours())}:${pad(msgTime.getMinutes())}`
}

/**
 * 将 QQ 消息段重建为完整文本，保留 @/表情/图片/文件 等上下文。
 *
 * @param {object} msg — 原始 QQ 消息对象
 * @param {(qq: string) => string} resolveAtName — QQ号 → 显示名 的解析函数
 * @param {object} [opts] — { withUrl: boolean } 媒体段是否携带 url。
 * @returns {string}
 */
export function extractMsgText(msg, resolveAtName, opts = {}) {
  const { withUrl = true } = opts
  const message = msg.message
  if (!message) {
    return (msg.raw_message || "").replace(/\[CQ:[^\]]+\]/g, "").trim()
  }
  if (typeof message === "string") return message
  if (!Array.isArray(message)) return ""

  const parts = []
  for (const seg of message) {
    if (seg.type === "text") {
      parts.push(seg.text || "")
    } else if (seg.type === "at") {
      parts.push(`@${resolveAtName(seg.qq)}`)
    } else if (seg.type === "image") {
      const url = seg.url || ""
      parts.push(withUrl && url ? `[图片](${url})` : "[图片]")
    } else if (seg.type === "file") {
      const url = seg.url || seg.file || ""
      const name = seg.name || ""
      const kind = classifyFileExt(name)
      const label = kind === "image" ? "图片" : kind === "video" ? "视频" : kind === "audio" ? "语音" : "文件"
      const labelWithName = name ? `${label}: ${name}` : label
      parts.push(withUrl && url ? `[${labelWithName}](${url})` : `[${labelWithName}]`)
    } else if (seg.type === "reply") {
      const id = seg.id || ""
      parts.push(id ? `[引用:#${id}]` : "[引用未知消息]")
    } else if (seg.type === "face") {
      const name = faceName(seg.id)
      parts.push(name ? `[${name}]` : "[表情]")
    } else if (seg.type === "video") {
      const url = seg.url || seg.file || ""
      parts.push(withUrl && url ? `[视频](${url})` : "[视频]")
    } else if (seg.type === "record" || seg.type === "audio") {
      const url = seg.url || seg.file || ""
      parts.push(withUrl && url ? `[语音](${url})` : "[语音]")
    } else if (seg.type === "json") {
      let data = {}
      try {
        data = typeof seg.data === "string" ? JSON.parse(seg.data) : seg.data || {}
      } catch {}
      const music = data?.meta?.music
      const contact = data?.meta?.contact
      if (!(music || contact || data?.meta?.detail_1 || data?.meta?.detail || data?.app)) {
        parts.push("[卡片]")
      } else {
        let collected = []
        const walk = obj => {
          for (const [k, v] of Object.entries(obj || {})) {
            if (v && typeof v === "object") walk(v)
            else if (v !== "" && v != null) collected.push([k, String(v)])
          }
        }
        walk(data)
        const values = []
        const pushV = v => {
          if (v && !values.includes(v)) values.push(v)
        }
        for (const key of ["prompt", "title", "desc", "tag", "nickname", "contact"]) {
          const hit = collected.find(([k]) => k === key)
          if (hit) {
            const v = key === "prompt" ? hit[1].replace(/^\[[^\]]*\]/, "").trim() : hit[1]
            pushV(v)
          }
        }
        parts.push(values.length ? `[小程序卡片](${values.join("|")})` : "[小程序卡片]")
      }
    } else if (seg.type === "markdown") {
      parts.push("[Markdown]")
    } else if (seg.type === "forward" || seg.type === "node") {
      parts.push("[合并转发]")
    }
  }
  return parts.join("").trim()
}

/** 历史正文转义：URL 内的 & 保持原样，其余按 XML 转义，避免链接失效 */
function escapeHistoryText(text) {
  const source = String(text ?? "")
  const urlRe = /https?:\/\/[^\s<>()]+/g
  let out = ""
  let last = 0
  for (const match of source.matchAll(urlRe)) {
    out += xmlEscape(source.slice(last, match.index))
    out += match[0].replace(/</g, "&lt;").replace(/>/g, "&gt;")
    last = match.index + match[0].length
  }
  return out + xmlEscape(source.slice(last))
}

/** 合并转发节点 → 文本；只取前 12 条，内部嵌套的合并转发保留占位不递归解析 */
function forwardNodesText(nodes, resolveAtName) {
  const list = Array.isArray(nodes) ? nodes : [nodes]
  const entries = []
  for (const node of list.slice(0, FORWARD_MAX_NODES)) {
    if (!node || typeof node !== "object") continue
    const sender = node.sender || {}
    const name = String(sender.card || sender.nickname || node.nickname || node.name || sender.user_id || node.user_id || "未知")
      .replace(/\s+/g, " ")
      .trim()
    const content = node.message ?? node.content ?? node.data?.content
    const text = extractMsgText({ message: content }, resolveAtName, { withUrl: true }).replace(/\s+/g, " ").trim()
    entries.push(`${name}: ${text || "[空]"}`)
  }
  if (!entries.length) return "[合并转发]"
  const omitted = list.length - FORWARD_MAX_NODES
  const suffix = omitted > 0 ? `…(另有 ${omitted} 条已省略)` : ""
  return `[合并转发消息]{${entries.join(",\n")}}${suffix}`
}

/** 消息中的合并转发段 → 可读文本；fetchForward 缺失或失败时保留占位 */
async function messageWithForwards(msg, resolveAtName, fetchForward) {
  if (typeof fetchForward !== "function" || !Array.isArray(msg.message) || !msg.message.some(seg => seg?.type === "forward")) return extractMsgText(msg, resolveAtName)
  const message = []
  for (const seg of msg.message) {
    if (seg?.type !== "forward") {
      message.push(seg)
      continue
    }
    const data = seg.data || {}
    const id = seg.id || seg.res_id || seg.forward_id || data.id || data.res_id || data.forward_id
    if (!id) {
      message.push({ type: "text", text: "[合并转发]" })
      continue
    }
    try {
      message.push({ type: "text", text: forwardNodesText(await fetchForward(String(id)), resolveAtName) })
    } catch {
      message.push({ type: "text", text: "[合并转发]" })
    }
  }
  return extractMsgText({ ...msg, message }, resolveAtName)
}

/** 历史昵称压平换行并替换全角括号，避免破坏行内元数据边界 */
function formatHistoryName(raw) {
  const name = String(raw || "Unknown")
    .replace(/\s+/g, " ")
    .replace(/【/g, "[")
    .replace(/】/g, "]")
    .trim()
  return xmlEscape(name || "Unknown")
}

/**
 * 格式化群聊/私聊历史消息数组 → 文本行。
 *
 * @param {Array} msgs — getChatHistory 返回的原始消息数组
 * @param {(qq: string) => string} resolveAtName — QQ号 → 显示名
 * @param {string} selfId — bot 自身 QQ
 * @param {object} masterCfg — cfg.master 配置 { [bot_id]: [master_qqs] }
 * @param {Set<string>} [filterUserIds] — 需要剔除的 QQ 集合，非空时跳过这些用户的发言
 * @param {object} [opts] — { fetchForward: (id: string) => Promise<Array>, ownerLabel: string } 合并转发节点获取函数与身份标识
 * @returns {Promise<string|null>}
 */
export async function formatMsgHistory(msgs, resolveAtName, selfId, masterCfg, filterUserIds = null, { fetchForward = null, ownerLabel = DEFAULT_OWNER_LABEL } = {}) {
  const lines = []
  let currentDay = ""
  for (const msg of msgs) {
    const sender = msg.sender || {}
    const qq = sender.user_id || "?"
    if (filterUserIds && filterUserIds.has(String(qq))) continue
    const role = sender.role === "owner" || sender.role === "admin" ? groupRole(sender.role) : ""
    const isMaster = masterCfg[selfId]?.includes(String(qq))

    const text = escapeHistoryText(await messageWithForwards(msg, resolveAtName, fetchForward))
    if (!text) continue

    // 日期变化时单独占一行，消息行只留时间、ID、昵称与身份
    const timeStr = formatHistoryTime(msg.time)
    const day = timeStr ? timeStr.slice(0, 10) : ""
    if (day && day !== currentDay) {
      lines.push(day)
      currentDay = day
    }

    const clock = timeStr ? timeStr.slice(11) : "--:--"
    const head = [`[${clock}]`]
    if (msg.message_id != null) head.push(`#${msg.message_id}`)

    const identity = [`QQ:${qq}`]
    if (String(qq) === String(selfId)) identity.push("self")
    if (role) identity.push(role)
    if (isMaster && ownerLabel) identity.push(xmlEscape(ownerLabel))

    lines.push(`${head.join(" ")} 【${formatHistoryName(sender.card || sender.nickname)}】(${identity.join("|")})：${text}`)
  }

  return lines.length ? lines.join("\n") : null
}
