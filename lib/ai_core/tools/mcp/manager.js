import cfg from "../../../config/config.js"
import { Client } from "@modelcontextprotocol/client"
import tools from "../tool-registry.js"
import { buildVersionNegotiation, createTransport, normalizeTransport } from "./transport.js"
import { normalizeCallToolResult } from "./result.js"

const MAX_TOOL_NAME_LEN = 64
const NAME_PATTERN = /[^a-zA-Z0-9_-]/g

// 只展示可操作的错误类别，原始异常可能含服务地址或请求头。
function connectionError(err) {
  const code = err.cause?.code || err.code
  const reason = { ENOENT: "找不到启动命令或工作目录", EACCES: "进程没有执行权限", ECONNREFUSED: "服务拒绝连接，请检查地址与端口", ENOTFOUND: "无法解析服务域名", ERR_INVALID_URL: "服务地址格式有误", ETIMEDOUT: "连接超时" }
  if (Object.hasOwn(reason, code)) return reason[code]
  if (/超时|timed?\s*out/i.test(err.message)) return "连接超时"
  if (/缺少 (command|url|type)/.test(err.message)) return "缺少传输类型、命令或服务地址"
  const status = Number(err.status || err.code)
  if (Number.isInteger(status) && status >= 400 && status < 600) return "服务返回 HTTP " + status
  return "连接失败，请检查服务配置和实时日志"
}

/** MCP 工具名清理：替换非法字符为 _，超出长度则截断加 hash */
export function sanitizeName(raw) {
  let cleaned = String(raw)
    .replace(NAME_PATTERN, "_")
    .replace(/^_+|_+$/g, "")
  if (!cleaned) cleaned = "x"
  if (cleaned.length <= MAX_TOOL_NAME_LEN) return cleaned

  let hash = 0
  for (let i = 0; i < raw.length; i++) hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0
  const suffix = "_" + Math.abs(hash).toString(36).slice(0, 6)
  return cleaned.slice(0, MAX_TOOL_NAME_LEN - suffix.length) + suffix
}

/** MCP 连接管理器：配置中 servers[] → 官方 SDK Client → 注册工具
 *  @param opts.getServers 读取 servers 配置的函数
 *  @param opts.toolPrefix  工具名前缀
 *  @param opts.label       日志标签
 *  @param opts.defaultName 无 name 时的回退名
 *  @param opts.registry    注册目标 */
export class McpManager {
  constructor({ getServers, toolPrefix = "mcp_", label = "MCP ", defaultName = "mcp", registry = tools } = {}) {
    this.getServers = getServers || (() => cfg.aigc?.mcp?.servers || [])
    this.toolPrefix = toolPrefix
    this.label = label
    this.defaultName = defaultName
    this.registry = registry
    this.clients = []
    this.errors = new Map()
    this.connecting = new Set()
    this._inited = false

    // 记录每个 Server 当前已注册的工具名称集合
    this.registeredTools = new Map()

    // 每个 Server 的工具同步串行队列，避免并发同步交错误删
    this._syncQueues = new Map()
  }

  async init() {
    if (this._inited) return
    this._inited = true
    const servers = this.getServers()
    if (!servers.length) return
    await Promise.allSettled(servers.map(srv => this._connectOne(srv)))
  }

  _name(srv) {
    return sanitizeName(srv.name || (normalizeTransport(srv) === "stdio" ? srv.command : srv.url) || this.defaultName)
  }

  overview() {
    return this.getServers().map((srv, index) => {
      const name = this._name(srv)
      const connected = this.clients.some(c => c.serverName === name)
      const status = this.connecting.has(name) ? "syncing" : connected ? "connected" : "offline"
      return { id: String(index), prompt: srv.name || "MCP 服务 " + (index + 1), tag: normalizeTransport(srv), status, error: this.errors.get(name), tools: [...(this.registeredTools.get(name) || [])] }
    })
  }

  toolDefinition(srv, name) {
    const server = this._name(srv)
    if (!this.registeredTools.get(server)?.has(name)) return null
    // 同名工具可能已被其他来源覆盖，只展示该服务当前生效的定义。
    const tool = this.registry.tools.get(name)
    if (tool?.source !== "mcp:" + server) return null
    return { name, description: tool.description, inputSchema: tool.parameters }
  }

  _removeTool(server, name) {
    const source = this.registry.tools?.get(name)?.source
    if (!source || source === "mcp:" + server) this.registry.unregister?.(name)
  }

  _unregister(name) {
    for (const tool of this.registeredTools.get(name) || []) this._removeTool(name, tool)
    this.registeredTools.delete(name)
  }

  async reconnect(index) {
    const srv = this.getServers()[index]
    if (!srv) throw new Error("服务已不存在")
    const name = this._name(srv)
    if (this.connecting.has(name)) throw new Error("正在连接，请稍后刷新")
    if (this.getServers().filter(item => this._name(item) === name).length !== 1) throw new Error("服务名称重复，请先修改配置")
    this.connecting.add(name)
    try {
      const old = this.clients.find(c => c.serverName === name)
      if (old) {
        this.clients = this.clients.filter(c => c !== old)
        await old.client.close().catch(() => {})
        await old.transport?.close?.().catch(() => {})
        await this._syncQueues.get(name)?.catch(() => {})
        this._unregister(name)
      }
    } finally {
      this.connecting.delete(name)
    }
    await this._connectOne(srv)
    if (this.errors.has(name)) throw new Error(this.errors.get(name))
  }

  async _connectOne(srv) {
    const type = normalizeTransport(srv)
    const serverName = this._name(srv)

    if (this.connecting.has(serverName) || this.clients.some(c => c.serverName === serverName)) {
      logger.warn(`${this.label}服务器名重复，跳过: ${serverName}`)
      return
    }

    this.connecting.add(serverName)
    this.errors.delete(serverName)
    let transport
    try {
      const connection = createTransport(srv)
      transport = connection.transport
      const { timeout } = connection

      // stdio 的 stderr 转发到日志
      if (transport.stderr?.on) {
        transport.stderr.on("data", chunk => logger.debug(`MCP stdio [${serverName}]: ${chunk.toString().trim()}`))
      }

      const versionNegotiation = buildVersionNegotiation(srv)
      const client = new Client(
        { name: srv.client_name || "Yunzai", version: srv.client_version || "1.0.0" },
        {
          capabilities: {},
          ...(versionNegotiation ? { versionNegotiation } : {}),
          listChanged: {
            tools: {
              autoRefresh: true,
              onChanged: (error, updated) => {
                if (!this.clients.some(c => c.client === client)) return
                if (error) {
                  this.errors.set(serverName, "工具同步失败，请检查实时日志")
                  logger.error(`${this.label}[${serverName}] 工具列表刷新失败: ${error.message}`)
                  return
                }
                logger.info(`${this.label}检测到工具变更通知 [${serverName}]，正在重新同步工具...`)
                if (Array.isArray(updated)) this._applyTools(client, serverName, updated, timeout)
                else this._scheduleSync(client, serverName, timeout)
              },
            },
          },
        },
      )

      client.onclose = () => {
        if (!this.clients.some(c => c.client === client)) return
        this.clients = this.clients.filter(c => c.client !== client)
        this._unregister(serverName)
        this.errors.set(serverName, "连接已断开")
      }
      await client.connect(transport, { timeout })
      this.clients.push({ serverName, client, transport, timeout, type })

      // 首次加载工具
      await this._scheduleSync(client, serverName, timeout)
      logger.info(`${this.label}连接成功: ${serverName} (${type})`)
    } catch (err) {
      await transport?.close?.().catch(() => {})
      this.errors.set(serverName, connectionError(err))
      logger.error(`${this.label}连接失败: ${serverName}, ${err.message}`)
    } finally {
      this.connecting.delete(serverName)
    }
  }

  /** 串行同步单个 Server 的工具列表 */
  _scheduleSync(client, serverName, timeout) {
    const prev = this._syncQueues.get(serverName) || Promise.resolve()
    const task = prev.then(() => this._refreshTools(client, serverName, timeout))
    const tracked = task.catch(() => {})
    this._syncQueues.set(serverName, tracked)
    tracked.finally(() => {
      if (this._syncQueues.get(serverName) === tracked) this._syncQueues.delete(serverName)
    })
    return task
  }

  async _refreshTools(client, serverName, timeout) {
    try {
      const result = await client.listTools(undefined, { timeout })
      if (!this.clients.some(c => c.client === client)) return
      this._applyTools(client, serverName, result?.tools || [], timeout)
    } catch (err) {
      if (this.clients.some(c => c.client === client)) this.errors.set(serverName, "工具同步失败，请检查实时日志")
      logger.error(`${this.label}[${serverName}] 工具同步失败: ${err.message}`)
    }
  }

  /** 将 MCP 工具列表注册/更新/下线到 registry */
  _applyTools(client, serverName, mcpTools, timeout) {
    this.errors.delete(serverName)
    const oldTools = this.registeredTools.get(serverName) || new Set()
    const currentTools = new Set()

    for (const t of mcpTools) {
      if (!t?.name) continue
      const toolName = sanitizeName(`${this.toolPrefix}${serverName}_${t.name}`)
      for (const [other, names] of this.registeredTools) {
        if (other !== serverName && names.has(toolName)) {
          logger.warn(`${this.label}工具名冲突: ${toolName} 同时来自 [${other}] 与 [${serverName}]，后者将覆盖前者`)
          break
        }
      }
      currentTools.add(toolName)

      this.registry.register(
        {
          name: toolName,
          description: t.description || "",
          parameters: t.inputSchema || { type: "object", properties: {} },
          execute: async (args, ctx) => {
            const result = await client.callTool({ name: t.name, arguments: args || {} }, { timeout, signal: ctx?.signal })
            return normalizeCallToolResult(result)
          },
        },
        { source: `mcp:${serverName}` },
      )
    }

    // 清理已下线的旧工具（包括工具列表变为空的情况）
    if (typeof this.registry.unregister === "function") {
      for (const oldToolName of oldTools) {
        if (!currentTools.has(oldToolName)) {
          this._removeTool(serverName, oldToolName)
          logger.info(`${this.label}下线动态工具: ${oldToolName}`)
        }
      }
    }

    this.registeredTools.set(serverName, currentTools)
    if (currentTools.size) logger.info(`${this.label}[${serverName}] 工具同步完成 (共 ${currentTools.size} 个)`)
    else logger.warn(`${this.label}[${serverName}] 工具列表为空`)
  }

  async shutdown() {
    // 等待进行中的工具同步完成，避免关闭后注册表被回填
    for (const q of this._syncQueues.values()) await q.catch(() => {})
    this._syncQueues.clear()

    for (const { client, transport } of this.clients) {
      await client.close().catch(() => {})
      await transport?.close?.().catch(() => {})
    }

    for (const name of this.registeredTools.keys()) this._unregister(name)
    this.clients = []
    this.errors.clear()
    this._inited = false
  }
}

export default new McpManager()
