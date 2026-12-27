import { exec, execFile, spawn } from "node:child_process"
import { mkdir, readFile, readdir, rm, writeFile, unlink, stat } from "node:fs/promises"
import path from "node:path"
import sharp from "sharp"
import { isHostnameSafe } from "../helpers/ssrf.js"
import { markAnimatedFrames } from "./animated.js"
import { OFFICE_MIMES } from "./office.js"

const MAX_IMAGE_PX = 1536
const GIF_MAX_FRAMES = 10 // 动画 GIF 均匀抽取的帧数上限
const IMAGE_FAST_THRESHOLD = 1.5 * 1024 * 1024 // 低于此值压缩无意义, 100 质量统一格式
const IMAGE_SLICE_TRIGGER_H = MAX_IMAGE_PX * 1.5 // 超过此高度才切
const IMAGE_SLICE_OVERLAP = 20 // 相邻段重叠像素，避免拦腰截断文字行
const MAX_IMAGE_SLICES = 20 // 单图段数上限
const SLICE_BUDGET_H = MAX_IMAGE_SLICES * MAX_IMAGE_PX - IMAGE_SLICE_OVERLAP * (MAX_IMAGE_SLICES - 1) // 可切的最大高度: MAX_IMAGE_SLICES 段 x 段高上限, 减去相邻段的重叠部分
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024 // 压缩前下载上限 20MB/张
const MAX_VIDEO_BYTES = 20 * 1024 * 1024 // 压缩后输出上限 20MB
export const MAX_VIDEO_DOWNLOAD = 80 * 1024 * 1024 // 下载上限 80MB
export const MAX_AUDIO_DOWNLOAD = 25 * 1024 * 1024 // 下载上限 25MB/条（QQ 语音 ≤60s 的 silk 通常 <1MB）
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024 // FLAC 输出上限 20MB
export const MAX_FILE_DOWNLOAD = 20 * 1024 * 1024 // 文件落盘/发送上限 20MB/个
const SILK_SAMPLE_RATE = 24000 // QQ 语音 silk 采样率

// 文档类文件: 扩展名 → MIME
const EXT_MIME = {
  pdf: "application/pdf",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  csv: "text/csv",
  json: "application/json",
  xml: "text/xml",
  rtf: "text/rtf",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  jsx: "text/javascript",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  py: "text/x-python",
  yaml: "text/plain",
  yml: "text/plain",
  scss: "text/plain",
  less: "text/plain",
  vue: "text/plain",
  svelte: "text/plain",
  go: "text/plain",
  rs: "text/plain",
  java: "text/plain",
  c: "text/plain",
  h: "text/plain",
  cpp: "text/plain",
  hpp: "text/plain",
  cc: "text/plain",
  cs: "text/plain",
  swift: "text/plain",
  kt: "text/plain",
  kts: "text/plain",
  php: "text/plain",
  rb: "text/plain",
  lua: "text/plain",
  r: "text/plain",
  scala: "text/plain",
  dart: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  sql: "text/plain",
  ini: "text/plain",
  toml: "text/plain",
  conf: "text/plain",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
// 识别出但不在列内的格式: 可读文本降级为 text/plain，二进制视为无法识别
const DOCUMENT_MIMES = new Set(["application/pdf", "text/plain", "text/markdown", "text/html", "text/css", "text/javascript", "text/x-typescript", "text/x-python", "text/xml", "text/csv", "text/rtf", "application/json"])

// MIME → 扩展名反查
const MIME_EXT = {}
for (const [ext, mime] of Object.entries(EXT_MIME)) {
  if (!(mime in MIME_EXT)) MIME_EXT[mime] = ext
}
const mimeToExt = mime => MIME_EXT[mime] || ""

// 媒体缓存目录: 下载的图片/视频/语音/文件原文件落盘于此，长久保存供历史引用
export const MEDIA_CACHE_DIR = path.resolve("data/aigc/chat")

const KIND_LABEL = { image: "图片", video: "视频", audio: "音频", file: "文件" }

// 文件名后缀 → 媒体类别
const FILE_IMG_EXT = /\.(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|svg|ico)$/i
const FILE_VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|flv|wmv|m4v|3gp|ts|mpeg|mpg)$/i
const FILE_AUDIO_EXT = /\.(mp3|wav|flac|m4a|ogg|aac|opus|amr|silk|wma)$/i

/** 按文件名后缀识别媒体类别: image/video/audio，识别不出返回 null */
function classifyFileExt(name) {
  if (FILE_IMG_EXT.test(name || "")) return "image"
  if (FILE_VIDEO_EXT.test(name || "")) return "video"
  if (FILE_AUDIO_EXT.test(name || "")) return "audio"
  return null
}
const oversize = (kind, size) => new Error(`${KIND_LABEL[kind]}过大 [${(size / 1024 / 1024).toFixed(1)}MB]`)

/** 统一路径分隔符为 "/"，便于 LLM 在文本中引用本地路径 */
function normPath(p) {
  return p.replace(/\\/g, "/")
}

/** 判断路径是否已在媒体缓存目录内 */
function isUnderCache(absPath) {
  const a = normPath(absPath)
  const root = normPath(MEDIA_CACHE_DIR)
  return a === root || a.startsWith(root + "/")
}

/** 腾讯 silk v3 头判断 */
function isSilk(buf) {
  return (buf.length >= 10 && buf[0] === 0x02 && buf.subarray(1, 10).toString("latin1") === "#!SILK_V3") || (buf.length >= 9 && buf.subarray(0, 9).toString("latin1") === "#!SILK_V3")
}

/** 根据魔数嗅探缓存文件扩展名 */
function sniffExt(buf, kind) {
  if (kind === "image") {
    if (buf[0] === 0xff && buf[1] === 0xd8) return "jpg"
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png"
    if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp"
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "gif"
    return "img"
  }
  if (kind === "video") return "mp4"
  if (kind === "audio") return isSilk(buf) ? "silk" : "audio"
  return kind
}

/** 写入媒体缓存目录，返回标准化绝对路径；name 可选，拼入文件名 */
async function saveToCache(buf, kind, ext, name) {
  await mkdir(MEDIA_CACHE_DIR, { recursive: true })
  const label = name ? `_${name}` : ""
  const file = path.join(MEDIA_CACHE_DIR, `aigc_${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${label}.${ext}`)
  await writeFile(file, buf)
  return normPath(file)
}

/** 已通过媒体工具权限校验的普通文件也需要留一份快照，防止临时输出被改写或删除。 */
export async function cacheAttachmentFile(file, kind, name = file) {
  const buf = await readFile(file)
  const ext = path.extname(name).slice(1).toLowerCase()
  return saveToCache(buf, kind, /^[a-z0-9]{1,12}$/.test(ext) ? ext : "bin", safeFileBase(name))
}

/** 文件落盘的名称部分: 去扩展名、去路径分隔符/非法字符、截断。
 *  括号也在剔除之列: 缓存路径会被写进 [图片](路径) 形式的文本标记，
 *  而标记以 ) 收尾 —— 路径里带括号就会把解析截断 */
function safeFileBase(name) {
  const n = (name || "").replace(/\\/g, "/")
  const base = path.basename(n, path.extname(n))
  return base
    .replace(/[\\/:*?"<>()|\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64)
}

const MAX_MEDIA_REDIRECTS = 5

/** 远程媒体下载：逐跳校验目标地址，阻止内网访问与重定向绕过 */
async function fetchRemoteMedia(source, { headers, dispatcher, signal }) {
  let current = new URL(source)
  for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
    if (!(await isHostnameSafe(current.hostname))) throw new Error(`拒绝访问内网地址: ${current.hostname}`)
    const res = await fetch(current, {
      headers,
      ...(dispatcher ? { dispatcher } : {}),
      ...(signal ? { signal } : {}),
      redirect: "manual",
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")
      if (!location) throw new Error(`下载失败 [${res.status}]`)
      if (hop === MAX_MEDIA_REDIRECTS) throw new Error("下载重定向次数过多")
      current = new URL(location, current)
      continue
    }
    return res
  }
  throw new Error("下载重定向次数过多")
}

/** 解析媒体来源 → 缓存本地文件。
 *  http(s) URL 下载后落盘缓存不删除；本地路径复制入缓存。
 *  已在缓存目录内的路径直接复用，不重复复制。
 *  raw=true 供发送/转发使用：本地路径原样返回，远程/内联内容原样落盘
 *  @param {string} source - http(s) URL / data 之外的文件路径
 *  @param {{ kind: "image"|"video"|"audio"|"file", headers?, dispatcher?, maxBytes, signal?, name?, raw? }} [opts]
 *  @returns {Promise<{ file: string, mime?: string }>} */
async function mediaToFile(source, { kind = "image", headers = {}, dispatcher, maxBytes, signal, name, raw = false } = {}) {
  const isFile = kind === "file"
  // data URI 解码 → 大小校验 → 落盘缓存
  if (typeof source === "string" && source.startsWith("data:")) {
    const semi = source.indexOf(";")
    if (semi < 0 || source.indexOf(",") < 0) throw new Error("data URI 格式错误")
    const mime = source.slice(5, semi)
    const buf = Buffer.from(source.slice(source.indexOf(",") + 1), "base64")
    if (buf.length > maxBytes) throw oversize(kind, buf.length)
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (raw) return { file: await saveToCache(buf, kind, rawExt(buf, mime, name), safeFileBase(name)) }
    if (!isFile) return { file: await saveToCache(buf, kind, sniffExt(buf, kind)) }
    const docMime = DOCUMENT_MIMES.has(mime) || OFFICE_MIMES.has(mime) ? mime : looksLikeText(buf) ? "text/plain" : null
    const mediaKind = docMime ? null : sniffMediaKind(buf, null)
    if (!docMime && !mediaKind) {
      logger.debug(`文件格式无法识别，不缓存: ${name || "(data URI)"}`)
      return { file: null, mime: null }
    }
    const saveExt = mediaKind ? sniffExt(buf, mediaKind) : fileSaveExt(mimeToExt(mime), docMime)
    return { file: await saveToCache(buf, kind, saveExt, safeFileBase(name)), mime: docMime }
  }
  if (/^https?:\/\//i.test(source)) {
    const res = await fetchRemoteMedia(source, { headers, dispatcher, signal })
    if (!res.ok) throw new Error(`下载失败 [${res.status}]`)
    const cl = res.headers.get("content-length")
    if (cl) {
      const size = parseInt(cl, 10)
      if (size > maxBytes) throw oversize(kind, size)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw oversize(kind, buf.length)
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")

    if (!isFile && !raw) return { file: await saveToCache(buf, kind, sniffExt(buf, kind)) }

    // 后缀: 文件名优先，其次调用方传入的 name 与 Content-Disposition
    let ext = ""
    try {
      ext = path.extname(new URL(source).pathname).slice(1).toLowerCase()
    } catch {}
    if (!ext)
      ext = path
        .extname(name || "")
        .slice(1)
        .toLowerCase()
    if (!ext) {
      // Content-Disposition: filename* (RFC 5987) 优先，其次 filename（带引号/裸名）
      const cd = res.headers.get("content-disposition") || ""
      const m = cd.match(/filename\*\s*=\s*utf-8''([^;]+)/i) || cd.match(/filename\s*=\s*"([^"]+)"/i) || cd.match(/filename\s*=\s*([^;]+)/i)
      if (m) {
        try {
          ext = path.extname(decodeURIComponent(m[1].trim())).slice(1).toLowerCase()
        } catch {
          /* 畸形百分号编码 → 放弃该来源的扩展名 */
        }
      }
    }
    // 发送/转发: 后缀尽力而为（Content-Type → 魔数 → bin），不识别、不拦截
    if (raw) {
      const ct = (res.headers.get("content-type") || "").split(";")[0].trim()
      let rawName = ""
      try {
        const p = new URL(source).pathname
        if (p) rawName = decodeURIComponent(p.split("/").pop() || "")
      } catch {}
      return { file: await saveToCache(buf, kind, ext || rawExt(buf, ct, ""), safeFileBase(rawName || name)) }
    }

    const mime = resolveDocMime(buf, ext)
    const mediaKind = mime ? null : sniffMediaKind(buf, null)
    // 无法识别且非媒体 → 不落盘，避免无用的二进制垃圾永久占用缓存
    if (!mime && !mediaKind) {
      logger.debug(`文件格式无法识别，不缓存: ${name || source}`)
      return { file: null, mime: null }
    }
    // 名称: 优先 URL 路径末段，其次调用方传入的 name
    let rawName = ""
    try {
      const p = new URL(source).pathname
      if (p) rawName = decodeURIComponent(p.split("/").pop() || "")
    } catch {}
    const saveExt = mediaKind ? sniffExt(buf, mediaKind) : fileSaveExt(ext, mime)
    return { file: await saveToCache(buf, kind, saveExt, safeFileBase(rawName || name)), mime }
  }

  // 本地路径: 绝对路径或基于项目目录的相对路径
  const abs = normPath(path.isAbsolute(normPath(source)) ? source : path.resolve(source))
  // 发送/转发: 本地文件直接原样返回，不复制、不识别
  if (raw) {
    const st = await stat(abs).catch(() => null)
    if (!st?.isFile()) throw new Error(`文件不存在: ${source}`)
    return { file: abs }
  }
  if (isUnderCache(abs)) {
    if (!isFile) return { file: abs }
    // 缓存命中: 读内容自行判断，与首次下载同一解析逻辑
    const buf = await readFile(abs)
    const ext = path.extname(abs).slice(1).toLowerCase() || (name ? path.extname(name).slice(1).toLowerCase() : "")
    return { file: abs, mime: resolveDocMime(buf, ext) }
  }
  const buf = await readFile(abs)
  if (buf.length > maxBytes) throw oversize(kind, buf.length)
  if (!isFile) return { file: await saveToCache(buf, kind, sniffExt(buf, kind)) }

  let ext = path.extname(abs).slice(1).toLowerCase()
  if (!ext)
    ext = path
      .extname(name || "")
      .slice(1)
      .toLowerCase()
  const mime = resolveDocMime(buf, ext)
  const mediaKind = mime ? null : sniffMediaKind(buf, null)
  // 无法识别且非媒体 → 不落盘，避免无用的二进制垃圾永久占用缓存
  if (!mime && !mediaKind) {
    logger.debug(`文件格式无法识别，不缓存: ${name || abs}`)
    return { file: null, mime: null }
  }
  const saveExt = mediaKind ? sniffExt(buf, mediaKind) : fileSaveExt(ext, mime)
  return { file: await saveToCache(buf, kind, saveExt, safeFileBase(name || path.basename(abs))), mime }
}

/** 缓存图片文件或 Buffer → sharp 压缩 → data URI
 *  @param {string|Buffer} file - 文件路径或图片 Buffer */
async function imageFileToDataUri(file) {
  const encode = (fmt, buf) => `data:image/${fmt};base64,${buf.toString("base64")}`
  const inputSize = typeof file === "string" ? (await stat(file)).size : file.length
  const quality = inputSize < IMAGE_FAST_THRESHOLD ? 100 : 90

  const compress = async fmt => {
    const image = sharp(file).resize({ width: MAX_IMAGE_PX, withoutEnlargement: true })
    if (fmt === "webp") return image.webp({ quality }).toBuffer()
    if (fmt === "jpeg") return image.jpeg({ quality }).toBuffer()
  }

  try {
    return encode("webp", await compress("webp"))
  } catch (err) {
    logger.debug(`WebP 压缩失败，尝试 JPEG: ${err.message}`)
  }

  try {
    return encode("jpeg", await compress("jpeg"))
  } catch (err) {
    logger.debug(`JPEG 压缩失败: ${err.message}`)
  }

  throw new Error("图片格式无法解码")
}

/** 纵向切段方案: 段高均匀, 故先按「含重叠可覆盖全高」求最少段数, 再均分
 *  @param {number} h 图高
 *  @returns {Array<{ top: number, height: number }>|null} null 表示段数超上限, 调用方应降级 */
function planImageSlices(h) {
  const slices = Math.ceil((h - IMAGE_SLICE_OVERLAP) / (MAX_IMAGE_PX - IMAGE_SLICE_OVERLAP))
  if (slices <= 1 || slices > MAX_IMAGE_SLICES) return null

  const segH = Math.ceil((h + (slices - 1) * IMAGE_SLICE_OVERLAP) / slices)
  const step = segH - IMAGE_SLICE_OVERLAP
  const plan = []
  for (let k = 0; k < slices; k++) {
    const top = k * step
    plan.push({ top, height: Math.min(segH, h - top) })
  }
  return plan
}

/** 缓存图片文件 → data URI 数组；超长图切为若干等高段，其余情况返回单元素
 *  动画 GIF 均匀抽帧。所有送模型的图片都应经此函数 —— 直接调
 *  imageFileToDataUri 会把长图整张编码，模型侧缩放后容易丢失细节
 *  @returns {Promise<string[]>} */
async function imageFileToDataUris(file, signal) {
  // 动画 GIF 均匀抽帧，作为“同一张动图的连续帧”交给模型
  if (typeof file === "string" && file.toLowerCase().endsWith(".gif")) {
    const frameCount = await probeGifFrameCount(file)
    if (frameCount > 1) {
      try {
        return markAnimatedFrames(await animatedGifToFrameDataUris(file, frameCount, signal))
      } catch (err) {
        if (err?.name === "AbortError") throw err
        logger.warn(`GIF 抽帧失败，退回首帧: ${err.message}`)
      }
      return markAnimatedFrames([await imageFileToDataUri(file)])
    }
  }

  let meta
  try {
    meta = await sharp(file).metadata()
  } catch (err) {
    logger.debug(`图片元数据读取失败，按单张处理: ${err.message}`)
    return [await imageFileToDataUri(file)]
  }
  if (!meta.width || !meta.height) return [await imageFileToDataUri(file)]

  // 先按宽度封顶，否则超宽图切完每段依然过宽
  let source = file
  let width = meta.width
  let height = meta.height
  if (width > MAX_IMAGE_PX) {
    source = await sharp(file).resize(MAX_IMAGE_PX, null, { withoutEnlargement: true }).toBuffer()
    const scaled = await sharp(source).metadata()
    width = scaled.width
    height = scaled.height
  }

  if (height <= IMAGE_SLICE_TRIGGER_H) return [await imageFileToDataUri(file)]

  // 超出可切上限时先等比压低到预算内，再按同一规则切 —— 此处不能退回 fit-inside 单张，
  // 那会把 1500x30000 这类图压成几十像素宽的糊线，等于静默丢内容
  if (height > SLICE_BUDGET_H) {
    source = await sharp(source).resize(MAX_IMAGE_PX, SLICE_BUDGET_H, { fit: "inside", withoutEnlargement: true }).toBuffer()
    const shrunk = await sharp(source).metadata()
    width = shrunk.width
    height = shrunk.height
    logger.debug(`长图高 ${meta.height} 超可切上限 ${SLICE_BUDGET_H}，已等比压低至 ${width}x${height}`)
  }

  const plan = planImageSlices(height)
  if (!plan) return [await imageFileToDataUri(file)]

  const inputSize = typeof file === "string" ? (await stat(file)).size : file.length
  const quality = inputSize < IMAGE_FAST_THRESHOLD ? 100 : 90
  const slice = (top, segH, fmt) => {
    const image = sharp(source).extract({ left: 0, top, width, height: segH })
    return fmt === "webp" ? image.webp({ quality }).toBuffer() : image.jpeg({ quality }).toBuffer()
  }

  try {
    const parts = []
    for (const { top, height: segH } of plan) {
      // 单段 extract 可能耗时数百毫秒，段间需重新检查中断
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      try {
        parts.push(`data:image/webp;base64,${(await slice(top, segH, "webp")).toString("base64")}`)
      } catch (err) {
        logger.debug(`WebP 切段失败，尝试 JPEG: ${err.message}`)
        parts.push(`data:image/jpeg;base64,${(await slice(top, segH, "jpeg")).toString("base64")}`)
      }
    }
    logger.debug(`长图 ${meta.width}x${meta.height} 切为 ${parts.length} 段 (段高 ${plan[0].height})`)
    return parts
  } catch (err) {
    if (err?.name === "AbortError") throw err
    logger.warn(`长图切分失败，退回单张压缩: ${err.message}`)
    return [await imageFileToDataUri(file)]
  }
}

/** ffprobe 读取 GIF 总帧数；失败返回 null
 *  @returns {Promise<number|null>} */
async function probeGifFrameCount(file) {
  try {
    const out = await new Promise((resolve, reject) => {
      const p = execFile("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames,nb_frames", "-of", "csv=p=0", file], { timeout: 10000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())))
      p.stderr?.on("data", () => {})
    })
    const [read, total] = out.split(",").map(x => Number(x))
    const frames = Number.isFinite(read) && read > 0 ? read : Number.isFinite(total) && total > 0 ? total : 0
    return frames > 0 ? frames : null
  } catch {
    return null
  }
}

/** 从总帧数中均匀挑出最多 max 帧 */
function pickGifFrameIndices(total, max) {
  if (total <= max) return Array.from({ length: total }, (_, i) => i)
  return Array.from({ length: max }, (_, i) => Math.round((i * (total - 1)) / (max - 1)))
}

/** 动画 GIF → 均匀抽取的帧 data URI 数组；失败时抛错由调用方兜底 */
async function animatedGifToFrameDataUris(file, frameCount, signal) {
  const indices = pickGifFrameIndices(frameCount, GIF_MAX_FRAMES)
  const jobDir = path.join(path.resolve("data/aigc/tmp"), `aigc_gif_${Date.now()}_${Math.random().toString(36).slice(2)}`)
  await mkdir(jobDir, { recursive: true })
  const outPattern = path.join(jobDir, "frame_%03d.png")
  const select = indices.map(n => `eq(n\\,${n})`).join("+")

  let onAbort
  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    await new Promise((resolve, reject) => {
      const ff = execFile("ffmpeg", ["-v", "error", "-i", file, "-vf", `select=${select}`, "-vsync", "0", "-y", outPattern], { timeout: 30000 }, err => (err ? reject(err) : resolve()))
      ff.stderr?.on("data", () => {})
      if (signal) {
        onAbort = () => {
          ff.kill()
          reject(new DOMException("Aborted", "AbortError"))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    })

    const names = (await readdir(jobDir)).filter(name => name.endsWith(".png")).sort()
    if (!names.length) throw new Error("未抽取出任何帧")

    const frames = []
    for (const name of names) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      try {
        frames.push(await imageFileToDataUri(await readFile(path.join(jobDir, name))))
      } catch (err) {
        logger.debug(`GIF 帧编码失败: ${err.message}`)
      }
    }
    if (!frames.length) throw new Error("GIF 帧编码全部失败")

    logger.debug(`动图抽帧: ${frameCount} 帧 → ${frames.length} 帧 (${indices.join(",")})`)
    return frames
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
  }
}

const VIDEO_FRAME_LIMIT = 10 // 不开启原生视频时，抽帧交给原生图像模型的最大帧数
const VIDEO_SUBTITLE_MAX_CHARS = 8000 // 内嵌字幕转写文本上限，避免撑大上下文
// 可转换为 SRT 的文本字幕编码；位图字幕无法转写，forced 轨通常只覆盖画面文字
const TEXT_SUBTITLE_CODECS = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "microdvd", "mpl2", "pjs", "realtext", "stl", "subviewer", "subviewer1", "vplayer", "jacosub", "sami"])

/** 执行外部命令并返回 stdout 文本；signal 中断时抛出 AbortError */
function execText(command, args, { signal, timeout = 30000, maxBuffer = 10 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, signal, encoding: "utf8", maxBuffer, windowsHide: true }, (err, stdout) => {
      if (err) return reject(err)
      resolve(String(stdout || ""))
    })
  })
}

/** SRT 文本 → 纯字幕正文：去掉序号、时间轴、样式标签，合并连续重复行 */
function cleanSubtitleText(text) {
  const rawLines = String(text || "").split(/\r?\n/)
  const lines = []
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
      .replace(/<[^>]+>/g, "")
      .replace(/\{\\[^}]*\}/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .trim()
    if (!line || line.includes("-->")) continue
    // 只丢弃紧邻时间轴的 SRT 序号，数字对白需要保留
    if (/^\d+$/.test(line) && /-->/.test(rawLines[i + 1] || "")) continue
    if (lines.at(-1) === line) continue
    lines.push(line)
  }
  const out = lines.join("\n")
  if (out.length <= VIDEO_SUBTITLE_MAX_CHARS) return out
  return `${out.slice(0, VIDEO_SUBTITLE_MAX_CHARS)}\n…(字幕过长已截断)`
}

/** 读取内嵌字幕流转写为纯文本；无可用字幕流或无法转写返回空串
 *  只选非 forced 的文本字幕流：位图字幕无法转写，forced 轨不足以覆盖对白 */
async function extractSubtitleText(file, signal) {
  const streams = await execText("ffprobe", ["-v", "error", "-select_streams", "s", "-show_entries", "stream=index,codec_name:stream_disposition=forced", "-of", "csv=p=0", file], { signal, timeout: 10000 })
  let index = null
  for (const line of streams.trim().split(/\r?\n/)) {
    const [streamIndex, codec, forced] = line.split(",")
    if (!TEXT_SUBTITLE_CODECS.has(codec) || forced === "1") continue
    index = streamIndex
    break
  }
  if (index === null) return ""
  const srt = await execText("ffmpeg", ["-v", "error", "-i", file, "-map", `0:${index}`, "-f", "srt", "pipe:1"], { signal, timeout: 30000 })
  return cleanSubtitleText(srt)
}

/** 探视频时长；容器缺失时退回视频流时长，仍未知返回 0 */
async function probeVideoDuration(file, signal) {
  for (const args of [
    ["-show_entries", "format=duration"],
    ["-select_streams", "v:0", "-show_entries", "stream=duration"],
  ]) {
    try {
      const out = await execText("ffprobe", ["-v", "error", ...args, "-of", "csv=p=0", file], { signal, timeout: 10000 })
      const duration = parseFloat(out.trim())
      if (Number.isFinite(duration) && duration > 0) return duration
    } catch (err) {
      if (err?.name === "AbortError") throw err
    }
  }
  return 0
}

/** 按视频时长均匀抽帧 → 压缩后的 data URI 数组
 *  按时点逐个定位，避免 fps 过滤器从头解码整段视频；部分帧失败时保留已抽出的帧 */
async function extractVideoFrames(file, signal) {
  const duration = await probeVideoDuration(file, signal)
  const count = duration > 0 ? Math.min(VIDEO_FRAME_LIMIT, Math.max(1, Math.ceil(duration))) : VIDEO_FRAME_LIMIT
  const jobDir = path.join(path.resolve("data/aigc/tmp"), `aigc_video_frames_${Date.now()}_${Math.random().toString(36).slice(2)}`)
  await mkdir(jobDir, { recursive: true })

  const frames = []
  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (duration > 0) {
      const deadline = Date.now() + 60000
      for (let i = 0; i < count; i++) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const outFile = path.join(jobDir, `frame_${String(i).padStart(3, "0")}.jpg`)
        const seconds = ((duration * i) / count).toFixed(3)
        try {
          await execText("ffmpeg", ["-v", "error", "-ss", seconds, "-i", file, "-frames:v", "1", "-vf", "scale='min(1536,iw)':-2", "-y", outFile], { signal, timeout: Math.min(15000, remaining) })
        } catch (err) {
          if (err?.name === "AbortError") throw err
          logger.debug(`视频第 ${i + 1} 帧抽取失败: ${err.message}`)
          continue
        }
        try {
          frames.push(await imageFileToDataUri(outFile))
        } catch (err) {
          logger.debug(`视频帧编码失败: ${err.message}`)
        }
      }
    } else {
      const outPattern = path.join(jobDir, "frame_%03d.jpg")
      await execText("ffmpeg", ["-v", "error", "-i", file, "-vf", "fps=1,scale='min(1536,iw)':-2", "-frames:v", String(count), "-y", outPattern], { signal, timeout: 60000 })
      const names = (await readdir(jobDir)).filter(name => name.endsWith(".jpg")).sort()
      for (const name of names) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
        try {
          frames.push(await imageFileToDataUri(path.join(jobDir, name)))
        } catch (err) {
          logger.debug(`视频帧编码失败: ${err.message}`)
        }
      }
    }
    if (!frames.length) throw new Error("未抽取出任何帧")
    logger.debug(`视频抽帧: ${duration ? `${duration.toFixed(1)}s` : "未知时长"} → ${frames.length} 帧`)
    return frames
  } finally {
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 缓存视频文件 → 内嵌字幕纯文本；提取失败返回空串，不阻塞后续抽帧 */
async function videoFileToSubtitles(file, signal) {
  try {
    return await extractSubtitleText(file, signal)
  } catch (err) {
    if (err?.name === "AbortError") throw err
    logger.debug(`视频字幕提取失败: ${err.message}`)
    return ""
  }
}

/** 缓存视频文件 → 均匀抽帧 data URI；提取失败返回空数组，保留字幕结果 */
async function videoFileToFrames(file, signal) {
  try {
    return await extractVideoFrames(file, signal)
  } catch (err) {
    if (err?.name === "AbortError") throw err
    logger.debug(`视频抽帧失败: ${err.message}`)
    return []
  }
}

/** 缓存视频文件 → ffprobe/ffmpeg 压缩 → data URI
 *  @param {AbortSignal} [signal] - 中断信号 */
async function videoFileToDataUri(file, signal) {
  const tmpDir = path.resolve("data/aigc/tmp")
  await mkdir(tmpDir, { recursive: true })

  const outFile = path.join(tmpDir, `aigc_video_out_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`)

  let finalBuf
  let onAbort
  try {
    const inSize = (await stat(file)).size
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")

    // ffprobe 探时长
    const probeFps = 1 // 1 秒 1 帧
    try {
      const dur = await new Promise((resolve, reject) => {
        const p = exec(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${file}"`, { timeout: 10000 }, (err, stdout) => {
          if (err) return reject(err)
          resolve(parseFloat(stdout.toString().trim()) || 0)
        })
        p.stderr?.on("data", () => {})
      })
      if (dur > 0) logger.debug(`视频时长 ${dur.toFixed(1)}s → ${probeFps}fps（约 ${Math.ceil(dur)} 帧）`)
    } catch {
      // ffprobe 不可用
    }

    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")

    const vf = `fps=${probeFps},scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease,scale='trunc(iw/2)*2':'trunc(ih/2)*2'`

    // 抽帧 + 压缩
    await new Promise((resolve, reject) => {
      const ff = exec(`ffmpeg -i "${file}" -vf "${vf}" -c:v libx264 -crf 18 -preset medium -pix_fmt yuv420p -r ${probeFps} -movflags +faststart -y "${outFile}"`, { timeout: 30000 }, err => (err ? reject(err) : resolve()))
      ff.stderr?.on("data", () => {})
      if (signal) {
        onAbort = () => {
          ff.kill()
          reject(new DOMException("Aborted", "AbortError"))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) {
          ff.kill()
          reject(new DOMException("Aborted", "AbortError"))
        }
      }
    })
    const compressed = await readFile(outFile)
    if (compressed.length > MAX_VIDEO_BYTES || compressed.length <= 0) {
      throw new Error(`压缩后仍超 ${MAX_VIDEO_BYTES / 1024 / 1024}MB [${(compressed.length / 1024 / 1024).toFixed(1)}MB]`)
    }
    finalBuf = compressed
    logger.debug(`视频处理: ${(inSize / 1024 / 1024).toFixed(1)}MB → ${(compressed.length / 1024 / 1024).toFixed(1)}MB`)
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    await unlink(outFile).catch(() => {})
  }

  return `data:video/mp4;base64,${finalBuf.toString("base64")}`
}

/** PCM s16le → ffmpeg 管道编码 FLAC
 *  @param {Uint8Array} pcm - silk-wasm 解码出的 pcm_s16le 数据
 *  @param {AbortSignal} [signal] - 中断信号 */
function pcmToFlac(pcm, signal) {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", ["-f", "s16le", "-ar", String(SILK_SAMPLE_RATE), "-ac", "1", "-i", "pipe:0", "-c:a", "flac", "-f", "flac", "pipe:1"])
    const chunks = []
    let onAbort
    ff.stdout.on("data", c => chunks.push(c))
    ff.stderr.on("data", () => {})
    ff.on("error", reject)
    ff.on("close", code => {
      if (signal) signal.removeEventListener("abort", onAbort)
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`FLAC 编码失败 (ffmpeg 退出码 ${code})`))
    })
    if (signal) {
      onAbort = () => {
        ff.kill()
        reject(new DOMException("Aborted", "AbortError"))
      }
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) {
        ff.kill()
        reject(new DOMException("Aborted", "AbortError"))
      }
    }
    ff.stdin.on("error", () => {})
    ff.stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))
    ff.stdin.end()
  })
}

/** 缓存语音文件 → silk-wasm 解码或 ffmpeg 转码 → FLAC data URI
 *  @param {AbortSignal} [signal] - 中断信号 */
async function audioFileToDataUri(file, signal) {
  const buf = await readFile(file)

  // 腾讯 silk v3: 0x02 + "#!SILK_V3" + 帧数据。
  // silk-wasm 的 C 解码器校验完整 10 字节头后自行跳过，不能剥除。
  const silk = isSilk(buf)
  const isTencentSilk = silk && buf[0] === 0x02

  if (silk) {
    // silk-wasm 解码为 24kHz 单声道 pcm_s16le
    const { decode } = await import("silk-wasm")
    const input = isTencentSilk ? buf : Buffer.concat([Buffer.from([0x02]), buf])
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const { data } = await decode(input, SILK_SAMPLE_RATE)
    if (!data?.length) throw new Error("silk 解码结果为空")
    const flac = await pcmToFlac(data, signal)
    if (flac.length > MAX_AUDIO_BYTES) throw new Error(`音频过长 [${(flac.length / 1024 / 1024).toFixed(1)}MB]`)
    logger.debug(`silk 语音解码: ${buf.length} B → ${flac.length} B FLAC`)
    return `data:audio/flac;base64,${flac.toString("base64")}`
  }

  // 非 silk → ffmpeg 转 FLAC
  const tmpDir = path.resolve("data/aigc/tmp")
  await mkdir(tmpDir, { recursive: true })
  const outFile = path.join(tmpDir, `aigc_audio_out_${Date.now()}_${Math.random().toString(36).slice(2)}.flac`)
  let onAbort
  try {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")

    await new Promise((resolve, reject) => {
      const ff = exec(`ffmpeg -i "${file}" -vn -acodec flac -ar ${SILK_SAMPLE_RATE} -ac 1 -y "${outFile}"`, { timeout: 30000 }, err => (err ? reject(err) : resolve()))
      ff.stderr?.on("data", () => {})
      if (signal) {
        onAbort = () => {
          ff.kill()
          reject(new DOMException("Aborted", "AbortError"))
        }
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) {
          ff.kill()
          reject(new DOMException("Aborted", "AbortError"))
        }
      }
    })
    const flac = await readFile(outFile)
    if (!flac.length) throw new Error("ffmpeg 转码结果为空")
    if (flac.length > MAX_AUDIO_BYTES) throw new Error(`音频过长 [${(flac.length / 1024 / 1024).toFixed(1)}MB]`)
    return `data:audio/flac;base64,${flac.toString("base64")}`
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
    await unlink(outFile).catch(() => {})
  }
}

/** 按魔数嗅探媒体类型: image/video/audio；文档类按 mime 白名单判定；未知返回 null */
function sniffMediaKind(buf, mime) {
  if (buf.length > 1 && buf[0] === 0xff && buf[1] === 0xd8) return "image"
  if (buf.length > 3 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image"
  if (buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image"
  if (buf.length > 11 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image"
  if (buf.length > 1 && buf[0] === 0x42 && buf[1] === 0x4d) return "image" // bmp
  if (buf.length > 11 && buf.subarray(4, 8).toString("latin1") === "ftyp") {
    return buf.subarray(8, 12).toString("latin1") === "M4A " ? "audio" : "video" // mp4/mov 系
  }
  if (buf.length > 3 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video" // EBML (webm/mkv)
  if (buf.length > 11 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "AVI ") return "video"
  if (buf.length > 11 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WAVE") return "audio"
  if (isSilk(buf)) return "audio"
  if (buf.length > 4 && buf.subarray(0, 4).toString("latin1") === "#!AMR") return "audio"
  if (buf.length > 2 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return "audio" // ID3 mp3
  if (buf.length > 1 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return "audio" // mp3 帧同步
  if (buf.length > 3 && buf.subarray(0, 4).toString("latin1") === "OggS") return "audio"
  if (buf.length > 3 && buf.subarray(0, 4).toString("latin1") === "fLaC") return "audio"
  if (mime && DOCUMENT_MIMES.has(mime)) return "file"
  return null
}

/** 按魔数嗅探文档类型 → MIME；未知返回 null。
 *  覆盖 %PDF、OOXML office（PK 头 + [Content_Types].xml，按内部目录区分 word/xl/ppt）。
 *  OLE2 老格式(doc/xls/ppt)无法可靠区分，不嗅探。 */
function sniffDocMime(buf) {
  const latin1 = (start, end) => buf.subarray(start, end).toString("latin1")
  if (buf.length >= 5 && latin1(0, 5) === "%PDF-") return "application/pdf"
  if (buf.length >= 4 && latin1(0, 4) === "PK\x03\x04") {
    const head = latin1(0, Math.min(buf.length, 65536))
    if (!head.includes("[Content_Types].xml")) return null
    if (head.includes("word/")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if (head.includes("xl/")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    if (head.includes("ppt/")) return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    return null
  }
  return null
}

/** 启发式判断是否为可读文本（无魔数的文本兜底）:
 *  前 4096 字节 UTF-8 严格解码成功 且 可打印字符(含多字节/制表/换行)占比 > 90% */
function looksLikeText(buf) {
  if (!buf.length) return false
  const sample = buf.subarray(0, 4096)
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample)
  } catch {
    return false
  }
  let printable = 0
  for (const b of sample) {
    if (b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x20) printable++
  }
  return printable / sample.length > 0.9
}

/** 解析文档类文件 MIME: 魔数自行判断 → 文件名后缀 → 可读文本兜底 → 无法识别返回 null。
 *  白名单外的二进制无法作为文档下发；OOXML 工作文档可本地预处理后放行，交由转换层；
 *  其余可读文本降级为 text/plain，二进制返回 null */
function resolveDocMime(buf, ext) {
  const mime = sniffDocMime(buf) || EXT_MIME[ext] || (looksLikeText(buf) ? "text/plain" : null)
  if (!mime || DOCUMENT_MIMES.has(mime) || OFFICE_MIMES.has(mime)) return mime
  if (looksLikeText(buf)) return "text/plain"
  logger.debug(`文档格式 ${mime} 格式不支持`)
  return null
}

/** 文件落盘后缀: 降级为纯文本给 txt，否则保留原后缀 */
function fileSaveExt(ext, mime) {
  return mime === "text/plain" && EXT_MIME[ext] !== "text/plain" ? "txt" : ext || "bin"
}

/** 发送落盘后缀: 原名 → mime → 魔数 → bin */
function rawExt(buf, mime, name) {
  const fromName = path
    .extname(name || "")
    .slice(1)
    .toLowerCase()
  if (fromName) return fromName
  const fromMime = mimeToExt(mime)
  if (fromMime) return fromMime
  const mediaKind = sniffMediaKind(buf, null)
  return mediaKind ? sniffExt(buf, mediaKind) : "bin"
}

export { mediaToFile, sniffMediaKind, imageFileToDataUris, videoFileToDataUri, videoFileToSubtitles, videoFileToFrames, audioFileToDataUri, classifyFileExt }
