import test from "node:test"
import assert from "node:assert/strict"
import { NATIVE_TOOLS, ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"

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

test("ToolRegistry: 默认清单直接挂载，其余工具渐进式", () => {
  const r = new ToolRegistry()
  for (const name of NATIVE_TOOLS) r.register({ name, execute: async () => "" })
  r.register({ name: "extra", description: "extra", execute: async () => "" })

  assert.deepEqual(
    r
      .getDefinitions()
      .map(item => item.function.name)
      .sort(),
    [...NATIVE_TOOLS].sort(),
  )
  assert.equal(r.isNative("extra"), false)
  assert.equal(
    r.getDefinitions().some(item => item.function.name === "extra"),
    false,
  )
  assert.ok(r.catalog().some(item => item.name === "extra"))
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
