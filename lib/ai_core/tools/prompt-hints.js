/** 能力型提示 — 只根据实际挂载的能力生成，前台、后台、子代理共用
 *  新增提示时在这里按能力判断，不要在各自的提示词构建器里写工具名 */

const WORKSPACE = "workspace"
const WORKSPACE_WRITE = "workspace_write"

/** 工作区提示：挂载文件工具时给出目录与架构文档，挂载写入或命令工具时追加 temp 约定 */
function workspaceLines(capabilities) {
  if (!capabilities.has(WORKSPACE)) return []
  const lines = [`当前目录 ${process.cwd().replaceAll("\\", "/")}；本项目架构与子系统说明见根目录 ARCHITECTURE.md。`]
  if (capabilities.has(WORKSPACE_WRITE)) lines.push("生成的临时脚本、产出的临时文件与调试产物一律放到 temp/ 目录；不要写入 data/、logs/ 等运行时目录。")
  return lines
}

/** 生成能力型提示块；indent 为标签缩进，内容再多两格 */
export function toolPromptHints(capabilities, { master = false, indent = "  " } = {}) {
  const blocks = []
  if (master) {
    const workspace = workspaceLines(capabilities)
    if (workspace.length) blocks.push([`${indent}<workspace_context>`, ...workspace.map(line => `${indent}  ${line}`), `${indent}</workspace_context>`].join("\n"))
  }
  return blocks.join("\n\n")
}
