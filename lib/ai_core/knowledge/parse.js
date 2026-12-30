import path from "node:path"
import { documentMime, extractDocument } from "../media/office.js"
import { extractTitle, fetchHttpDocument, htmlToMarkdown } from "../helpers/http-fetch.js"

const MAX_DOCUMENT_CHARS = 500 * 1024

/** Markdown 风格的文本格式：分块时按标题层级切分 */
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown", "mkd"])
/** 纯文本格式：直接读取 */
const TEXT_EXTS = new Set(["txt", "log", "csv", "tsv", "json", "xml", "yaml", "yml", "ini", "toml", "conf", "sh", "bash", "zsh", "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "go", "rs", "java", "c", "h", "cpp", "hpp", "cc", "cs", "swift", "kt", "kts", "php", "rb", "lua", "r", "scala", "dart", "sql", "vue", "svelte", "scss", "less", "css", "srt", "vtt"])

const MIME_BY_EXT = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  xml: "text/xml",
  html: "text/html",
  htm: "text/html",
  yaml: "text/plain",
  yml: "text/plain",
}

/** 文件名清洗：只保留 basename，去掉控制字符与 Windows 非法字符 */
export function cleanFileName(name) {
  const base = path
    .basename(String(name || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_")
    .trim()
  return base.slice(0, 200) || "未命名文档"
}

/** 二进制探测：前 4KB 出现 NUL 即视为二进制 */
function looksBinary(buffer) {
  const length = Math.min(buffer.length, 4096)
  for (let i = 0; i < length; i++) if (buffer[i] === 0) return true
  return false
}

function decodeText(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer).replace(/^﻿/, "")
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    try {
      return new TextDecoder("utf-16be").decode(buffer).replace(/^﻿/, "")
    } catch {
      return new TextDecoder("utf-8").decode(buffer).replace(/^﻿/, "")
    }
  }
  return new TextDecoder("utf-8").decode(buffer).replace(/^﻿/, "")
}

function titleFromName(name) {
  return path.parse(cleanFileName(name)).name || "未命名文档"
}

/** 判断文本是否为 HTML 文档 */
function looksLikeHtml(text) {
  const head = text.trimStart().slice(0, 512).toLowerCase()
  return /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<table\b|<meta\b|<div\b)/.test(head)
}

/**
 * 文件缓冲 → 可检索文本。
 * 支持 Markdown、纯文本、HTML、Office、OpenDocument、RTF 和 PDF。
 * @returns {Promise<{ text: string, title: string, markdown: boolean, mime: string }>}
 */
export async function parseFile({ name, buffer, mime = "" } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error("文件内容为空")
  const file = cleanFileName(name)
  const ext = path.extname(file).slice(1).toLowerCase()
  const title = titleFromName(file)
  const declaredMime = String(mime || "")
    .split(";")[0]
    .trim()
    .toLowerCase()

  const type = documentMime(buffer, ext, declaredMime)
  if (type) {
    const raw = await extractDocument(buffer, type)
    const text = raw.length > MAX_DOCUMENT_CHARS ? raw.slice(0, MAX_DOCUMENT_CHARS) + "\n\n...（内容过长，已截断）" : raw
    return { text, title, markdown: true, mime: "text/markdown" }
  }

  if (ext === "html" || ext === "htm" || declaredMime === "text/html") {
    const raw = decodeText(buffer)
    const text = htmlToMarkdown(raw)
    if (!text.trim()) throw new Error("网页正文为空")
    return { text, title: extractTitle(raw) || title, markdown: true, mime: "text/markdown" }
  }

  if (!TEXT_EXTS.has(ext) && !MARKDOWN_EXTS.has(ext)) {
    if (looksBinary(buffer)) throw new Error(`不支持的文件格式: ${ext ? `.${ext}` : "未知"}`)
  }

  const text = decodeText(buffer)
  if (!text.trim()) throw new Error("文件内容为空")
  const markdown = MARKDOWN_EXTS.has(ext) || declaredMime === "text/markdown"
  // 误用 .xls 等非文本后缀的 HTML 导出按网页正文处理，Markdown 与源码保持原文
  if (!markdown && !TEXT_EXTS.has(ext) && looksLikeHtml(text)) {
    const converted = htmlToMarkdown(text)
    if (!converted.trim()) throw new Error("网页正文为空")
    return { text: converted, title: extractTitle(text) || title, markdown: true, mime: "text/markdown" }
  }
  return { text, title, markdown, mime: declaredMime && !declaredMime.includes("octet-stream") ? declaredMime : MIME_BY_EXT[ext] || "text/plain" }
}

/** 抓取网页正文；解析失败时抛出可读错误 */
export async function parseUrl(url, { signal } = {}) {
  const target = String(url || "").trim()
  if (!/^https?:\/\/[^\s]+$/i.test(target)) throw new Error("URL 必须以 http:// 或 https:// 开头")

  // 后台导入没有交互式重试机会：配置了全局代理时直接使用
  const result = await fetchHttpDocument(target, { signal, useProxy: true })
  if (/^(URL 格式无效|禁止访问内网|抓取失败|网页抓取失败|不支持的内容类型|网页没有提取到正文内容)/.test(result)) throw new Error(result)

  let title = ""
  let text = ""
  const web = /^<web_content>\r?\nTitle: ([\s\S]*?)\r?\nSource: [\s\S]*?\r?\n\r?\n([\s\S]*?)\r?\n<\/web_content>$/.exec(result)
  if (web) {
    title = web[1].trim()
    text = web[2]
  } else {
    const raw = /^<raw_content>\r?\nSource: [^\n]*\r?\nContent-Type: [^\n]*\r?\n\r?\n([\s\S]*?)\r?\n<\/raw_content>$/.exec(result)
    text = raw ? raw[1] : result
    try {
      title = new URL(target).hostname
    } catch {}
  }

  text = text.trim()
  if (!text) throw new Error("网页正文为空")
  return { text, title: title || target, markdown: true, mime: "text/markdown", source: target }
}
