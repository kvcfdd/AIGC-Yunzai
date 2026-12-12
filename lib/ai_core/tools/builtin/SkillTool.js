import path from "node:path"
import tools from "../tool-registry.js"
import { frontSkillNames, workerSkillNames } from "../skills/index.js"

/** 技能目录 → 项目内相对路径（统一 / 分隔） */
function displayDir(dir) {
  const rel = path.relative(process.cwd(), dir)
  return (rel || ".").split(path.sep).join("/")
}

tools.register({
  name: "skill",
  description: "用途：加载技能正文与技能文件树。使用时机：任务与 `<skills>` 中的技能描述相关，需要按技能步骤执行时；技能条目本身不是工具。",
  parameters: {
    type: "object",
    properties: {
      skill_name: { type: "string", description: "技能名" },
    },
    required: ["skill_name"],
  },
  execute: async (args, ctx) => {
    const { skill_name } = args
    if (!skill_name) return "Please provide skill_name."

    const worker = !!ctx?.workerState
    const allowed = new Set(worker ? workerSkillNames(ctx?.config) : frontSkillNames(ctx?.config))
    const visible = skill => allowed.has(skill.name)
    const list = await ctx.skills.list()
    const meta = list.find(skill => skill.name === skill_name)
    if (!meta) {
      const names = list.filter(visible).map(i => i.name)
      return `Skill not found: ${skill_name}. Available skills: ${names.length ? names.join(", ") : "none"}`
    }
    if (!visible(meta)) {
      return worker ? `Skill ${skill_name} 未在后台技能列表中启用` : `Skill ${skill_name} 未在前台技能列表中启用`
    }

    const skill = await ctx.skills.get(skill_name)
    if (!skill) return `Skill not found: ${skill_name}`

    const parts = [skill.content]
    if (skill.tools?.length) parts.push(`Tools declared by this skill: ${skill.tools.join(", ")}`)
    parts.push(`Skill directory: ${displayDir(skill.dir)}\nFiles:\n${skill.files || "(empty)"}`)
    return parts.join("\n\n")
  },
})
