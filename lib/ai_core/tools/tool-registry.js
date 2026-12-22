import { MASTER_ONLY_TOOLS, nonMasterMsg, isMaster } from "./workspace.js"
import { AttachmentResult } from "./tool-result.js"
import { protectScheduledTool } from "../schedule/delivery.js"

/** 工具描述展示上限 */
export const TOOL_DESC_MAX = 600

/** 按配置状态自动挂载的工具；配置项中的同名条目一律忽略，也不进入 WebUI 工具选择列表 */
export const AUTO_MOUNT_TOOLS = Object.freeze(["skill", "subagent", "worker_task"])

/** 后台执行器不使用插件工具；MCP 工具选中后前后台都可用 */
const WORKER_DENIED_SOURCES = /^plugin:/

/** 工具来源是否禁止在后台挂载与执行 */
export function isWorkerDeniedSource(source) {
  return WORKER_DENIED_SOURCES.test(String(source || ""))
}

/** 工具是否启用；enabled 抛错时按未启用处理 */
export function isToolEnabled(tool, context = {}) {
  if (typeof tool.enabled !== "function") return true
  try {
    return !!tool.enabled(context)
  } catch {
    return false
  }
}

/** 是否仅 master 可执行；内置静态集合与工具自身 permission 取并集，兼容 bot_owner 写法 */
export function isMasterOnlyTool(tool) {
  const permission = tool?.permission === "bot_owner" ? "master" : tool?.permission
  return permission === "master" || MASTER_ONLY_TOOLS.has(tool?.name)
}

/** 当前实际可见的工具：存在、启用、策略允许；后台额外排除插件工具与会话工具
 *  与 getDefinitions 共用同一判断，提示词不能看到模型拿不到的工具 */
export function mountedTools(registry, toolPolicy = null, { worker = false, config } = {}) {
  const names = new Set()
  const capabilities = new Set()
  let hasSession = false
  if (!registry?.tools?.size) return { names, capabilities, hasSession }

  for (const [name, tool] of registry.tools) {
    if (toolPolicy && !toolPolicy.allows(name)) continue
    if (worker && (isWorkerDeniedSource(tool.source) || tool.requiresSession)) continue
    if (tool.requiresWorker && (!worker || toolPolicy?.isSubagent)) continue
    if (!isToolEnabled(tool, { worker, config })) continue
    names.add(name)
    for (const capability of Array.isArray(tool.capabilities) ? tool.capabilities : []) capabilities.add(capability)
    if (tool.requiresSession) hasSession = true
  }
  return { names, capabilities, hasSession }
}

/** 工具注册中心
 *  @param opts.toolNotFound 未命中工具时的错误消息生成函数 */
export class ToolRegistry {
  constructor({ toolNotFound = name => `Unknown tool: ${name}` } = {}) {
    this.tools = new Map()
    this.toolNotFound = toolNotFound
  }

  /** 注册单个工具: { name, description, parameters, execute(args, ctx), capabilities }
   *  可选 getDefinition({ worker, config }) 按调用环境返回描述与参数，不修改共享注册项
   *  @param opts.enabled 可选动态开关函数，返回 false 时工具不对外暴露且拒绝执行
   *  @param opts.source 工具来源；plugin: 来源禁止后台使用，mcp: 来源前后台均可用
   *  capabilities 是工具自身的能力标签，提示词按能力绑定，不在各构建器中按工具名判断 */
  register(tool, { enabled, source } = {}) {
    if (!tool.name || !tool.execute) throw new Error("Tool 必须包含 name 和 execute")
    if (enabled !== undefined) tool.enabled = enabled
    else tool.enabled ??= null
    tool.source = source || tool.source || "builtin"
    if (!Array.isArray(tool.capabilities)) tool.capabilities = []
    this.tools.set(tool.name, tool)
  }

  unregister(name) {
    this.tools.delete(name)
  }

  /** 导出为 Function Calling 格式 — 当前策略下可见的工具全部直接挂载
   *  worker 下排除插件工具 */
  getDefinitions(filterNames, { worker = false, toolPolicy = null, config } = {}) {
    const list = []
    const context = { worker, config }
    for (const name of mountedTools(this, toolPolicy, context).names) {
      if (filterNames && !filterNames.includes(name)) continue
      const tool = this.tools.get(name)
      const definition = tool.getDefinition?.(context) ?? tool
      list.push({
        type: "function",
        function: {
          name: tool.name,
          description: definition.description || "",
          parameters: definition.parameters || { type: "object", properties: {} },
        },
      })
    }
    return list
  }

  /** WebUI 与配置展示使用的工具清单；后台专用工具与自动挂载工具不参与选择 */
  list() {
    return [...this.tools.values()]
      .filter(tool => !tool.requiresWorker && !AUTO_MOUNT_TOOLS.includes(tool.name))
      .map(tool => ({
        name: tool.name,
        description: String(tool.description || ""),
        source: tool.source || "builtin",
        permission: isMasterOnlyTool(tool) ? "master" : "all",
        enabled: isToolEnabled(tool),
        requiresSession: !!tool.requiresSession,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async execute(name, args, ctx) {
    const tool = this.tools.get(name)
    if (!tool) return { name, error: this.toolNotFound(name) }
    if (ctx?.toolPolicy && !ctx.toolPolicy.allows(name)) return { name, error: `工具 ${name} 当前不可用` }
    if (tool.requiresWorker && (!ctx?.workerState || ctx.toolPolicy?.isSubagent)) return { name, error: `工具 ${name} 仅后台任务可用` }
    if (ctx?.workerState && isWorkerDeniedSource(tool.source)) return { name, error: `工具 ${name} 当前不可用` }
    if (ctx?.workerState && tool.requiresSession) return { name, error: `工具 ${name} 需要会话环境，后台任务不可用` }
    if (!isToolEnabled(tool, { worker: !!ctx?.workerState, config: ctx?.config })) return { name, error: `Tool ${name} 未开启` }
    if (isMasterOnlyTool(tool) && !isMaster(ctx)) return { name, error: nonMasterMsg(ctx?.config) }
    if (ctx?.signal?.aborted) return { name, error: "Aborted" }
    try {
      if (ctx?.event?._delivery?.scheduled) protectScheduledTool(ctx.event._delivery, tool, args)
      const result = await tool.execute(args, ctx)
      if (result instanceof AttachmentResult) return { name, result: result.text, attachments: result.attachments }
      return { name, result }
    } catch (err) {
      return { name, error: err?.message || String(err) }
    }
  }
}

export default new ToolRegistry()
