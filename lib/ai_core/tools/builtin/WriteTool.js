import fs from "node:fs/promises"
import path from "node:path"
import tools from "../tool-registry.js"
import { resolveAccessiblePath, withFileLock, writeFileAtomic } from "../workspace.js"

tools.register({
  name: "write",
  capabilities: ["workspace", "workspace_write"],
  description: "用途：创建或覆盖写入文本文件。使用时机：新建文件，或需要整体重写文件时；生成的临时脚本与产物写入 temp/，不要写入 data/ 等运行时目录；只改少量内容优先使用 edit。",
  parameters: {
    type: "object",
    properties: {
      file_path: {
        type: "string",
        description: "文件路径",
      },
      content: {
        type: "string",
        description: "文件内容",
      },
    },
    required: ["file_path", "content"],
  },
  execute: async (args, ctx) => {
    const { file_path, content } = args
    if (typeof file_path !== "string" || file_path.trim().length === 0) throw new Error("file_path must be a non-empty string")
    if (typeof content !== "string") throw new Error("content must be a string")

    const abs = resolveAccessiblePath(ctx, file_path)
    return withFileLock(abs, async () => {
      let operation = "create"
      try {
        await fs.access(abs)
        operation = "update"
      } catch {
        /* new file */
      }

      await fs.mkdir(path.dirname(abs), { recursive: true })
      await writeFileAtomic(abs, content, { verify: !!ctx.workerState })

      const verb = operation === "create" ? "Created file" : "Updated file"
      return `<path>${abs}</path>\n<type>file</type>\n<content>\n${verb}\n</content>`
    })
  },
})
