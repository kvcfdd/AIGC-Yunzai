import fs from "node:fs/promises"
import path from "node:path"
import { isAttachmentId, MAX_ATTACHMENTS } from "../../media/attachment-refs.js"
import tools from "../tool-registry.js"
import { TOOL_MEDIA_FIELDS } from "../tool-result.js"
import common from "../../../common/common.js"
import { mediaToFile, sniffMediaKind, imageFileToDataUris, videoFileToDataUri, audioFileToDataUri, MAX_IMAGE_BYTES, MAX_VIDEO_DOWNLOAD, MAX_AUDIO_DOWNLOAD, MAX_FILE_DOWNLOAD } from "../../media/ingest.js"
import { getDownloadProxyDispatcher } from "../../llm/network-proxy.js"
import { isMaster, isUnderNonMasterDir, NON_MASTER_DIRS, WORKSPACE_ROOT } from "../workspace.js"
import { ownerLabel } from "../../helpers/owner.js"

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36"

// 自动识别/媒体加载时已知不支持的常见格式 → 无需下载直接拒绝
const UNSUPPORTED_EXTS = /\.(zip|rar|7z|xz|gz|bz2|tar|exe|msi|apk|dll|iso|bin|dat)$/i

// 各类型下载上限
const KIND_MAX = { image: MAX_IMAGE_BYTES, video: MAX_VIDEO_DOWNLOAD, audio: MAX_AUDIO_DOWNLOAD }

const LOAD_TYPES = new Set(["image", "video", "audio", "file"])
const SEND_TYPES = new Set(["image", "file", "audio", "video"])
const SOURCE_SCHEMA = { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_ATTACHMENTS, description: "媒体来源：附件 ID、URL、data URI 或本地路径（仅图片可多个），有 ID 时优先使用 ID" }

/** 来源统一为数组；兼容模型传单个字符串 */
function normalizeSources(raw) {
  const list = Array.isArray(raw) ? raw : raw == null ? [] : [raw]
  return list.map(value => String(value).trim()).filter(Boolean)
}

/** URL 与 data URI 不受本地路径限制 */
function isRemoteSource(source) {
  return /^(?:https?:\/\/|data:)/i.test(source)
}

/** 入口先校验本地路径，避免非管理员触发无谓的下载/复制；符号链接按真实路径复核 */
async function validateLocalSources(sources, ctx, ids) {
  const master = isMaster(ctx)
  if (master && !ctx.attachments) return null
  const denied = source => `当前用户权限不足：仅身份标识为 ${ownerLabel(ctx?.config)} 的账号允许使用 ${NON_MASTER_DIRS.join("、")} 下的本地路径: ${source}`
  for (const source of sources) {
    if (isRemoteSource(source)) continue
    const abs = path.resolve(WORKSPACE_ROOT, source)
    if (!master && !isUnderNonMasterDir(abs)) return denied(source)
    let real
    try {
      real = await fs.realpath(abs)
    } catch {
      continue
    }
    if (!master && !isUnderNonMasterDir(real)) return denied(source)
    const row = ctx.attachments?.checkPath(real, ctx.event, ctx.workerState?.taskId)
    if (row) ids.add(row.id)
  }
  return null
}

/** 两个入口共享附件解析与授权；完整校验一批来源后才允许发送。 */
async function runMedia(args, ctx, action, allowFile) {
  const sources = normalizeSources(args?.source)
  if (sources.length > MAX_ATTACHMENTS) return `媒体来源过多，当前 ${sources.length} 个，最多 ${MAX_ATTACHMENTS} 个`
  const references = sources.filter(isAttachmentId)
  const ids = new Set(references)
  if (ids.size !== references.length) throw new Error("附件 ID 重复")
  let type = String(args?.type || "").toLowerCase()
  if (ids.size) {
    if (!ctx.attachments) throw new Error("附件服务不可用")
    const rows = await ctx.attachments.resolve([...ids], ctx.event, ctx.workerState?.taskId)
    const byId = new Map(rows.map(row => [row.id, row]))
    type ||= rows[0].kind
    if (rows.some(row => row.kind !== type)) throw new Error("附件类型不匹配，请按类型分别处理")
    for (const [i, source] of sources.entries()) sources[i] = byId.get(source)?.path || source
  }
  const pathError = await validateLocalSources(sources, ctx, ids)
  if (pathError) return pathError
  ctx.signal?.throwIfAborted()
  const input = { source: sources, type }
  if (action === "load") return loadMedia(input, ctx, { allowFile })
  // 同一批工具可能并行重复发图。发送期间占位，平台拒绝后允许重试。
  const delivery = ctx.attachmentDelivery
  if (!delivery || !ids.size) return sendMedia(input, ctx)
  if ([...ids].some(id => delivery.sent.has(id) || delivery.sending.has(id))) return "该批次包含已发送或正在发送的附件，请勿重复发送。"
  for (const id of ids) delivery.sending.add(id)
  try {
    return await sendMedia(input, ctx, ids)
  } finally {
    for (const id of ids) delivery.sending.delete(id)
  }
}

/** 所有来源统一走这里：下载/解码/复制到本地缓存，返回 { file, mime }
 *  raw=true 时只拿到本地文件路径，不做格式识别/转码 */
async function materialize(source, kind, ctx, maxBytes = KIND_MAX[kind] ?? MAX_VIDEO_DOWNLOAD, raw = false) {
  const headers = {
    "User-Agent": UA,
    Accept: "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "max-age=0",
  }

  const isPixiv = (() => {
    try {
      return new URL(source).hostname === "i.pximg.net"
    } catch {
      return false
    }
  })()
  if (isPixiv) headers.Referer = "https://www.pixiv.net/"
  const dispatcher = isPixiv ? getDownloadProxyDispatcher() : undefined

  return mediaToFile(source, { kind, headers, dispatcher, maxBytes, signal: ctx?.signal, raw })
}

/** 按识别出的类型走对应编码管线 */
async function encodeByKind(kind, file, signal) {
  if (kind === "image") {
    const dataUris = await imageFileToDataUris(file, signal)
    return { images: [dataUris], image_paths: [file], text: "图片已加载" }
  }
  if (kind === "video") {
    const dataUri = await videoFileToDataUri(file, signal)
    return { videos: [dataUri], video_paths: [file], text: "视频已加载" }
  }
  if (kind === "audio") {
    const dataUri = await audioFileToDataUri(file, signal)
    return { audios: [dataUri], audio_paths: [file], text: "音频已加载" }
  }
}

/** 单个来源读入上下文 */
async function loadOne(source, kind, ctx, allowFile = true) {
  if (kind === "file") {
    if (!allowFile) return "media_load 不支持文件类型"
    const { file } = await materialize(source, kind, ctx, MAX_FILE_DOWNLOAD, true)
    return { file_paths: [file] }
  }
  // 自动识别/媒体加载: 已知不支持的常见格式无需下载直接拒绝
  if (UNSUPPORTED_EXTS.test(source)) return "不支持的格式"

  if (kind) {
    const { file } = await materialize(source, kind, ctx)
    if (!file) return "不支持的格式"
    return await encodeByKind(kind, file, ctx?.signal)
  }

  // 自动识别: 统一按 file 方式下载/定位缓存，媒体类再按魔数分流
  // 下载上限取各类型最大值(视频 80MB)，分类型上限在嗅探后校验
  const { file, mime } = await materialize(source, "file", ctx, MAX_VIDEO_DOWNLOAD)
  if (!file) return "不支持的格式"

  const buf = await fs.readFile(file)
  const detected = sniffMediaKind(buf, mime) || (mime ? "file" : null)
  if (!detected) return "不支持的格式"
  if (detected === "file") {
    if (!allowFile) return "media_load 不支持文件类型"
    if (buf.length > MAX_FILE_DOWNLOAD) return `文件过大 [${(buf.length / 1024 / 1024).toFixed(1)}MB]`
    return { file_paths: [file] }
  }
  const sizeLimit = detected === "image" ? MAX_IMAGE_BYTES : detected === "audio" ? MAX_AUDIO_DOWNLOAD : null
  if (sizeLimit && buf.length > sizeLimit) return `文件过大 [${(buf.length / 1024 / 1024).toFixed(1)}MB]`

  return await encodeByKind(detected, file, ctx?.signal)
}

/** action=load：把来源读入上下文，返回给模型 */
async function loadMedia(args, ctx, { allowFile = true } = {}) {
  const sources = normalizeSources(args?.source)
  const rawType = String(args?.type || "").toLowerCase()
  // 多来源只支持图片；多来源未指定类型时按图片处理，单来源自动识别
  const kind = rawType || (sources.length > 1 ? "image" : "")
  if (!sources.length) return "未提供媒体来源"
  if (kind && !LOAD_TYPES.has(kind)) return `未知的媒体类型: ${rawType}`
  if (!allowFile && kind === "file") return "media_load 不支持文件类型"
  if (sources.length > 1 && kind !== "image") return "多个来源仅支持图片"

  try {
    const media = Object.fromEntries(TOOL_MEDIA_FIELDS.map(key => [key, []]))
    for (const source of sources) {
      const one = await loadOne(source, kind, ctx, allowFile)
      if (typeof one === "string") return one
      for (const key of TOOL_MEDIA_FIELDS) if (one[key]?.length) media[key].push(...one[key])
      if (one.text) media.text = one.text
    }
    return media
  } catch (err) {
    logger.debug(`媒体加载失败: ${err.message}`)
    return `加载媒体失败: ${err.message}`
  }
}

/** 发送时保留来源文件名；URL 取路径末段，data URI 用缓存名 */
function sourceName(source, local) {
  try {
    if (/^data:/i.test(source)) return path.basename(local)
    if (/^https?:\/\//i.test(source)) return decodeURIComponent(new URL(source).pathname.split("/").pop() || "") || path.basename(local)
    return String(source).split(/[\\/]/).pop() || path.basename(local)
  } catch {
    return path.basename(local)
  }
}

/** action=send：来源只解析成本地文件路径，不识别、不转码 */
async function sendMedia(args, ctx, ids = []) {
  const e = ctx?.event
  const sources = normalizeSources(args?.source)
  const kind = String(args?.type || "").toLowerCase()
  if (!e?.reply) return "无法发送: 缺少会话上下文。"
  if (!kind) return "缺少媒体类型 type。"
  if (!SEND_TYPES.has(kind)) return `未知的媒体类型: ${kind}`
  if (!sources.length) return "未提供媒体来源"
  if (sources.length > 1 && kind !== "image") return "多个来源仅支持图片"

  const send = async payload => {
    ctx.signal?.throwIfAborted()
    const result = typeof ctx?.enqueueSend === "function" ? await ctx.enqueueSend(() => e.reply(payload)) : await e.reply(payload)
    if (result === false || result?.error) throw new Error("平台拒绝发送媒体")
    for (const id of ids) ctx.attachmentDelivery.sent.add(id)
  }
  try {
    const files = []
    for (const source of sources) {
      const { file } = await materialize(source, kind, ctx, kind === "file" ? MAX_FILE_DOWNLOAD : undefined, true)
      files.push(file)
    }

    if (kind === "image") {
      if (files.length === 1) await send(segment.image(files[0]))
      else
        await send(
          await common.makeForwardMsg(
            e,
            files.map(file => segment.image(file)),
          ),
        )
      return `已发送 ${files.length} 张图片。`
    }

    const local = files[0]
    if (kind === "file") {
      const filename = sourceName(sources[0], local)
      await send(segment.file(local, filename))
      const size = ((await fs.stat(local)).size / 1024).toFixed(1)
      return `已发送文件 "${filename}" (${size}KB)`
    }
    if (kind === "audio") {
      await send(segment.record(local))
      return "语音已发送。"
    }
    if (kind === "video") {
      await send({ type: "video", data: { file: local } })
      return "视频已发送。"
    }
  } catch (err) {
    return `发送媒体失败: ${err.message}`
  }

  return `未知的媒体类型: ${kind}`
}

tools.register({
  name: "media",
  description: "用途：把图片、视频、音频或文件加载到当前对话供你理解，或发送到当前聊天。使用时机：需要理解媒体内容，或需要把媒体发给用户时；已有附件 ID 时优先直接传入 ID。",
  requiresSession: true,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["load", "send"], description: "load=加载给模型，send=发送到当前聊天" },
      source: SOURCE_SCHEMA,
      type: { type: "string", enum: ["image", "video", "audio", "file"], description: "媒体类型；附件 ID 可自动识别，其他来源 send 必填" },
    },
    required: ["action", "source"],
  },
  execute: async (args, ctx) => {
    const action = String(args?.action || "").toLowerCase()
    if (action !== "load" && action !== "send") return `未知的 action: ${args?.action || "(缺失)"}，请使用 "load" 或 "send"。`
    const result = await runMedia(args, ctx, action, true)
    if (ctx?.workerState && action === "load" && typeof result === "string") throw new Error(result)
    return result
  },
})

tools.register({
  name: "media_load",
  description: "用途：把图片、视频或音频加载到当前对话上下文，不发送到聊天。使用时机：需要理解媒体内容时；后台任务读取媒体，或生成本地图片、视频、音频后获取附件 ID 时使用这个工具。",
  parameters: {
    type: "object",
    properties: {
      source: SOURCE_SCHEMA,
      type: { type: "string", enum: ["image", "video", "audio"], description: "媒体类型；省略时自动识别" },
    },
    required: ["source"],
  },
  execute: async (args, ctx) => {
    const result = await runMedia(args, ctx, "load", false)
    if (ctx?.workerState && typeof result === "string") throw new Error(result)
    return result
  },
})
