import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import tools, { TOOL_DESC_MAX } from "./tools/tool-registry.js"
import skills, { BUILTIN_SKILLS_ROOT, SKILLS_ROOT } from "./tools/skills/index.js"
import { addNonMasterReadDir } from "./tools/workspace.js"

/** 插件提供的 Agent 资产目录：plugins/<plugin>/agent/{tools,skills} */
const PLUGIN_AGENT_DIR = "agent"

const PLUGINS_ROOT = "plugins"
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/

/** 框架内置的协调工具，插件不能覆盖 */
const RESERVED_TOOL_NAMES = new Set(["skill", "subagent", "plugin_command", "worker_task", "worker_finish", "request_input", "update_plan"])

async function isDirectory(file) {
  try {
    return (await fs.stat(file)).isDirectory()
  } catch {
    return false
  }
}

/** 工具来源优先级：用户 / MCP > 插件 > 内置 */
function toolSourcePriority(source) {
  const value = String(source || "")
  if (value === "user" || value.startsWith("mcp:")) return 2
  if (value.startsWith("plugin:")) return 1
  return 0
}

/**
 * 插件 Agent 资产加载器 — 启动时随插件加载一次
 *
 * 扫描已加载插件目录下的 agent/tools/*.js 与 agent/skills/
 * 有工具或技能即加载；工具注册到全局 registry，技能作为额外根加入 SkillStore
 */
export class PluginAssets {
  constructor({ pluginsRoot = PLUGINS_ROOT, registry = tools, skillStore = skills, logger = null } = {}) {
    this.pluginsRoot = path.resolve(pluginsRoot)
    this.registry = registry
    this.skillStore = skillStore
    this.logger = logger
  }

  /** 加载已加载插件的 Agent 资产 */
  async load(pluginDirs) {
    const dirs = this._resolveDirs(pluginDirs)
    const toolItems = []
    const skillRoots = []

    for (const dir of dirs) {
      const pluginName = path.basename(dir)
      const source = `plugin:${pluginName}`
      const agentDir = path.join(dir, PLUGIN_AGENT_DIR)
      if (!(await isDirectory(agentDir))) continue

      toolItems.push(...(await this._loadTools(pluginName, source, path.join(agentDir, "tools"))))

      const skillDir = path.join(agentDir, "skills")
      if (await isDirectory(skillDir)) skillRoots.push({ dir: skillDir, source })
    }

    const count = this._applyTools(toolItems)
    this._applySkills(skillRoots)

    if (count || skillRoots.length) this._log("info", `已加载 ${count} 个插件工具，${skillRoots.length} 个插件技能根`)
    return { tools: count, skills: skillRoots.length }
  }

  /** 解析待扫描目录：支持插件名、绝对路径或目录列表 */
  _resolveDirs(pluginDirs) {
    if (!pluginDirs) return []
    const list = Array.isArray(pluginDirs) ? pluginDirs : [pluginDirs]
    return [...new Set(list.map(item => path.resolve(this.pluginsRoot, String(item))))].sort()
  }

  async _loadTools(pluginName, source, dir) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }

    const files = entries
      .filter(entry => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".js"))
      .map(entry => path.join(dir, entry.name))
      .sort()

    const out = []
    for (const file of files) {
      try {
        const mod = await import(pathToFileURL(file).href)
        const tool = mod.default
        if (!tool) throw new Error("没有默认导出工具")
        out.push({ pluginName, source, file, tool })
      } catch (err) {
        this._log("error", `${pluginName}: 载入工具 ${path.basename(file)} 失败: ${err?.message || err}`)
      }
    }
    return out
  }

  /** 校验并注册工具；插件可覆盖内置，低于用户 / MCP 优先级 */
  _applyTools(items) {
    const seen = new Set()
    let count = 0

    for (const item of items) {
      try {
        this._validateTool(item.tool)
        if (seen.has(item.tool.name)) throw new Error(`工具名重复: ${item.tool.name}`)

        const existing = this.registry.tools.get(item.tool.name)
        if (existing) {
          const incoming = toolSourcePriority(item.source)
          const current = toolSourcePriority(existing.source)
          if (incoming <= current) {
            const reason = current === incoming ? "工具名重复" : "工具名冲突"
            throw new Error(`${reason}: ${item.tool.name} 已被 ${existing.source} 占用`)
          }
          this._log("info", `${item.pluginName}: 工具 ${item.tool.name} 覆盖 ${existing.source}`)
        }

        this.registry.register({ ...item.tool }, { source: item.source })
        seen.add(item.tool.name)
        count++
      } catch (err) {
        this._log("error", `${item.pluginName}: ${path.basename(item.file)} ${err?.message || err}`)
      }
    }
    return count
  }

  _validateTool(tool) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) throw new Error("默认导出必须是工具对象")
    if (typeof tool.name !== "string" || !TOOL_NAME_RE.test(tool.name)) throw new Error(`name 不合法: ${tool?.name ?? "(missing)"}`)
    if (RESERVED_TOOL_NAMES.has(tool.name)) throw new Error(`工具名保留: ${tool.name}`)
    if (tool.name.startsWith("mcp_")) throw new Error('name 不能以 "mcp_" 开头（保留给 MCP 工具）')
    if (typeof tool.description !== "string" || !tool.description.trim()) throw new Error(`${tool.name} 缺少 description`)
    if (tool.description.length > TOOL_DESC_MAX) throw new Error(`${tool.name} 的 description 不能超过 ${TOOL_DESC_MAX} 字符`)
    if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) throw new Error(`${tool.name} 的 parameters 必须是 JSON Schema 对象`)
    if (tool.parameters.type !== "object") throw new Error(`${tool.name} 的 parameters.type 必须是 "object"`)
    if (!tool.parameters.properties || typeof tool.parameters.properties !== "object" || Array.isArray(tool.parameters.properties)) throw new Error(`${tool.name} 的 parameters.properties 必须是对象`)
    if (tool.parameters.required != null && !Array.isArray(tool.parameters.required)) throw new Error(`${tool.name} 的 parameters.required 必须是数组`)
    for (const key of tool.parameters.required || []) {
      if (typeof key !== "string" || !(key in tool.parameters.properties)) throw new Error(`${tool.name} 的 required 项 ${key} 未在 properties 中定义`)
    }
    if (typeof tool.execute !== "function") throw new Error(`${tool.name} 缺少 execute`)
    if (tool.permission === "bot_owner") tool.permission = "master"
    if (tool.permission != null && tool.permission !== "all" && tool.permission !== "master") throw new Error(`${tool.name} 的 permission 只能是 "all"、\"master\" 或 \"bot_owner\"`)
    if (tool.enabled != null && typeof tool.enabled !== "function") throw new Error(`${tool.name} 的 enabled 必须是函数`)
  }

  /** 技能根按 内置 → 插件 → 用户 排列；后面的根覆盖同名技能 */
  _applySkills(roots) {
    for (const root of roots) addNonMasterReadDir(root.dir)
    this.skillStore?.setRoots?.([{ dir: BUILTIN_SKILLS_ROOT, source: "builtin" }, ...roots, { dir: SKILLS_ROOT, source: "user" }])
  }

  _log(level, message) {
    const log = this.logger || globalThis.logger
    log?.[level]?.(`[plugin-assets] ${message}`)
  }
}

export default new PluginAssets()
