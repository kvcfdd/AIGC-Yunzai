import { createHash } from "node:crypto"
import { getAigc } from "../config.js"
import { collectApiKeys, nextApiKey } from "../llm/api-keys.js"
import { isRetryableError, retryAttempts, sleepWithSignal } from "../llm/retry.js"
import deepseek from "./providers/deepseek.js"
import openai from "./providers/openai.js"
import xinference from "./providers/xinference.js"

/** 转写服务商注册表 —— key 即模型配置的 name */
const PROVIDERS = Object.freeze({ deepseek, openai, xinference })
const CACHE_MAX = 200
const FAILURE_TTL_MS = 60_000
const transcriptionCache = new Map()
const transcriptionFailures = new Map()
const transcriptionInflight = new Map()
const RETRY_DELAY_MIN_MS = 1000
const RETRY_DELAY_MAX_MS = 3000

export function listProviders() {
  return Object.keys(PROVIDERS)
}

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value)

/** 转写模型配置列表 */
export function transcriptionModels(tcfg = {}) {
  return (Array.isArray(tcfg.models) ? tcfg.models : []).filter(isObject).map((item, index) => ({ ...item, name: item.name || item.model || `transcription-${index + 1}` }))
}

/** 一层深合并：headers 等对象与默认值合并 */
function mergeConfig(defaults, layer) {
  const out = { ...(defaults || {}) }
  for (const [key, value] of Object.entries(layer || {})) {
    const base = out[key]
    const bothObjects = value && typeof value === "object" && !Array.isArray(value) && base && typeof base === "object" && !Array.isArray(base)
    out[key] = bothObjects ? { ...base, ...value } : value
  }
  return out
}

/** 解析选中的转写模型配置；未配置或不可用时返回 null */
export function resolveTranscriptionConfig(aigc = getAigc()) {
  const tcfg = aigc?.transcription || {}
  const models = transcriptionModels(tcfg)
  if (!models.length) return null

  const name = tcfg.model_config || models[0]?.name
  const model = models.find(item => item.name === name)
  if (!model) {
    logger.warn(`未找到语音转写模型配置: ${name || "(未指定)"}`)
    return null
  }

  const providerName = String(model.name || "")
    .trim()
    .toLowerCase()
  const provider = PROVIDERS[providerName]
  if (!provider) {
    logger.warn(`未知语音转写服务商: ${providerName || "(未指定)"}；可选: ${listProviders().join(" / ")}`)
    return null
  }

  const keys = collectApiKeys(model, {})
  if (!keys.length && provider.requiresKey !== false) {
    logger.debug(`语音转写模型 ${name} 未配置 API Key，跳过转写`)
    return null
  }

  return { name, providerName, provider, opts: mergeConfig(provider.defaults, model), keys }
}

function cacheKey(tc, audio, path) {
  const hash = createHash("sha256")
  hash.update(`${tc.providerName}\0${tc.name}\0${tc.opts.base_url || ""}\0${tc.opts.model || ""}\0`)
  hash.update(path ? `path:${path}` : `audio:${String(audio)}`)
  return hash.digest("hex")
}

/** 按 Key 轮询并重试可重试错误 */
async function runTranscription(tc, audio, signal) {
  const attempts = Math.max(tc.keys.length, retryAttempts(tc.opts.retry_count))
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    const apiKey = nextApiKey(tc.keys, `transcription:${tc.name}`)
    try {
      return await tc.provider.transcribe(audio, { ...tc.opts, api_key: apiKey }, { signal })
    } catch (err) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
      lastError = err
      if (!isRetryableError(err) || attempt >= attempts - 1) throw err
      const delay = RETRY_DELAY_MIN_MS + Math.floor(Math.random() * (RETRY_DELAY_MAX_MS - RETRY_DELAY_MIN_MS + 1))
      logger.warn(`语音转写失败 (${tc.providerName}/${tc.name}): ${err.message}，${Math.round(delay / 1000)}秒后重试...`)
      await sleepWithSignal(delay, signal)
    }
  }
  throw lastError
}

/**
 * 语音 → 文本；未配置或调用失败返回空串，由上层降级到全模态识别。
 * 同一音频按缓存文件路径或内容哈希只调用一次；失败结果短暂缓存，避免工具循环每轮重复等待。
 * @param {string} audio 音频 data URI
 * @param {{ signal?: AbortSignal, path?: string, config?: object }} [options]
 */
export async function transcribeAudio(audio, { signal, path, config = getAigc() } = {}) {
  if (typeof audio !== "string" || !audio.startsWith("data:")) return ""
  const tc = resolveTranscriptionConfig(config)
  if (!tc) return ""

  const key = cacheKey(tc, audio, path)
  if (transcriptionCache.has(key)) return transcriptionCache.get(key)

  const failedAt = transcriptionFailures.get(key)
  if (failedAt) {
    if (Date.now() - failedAt < FAILURE_TTL_MS) return ""
    transcriptionFailures.delete(key)
  }

  // 同一音频的并发请求共用一次转写，避免重复下载和等待
  const inflight = transcriptionInflight.get(key)
  if (inflight) return inflight

  const task = runTranscription(tc, audio, signal)
    .then(value => {
      const text = String(value || "").trim()
      if (transcriptionCache.size >= CACHE_MAX) transcriptionCache.delete(transcriptionCache.keys().next().value)
      transcriptionCache.set(key, text)
      transcriptionFailures.delete(key)
      return text
    })
    .catch(err => {
      if (err?.name !== "AbortError" && !signal?.aborted) {
        if (transcriptionFailures.size >= CACHE_MAX) transcriptionFailures.delete(transcriptionFailures.keys().next().value)
        transcriptionFailures.set(key, Date.now())
      }
      throw err
    })
    .finally(() => transcriptionInflight.delete(key))
  transcriptionInflight.set(key, task)
  return task
}
