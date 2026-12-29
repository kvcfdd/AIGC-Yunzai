import tools from "../tool-registry.js"

const COOLDOWN_MS = 30_000
const lastUse = new Map()

function checkCooldown(key) {
  const now = Date.now()
  for (const [item, at] of lastUse) {
    if (now - at < COOLDOWN_MS) break
    lastUse.delete(item)
  }
  const prev = lastUse.get(key) || 0
  if (now - prev < COOLDOWN_MS) throw new Error("操作太频繁，稍后再试")
  lastUse.delete(key)
  lastUse.set(key, now)
}

tools.register({
  name: "interact_user",
  description: "用途：点赞或戳一戳。使用时机：互动、打招呼时。",
  requiresSession: true,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["like", "poke"], description: "like=点赞，poke=戳一戳" },
      target_qq: { type: "string", description: "QQ号，默认当前用户" },
    },
    required: ["action"],
  },
  execute: async (args, ctx) => {
    const event = ctx?.event
    if (!event) throw new Error("无法获取对话上下文")

    const action = String(args?.action || "")
      .trim()
      .toLowerCase()
    if (!["like", "poke"].includes(action)) throw new Error(`未知的互动: ${action}`)

    const target = String(args?.target_qq || event.user_id).trim()
    if (!target) throw new Error("无法确定目标用户")
    checkCooldown(`${action}:${target}`)

    if (action === "like") {
      const friend = ctx.bot?.pickFriend?.(target)
      if (typeof friend?.thumbUp !== "function") throw new Error(`未找到用户 ${target} 或协议端不支持点赞`)
      await friend.thumbUp(1)
      return `已给用户 ${target} 点赞`
    }

    if (action === "poke") {
      if (event.isGroup) {
        const member = event.group?.pickMember?.(target) ?? ctx.bot?.pickMember?.(event.group_id, target)
        if (typeof member?.poke !== "function") throw new Error(`未在群内找到用户 ${target} 或协议端不支持戳一戳`)
        await member.poke()
      } else {
        const friend = ctx.bot?.pickFriend?.(target)
        if (typeof friend?.poke !== "function") throw new Error(`未找到用户 ${target} 或协议端不支持戳一戳`)
        await friend.poke()
      }
      return `已戳一戳用户 ${target}`
    }
  },
})
