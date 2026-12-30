import tools from "../tool-registry.js"
import { READ_RANGE, readFilePage } from "../file-reader.js"

export { parseReadArgs } from "../file-reader.js"

tools.register({
  name: "read",
  capabilities: ["workspace"],
  description: "用途：按行读取本地文件与已授权的文件附件，支持起始行和行数限制。使用时机：需要查看具体文件、源码、日志、配置，或阅读文档时；文档会转为 Markdown，长文按返回的 offset 续读。",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "文件路径或已授权的 file_ 附件 ID" },
      ...READ_RANGE,
    },
    required: ["file_path"],
  },
  execute: readFilePage,
})
