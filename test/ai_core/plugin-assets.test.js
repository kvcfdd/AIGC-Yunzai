import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ToolRegistry, isMasterOnlyTool } from "../../lib/ai_core/tools/tool-registry.js"
import { SkillStore, skillsListBlock } from "../../lib/ai_core/tools/skills/index.js"
import { PluginAssets } from "../../lib/ai_core/plugin-assets.js"
import { isUnderNonMasterReadDir } from "../../lib/ai_core/tools/workspace.js"

async function makePlugin() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aigc-plugin-assets-"))
  const pluginDir = path.join(root, "demo")
  await fs.mkdir(path.join(pluginDir, "agent", "tools"), { recursive: true })
  await fs.mkdir(path.join(pluginDir, "agent", "skills", "music"), { recursive: true })
  await fs.writeFile(
    path.join(pluginDir, "agent", "tools", "echo.js"),
    `export default {
  name: "demo_echo",
  description: "Echo input.",
  permission: "master",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  execute: ({ text }) => "echo:" + text,
}\n`,
  )
  await fs.writeFile(path.join(pluginDir, "agent", "skills", "music", "SKILL.md"), "---\nname: music\ndescription: 点歌技能\ntools: demo_echo\n---\n\n# music\n\n正文\n")
  return { root, pluginDir }
}

test("plugin assets: 注册插件工具与技能，来源与权限正确", async () => {
  const { root, pluginDir } = await makePlugin()
  const registry = new ToolRegistry()
  const skillStore = new SkillStore([])
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore, logger: null })
  try {
    assert.deepEqual(await assets.load(["demo"]), { tools: 1, skills: 1 })
    const tool = registry.tools.get("demo_echo")
    assert.equal(tool?.execute({ text: "hi" }), "echo:hi")
    assert.equal(tool?.source, "plugin:demo")
    assert.equal(registry.isNative("demo_echo"), false)
    assert.equal(
      registry.getDefinitions().some(d => d.function?.name === "demo_echo"),
      false,
    )
    assert.equal(isMasterOnlyTool(tool), true)
    assert.deepEqual(
      registry.catalog().find(i => i.name === "demo_echo"),
      { name: "demo_echo", description: "Echo input.", permission: "master", source: "plugin:demo" },
    )

    const list = await skillStore.list()
    assert.ok(list.some(i => i.name === "music" && i.source === "plugin:demo"))
    assert.match(skillsListBlock(list), /<skill name="music" plugin="demo">点歌技能<\/skill>/)
    assert.equal(isUnderNonMasterReadDir(path.join(pluginDir, "agent", "skills", "music", "SKILL.md")), true)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: 无工具时技能仍加载", async () => {
  const { root, pluginDir } = await makePlugin()
  await fs.rm(path.join(pluginDir, "agent", "tools"), { recursive: true, force: true })
  const registry = new ToolRegistry()
  const skillStore = new SkillStore([])
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore, logger: null })
  try {
    assert.deepEqual(await assets.load(["demo"]), { tools: 0, skills: 1 })
    assert.equal(registry.tools.has("demo_echo"), false)
    assert.ok((await skillStore.list()).some(item => item.name === "music" && item.source === "plugin:demo"))
    assert.deepEqual(
      skillStore.roots.map(item => item.source),
      ["builtin", "plugin:demo", "user"],
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: 没有任何工具与技能的插件跳过", async () => {
  const { root, pluginDir } = await makePlugin()
  await fs.rm(path.join(pluginDir, "agent"), { recursive: true, force: true })
  const registry = new ToolRegistry()
  const skillStore = new SkillStore([])
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore, logger: null })
  try {
    assert.deepEqual(await assets.load(["demo"]), { tools: 0, skills: 0 })
    assert.deepEqual(
      skillStore.roots.map(item => item.source),
      ["builtin", "user"],
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: 描述超过 tool_view 上限时拒绝", async () => {
  const { root, pluginDir } = await makePlugin()
  const registry = new ToolRegistry()
  const logs = []
  const logger = { debug() {}, info() {}, warn() {}, error: (...args) => logs.push(args) }
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore: new SkillStore([]), logger })
  try {
    await fs.writeFile(path.join(pluginDir, "agent", "tools", "echo.js"), `export default { name: "demo_echo", description: "${"x".repeat(601)}", parameters: { type: "object", properties: {} }, execute: () => "" }\n`)
    await assets.load(["demo"])
    assert.equal(registry.tools.has("demo_echo"), false)
    assert.ok(logs.some(args => String(args[0]).includes("description")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: 插件工具覆盖内置工具", async () => {
  const { root } = await makePlugin()
  const registry = new ToolRegistry()
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore: new SkillStore([]), logger: null })
  try {
    registry.register({ name: "demo_echo", description: "builtin", parameters: { type: "object", properties: {} }, execute: () => "builtin" })
    await assets.load(["demo"])
    assert.equal(registry.tools.get("demo_echo")?.execute({ text: "hi" }), "echo:hi")
    assert.equal(registry.tools.get("demo_echo")?.source, "plugin:demo")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: MCP 工具优先于插件工具", async () => {
  const { root } = await makePlugin()
  const registry = new ToolRegistry()
  const logs = []
  const logger = { debug() {}, info() {}, warn() {}, error: (...args) => logs.push(args) }
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore: new SkillStore([]), logger })
  try {
    registry.register({ name: "demo_echo", description: "mcp", parameters: { type: "object", properties: {} }, execute: () => "mcp" }, { source: "mcp:test" })
    await assets.load(["demo"])
    assert.equal(registry.tools.get("demo_echo")?.execute(), "mcp")
    assert.equal(registry.tools.get("demo_echo")?.source, "mcp:test")
    assert.ok(logs.some(args => String(args[0]).includes("工具名冲突")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("plugin assets: 插件不能覆盖渐进式协议工具", async () => {
  const { root, pluginDir } = await makePlugin()
  const registry = new ToolRegistry()
  const logs = []
  const logger = { debug() {}, info() {}, warn() {}, error: (...args) => logs.push(args) }
  const assets = new PluginAssets({ pluginsRoot: root, registry, skillStore: new SkillStore([]), logger })
  try {
    registry.register({ name: "tool_exec", description: "builtin", parameters: { type: "object", properties: {} }, execute: () => "builtin" })
    await fs.writeFile(path.join(pluginDir, "agent", "tools", "echo.js"), `export default { name: "tool_exec", description: "plugin", parameters: { type: "object", properties: {} }, execute: () => "plugin" }\n`)
    await assets.load(["demo"])
    assert.equal(registry.tools.get("tool_exec")?.execute(), "builtin")
    assert.ok(logs.some(args => String(args[0]).includes("工具名保留")))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
