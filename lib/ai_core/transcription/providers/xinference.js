import openai from "./openai.js"

/** Xinference STT — OpenAI 兼容的 /v1/audio/transcriptions，model 填运行中的模型名或 UID */
export default {
  label: "Xinference STT",
  requiresKey: false,
  defaults: {
    ...openai.defaults,
    base_url: "http://127.0.0.1:9997/v1",
    model: "whisper-large-v3",
    timeout_ms: 30_000,
  },
  transcribe: openai.transcribe,
}
