import { randomBytes } from "node:crypto"
import { hostRedis } from "../../lib/config/redis.js"

export default class WebUILogin extends plugin {
  allowWhenStopped = true

  constructor() {
    super({
      name: "配置控制台登录",
      dsc: "生成 WebUI 临时登录密钥",
      event: "message",
      priority: 4000,
      rule: [{ reg: /^#登[录陆]$/i, fnc: "login" }],
    })
  }

  async login() {
    if (!this.e.isMaster) return true
    const client = hostRedis()
    if (!client) return true

    const currentKey = `webui:login:current:${this.e.user_id}`
    const old = await client.get(currentKey)
    if (old) await client.del(`webui:login:${old}`)

    const key = randomBytes(16).toString("base64url")
    const ttl = 600
    await client.set(`webui:login:${key}`, "1", { EX: ttl })
    await client.set(currentKey, key, { EX: ttl })

    if (this.e.isPrivate) return this.reply(key)
    try {
      const friend = this.e.friend || this.e.bot?.pickFriend?.(this.e.user_id)
      if (!friend?.sendMsg) throw new Error("无法打开私聊")
      await friend.sendMsg(key)
    } catch (err) {
      globalThis.logger?.warn?.(`WebUI 登录密钥私聊发送失败: ${err.message}`)
    }
    return true
  }
}
