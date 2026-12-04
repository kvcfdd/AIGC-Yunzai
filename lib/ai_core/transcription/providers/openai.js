import { audioDataUriToWav, postMultipartJSON, transcriptionURL } from "../util.js"

const MAX_BYTES = 25 * 1024 * 1024 // OpenAI Whisper 接口单文件上限

/** OpenAI Whisper 兼容的 /audio/transcriptions 接口，覆盖 OpenAI 与各类兼容服务 */
export default {
  label: "OpenAI Whisper API",
  requiresKey: true,
  defaults: {
    base_url: "https://api.openai.com/v1",
    model: "gpt-transcribe",
    proxy: false,
    headers: {},
    timeout_ms: 30_000,
  },
  async transcribe(audio, opts, { signal } = {}) {
    const wav = await audioDataUriToWav(audio, { signal, maxBytes: MAX_BYTES })
    if (wav.length > MAX_BYTES) return ""

    const headers = { ...(opts.api_key ? { Authorization: `Bearer ${opts.api_key}` } : {}), ...(opts.headers || {}) }
    const data = await postMultipartJSON(transcriptionURL(opts.base_url), {
      file: wav,
      filename: "audio.wav",
      contentType: "audio/wav",
      headers,
      fields: { model: opts.model },
      timeoutMs: opts.timeout_ms,
      proxy: opts.proxy,
      signal,
    })
    return String(data?.text || "").trim()
  },
}
