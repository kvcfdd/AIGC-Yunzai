import tools from "../tool-registry.js"
import { formatDate } from "../../helpers/time.js"
import { truncateText } from "../../helpers/text.js"
import { isMaster } from "../workspace.js"
import { ownerLabel } from "../../helpers/owner.js"

const MEMBER_ACTIONS = new Set(["kick", "mute", "mute_all"])
const NOTICE_ACTIONS = new Set(["send", "list", "delete"])
const DEFAULT_MUTE_SECONDS = 300
const MAX_MUTE_SECONDS = 30 * 24 * 60 * 60

/** 请求者是否群主/群管理员 */
function isGroupAdmin(event) {
  const role = event?.member?.role || event?.sender?.role
  return !!(event?.member?.is_admin || role === "owner" || role === "admin")
}

/** Bot 是否群主/群管理员 */
async function botIsGroupAdmin(group, selfId) {
  if (group?.is_admin || group?.is_owner) return true
  const member = group?.pickMember?.(selfId)
  if (!member) return false
  try {
    const info = await member.getInfo?.()
    if (info?.role) return info.role === "owner" || info.role === "admin"
  } catch {
    /* 回退到缓存 role */
  }
  return member.role === "owner" || member.role === "admin"
}

function normalizeUsers(raw) {
  const list = raw == null ? [] : Array.isArray(raw) ? raw : [raw]
  return [...new Set(list.map(value => String(value).trim()).filter(Boolean))]
}

function muteSeconds(raw) {
  let seconds = raw == null ? DEFAULT_MUTE_SECONDS : Math.floor(Number(raw))
  if (!Number.isFinite(seconds)) seconds = DEFAULT_MUTE_SECONDS
  return Math.min(Math.max(seconds, 0), MAX_MUTE_SECONDS)
}

/** 消息是否由请求者或 bot 自己发送 */
async function isOwnMessage(group, messageId, event) {
  if (typeof group?.getMsg !== "function") return false
  try {
    const message = await group.getMsg(messageId)
    const sender = String(message?.sender?.user_id ?? message?.user_id ?? "")
    return !!sender && (sender === String(event.user_id) || sender === String(event.self_id))
  } catch {
    return false
  }
}

function readAction(args) {
  return String(args?.action || "")
    .trim()
    .toLowerCase()
}

/** 消息 ID 允许带 # 前缀，与历史记录里的 #id 对齐 */
function normalizeMessageId(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^#/, "")
    .trim()
}

/** 公告发布时间：兼容秒与毫秒时间戳 */
function noticeTime(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return ""
  return formatDate(new Date(value > 1e12 ? value : value * 1000), "compact").slice(0, 16)
}

/** 公告列表 → 文本；兼容数组、data 与 notices 三种返回 */
function noticeLines(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.data?.notices) ? raw.data.notices : Array.isArray(raw?.notices) ? raw.notices : []
  if (!list.length) return "当前没有群公告。"
  return list
    .map((item, index) => {
      const id = String(item?.notice_id ?? item?.id ?? "")
      const content = String(item?.message?.text ?? item?.content ?? item?.text ?? "")
        .replace(/\s+/g, " ")
        .trim()
      const time = noticeTime(item?.publish_time)
      return `${index + 1}. [${id || "?"}]${time ? ` ${time}` : ""} ${truncateText(content, 200) || "(无正文)"}`
    })
    .join("\n")
}

/** 群聊上下文与权限助手 — 群成员、群名片、群公告与撤回工具共用 */
function groupContext(ctx) {
  const event = ctx?.event
  if (!event) throw new Error("无法获取对话上下文")
  if (!event.isGroup || !event.group_id) throw new Error("仅在群聊中可用")

  const group = event.group ?? ctx.bot?.pickGroup?.(event.group_id)
  if (!group) throw new Error(`未找到群 ${event.group_id}`)

  const call = async (name, ...params) => {
    const fn = group[name]
    if (typeof fn !== "function") throw new Error(`当前协议端不支持 ${name}`)
    return fn.apply(group, params)
  }

  const requesterAdmin = isMaster(ctx) || isGroupAdmin(event)

  /** Bot 是否有群管理权限 */
  const requireBotAdmin = async () => {
    if (!(await botIsGroupAdmin(group, event.self_id))) throw new Error("Bot 不是群管理员，无法执行该操作")
  }
  /** 群级管理操作：仅 master/群管理 */
  const requireAdmin = async () => {
    if (!requesterAdmin) throw new Error(`权限不足：仅身份标识为 ${ownerLabel(ctx?.config)} 的账号或群管理员可以执行该操作`)
    await requireBotAdmin()
  }
  /** 用户级操作：非管理员只能作用于自己 */
  const authorizeUsers = async targets => {
    if (!requesterAdmin && targets.some(id => id !== String(event.user_id))) throw new Error("权限不足：非管理员只能对自己执行该操作")
    await requireBotAdmin()
  }

  return { event, group, call, requireAdmin, authorizeUsers }
}

tools.register({
  name: "group_member",
  requiresSession: true,
  description: "用途：群成员管理，包括踢人、禁言、解除禁言和全员禁言。使用时机：需要移出成员、限制成员发言或开关全员禁言时。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...MEMBER_ACTIONS], description: "kick=踢人，mute=禁言或解除禁言，mute_all=全员禁言" },
      user: { type: "array", items: { type: "string" }, description: "QQ号；kick 可多个，mute 只取第一个" },
      duration: { type: "number", description: "禁言秒数，0 为解除禁言；仅 mute 使用" },
      enable: { type: "boolean", description: "true=开启全员禁言，false=关闭；仅 mute_all 使用" },
    },
    required: ["action"],
  },
  execute: async (args, ctx) => {
    const { event, group, call, requireAdmin, authorizeUsers } = groupContext(ctx)
    const action = readAction(args)
    if (!MEMBER_ACTIONS.has(action)) throw new Error(`不支持的操作: ${action}`)

    const users = normalizeUsers(args?.user)
    if (action === "kick") {
      if (!users.length) throw new Error("请提供要踢出的用户 QQ (user)")
      const targets = users.filter(id => id !== String(event.self_id))
      if (!targets.length) throw new Error("不能踢出 bot 自身")
      await authorizeUsers(targets)
      if (typeof group.kickMembers !== "function") {
        for (const id of targets) await call("kickMember", id)
      } else {
        await call("kickMembers", targets)
      }
      return targets.length === 1 ? `已踢出 ${targets[0]}` : `已批量踢出 ${targets.length} 人: ${targets.join(", ")}`
    }

    if (action === "mute") {
      if (!users.length) throw new Error("请提供要禁言的用户 QQ (user)")
      const target = users[0]
      const seconds = muteSeconds(args?.duration)
      await authorizeUsers([target])
      await call("muteMember", target, seconds)
      return seconds > 0 ? `已将 ${target} 禁言 ${seconds} 秒` : `已解除 ${target} 的禁言`
    }

    if (typeof args?.enable !== "boolean") throw new Error("请提供 enable (true/false)")
    await requireAdmin()
    await call("muteAll", args.enable)
    return args.enable ? "已开启全员禁言" : "已关闭全员禁言"
  },
})

tools.register({
  name: "group_card",
  requiresSession: true,
  description: "用途：修改群成员的群名片。使用时机：需要设置或清除自己或他人的群名片时。",
  parameters: {
    type: "object",
    properties: {
      user: { type: "string", description: "目标用户 QQ 号" },
      card: { type: "string", description: "新群名片；传空字符串表示清除" },
    },
    required: ["user", "card"],
  },
  execute: async (args, ctx) => {
    const { call, authorizeUsers } = groupContext(ctx)
    const users = normalizeUsers(args?.user)
    if (!users.length) throw new Error("请提供目标用户 QQ (user)")
    if (typeof args?.card !== "string") throw new Error("请提供新群名片 (card)，清除时传空字符串")

    const target = users[0]
    await authorizeUsers([target])
    await call("setCard", target, args.card)
    return `已将 ${target} 的群名片设为: ${args.card || "(已清除)"}`
  },
})

tools.register({
  name: "group_notice",
  requiresSession: true,
  description: "用途：群公告管理，包括发送、查看和删除群公告。使用时机：需要发布公告、查看当前公告或删除公告时。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...NOTICE_ACTIONS], description: "send=发送公告，list=查看公告，delete=删除公告" },
      content: { type: "string", description: "公告内容；仅 send 使用" },
      notice_id: { type: "string", description: "公告 ID；仅 delete 使用" },
    },
    required: ["action"],
  },
  execute: async (args, ctx) => {
    const { call, requireAdmin } = groupContext(ctx)
    const action = readAction(args)
    if (!NOTICE_ACTIONS.has(action)) throw new Error(`不支持的操作: ${action}`)

    if (action === "send") {
      const content = String(args?.content ?? "").trim()
      if (!content) throw new Error("请提供公告内容 (content)")
      await requireAdmin()
      await call("sendNotice", content)
      return "群公告已发送"
    }

    if (action === "list") {
      const raw = await call("getNotice")
      return noticeLines(raw)
    }

    const noticeId = args?.notice_id == null ? "" : String(args.notice_id).trim()
    if (!noticeId) throw new Error("请提供要删除的公告 ID (notice_id)")
    await requireAdmin()
    await call("delNotice", noticeId)
    return `已删除群公告 ${noticeId}`
  },
})

tools.register({
  name: "group_recall",
  requiresSession: true,
  description: "用途：撤回群消息。使用时机：需要撤回自己发送的消息，或群管理员撤回他人消息时。",
  parameters: {
    type: "object",
    properties: {
      message_id: { type: "string", description: "要撤回的消息 ID" },
    },
    required: ["message_id"],
  },
  execute: async (args, ctx) => {
    const { event, group, call, requireAdmin } = groupContext(ctx)
    const messageId = normalizeMessageId(args?.message_id)
    if (!messageId) throw new Error("请提供要撤回的消息 ID (message_id)")
    if (!(await isOwnMessage(group, messageId, event))) await requireAdmin()
    await call("recallMsg", messageId)
    return `已撤回消息 ${messageId}`
  },
})
