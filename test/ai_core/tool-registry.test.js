import test from "node:test"
import assert from "node:assert/strict"
import { ToolRegistry, mountedTools } from "../../lib/ai_core/tools/tool-registry.js"

test("ToolRegistry: 注册、导出定义、执行与异常", async () => {
  const r = new ToolRegistry()
  r.register({
    name: "read",
    description: "echo",
    parameters: { type: "object", properties: {} },
    execute: async args => `hi ${args.name}`,
  })

  assert.equal(r.getDefinitions()[0].function.name, "read")
  assert.deepEqual(await r.execute("read", { name: "a" }), { name: "read", result: "hi a" })
  assert.equal((await r.execute("missing", {})).error, "Unknown tool: missing")

  r.register({
    name: "bad",
    execute: async () => {
      throw new Error("boom")
    },
  })
  assert.deepEqual(await r.execute("bad", {}), { name: "bad", error: "boom" })
  r.unregister("bad")
  assert.equal(r.tools.has("bad"), false)
})

test("ToolRegistry: 所有启用工具都直接挂载", () => {
  const r = new ToolRegistry()
  r.register({ name: "read", execute: async () => "" })
  r.register({ name: "extra", description: "extra", execute: async () => "" })

  assert.deepEqual(
    r
      .getDefinitions()
      .map(item => item.function.name)
      .sort(),
    ["extra", "read"],
  )
  assert.deepEqual(
    r.list().map(item => item.name),
    ["extra", "read"],
  )
})

test("ToolRegistry: 未选中的工具不读取动态开关、描述或参数", () => {
  const registry = new ToolRegistry()
  const calls = []
  registry.register({ name: "selected", execute: async () => "" })
  registry.register({
    name: "other",
    enabled() {
      calls.push("enabled")
      return true
    },
    get description() {
      calls.push("description")
      return ""
    },
    get parameters() {
      calls.push("parameters")
      return {}
    },
    execute: async () => "",
  })
  const toolPolicy = { allows: name => name === "selected" }
  const defs = registry.getDefinitions(null, { toolPolicy })
  assert.deepEqual(calls, [])
  assert.deepEqual(
    defs.map(t => t.function.name),
    [...mountedTools(registry, toolPolicy).names],
  )
})

test("ToolRegistry: 自动挂载工具不进入选择列表", () => {
  const r = new ToolRegistry()
  for (const name of ["skill", "subagent", "worker_task", "read"]) r.register({ name, execute: async () => "" })

  assert.deepEqual(
    r.list().map(item => item.name),
    ["read"],
  )
})

test("ToolRegistry: master-only 工具对所有人可见，仅 master 可执行", async () => {
  const r = new ToolRegistry()
  r.register({ name: "pwsh", execute: async () => "ok" })

  assert.equal(
    r.getDefinitions().some(d => d.function.name === "pwsh"),
    true,
  )
  assert.match((await r.execute("pwsh", {}, { event: { isMaster: false } })).error, /未经授权/)
  assert.deepEqual(await r.execute("pwsh", {}, { event: { isMaster: true } }), { name: "pwsh", result: "ok" })
})

test("ToolRegistry: master-only 权限错误使用主人标识配置", async () => {
  const r = new ToolRegistry()
  r.register({ name: "pwsh", execute: async () => "ok" })

  const error = (await r.execute("pwsh", {}, { event: { isMaster: false }, config: { aigc: { owner_label: "master" } } })).error
  assert.match(error, /仅身份标识为 master 的账号可执行该工具/)
  assert.doesNotMatch(error, /bot_owner/)
})

test("ToolRegistry: 后台不加载也不执行需要会话环境的工具", async () => {
  const r = new ToolRegistry()
  r.register({ name: "session_tool", requiresSession: true, execute: async () => "session" })
  r.register({ name: "plain_tool", execute: async () => "plain" })

  assert.equal(
    r.getDefinitions(null, { worker: true }).some(d => d.function.name === "session_tool"),
    false,
  )
  assert.equal(
    r.getDefinitions(null, { worker: false }).some(d => d.function.name === "session_tool"),
    true,
  )
  assert.equal(r.list().find(item => item.name === "session_tool")?.requiresSession, true)
  assert.match((await r.execute("session_tool", {}, { workerState: {} })).error, /需要会话环境/)
  assert.deepEqual(await r.execute("session_tool", {}), { name: "session_tool", result: "session" })
  assert.deepEqual(await r.execute("plain_tool", {}, { workerState: {} }), { name: "plain_tool", result: "plain" })
})

test("ToolRegistry: requiresWorker 工具只对后台可见", async () => {
  const r = new ToolRegistry()
  r.register({ name: "worker_finish", requiresWorker: true, execute: async () => "done" })
  r.register({ name: "plain_tool", execute: async () => "plain" })

  assert.equal(
    r.getDefinitions(null, { worker: false }).some(d => d.function.name === "worker_finish"),
    false,
  )
  assert.equal(
    r.getDefinitions(null, { worker: true }).some(d => d.function.name === "worker_finish"),
    true,
  )
  assert.equal(
    r.list().some(item => item.name === "worker_finish"),
    false,
  )
  assert.match((await r.execute("worker_finish", {}, {})).error, /仅后台任务可用/)
  assert.deepEqual(await r.execute("worker_finish", {}, { workerState: {} }), { name: "worker_finish", result: "done" })
})

test("ToolRegistry: 后台允许 MCP，拒绝插件工具", async () => {
  const r = new ToolRegistry()
  r.register({ name: "read", source: "builtin", description: "内置 read", execute: async () => "builtin" })
  r.register({ name: "plugin_read", source: "plugin:demo", description: "插件工具", execute: async () => "plugin" })
  r.register({ name: "mcp_demo", source: "mcp:demo", description: "MCP", execute: async () => "mcp" })

  const workerDefs = r.getDefinitions(null, { worker: true }).map(d => d.function.name)
  assert.ok(workerDefs.includes("read"))
  assert.ok(workerDefs.includes("mcp_demo"))
  assert.ok(!workerDefs.includes("plugin_read"))
  assert.ok(r.list().some(item => item.name === "plugin_read" && item.source === "plugin:demo"))
  assert.deepEqual(await r.execute("read", {}, { workerState: {} }), { name: "read", result: "builtin" })
  assert.match((await r.execute("plugin_read", {}, { workerState: {} })).error, /当前不可用/)
  assert.deepEqual(await r.execute("plugin_read", {}), { name: "plugin_read", result: "plugin" })
  assert.deepEqual(await r.execute("mcp_demo", {}, { workerState: {} }), { name: "mcp_demo", result: "mcp" })
})

test("ToolRegistry: mounted 汇总实际可见工具与能力", () => {
  const r = new ToolRegistry()
  r.register({ name: "read", capabilities: ["workspace"], execute: async () => "" })
  r.register({ name: "write", capabilities: ["workspace", "workspace_write"], execute: async () => "" })
  r.register({ name: "disabled", capabilities: ["workspace"], execute: async () => "" }, { enabled: () => false })
  r.register({ name: "plugin_tool", capabilities: ["workspace_write"], source: "plugin:demo", execute: async () => "" })
  r.register({ name: "mcp_tool", source: "mcp:demo", execute: async () => "" })
  r.register({ name: "session_tool", requiresSession: true, execute: async () => "" })

  const all = mountedTools(r)
  assert.deepEqual([...all.names].sort(), ["mcp_tool", "plugin_tool", "read", "session_tool", "write"])
  assert.ok(all.capabilities.has("workspace"))
  assert.ok(all.capabilities.has("workspace_write"))
  assert.equal(all.hasSession, true)

  const worker = mountedTools(r, null, { worker: true })
  assert.equal(worker.names.has("plugin_tool"), false)
  assert.equal(worker.names.has("session_tool"), false)
  assert.equal(worker.names.has("read"), true)
  assert.equal(worker.names.has("mcp_tool"), true)
  assert.equal(worker.hasSession, false)

  const denied = mountedTools(r, { allows: name => name !== "read" })
  assert.equal(denied.names.has("read"), false)
  assert.equal(denied.names.has("write"), true)
})

test("ToolRegistry: enabled 开关", async () => {
  const r = new ToolRegistry()
  let on = false
  r.register({ name: "media", execute: async () => "ok" }, { enabled: () => on })
  assert.equal(r.getDefinitions().length, 0)
  assert.equal((await r.execute("media", {})).error, "Tool media 未开启")
  on = true
  assert.equal(r.getDefinitions().length, 1)
  assert.deepEqual(await r.execute("media", {}), { name: "media", result: "ok" })
})
