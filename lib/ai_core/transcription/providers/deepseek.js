import { audioDataUriToWav, joinURL, postMultipartJSON, wavInfo } from "../util.js"

const MAX_BYTES = 8 * 1024 * 1024 // DeepSeek 单文件上限
const MAX_DURATION_MS = 120_000 // DeepSeek 单次识别时长上限

/** DeepSeek 语音识别 — POST /tools/asr，multipart 上传音频文件 */
export default {
  label: "DeepSeek ASR",
  requiresKey: true,
  defaults: {
    base_url: "https://api.deepseek.com/v1",
    proxy: false,
    headers: {},
    timeout_ms: 30_000,
    sample_rate: 16000,
  },
  async transcribe(audio, opts, { signal } = {}) {
    const sampleRate = Number(opts.sample_rate) > 0 ? Number(opts.sample_rate) : 16000
    const wav = await audioDataUriToWav(audio, { signal, sampleRate, maxBytes: MAX_BYTES })
    if (wav.length > MAX_BYTES) return ""

    const info = wavInfo(wav)
    if (info && info.durationMs > MAX_DURATION_MS) {
      logger.debug(`DeepSeek ASR 跳过超长音频: ${(info.durationMs / 1000).toFixed(1)}s`)
      return ""
    }

    const base = String(opts.base_url || "https://api.deepseek.com/v1").replace(/\/+$/, "")
    const url = /\/tools\/asr$/.test(base) ? base : joinURL(base, "/tools/asr")
    const data = await postMultipartJSON(url, {
      file: wav,
      filename: "audio.wav",
      contentType: "audio/wav",
      headers: { Authorization: `Bearer ${opts.api_key}`, ...(opts.headers || {}) },
      timeoutMs: opts.timeout_ms,
      proxy: opts.proxy,
      signal,
    })
    return String(data?.text || "").trim()
  },
}
