import { randomUUID } from "node:crypto"
import { fetchBytes, joinURL, saveAudio } from "../util.js"

/** 火山方舟语音合成 3.0，固定使用 Seed-TTS 3.0 与 mp3 输出 */
export default {
  label: "火山方舟 TTS 3.0",
  defaults: {
    base_url: "https://voice.cn-beijing.volces.com/api/v3",
    voice_id: "",
    timeout_ms: 30_000,
  },
  ready: opts => !!opts.api_key && !!opts.voice_id,
  async tts(text, opts) {
    const buf = await fetchBytes(joinURL(opts.base_url, `/text-to-speech/${encodeURIComponent(opts.voice_id)}/streaming`), {
      method: "POST",
      headers: {
        "X-Api-Key": opts.api_key,
        "X-Request-Id": randomUUID(),
        "Content-Type": "application/json",
      },
      body: {
        text,
        model_id: "doubao-seed-tts-3.0",
        // 采样率、语速、音量、音高等参数使用服务端默认值
        output_format: { format: "mp3" },
      },
      timeoutMs: opts.timeout_ms,
      proxy: opts.proxy,
    })

    const chunks = []
    for (const line of buf.toString("utf8").split("\n")) {
      const raw = line.trim()
      if (!raw) continue
      const event = JSON.parse(raw)
      if (event.event === "error") throw new Error(`火山方舟 TTS 失败${event.error?.code ? ` [${event.error.code}]` : ""}: ${event.error?.message || "未知错误"}`)
      if (event.event === "audio" && event.audio) chunks.push(Buffer.from(event.audio, "base64"))
    }

    if (!chunks.length) throw new Error("火山方舟 TTS 响应缺少音频数据")
    return saveAudio(Buffer.concat(chunks), "mp3")
  },
}
