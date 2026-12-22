// 核心: LLM Provider
import provider, { AigcError } from "./llm/index.js"

// 记忆: 长期存储 + 上下文窗口
import memory from "./memory/index.js"

// 工具: 内置工具 + 插件资产 + MCP + 技能
import tools from "./tools/index.js"
import mcp from "./tools/mcp/manager.js"
import skills from "./tools/skills/index.js"
import pluginAssets from "./plugin-assets.js"

// 知识库: 文档导入与混合检索
import knowledge from "./knowledge/index.js"

// 输出: TTS
import voice from "./output/voice.js"

// 核心编排/感知: 单轮编排与触发
import config from "../config/config.js"
import { requestScheduler } from "./core/request-scheduler.js"
import { createDialogue } from "./core/dialogue.js"
import { evaluateTrigger } from "./perception/trigger.js"
import { createInjectedEvent, INJECT_SOURCE } from "./perception/injected-event.js"
import schedule from "./schedule/index.js"
import { createWorkerManager } from "./worker/manager.js"

/** 后台任务执行器 — 与前台共用 provider、工具与技能 */
const worker = createWorkerManager({ provider, tools, skills, config, schedule, inject: injectMessage })

/** 单轮对话服务 — 插件入口与注入入口共用 */
const dialogue = createDialogue({ provider, memory, tools, skills, scheduler: requestScheduler, schedule, worker, config })

/**
 * 合成消息注入原语 — 让外部调用方向对话流程注入一条合成用户消息。
 *
 * 调用方式：
 *   Bot.aigc.injectMessage({
 *     self_id: "机器人QQ",
 *     user_id: "目标用户QQ",
 *     group_id: "群号（可选）",
 *     text:    "注入的合成消息文本",
 *     source:  "来源标识（可选）: schedule | agent，缺省 inject",
 *     agent_task: { task_id, status, attachments } // 可选，后台任务结果元数据
 *   })
 *
 * 这条消息会被推入正常的 AIGC 对话流程，效果等同于用户发了一条消息，
 * 但会跳过 @检测、冷却等用户侧限制。
 * 返回 { accepted, reason?, result? }；被门控或 Bot 离线时 accepted=false。
 */
async function injectMessage(params, scheduleAttempt) {
  const event = await createInjectedEvent(params, config)
  if (!event) return { accepted: false, reason: "event_unavailable" }

  const decision = await evaluateTrigger({ event, scheduler: requestScheduler })
  if (!decision.accepted) return { accepted: false, reason: "trigger_rejected" }
  if (event._agent_task?.attachments?.length) {
    try {
      await worker.attachments.resolve(event._agent_task.attachments, event)
    } catch {
      return { accepted: false, reason: "attachments_unavailable" }
    }
  }

  // 注入轮由前台执行；记录是否真的发出了回复，供后台任务判断投递结果
  event._delivery = { sent: false, error: null, scheduled: event._inject_source === INJECT_SOURCE.SCHEDULE, schedules: scheduleAttempt ? [scheduleAttempt] : [] }
  const result = await dialogue.run({ event, userMsg: decision.userMsg, isAmbient: decision.isAmbient, reply: event.reply })
  const delivery = event._delivery
  return { accepted: true, result, delivered: delivery.sent, deliveryError: delivery.error }
}

export { provider, memory, tools, mcp, skills, pluginAssets, knowledge, voice, requestScheduler, dialogue, worker, schedule, config, AigcError, injectMessage }
