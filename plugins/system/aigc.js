import cfg from "../../lib/config/config.js"
import { clearPersistentMemory } from "../../lib/ai_core/memory/persistent-store.js"
import { DEFAULT_RETENTION_DAYS, pruneStats } from "../../lib/ai_core/memory/retention.js"
import { evaluateTrigger } from "../../lib/ai_core/perception/trigger.js"

/** AIGC 入口：被 @ 且无命令匹配时触发，支持工具调用、历史检索与长期上下文 */
export class AigcFallback extends plugin {
  constructor() {
    super({
      name: "AIGC",
      dsc: "AIGC 对话",
      event: "message",
      priority: 999999999,
      task: [
        { name: "AIGC每日记忆总结", cron: "0 0 0 * * *", fnc: () => this.summarizeMemory() },
        { name: "AIGC数据清理", cron: "0 17 4 * * *", fnc: () => this.pruneContext() },
      ],
      rule: [
        { reg: /^#关闭aigc$/i, fnc: "aigcOff" },
        { reg: /^#开启aigc$/i, fnc: "aigcOn" },
        { reg: /^#结束对话$/i, fnc: "clearConv" },
        { reg: /^#结束全部对话$/i, fnc: "clearAllConv", permission: "master" },
        { reg: /^#(删除|清除|清理)(全部)?记忆$/i, fnc: "clearMemory" },
        { reg: /^[\s\S]+$/, fnc: "aigcChat", log: false },
      ],
    })
    // AI 工具执行插件命令时跳过 AIGC 兜底，避免递归
    this.agentToolExcluded = true
  }

  /** 启动后补跑一次总结 */
  init() {
    if (cfg.aigc?.memory?.enable) setTimeout(() => this.summarizeMemory(), 60_000).unref?.()
  }

  // 裸 @ 是否进入对话
  accept(e) {
    if (!e.msg && e.atBot && cfg.aigc?.reply_on_bare_at) {
      const res = this.aigcChat()
      return res ? "return" : false
    }
    return false
  }

  // 全局开关
  async aigcOff() {
    if (!this.e.isMaster) return false
    cfg.setConfig("aigc", "enable", false)
    return this.reply("AIGC已关闭", true)
  }

  async aigcOn() {
    if (!this.e.isMaster) return false
    cfg.setConfig("aigc", "enable", true)
    return this.reply("AIGC已开启", true)
  }

  // 结束对话：中止进行中的请求并清空会话上下文
  async clearConv() {
    if (Bot.aigc.requestScheduler.abort(this.e)) logger.info(`用户 ${this.e.user_id} 结束对话，已中止进行中的请求`)

    await Bot.aigc.memory.clearSession(this.e.self_id, this.e.user_id)
    logger.info(`用户 ${this.e.user_id} 结束了对话，已清除会话上下文`)
    return this.reply("对话已结束，上下文已清除", true)
  }

  async clearAllConv() {
    if (!this.e.isMaster) return false

    const keys = Bot.aigc.requestScheduler.abortAll()
    for (const key of keys) logger.info(`管理员结束全部对话，已中止用户 ${key.split(":").pop()} 进行中的请求`)

    await Bot.aigc.memory.clearAll()
    logger.info("管理员结束了全部对话，已清除所有会话上下文")
    return this.reply("已结束全部对话，会话上下文已清除", true)
  }

  // 清除记忆：删除每日总结与用户画像
  async clearMemory() {
    const all = /全部/.test(this.e.msg)
    if (all && !this.e.isMaster) return false

    try {
      if (all) {
        await Bot.aigc.memory.clearAllMemory()
        await clearPersistentMemory({ scope: "users" })
        logger.info("管理员清除了全部用户的每日总结与用户画像")
        return this.reply("已清除全部用户的记忆（每日总结与用户画像）", true)
      }

      await Bot.aigc.memory.clearMemory(this.e.self_id, this.e.user_id)
      await clearPersistentMemory({ scope: "user", event: this.e })
      logger.info(`用户 ${this.e.user_id} 清除了每日总结与用户画像`)
      return this.reply("已清除你的记忆（每日总结与用户画像）", true)
    } catch (err) {
      logger.error(`清除记忆失败: ${err.message}`)
      return this.reply("清除记忆失败，请稍后重试", true)
    }
  }

  /** 从旧到新补齐每日总结 */
  async summarizeMemory() {
    try {
      const res = await Bot.aigc.memory.summarizeDaily({ config: cfg, provider: Bot.aigc.provider })
      if (res?.skipped && res.skipped !== "disabled") logger.debug(`每日记忆总结跳过: ${res.skipped}`)
    } catch (err) {
      logger.error(`每日记忆总结失败: ${err.message}`)
    }
  }

  /** 定时清理超出保留期的对话历史、消息统计与 token 统计 */
  async pruneContext() {
    const days = cfg.bot?.context_retention_days ?? DEFAULT_RETENTION_DAYS
    let removed = 0
    try {
      removed = await Bot.aigc.memory.pruneOld(days)
    } catch (err) {
      logger.warn(`对话历史清理失败: ${err.message}`)
    }
    const keys = await pruneStats(globalThis.redis, days)
    if (removed || keys) logger.info(`数据清理: 删除 ${removed} 条超期对话记录、${keys} 个统计键`)
  }

  /** 门控与入口：开关/黑白名单/旁听判定 → 交对话服务执行 */
  async aigcChat() {
    const decision = await evaluateTrigger({
      event: this.e,
      scheduler: Bot.aigc.requestScheduler,
    })
    if (!decision.accepted) return false

    return Bot.aigc.dialogue.run({
      event: this.e,
      userMsg: decision.userMsg,
      isAmbient: decision.isAmbient,
      reply: (msg, quote) => this.reply(msg, quote),
    })
  }
}
