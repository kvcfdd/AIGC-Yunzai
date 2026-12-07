import { MASTER_ONLY_TOOLS, NON_MASTER_MSG, isMaster } from "./workspace.js"

/** 工具描述展示上限 */
export const TOOL_DESC_CATALOG_MAX = 240
export const TOOL_DESC_VIEW_MAX = 600

/** 固定直接挂载的工具；其余工具（含插件与 MCP 工具）通过 tool_view / tool_exec 渐进式调用 */
export const NATIVE_TOOLS = Object.freeze(["read", "write", "edit", "glob", "grep", "pwsh", "bash", "web_search", "web_fetch", "plugin_command", "skill", "media", "tool_view", "tool_exec"])

const NATIVE_TOOL_SET = new Set(NATIVE_TOOLS)

/** 工具是否启用；enabled 抛错时按未启用处理 */
export function isToolEnabled(tool) {
  if (typeof tool.enabled !== "function") return true
  try {
    return !!tool.enabled()
  } catch {
    return false
  }
}

/** 是否仅 master 可执行；内置静态集合与工具自身 permission 取并集 */
export function isMasterOnlyTool(tool) {
  return tool?.permission === "master" || MASTER_ONLY_TOOLS.has(tool?.name)
}

/** 工具注册中心
 *  @param opts.toolNotFound 未命中工具时的错误消息生成函数 */
export class ToolRegistry {
  constructor({ toolNotFound = name => `Unknown tool: ${name}` } = {}) {
    this.tools = new Map()
    this.toolNotFound = toolNotFound
  }

  /** 注册单个工具: { name, description, parameters, execute(args, ctx) }
   *  @param opts.enabled 可选动态开关函数，返回 false 时工具不对外暴露且拒绝执行
   *  @param opts.source 工具来源，写入 catalog 与 tool_view 结果；plugin: 来源始终渐进式加载 */
  register(tool, { enabled, source } = {}) {
    if (!tool.name || !tool.execute) throw new Error("Tool 必须包含 name 和 execute")
    if (enabled !== undefined) tool.enabled = enabled
    else tool.enabled ??= null
    tool.source = source || tool.source || "builtin"
    this.tools.set(tool.name, tool)
  }

  unregister(name) {
    this.tools.delete(name)
  }

  /** 工具是否直接挂载；插件来源的工具始终只走渐进式 */
  isNative(name) {
    if (String(this.tools.get(name)?.source || "").startsWith("plugin:")) return false
    return NATIVE_TOOL_SET.has(name)
  }

  /** 导出为 Function Calling 格式 — 只包含直接挂载的工具 */
  getDefinitions(filterNames) {
    const list = []
    for (const [name, tool] of this.tools) {
      if (filterNames && !filterNames.includes(name)) continue
      if (!this.isNative(name)) continue
      if (!isToolEnabled(tool)) continue
      list.push({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description || "",
          parameters: tool.parameters || { type: "object", properties: {} },
        },
      })
    }
    return list
  }

  /** 渐进式工具目录 — 未直接挂载且当前启用的工具，按名称排序 */
  catalog() {
    const list = []
    for (const [name, tool] of this.tools) {
      if (this.isNative(name)) continue
      if (!isToolEnabled(tool)) continue
      list.push({
        name,
        description: tool.description || "",
        permission: isMasterOnlyTool(tool) ? "master" : "all",
        source: tool.source || "builtin",
      })
    }
    return list.sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 指定来源的可用工具列表 */
  listBySource(source) {
    const list = []
    for (const [name, tool] of this.tools) {
      if (tool.source !== source) continue
      if (!isToolEnabled(tool)) continue
      list.push({
        name,
        description: tool.description || "",
        permission: isMasterOnlyTool(tool) ? "bot_owner" : "all",
      })
    }
    return list.sort((a, b) => a.name.localeCompare(b.name))
  }

  async execute(name, args, ctx) {
    const tool = this.tools.get(name)
    if (!tool) return { error: this.toolNotFound(name) }
    if (!isToolEnabled(tool)) return { error: `Tool ${name} 未开启` }
    if (isMasterOnlyTool(tool) && !isMaster(ctx)) return { name, error: NON_MASTER_MSG }
    if (ctx?.signal?.aborted) return { name, error: "Aborted" }
    try {
      const result = await tool.execute(args, ctx)
      return { name, result }
    } catch (err) {
      return { name, error: err.message }
    }
  }
}

export default new ToolRegistry()
