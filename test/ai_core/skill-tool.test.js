import test from "node:test"
import assert from "node:assert/strict"
import tools from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/SkillTool.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

const list = [
  { name: "builtin-skill", description: "内置技能", source: "builtin", content: "builtin body", dir: process.cwd(), files: "(empty)", tools: [] },
  { name: "user-skill", description: "用户技能", source: "user", content: "user body", dir: process.cwd(), files: "(empty)", tools: [] },
  { name: "plugin-skill", description: "插件技能", source: "plugin:demo", content: "plugin body", dir: process.cwd(), files: "(empty)", tools: [] },
]

const skills = {
  list: async () => list,
  get: async name => list.find(item => item.name === name) || null,
}

test("skill tool: 前台按 front_skills 加载", async () => {
  const ctx = { event: { self_id: "9", user_id: "1" }, skills, config: { aigc: { front_skills: ["plugin-skill"] } } }
  const plugin = await tools.execute("skill", { skill_name: "plugin-skill" }, ctx)
  assert.match(plugin.result, /plugin body/)

  const builtin = await tools.execute("skill", { skill_name: "builtin-skill" }, ctx)
  assert.match(builtin.result, /未在前台技能列表中启用/)

  const missing = await tools.execute("skill", { skill_name: "missing" }, ctx)
  assert.match(missing.result, /可用技能: plugin-skill/)
  assert.doesNotMatch(missing.result, /builtin-skill/)

  const builtinCtx = { ...ctx, config: { aigc: { front_skills: ["builtin-skill"] } } }
  const allowedBuiltin = await tools.execute("skill", { skill_name: "builtin-skill" }, builtinCtx)
  assert.match(allowedBuiltin.result, /builtin body/)
})

test("skill tool: 后台按 worker.skills 加载", async () => {
  const ctx = { event: { self_id: "9", user_id: "1" }, skills, config: { aigc: { worker: { skills: ["builtin-skill", "user-skill"] } } }, workerState: {} }
  const builtin = await tools.execute("skill", { skill_name: "builtin-skill" }, ctx)
  assert.match(builtin.result, /builtin body/)
  const user = await tools.execute("skill", { skill_name: "user-skill" }, ctx)
  assert.match(user.result, /user body/)

  const plugin = await tools.execute("skill", { skill_name: "plugin-skill" }, ctx)
  assert.match(plugin.result, /未在后台技能列表中启用/)

  const missing = await tools.execute("skill", { skill_name: "missing" }, ctx)
  assert.match(missing.result, /可用技能: builtin-skill, user-skill/)
  assert.doesNotMatch(missing.result, /plugin-skill/)
})

test("skill tool: 没有配置技能时不能加载", async () => {
  const ctx = { event: { self_id: "9", user_id: "1" }, skills, config: { aigc: { front_skills: [] } } }
  const builtin = await tools.execute("skill", { skill_name: "builtin-skill" }, ctx)
  assert.match(builtin.result, /未在前台技能列表中启用/)
  const missing = await tools.execute("skill", { skill_name: "missing" }, ctx)
  assert.match(missing.result, /可用技能: 无/)
})

test("skill tool: 子代理按自己的技能列表加载", async () => {
  const ctx = { event: { self_id: "9", user_id: "1" }, skills, config: { aigc: { front_skills: ["plugin-skill"] } }, skillNames: ["builtin-skill"] }
  const builtin = await tools.execute("skill", { skill_name: "builtin-skill" }, ctx)
  assert.match(builtin.result, /builtin body/)

  const plugin = await tools.execute("skill", { skill_name: "plugin-skill" }, ctx)
  assert.match(plugin.result, /未在当前子代理技能列表中启用/)

  const missing = await tools.execute("skill", { skill_name: "missing" }, ctx)
  assert.match(missing.result, /可用技能: builtin-skill/)
  assert.doesNotMatch(missing.result, /plugin-skill/)
})
