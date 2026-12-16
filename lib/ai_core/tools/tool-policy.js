/** 工具执行策略 — 前台、子代理与后台的工具都由配置项选择，execute 层校验才是权限边界 */
import { clampInt } from "../helpers/number.js"
import { resolveWorkerConfig } from "../worker/config.js"
import { AUTO_MOUNT_TOOLS } from "./tool-registry.js"
import { frontSkillNames, workerSkillNames } from "./skills/index.js"

export const SUBAGENT_DEFAULT_MAX_TURNS = 15
export const SUBAGENT_DEFAULT_TIMEOUT_MS = 180_000

/** 前台默认只挂载作用于自身的轻量工具；重活交给子代理或后台任务 */
export const DEFAULT_FRONT_TOOLS = Object.freeze(["media", "schedule_task"])

/** 后台默认工具；worker_finish 与 request_input 始终追加，skill 按后台技能自动挂载 */
export const DEFAULT_WORKER_TOOLS = Object.freeze(["read", "write", "edit", "glob", "grep", "pwsh", "bash", "web_search", "web_fetch", "media_load"])

/** 后台生命周期工具，不受配置项影响 */
export const WORKER_MANDATORY_TOOLS = Object.freeze(["worker_finish", "request_input"])

/** 先按全局唯一名称去重，再按调用方分配。旧配置仅前台可用，错误的分配值不启用。 */
export function subagentAgents(aigc = {}, caller = "front") {
  const list = aigc?.subagents
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const name = String(item?.name || "").trim()
    const prompt = String(item?.prompt || "").trim()
    const scope = item?.scope ?? "front"
    if (!name || !prompt || seen.has(name) || !["front", "worker", "all"].includes(scope)) continue
    seen.add(name)
    if (scope !== "all" && scope !== caller) continue
    const skills = Array.isArray(item.skills) ? [...new Set(item.skills.map(skill => String(skill ?? "").trim()).filter(Boolean))] : []
    const timeout = Number(item.timeout_ms)
    const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? clampInt(timeout, SUBAGENT_DEFAULT_TIMEOUT_MS, 1000, 86_400_000) : SUBAGENT_DEFAULT_TIMEOUT_MS
    out.push({
      ...item,
      name,
      prompt,
      scope,
      model_config: String(item.model_config || "").trim(),
      adapter: String(item.adapter || "").trim(),
      skills,
      max_turns: clampInt(item.max_turns, SUBAGENT_DEFAULT_MAX_TURNS, 10, 150),
      timeout_ms: timeoutMs,
      background: item.background === true,
    })
  }
  return out
}

/** 后台任务开关；前后台统一用严格布尔，避免 YAML 手写的字符串/数字造成半开状态 */
export function isWorkerEnabled(config) {
  return resolveWorkerConfig(config).enable === true
}

/** 当前用户是否可派发后台任务；默认仅 bot_owner，开启 allow_others 后所有用户可用 */
export function canUseWorker(config, event) {
  if (!isWorkerEnabled(config)) return false
  return event?.isMaster === true || resolveWorkerConfig(config).allow_others === true
}

/** 配置项工具名归一化：字符串化去空，自动挂载工具由各自策略追加 */
function configuredToolNames(list, defaults = []) {
  return (Array.isArray(list) ? list.map(String).filter(Boolean) : [...defaults]).filter(name => !AUTO_MOUNT_TOOLS.includes(name))
}

/** 前台工具列表：配置项之外，技能、有效子代理与后台开关满足条件时自动追加对应工具 */
export function frontTools(config) {
  const names = configuredToolNames(config?.aigc?.front_tools, DEFAULT_FRONT_TOOLS)
  if (frontSkillNames(config).length) names.push("skill")
  if (subagentAgents(config?.aigc, "front").length) names.push("subagent")
  if (isWorkerEnabled(config)) names.push("worker_task")
  return [...new Set(names)]
}

/** 后台工具列表：技能和可用子代理自动追加，不能再派发后台任务 */
export function workerTools(config) {
  const base = configuredToolNames(resolveWorkerConfig(config).tools, DEFAULT_WORKER_TOOLS)
  if (workerSkillNames(config).length) base.push("skill")
  if (subagentAgents(config?.aigc, "worker").length) base.push("subagent")
  return [...new Set([...base, ...WORKER_MANDATORY_TOOLS])]
}

/** 后台委派不能扩大任务的工具权限。技能仍按子代理自身的目录挂载。 */
export function subagentTools(agent, workerPolicy = null) {
  const names = configuredToolNames(agent?.tools).filter(name => !WORKER_MANDATORY_TOOLS.includes(name) && (!workerPolicy || workerPolicy.allows(name)))
  if (Array.isArray(agent?.skills) && agent.skills.length) names.push("skill")
  return [...new Set(names)]
}

/** 创建策略：allow 非空时只允许列表内工具；deny 始终优先 */
export function createToolPolicy({ allow = null, deny = [] } = {}) {
  const allowed = allow ? new Set(allow.map(name => String(name))) : null
  const denied = new Set((deny || []).map(name => String(name)))

  return {
    allows(name) {
      const tool = String(name || "")
      if (!tool) return false
      if (denied.has(tool)) return false
      if (allowed && !allowed.has(tool)) return false
      return true
    },
  }
}

/** 前台工具策略：前台、旁听与注入轮共用同一工具结构以保证缓存前缀，行为限制由各工具在 execute 层处理 */
export function frontToolPolicy({ config } = {}) {
  return createToolPolicy({ allow: frontTools(config) })
}

/** 后台任务工具策略：后台是内部执行器，不继承会话权限 */
export function workerToolPolicy(config) {
  return createToolPolicy({ allow: workerTools(config) })
}

/** 子代理不能接管后台生命周期，即使工具配置中误选了后台专用工具。 */
export function subagentToolPolicy(agent, workerPolicy = null) {
  return { ...createToolPolicy({ allow: subagentTools(agent, workerPolicy) }), isSubagent: true }
}
