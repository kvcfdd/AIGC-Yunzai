import { boolOr, fetchJSON, joinURL, saveAudio, timeoutSignal } from "../util.js"
import { getProxyDispatcher } from "../../../llm/network-proxy.js"

/** 请求错误提示 */
function statusHint(status) {
  return {
    400: "请求参数错误",
    401: "API Key 无效",
    402: "余额为负数",
    403: "权限或点数不足",
    404: "资源不存在",
    429: "请求过于频繁或额度不足",
    500: "服务器内部错误",
    503: "服务暂时不可用",
  }[status]
}

/** 智能增强：为 V4.0 文本添加情绪与表演标签，失败时回退原文 */
async function enhanceText(text, opts) {
  const body = { text, stream: false }

  try {
    const data = await fetchJSON(joinURL(opts.base_url, "/api/tts/enhance"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.api_key}`,
      },
      body,
      timeoutMs: opts.timeout_ms,
      proxy: opts.proxy,
    })
    const enhanced = String(data?.data?.text || "").trim()
    if (!enhanced) throw new Error("响应缺少增强文本")
    return enhanced
  } catch (err) {
    globalThis.logger?.warn?.(`悟声智能增强失败，改用原文合成: ${err.message}`)
    return text
  }
}

/** 悟声 Wusound —— 直接返回 MP3 音频流 */
export default {
  label: "悟声 Wusound",
  defaults: {
    base_url: "https://v1.wusound.cn",
    preset: "balance",
    enhance: false,
    timeout_ms: 30_000,
  },
  ready: opts => !!opts.api_key && !!opts.voice_id,
  async tts(text, opts) {
    const enhance = boolOr(opts.enhance, false)
    const input = enhance ? await enhanceText(text, opts) : text
    const query = new URLSearchParams({ voiceId: String(opts.voice_id || ""), text: input, model: "v4.0" })
    const preset = String(opts.preset || "").trim()
    if (preset) query.set("preset", preset)

    const dispatcher = getProxyDispatcher(opts.proxy)
    const res = await fetch(`${joinURL(opts.base_url, "/api/generations/audio.mp3")}?${query}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${opts.api_key}` },
      signal: timeoutSignal(opts.timeout_ms, 30_000),
      ...(dispatcher ? { dispatcher } : {}),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => "")
      const hint = statusHint(res.status)
      throw new Error(`悟声 TTS 错误 [${res.status}]${hint ? `: ${hint}` : ""}${detail ? ` — ${String(detail).slice(0, 500)}` : ""}`)
    }

    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error("悟声 TTS 未返回音频数据")
    return saveAudio(buf, "mp3")
  },
}
