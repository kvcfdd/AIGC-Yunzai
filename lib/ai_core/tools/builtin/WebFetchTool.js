import tools from "../tool-registry.js"
import { fetchWebDocument } from "../../helpers/doc-fetch.js"

tools.register({
  name: "web_fetch",
  description: "用途：抓取指定网页的正文内容。使用时机：已知 URL，需要读取页面文本时。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "网页 URL" },
      mode: {
        type: "string",
        enum: ["http", "playwright"],
        default: "http",
        description: "http=快速抓取，playwright=浏览器渲染",
      },
      useProxy: {
        type: "boolean",
        description: "true=使用配置的代理",
      },
    },
    required: ["url"],
  },
  execute: async (args, ctx) => {
    const { url, mode = "http", useProxy = false } = args
    const result = await fetchWebDocument(url, { mode, useProxy, signal: ctx?.signal })
    if (ctx?.workerState && !/^<(?:web_content|raw_content)>/.test(String(result))) throw new Error(result || "Web fetch failed")
    return result
  },
})
