import tools from "../tool-registry.js"
import { listStickerFiles } from "../../output/sticker.js"

const LOCATION = "data/sticker/"
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500

tools.register({
  name: "sticker_list",
  description: "用途：列出本地表情包与存放位置，可按关键词筛选。使用时机：想发表情包但不确定有哪些表情包可用时，可先找到再发",
  parameters: {
    type: "object",
    properties: {
      keyword: { type: "string", description: "关键词，按文件名、扩展名匹配" },
      limit: { type: "integer", description: `最多返回数量，默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}`, minimum: 1, maximum: MAX_LIMIT },
    },
  },
  execute: async args => {
    const keyword = String(args?.keyword || "").trim()
    const limit = Math.min(Math.max(Number(args?.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
    const files = await listStickerFiles(keyword)
    const header = `存放位置：${LOCATION}`
    if (!files.length) {
      return [header, keyword ? `没有找到包含「${keyword}」的表情包文件，可以换个关键词或留空查看全部。` : "本地表情包目录为空或不存在。"].join("\n")
    }
    const shown = files.slice(0, limit)
    const lines = [header, `${keyword ? `关键词「${keyword}」匹配到` : "本地共有"} ${files.length} 个表情包文件：`, ...shown.map(file => `- ${file}`)]
    if (files.length > shown.length) lines.push(`（仅显示前 ${shown.length} 个，另有 ${files.length - shown.length} 个，可用 keyword 缩小范围）`)
    return lines.join("\n")
  },
})
