import fs from "node:fs/promises"
import path from "node:path"
import { neutralizeReservedTags } from "../helpers/xml.js"
import { ownerLabel } from "../helpers/owner.js"
import { isAttachmentId } from "../media/attachment-refs.js"
import { MAX_FILE_DOWNLOAD, MEDIA_CACHE_DIR } from "../media/ingest.js"
import { documentMime, extractDocument, OFFICE_TYPES } from "../media/office.js"
import { isMaster, isUnderNonMasterDir, NON_MASTER_DIRS, resolveReadablePath, WORKSPACE_ROOT } from "./workspace.js"

/** 读取上限 */
const READ_LIMIT = 2000
const MAX_LINE_LENGTH = 2000
const MAX_BYTES = 51_200
/** media 文件正文预览上限 */
const PREVIEW_LINES = 30
const PREVIEW_CHARS = 8000

function parsePositiveInteger(value, name) {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) throw new Error(`${name} 必须是正整数`)
  return value
}

/** 校验并填充 read 参数 */
export function parseReadArgs(args) {
  if (typeof args.file_path !== "string" || args.file_path.trim().length === 0) throw new Error("file_path 必须是非空字符串")
  const offset = args.offset === undefined ? 1 : parsePositiveInteger(args.offset, "offset")
  const limit = args.limit === undefined ? READ_LIMIT : parsePositiveInteger(args.limit, "limit")
  if (limit > READ_LIMIT) throw new Error(`limit 不能超过 ${READ_LIMIT}`)
  return { filePath: args.file_path, offset, limit }
}

/** 正文解析失败，调用方仍可保留原件；授权与路径错误不使用此类。 */
export class DocumentReadError extends Error {}

export const READ_RANGE = {
  offset: { type: "integer", minimum: 1, default: 1, description: "起始行号，从 1 开始" },
  limit: { type: "integer", minimum: 1, maximum: READ_LIMIT, default: READ_LIMIT, description: "最多读取行数" },
}

/** media 工具的本地来源：master 不限制范围，普通用户沿用 NON_MASTER_DIRS 白名单 */
async function resolveMediaLocalPath(ctx, filePath) {
  const abs = path.resolve(WORKSPACE_ROOT, filePath)
  const real = await fs.realpath(abs).catch(() => null)
  if (!real) throw new Error(`无法读取 ${filePath}：文件不存在`)
  if (!isMaster(ctx) && !isUnderNonMasterDir(real)) {
    throw new Error(`当前用户权限不足：仅身份标识为 ${ownerLabel(ctx?.config)} 的账号允许使用 ${NON_MASTER_DIRS.join("、")} 下的本地路径: ${filePath}`)
  }
  return real
}

/** 附件 ID 和已登记的缓存路径遵守相同的会话与任务授权。每次翻页都要复核。 */
async function resolveFile(filePath, ctx, source) {
  const taskId = ctx.workerState?.taskId
  if (isAttachmentId(filePath)) {
    if (!ctx.attachments) throw new Error("附件服务不可用")
    const [row] = await ctx.attachments.resolve([filePath], ctx.event, taskId)
    if (row.kind !== "file") throw new Error("请选择 file_ 开头的文件附件")
    return row.path
  }
  let real
  if (source === "local") {
    real = await resolveMediaLocalPath(ctx, filePath)
  } else {
    const abs = await resolveReadablePath(ctx, filePath)
    real = await fs.realpath(abs).catch(() => null)
    if (!real) throw new Error(`无法读取 ${filePath}：文件不存在`)
  }
  const row = ctx.attachments?.checkPath(real, ctx.event, taskId)
  if (row) {
    if (row.kind !== "file") throw new Error("请选择文件附件")
    await ctx.attachments.resolve([row.id], ctx.event, taskId)
  } else if (source !== "download" && path.relative(MEDIA_CACHE_DIR, path.dirname(real)) === "" && path.basename(real).startsWith("aigc_file_")) {
    throw new Error("附件已失效，请重新提供附件")
  }
  return real
}

/** 超长文档段落按与截断一致的长度单位拆行，并避免切在代理对中间 */
function splitLongLines(text) {
  const out = []
  for (const line of text.split(/\r?\n/)) {
    if (line.length <= MAX_LINE_LENGTH) {
      out.push(line)
      continue
    }
    let start = 0
    while (start < line.length) {
      let end = Math.min(start + MAX_LINE_LENGTH, line.length)
      if (end < line.length) {
        const code = line.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) end--
      }
      out.push(line.slice(start, end))
      start = end
    }
  }
  return out.join("\n")
}

/** 读取文件头用于文档嗅探，避免超大文档整份读入内存后才被拒绝。 */
async function readHead(abs, length = 65536) {
  const handle = await fs.open(abs, "r")
  try {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** 截断超长行，避免把代理对切成两半 */
function clipLine(line) {
  if (line.length <= MAX_LINE_LENGTH) return line
  let end = MAX_LINE_LENGTH
  const code = line.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${line.slice(0, end)}... (line truncated to ${MAX_LINE_LENGTH} chars)`
}

/** 读取并解析文件正文，授权、大小与解析校验与 read 共用。 */
async function loadFileText(filePath, ctx, source) {
  const abs = await resolveFile(filePath, ctx, source)
  const stat = await fs.stat(abs)
  if (!stat.isFile()) throw new Error(`无法读取 ${filePath}：不是普通文件`)
  const ext = path.extname(abs).slice(1).toLowerCase()
  if (stat.size > MAX_FILE_DOWNLOAD) {
    if (source !== "read" || Object.hasOwn(OFFICE_TYPES, ext)) throw new DocumentReadError("文档大小超过 20 MB 限制")
    // 其他后缀的大文件只嗅探文件头，命中文档解析器时不再整份读入
    if (documentMime(await readHead(abs), ext)) throw new DocumentReadError("文档大小超过 20 MB 限制")
  }

  let text
  const cached = ctx.toolState?.document
  if (cached && cached.path === abs && cached.size === stat.size && cached.mtime === stat.mtimeMs) {
    text = cached.text
  } else {
    const buf = await fs.readFile(abs, { signal: ctx.signal })
    const mime = documentMime(buf, ext)
    if (mime) {
      if (buf.length > MAX_FILE_DOWNLOAD) throw new DocumentReadError("文档大小超过 20 MB 限制")
      let markdown
      try {
        markdown = await extractDocument(buf, mime, ctx.signal)
      } catch (err) {
        if (ctx.signal?.aborted || err?.name === "AbortError") throw err
        throw new DocumentReadError(err?.message || String(err))
      }
      text = splitLongLines(markdown)
      // 本轮保留最近一份已解析文档，续读直接分页，避免每页重复解析。
      if (ctx.toolState) ctx.toolState.document = { path: abs, size: stat.size, mtime: stat.mtimeMs, text }
    } else {
      if (buf.includes(0)) throw new DocumentReadError(`无法读取 ${filePath}：不是 UTF-8 文本文件或支持的文档`)
      text = buf.toString("utf8")
    }
  }
  ctx.signal?.throwIfAborted()
  return { abs, text }
}

/** 正文按行分页。超长的文档段落拆为多行，让后续页仍能读到段尾。 */
export async function readFilePage(args, ctx, source = "read") {
  const { filePath, offset, limit } = parseReadArgs(args)
  const { abs, text } = await loadFileText(filePath, ctx, source)
  return neutralizeReservedTags(formatPage(text, filePath, abs, offset, limit))
}

/** media 工具的文件正文预览：返回前 30 行且最多 8000 字符，其余以提示代替。 */
export async function readFilePreview(args, ctx, source = "read") {
  const { filePath } = parseReadArgs(args)
  const { text } = await loadFileText(filePath, ctx, source)
  return neutralizeReservedTags(formatPreview(text))
}

function formatPreview(text) {
  const lines = text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  let out = lines.slice(0, PREVIEW_LINES).join("\n")
  let omitted = lines.length > PREVIEW_LINES
  if (out.length > PREVIEW_CHARS) {
    let end = PREVIEW_CHARS
    const code = out.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
    out = out.slice(0, end)
    omitted = true
  }
  return omitted ? `${out}\n\n...（其余内容已省略）` : out
}

function formatPage(text, filePath, abs, offset, limit) {
  const lines = text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  const totalLines = lines.length

  if (totalLines === 0) {
    return `<path>${abs}</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>`
  }
  if (offset > totalLines) throw new Error(`offset ${offset} 超出范围：${filePath} 共 ${totalLines} 行`)

  const out = []
  let bytes = 0
  let capped = false
  for (let i = offset - 1; i < lines.length && out.length < limit; i++) {
    let line = lines[i]
    if (line.length > MAX_LINE_LENGTH) line = clipLine(line)
    const row = `${i + 1}: ${line}`
    const size = Buffer.byteLength(row, "utf8") + 1
    if (out.length > 0 && bytes + size > MAX_BYTES) {
      capped = true
      break
    }
    out.push(row)
    bytes += size
  }

  const last = offset + out.length - 1
  let footer
  if (!capped && last >= totalLines) footer = `(End of file - total ${totalLines} lines)`
  else if (capped) footer = `(Output capped. Showing lines ${offset}-${last}. Use offset=${last + 1} to continue.)`
  else footer = `(Showing lines ${offset}-${last} of ${totalLines}. Use offset=${last + 1} to continue.)`

  return `<path>${abs}</path>\n<type>file</type>\n<content>\n${out.join("\n")}\n${footer}\n</content>`
}
