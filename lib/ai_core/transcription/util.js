import { spawn } from "node:child_process"
import { getProxyDispatcher } from "../llm/network-proxy.js"

const DEFAULT_TIMEOUT_MS = 30_000

/** 拼接 URL 路径，去掉 base 末尾多余斜杠 */
export function joinURL(base, suffix) {
  return `${String(base || "").replace(/\/+$/, "")}${suffix}`
}

/** 解析 base64 data URI */
function decodeDataUri(uri) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(String(uri || ""))
  if (!m || !m[2]) throw new Error("音频不是 base64 data URI")
  return { mime: String(m[1] || "").toLowerCase(), buf: Buffer.from(m[3], "base64") }
}

/** 读取 WAV 头信息；非 WAV 返回 null */
export function wavInfo(buf) {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") return null
  let offset = 12
  let channels = 1
  let sampleRate = 0
  let bits = 16
  let dataSize = 0
  while (offset + 8 <= buf.length) {
    const id = buf.toString("latin1", offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === "fmt " && offset + 24 <= buf.length) {
      channels = buf.readUInt16LE(offset + 10) || 1
      sampleRate = buf.readUInt32LE(offset + 12)
      bits = buf.readUInt16LE(offset + 22) || 16
    } else if (id === "data") {
      dataSize = Math.min(size, Math.max(0, buf.length - offset - 8))
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (!sampleRate) return null
  return { channels, sampleRate, bits, durationMs: (dataSize / (sampleRate * channels * (bits / 8))) * 1000 }
}

/** 用 ffmpeg 把任意音频转成 WAV：默认 16kHz 单声道 16bit，兼顾识别质量与上传体积 */
function transcodeToWav(buf, { signal, sampleRate, maxBytes }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"))
    const ff = spawn("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ar", String(sampleRate), "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"])
    const chunks = []
    let total = 0
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      ff.kill()
      reject(err)
    }
    const onAbort = () => fail(new DOMException("Aborted", "AbortError"))
    const timer = setTimeout(() => fail(new Error("音频转码超时")), 30_000)
    signal?.addEventListener("abort", onAbort, { once: true })

    ff.stdout.on("data", chunk => {
      total += chunk.length
      if (total > maxBytes) return fail(new Error("转码后音频过大"))
      chunks.push(chunk)
    })
    ff.stderr.on("data", () => {})
    ff.on("error", fail)
    ff.on("close", code => {
      if (settled) return
      settled = true
      cleanup()
      if (code === 0 && total > 0) resolve(Buffer.concat(chunks))
      else reject(new Error(`ffmpeg 音频转码失败 (退出码 ${code})`))
    })
    ff.stdin.on("error", () => {})
    ff.stdin.end(buf)
  })
}

/** 音频 data URI → WAV Buffer；已是目标采样率的 16bit 单声道 WAV 时原样返回，否则调用 ffmpeg 转码 */
export async function audioDataUriToWav(uri, { signal, sampleRate = 16000, maxBytes = 16 * 1024 * 1024 } = {}) {
  const rate = Number(sampleRate) > 0 ? Number(sampleRate) : 16000
  const { mime, buf } = decodeDataUri(uri)
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") {
    const info = wavInfo(buf)
    if (info && info.bits === 16 && info.sampleRate === rate && info.channels === 1 && buf.length <= maxBytes) return buf
  }
  return transcodeToWav(buf, { signal, sampleRate: rate, maxBytes })
}

/** 语音转写接口地址：支持 base 带 /v1、直接指向 /audio/transcriptions 或裸域名 */
export function transcriptionURL(base) {
  const b = String(base || "").replace(/\/+$/, "")
  if (/\/audio\/transcriptions$/.test(b)) return b
  return `${/\/v1$/.test(b) ? b : `${b}/v1`}/audio/transcriptions`
}

/** POST 并解析 JSON 响应；非 2xx 错误带 status 便于重试判断 */
async function requestJSON(url, { body, headers = {}, timeoutMs, proxy, signal } = {}) {
  const dispatcher = getProxyDispatcher(proxy)
  const timeout = AbortSignal.timeout(Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  let res
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: combined,
      ...(dispatcher ? { dispatcher } : {}),
    })
  } catch (err) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (timeout.aborted) throw new Error("语音转写请求超时")
    throw err
  }

  const text = await res.text().catch(() => "")
  if (!res.ok) {
    const err = new Error(`语音转写请求失败 [${res.status}]${text ? `: ${text.slice(0, 300)}` : ""}`)
    err.status = res.status
    throw err
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`语音转写返回了非 JSON 响应: ${text.slice(0, 200)}`)
  }
}

/** 发送 JSON 请求 */
export function postJSON(url, { body, ...options } = {}) {
  return requestJSON(url, { ...options, body: JSON.stringify(body ?? {}) })
}

/** multipart 上传音频并解析 JSON 响应 */
export function postMultipartJSON(url, { file, filename = "audio.wav", contentType = "audio/wav", headers = {}, fields = {}, ...options } = {}) {
  const form = new FormData()
  form.append("file", new Blob([file], { type: contentType }), filename)
  for (const [key, value] of Object.entries(fields || {})) {
    if (value !== undefined && value !== null) form.append(key, String(value))
  }
  return requestJSON(url, { ...options, headers, body: form })
}
