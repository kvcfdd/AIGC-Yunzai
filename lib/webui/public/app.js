import { enter, enterCards, reduceMotion } from "./motion.js"
import { showLogs } from "./live-logs.js"
import { showConsole, consolePages } from "./console.js"
import { cachePanel, bindCachePanel } from "./cache.js"
import { showHistory } from "./history.js"
import { aigcGroups, focusFieldSearch, resetFormNavigation, revealSetting, showFormNavigation, updateModified } from "./config-navigator.js"

const API = "/yunzai/api"
const THEME_KEY = "yunzai-config-theme"
const EXPANDED_KEY = "yunzai-config-expanded"
const ACRONYMS = new Set(["api", "id", "url", "qq", "uid", "mcp", "tts", "ai", "http", "https", "ui", "db", "gsuid"])
const KEY_LABELS = {
  enable: "启用",
  inject: "注入",
  model_config: "模型配置",
  adapter: "请求适配器",
  model: "模型",
  probability: "概率",
  provider: "提供方",
  max_results: "最大条数",
  keys: "密钥",
  url: "地址",
  servers: "服务器",
  timeout_ms: "超时 (ms)",
  retry_count: "重试次数",
  max_output_tokens: "输出上限",
  base_url: "接口地址",
  api_keys: "API Key",
  api_key: "API Key",
  whitelist: "白名单",
  blacklist: "黑名单",
  prefix_filter: "前缀过滤",
  dimensions: "维度",
  batch_size: "批量",
  max_input_chars: "文本截断",
  top_k: "Top K",
  min_similarity: "相似度下限",
  backfill_limit: "回填上限",
  name: "名称",
  version: "版本",
  description: "描述",
  prompt: "提示词",
  system_prompt: "系统提示词",
  keywords: "触发关键词",
}

function storedExpanded() {
  try {
    const value = JSON.parse(localStorage.getItem(EXPANDED_KEY) || "null")
    if (Array.isArray(value)) return new Set(value)
  } catch {}
  return new Set(["core"])
}

const state = {
  data: null,
  bot: null,
  name: null,
  view: "home",
  dashboard: { data: null, loading: false, error: "", filters: null, request: 0, loaded: false },
  kb: {
    overview: null,
    loading: false,
    error: "",
    selectedId: "",
    docs: [],
    docsLoading: false,
    docsRequest: 0,
    file: null,
    url: "",
    query: "",
    topK: 5,
    search: null,
    searchLoading: false,
    searchRequest: 0,
    task: null,
    taskToken: 0,
    request: 0,
  },
  memory: {
    overview: null,
    owners: [],
    ownerCursor: "",
    selectedKey: "",
    loading: false,
    error: "",
    request: 0,
    ownerRequest: 0,
    notes: [],
    stories: [],
    detail: null,
    detailRequest: 0,
    noteDirty: false,
    notesHasMore: false,
    storiesHasMore: false,
    notesLoadingMore: false,
    storiesLoadingMore: false,
  },
  config: null,
  mode: "form",
  dirty: new Map(),
  raw: null,
  rawDirty: false,
  search: "",
  theme: "light",
  expanded: storedExpanded(),
  openItems: new Set(),
  newArrayItem: null,
  dialogResolve: null,
  toastTimer: null,
  saveTimer: null,
  gateIntro: false,
  editorTarget: null,
  focusListItem: null,
  draftListItem: null,
  removals: new Set(),
  openSections: new Set(),
  miaoThemeEdit: "",
  miaoThemeEditFile: null,
  miaoThemeCreateFile: null,
  miaoStyleTheme: "",
  miaoStyleDraft: null,
}

const CRON_WEEKDAYS = [
  { value: 1, label: "一" },
  { value: 2, label: "二" },
  { value: 3, label: "三" },
  { value: 4, label: "四" },
  { value: 5, label: "五" },
  { value: 6, label: "六" },
  { value: 0, label: "日" },
]
const CRON_MODE_LABELS = Object.fromEntries(CRON_WEEKDAYS.map(day => [day.value, `周${day.label}`]))
const CRON_MODES = [
  { value: "minute", label: "按分钟" },
  { value: "hour", label: "按小时" },
  { value: "day", label: "每天" },
  { value: "week", label: "每周" },
  { value: "month", label: "每月" },
  { value: "custom", label: "自定义" },
]
const VOICE_PROVIDER_LABELS = {
  wusound: "悟声 Wusound",
  openai: "OpenAI 兼容",
  deepseek: "DeepSeek TTS",
  gemini: "Gemini TTS",
  minimax: "MiniMax T2A",
  elevenlabs: "ElevenLabs",
  azure: "Azure 语音",
  volcengine: "火山方舟 TTS 3.0",
  mimo: "MiMo TTS",
  fishaudio: "FishAudio",
  dashscope: "阿里云百炼",
}

const TRANSCRIPTION_PROVIDER_LABELS = {
  deepseek: "DeepSeek ASR",
  openai: "OpenAI Whisper",
  xinference: "Xinference STT",
}

const MCP_TYPE_OPTIONS = [
  { value: "http", label: "Streamable HTTP", description: "连接远程 MCP 的 HTTP 端点" },
  { value: "sse", label: "SSE", description: "兼容旧版 SSE 传输" },
  { value: "stdio", label: "stdio", description: "启动本地子进程作为 MCP 服务" },
]

const MCP_TEMPLATES = {
  http: () => ({ type: "http", url: "", headers: {}, timeout_ms: 30000, protocol_mode: "legacy" }),
  sse: () => ({ type: "sse", url: "", headers: {}, timeout_ms: 30000 }),
  stdio: () => ({ type: "stdio", command: "", args: [], env: {}, cwd: "", timeout_ms: 30000 }),
}

const MODEL_API_OPTIONS = [
  { value: "gemini", label: "Gemini", description: "原生 Gemini Interactions 接口，支持思考等级" },
  { value: "openai", label: "OpenAI 兼容", description: "Chat Completions，兼容 DeepSeek / Qwen 等服务商" },
  { value: "anthropic", label: "Anthropic", description: "Claude Messages 接口，支持提示词缓存" },
  { value: "responses", label: "OpenAI Responses", description: "OpenAI Responses API" },
  { value: "embedding", label: "向量嵌入", description: "语义检索专用，兼容openai / gemini格式" },
  { value: "rerank", label: "重排模型", description: "知识库重排专用，兼容 Jina / Cohere / vLLM 等 /rerank 接口" },
]

const MODEL_TEMPLATES = {
  gemini: () => ({
    base_url: "https://generativelanguage.googleapis.com",
    proxy: false,
    api_keys: "",
    model: "",
    thinking_level: "high",
    max_output_tokens: 65536,
    retry_count: 0,
  }),
  openai: () => ({
    base_url: "https://api.openai.com/v1",
    proxy: false,
    headers: {},
    timeout_ms: 300000,
    api_keys: "",
    model: "",
    max_output_tokens: 65536,
    max_tokens_field: "max_tokens",
    reasoning_replay: true,
    retry_count: 0,
    media: { image: true, audio: false, video: false },
    extra_body: {},
  }),
  anthropic: () => ({
    base_url: "https://api.anthropic.com",
    proxy: false,
    headers: {},
    api_version: "2023-06-01",
    timeout_ms: 300000,
    api_keys: "",
    model: "",
    max_output_tokens: 65536,
    retry_count: 0,
    media: { image: true },
    extra_body: {},
  }),
  embedding: () => ({
    base_url: "https://generativelanguage.googleapis.com",
    proxy: false,
    api_keys: "",
    model: "",
    dimensions: 768,
    max_input_chars: 2000,
    timeout_ms: 30000,
    retry_count: 3,
    headers: {},
    extra_body: {},
  }),
  rerank: () => ({
    base_url: "",
    proxy: false,
    api_keys: "",
    model: "",
    timeout_ms: 30000,
    retry_count: 0,
    headers: {},
    extra_body: {},
  }),
  responses: () => ({
    base_url: "https://api.openai.com/v1",
    proxy: false,
    headers: {},
    timeout_ms: 300000,
    api_keys: "",
    model: "",
    max_output_tokens: 65536,
    retry_count: 0,
    media: { image: true, audio: false },
    extra_body: {},
  }),
}

const VOICE_PROVIDER_OPTIONS = Object.entries(VOICE_PROVIDER_LABELS).map(([value, label]) => ({ value, label, description: "使用该服务商的接口模板" }))

const VOICE_TEMPLATES = {
  wusound: () => ({ proxy: false, api_keys: "", voice_id: "", preset: "balance", enhance: false, timeout_ms: 30000 }),
  openai: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.openai.com/v1",
    model: "tts-1",
    voice: "alloy",
    response_format: "wav",
    speed: 1,
    timeout_ms: 30000,
    headers: {},
  }),
  deepseek: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.deepseek.com/v1",
    voice_id: "stella",
    format: "wav",
    filter_markdown: true,
    timeout_ms: 30000,
  }),
  gemini: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash-preview-tts",
    voice: "Leda",
    prefix: "",
    timeout_ms: 30000,
  }),
  minimax: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.minimax.chat/v1/t2a_v2",
    group_id: "",
    model: "speech-02-turbo",
    voice_id: "female-shaonv",
    speed: 1,
    vol: 1,
    pitch: 0,
    emotion: "auto",
    language_boost: "auto",
    format: "wav",
    sample_rate: 32000,
    bitrate: 128000,
    timeout_ms: 30000,
  }),
  elevenlabs: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.elevenlabs.io/v1",
    voice_id: "JBFqnCBsd6RMkjVDRZzb",
    model: "eleven_multilingual_v2",
    output_format: "mp3_44100_128",
    stability: "",
    similarity_boost: "",
    style: "",
    use_speaker_boost: true,
    timeout_ms: 30000,
  }),
  azure: () => ({
    proxy: false,
    api_keys: "",
    region: "eastus",
    voice: "zh-CN-YunxiaNeural",
    style: "cheerful",
    role: "Boy",
    rate: "1",
    volume: "100",
    lang: "zh-CN",
    output_format: "riff-48khz-16bit-mono-pcm",
    timeout_ms: 30000,
  }),
  volcengine: () => ({
    proxy: false,
    api_keys: "",
    voice_id: "",
    timeout_ms: 30000,
  }),
  mimo: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.xiaomimimo.com/v1",
    model: "mimo-v2.5-tts",
    voice: "mimo_default",
    format: "wav",
    style_prompt: "",
    dialect: "",
    seed_text: "Hello, MiMo, have you had lunch?",
    timeout_ms: 30000,
  }),
  fishaudio: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://api.fish.audio/v1",
    model: "s2-pro",
    reference_id: "",
    character: "可莉",
    format: "wav",
    timeout_ms: 30000,
  }),
  dashscope: () => ({
    proxy: false,
    api_keys: "",
    base_url: "https://dashscope.aliyuncs.com/api/v1",
    model: "qwen-tts",
    voice: "Cherry",
    language_type: "auto",
    timeout_ms: 30000,
  }),
}

const TRANSCRIPTION_PROVIDER_OPTIONS = Object.entries(TRANSCRIPTION_PROVIDER_LABELS).map(([value, label]) => ({ value, label, description: "使用该服务商的转写接口模板" }))

const TRANSCRIPTION_TEMPLATES = {
  deepseek: () => ({ base_url: "https://api.deepseek.com/v1", proxy: false, api_keys: "", headers: {}, timeout_ms: 30000 }),
  openai: () => ({ base_url: "https://api.openai.com/v1", proxy: false, api_keys: "", headers: {}, model: "gpt-transcribe", timeout_ms: 30000 }),
  xinference: () => ({ base_url: "http://127.0.0.1:9997/v1", proxy: false, api_keys: "", headers: {}, model: "whisper-large-v3", timeout_ms: 30000 }),
}

let navigationId = 0

const $ = selector => document.querySelector(selector)
const content = () => $("#content")
const sidebarOpen = () => document.body.classList.contains("sidebar-open")
const powerMenuOpen = () => $("#power-menu")?.hidden === false

function saveExpanded() {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...state.expanded]))
  } catch {}
}

function syncSearchUI() {
  const input = $("#config-search")
  if (!input) return
  const hasValue = !!input.value
  const clear = $("#config-search-clear")
  if (clear) clear.hidden = !hasValue
  input.closest(".search")?.classList.toggle("has-value", hasValue)
}

function focusSearch() {
  const input = $("#config-search")
  if (!input) return
  if (window.matchMedia("(max-width: 820px)").matches) setSidebar(true)
  input.focus()
  input.select()
}

function setSidebar(open) {
  if (!open) setPowerMenu(false)
  document.body.classList.toggle("sidebar-open", open)
  const toggle = $("#sidebar-toggle")
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(open))
    toggle.setAttribute("aria-label", open ? "关闭配置列表" : "打开配置列表")
  }
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}

function cssEscape(value) {
  return window.CSS?.escape ? CSS.escape(String(value)) : String(value).replace(/["\\]/g, "\\$&")
}

function isObj(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function clone(value) {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value))
}

function fmtNum(value) {
  return Number(value || 0).toLocaleString("zh-CN")
}

function humanize(key) {
  return String(key)
    .split(/[_-]+/)
    .filter(Boolean)
    .map(word => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ")
}

function shortLabel(comment, key) {
  if (comment) {
    const first = String(comment)
      .split(/[；;。]\s*|，|,|（|\(|—|:\s|：/)
      .map(part => part.trim())
      .find(Boolean)
    if (first && first.length <= 26) return first
  }
  return KEY_LABELS[key] || humanize(key)
}

function labelFor(path, key, comment) {
  return state.config?.labels?.[path] || (key && state.config?.keyLabels?.[key]) || shortLabel(comment, key)
}

function hintFor(path, key, comment) {
  return state.config?.hints?.[path] || comment || (key && state.config?.keyComments?.[key]) || ""
}

function choicesFor(path, key) {
  let options = state.config?.choices?.[path] || (key && state.config?.keyChoices?.[key]) || []
  if (key === "model_config" && state.name === "core:aigc") {
    const arrayPath = path === "voice.model_config" ? "voice.models" : path === "transcription.model_config" ? "transcription.models" : "models"
    const models = state.dirty.get(arrayPath) ?? getPath(state.config?.effective, arrayPath)
    if (Array.isArray(models)) {
      const names = models.map(item => item?.name).filter(name => typeof name === "string" && name.trim())
      options = [...new Set([...options, ...names])]
    }
  }
  return Array.isArray(options) ? options : []
}

function isJsonKey(key) {
  return Array.isArray(state.config?.jsonKeys) && state.config.jsonKeys.includes(key)
}

function isCronField(key) {
  return Array.isArray(state.config?.cronKeys) && state.config.cronKeys.includes(key)
}

function isKeyListField(key) {
  return isSecret(key) || key === "api_keys" || key === "keys"
}

function showAsKeyField(key, value) {
  if (!isKeyListField(key)) return false
  if (typeof value === "number" || typeof value === "boolean" || isObj(value)) return false

  return key === "api_keys" || key === "keys" || Array.isArray(value)
}

function isSwitch01(key) {
  return Array.isArray(state.config?.switchKeys) && state.config.switchKeys.includes(key)
}

function toolSourceLabel(source) {
  const value = String(source || "")
  if (!value || value === "builtin") return "内置"
  if (value === "user") return "用户"
  if (value.startsWith("plugin:")) return `插件 ${value.slice(7)}`
  if (value.startsWith("mcp:")) return `MCP ${value.slice(4)}`
  return value
}

function skillOptions() {
  return (state.data?.skills || []).map(skill => ({ value: skill.name, label: `${skill.name}（${toolSourceLabel(skill.source)}）` }))
}

function toolOptions(path) {
  const workerDenied = tool => path === "worker.tools" && /^plugin:/.test(String(tool.source || ""))
  return (state.data?.tools || []).filter(tool => !workerDenied(tool) && !(path === "worker.tools" && tool.requiresSession)).map(tool => ({ value: tool.name, label: `${tool.name}（${toolSourceLabel(tool.source)}${tool.enabled === false ? "，未启用" : ""}${tool.requiresSession ? "，需要会话" : ""}）` }))
}

function multiOptionsFor(path, key) {
  if (state.name === "core:group" && (key === "enable" || key === "disable")) {
    return (state.data?.features || []).map(name => ({ value: name, label: name }))
  }
  if (state.name === "core:other" && (key === "whiteGroup" || key === "blackGroup")) {
    return (state.data?.groups || []).map(group => ({ value: group.group_id, label: `${group.group_name}（${group.group_id}）` }))
  }
  if (state.name === "core:aigc" && key === "group_whitelist") {
    return (state.data?.groups || []).map(group => ({ value: group.group_id, label: `${group.group_name}（${group.group_id}）` }))
  }
  if (state.name === "core:aigc" && (path === "front_tools" || path === "worker.tools" || path === "subagents.tools")) return toolOptions(path)
  if (state.name === "core:aigc" && (path === "front_skills" || path === "worker.skills" || path === "subagents.skills")) return skillOptions()
  return null
}

function groupDisplay(id) {
  const group = (state.data?.groups || []).find(item => String(item.group_id) === String(id))
  return group?.group_name ? `${group.group_name}（${id}）` : String(id)
}

function botDisplay(id) {
  const bot = (state.data?.bots || []).find(item => String(item.self_id) === String(id))
  return bot?.nickname ? `${bot.nickname}（${id}）` : String(id)
}

function groupSectionLabel(key) {
  const parts = String(key).split(":")
  if (parts.length === 2 && parts[1] === "default") return `机器人 ${botDisplay(parts[0])} 的默认设置`
  if (parts.length === 2) return `${botDisplay(parts[0])} · 群 ${groupDisplay(parts[1])}`
  return `群 ${groupDisplay(parts[0])}`
}

function numericLimit(path, key) {
  return state.config?.limits?.[path] || (key && state.config?.keyLimits?.[key]) || null
}

function rangeLabel(limit) {
  if (!limit) return ""
  const { min, max } = limit
  if (min != null && max != null) return `${min}–${max}`
  if (min != null) return `≥ ${min}`
  if (max != null) return `≤ ${max}`
  return ""
}

function getPath(object, dotted) {
  let current = object
  for (const key of String(dotted).split(".")) {
    if (current == null) return undefined
    current = current[key]
  }
  return current
}

function setPath(object, dotted, value) {
  const parts = String(dotted).split(".")
  let current = object
  for (let index = 0; index < parts.length - 1; index++) {
    const key = parts[index]
    if (!isObj(current[key])) current[key] = {}
    current = current[key]
  }
  current[parts[parts.length - 1]] = value
}

function currentValue(path, fallback) {
  return state.dirty.has(path) ? state.dirty.get(path) : fallback
}

function arrayItemTypeClient(value) {
  if (!value.length) return ""
  const types = new Set(value.map(item => (Array.isArray(item) ? "array" : item === null ? "null" : typeof item)))
  return types.size === 1 ? [...types][0] : "mixed"
}

function infoForValue(value) {
  if (Array.isArray(value)) return { type: "array", itemType: arrayItemTypeClient(value) }
  if (isObj(value)) return { type: "object" }
  if (value === null || value === undefined) return { type: "any" }
  return { type: typeof value }
}

function valueKind(value, key, info = {}) {
  if (typeof value === "boolean") return "开关"
  if (typeof value === "number") return "数字"
  if (typeof value === "string") return isLongText(key, value) ? "多行文本" : "文本"
  if (Array.isArray(value)) {
    const itemType = info.itemType || (value.length ? typeof value[0] : "")
    if (itemType === "object") return "对象列表"
    if (!info.forceList && (itemType === "array" || itemType === "mixed" || itemType === "object" || (!value.length && !listLike(key)))) return "JSON 数组"
    return "列表"
  }
  if (value === null || value === undefined) return info.type === "list" ? "列表" : "空值"
  if (info.jsonObject) return "JSON 对象"
  return "对象"
}

function itemLabel(item, index) {
  return String(item?.name || item?.type || item?.id || item?.title || `第 ${index + 1} 项`)
}

function emptyLike(value) {
  if (Array.isArray(value)) return []
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, emptyLike(item)]))
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value
  return ""
}

function pruneEmptyListValues(value) {
  if (Array.isArray(value)) {
    return value.filter(item => item !== null && item !== undefined && !(typeof item === "string" && item.trim() === "")).map(item => (isObj(item) || Array.isArray(item) ? pruneEmptyListValues(item) : item))
  }
  if (isObj(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = pruneEmptyListValues(item)
    return out
  }
  return value
}

function buildPatch() {
  const patch = {}
  for (const [path, value] of state.dirty) setPath(patch, path, pruneEmptyListValues(value))
  return patch
}

function isDirty() {
  return state.dirty.size > 0 || state.rawDirty || state.removals.size > 0
}

/** 只有配置页支持保存 YAML */
function isFlatView() {
  return state.view !== "config"
}

function setDirty(path, value) {
  if ($(".main").hasAttribute("data-loading")) beginNavigation()
  const old = getPath(state.config?.effective, path)
  if (JSON.stringify(old) === JSON.stringify(value)) state.dirty.delete(path)
  else state.dirty.set(path, value)
  updateModified(state.dirty)
  renderDirty()
}

function renderDirty() {
  const flat = isFlatView()
  const dirty = !flat && isDirty()
  const el = $("#dirty")
  if (el) el.hidden = flat || !dirty
  const button = $("#save")
  if (!button || button.classList.contains("is-saving")) return
  button.hidden = flat
  if (flat) return
  button.disabled = !dirty
  if (dirty) {
    button.classList.remove("is-saved")
    button.textContent = "保存"
  } else if (!button.classList.contains("is-saved")) {
    button.textContent = "保存"
  }
}

function checkIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"></path></svg>`
}

function alertIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7.5v6M12 17.2v.3"></path></svg>`
}

function infoIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 10.5V17M12 7v.2"></path></svg>`
}

function warningIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5 21 20H3L12 4.5Z"></path><path d="M12 10v4.5M12 17.3v.2"></path></svg>`
}

function toast(message, kind = "success") {
  const el = $("#toast")
  const icon = $("#toast-icon")
  const text = $("#toast-text")
  if (icon) icon.innerHTML = kind === "error" ? alertIcon() : checkIcon()
  if (text) text.textContent = message
  el.classList.toggle("error", kind === "error")
  el.hidden = false
  el.inert = false
  clearTimeout(state.toastTimer)
  el.classList.add("show")
  state.toastTimer = setTimeout(() => hideLayer(el, "show"), 2600)
}

// 按实际退场时间隐藏，快速重开时让新状态接管。只等遮罩和卡片，避开内部循环动画。
async function hideLayer(layer, visibleClass = "open") {
  layer.classList.remove(visibleClass)
  layer.inert = true
  const card = layer.querySelector(".dialog-card, .editor-card")
  const effects = [...layer.getAnimations(), ...(card?.getAnimations() || [])]
  if (!reduceMotion() && effects.length) await Promise.allSettled(effects.map(effect => effect.finished))
  if (layer.classList.contains(visibleClass)) return
  layer.hidden = true
  if (layer.id === "dialog") layer.replaceChildren()
  updateModalLock()
}

function showModal(layer, focusTarget) {
  layer.hidden = false
  layer.inert = false
  layer.classList.add("open")
  updateModalLock()
  focusTarget?.focus({ preventScroll: true })
}

async function api(path, { method = "GET", body, signal } = {}) {
  const headers = {}
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const res = await fetch(API + path, {
    method,
    signal,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  })
  if (res.status === 401) {
    showLogin()
    throw new Error("需要登录")
  }
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function keyIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="12" r="3.2"></circle><path d="M11.2 12H20M17 12v3M14 12v2"></path></svg>`
}

function eyeIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.8 12s3.3-5.2 9.2-5.2S21.2 12 21.2 12s-3.3 5.2-9.2 5.2S2.8 12 2.8 12Z"></path><circle cx="12" cy="12" r="2.6"></circle></svg>`
}

function eyeOffIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 4 16 16M9.9 5.2A10.6 10.6 0 0 1 12 5c5.9 0 9.2 7 9.2 7a17.3 17.3 0 0 1-3.2 4.1M6.2 6.7A16.8 16.8 0 0 0 2.8 12s3.3 7 9.2 7a10.8 10.8 0 0 0 4-.8"></path><path d="M10.2 10.2a2.6 2.6 0 0 0 3.6 3.6"></path></svg>`
}

function showLogin(message = "") {
  clearTimeout(powerTimer)
  $(".config-history")?.close()
  closeView?.()
  closeView = null
  beginNavigation()
  closeDialog(false)
  closeEditor()
  setSidebar(false)
  $("#app").hidden = true
  const gate = $("#gate")
  gate.hidden = false
  gate.classList.toggle("gate-intro", !state.gateIntro)
  state.gateIntro = true
  const form = $("#gate-form")
  const title = state.bot?.nickname || "Yunzai"
  form.innerHTML = `<div class="gate-head"><div class="app-icon large" aria-hidden="true"></div><h1>${esc(title)}</h1><p>登录 Yunzai 控制台</p></div><label class="login-field" for="login-key"><span class="login-label">一次性密钥</span><span class="login-input-wrap"><span class="login-key-icon">${keyIcon()}</span><input id="login-key" type="password" placeholder="请输入登录密钥" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" required /><button class="login-eye" type="button" aria-label="显示密钥">${eyeIcon()}</button></span></label>${message ? `<p class="gate-error">${esc(message)}</p>` : ""}<button class="button primary wide login-submit" type="submit">登录控制台</button>`
  const card = form.closest(".gate-card")
  card?.classList.remove("shake")
  if (message) {
    void card?.offsetWidth
    card?.classList.add("shake")
  }
  const input = form.querySelector("#login-key")
  const eye = form.querySelector(".login-eye")
  eye?.addEventListener("click", () => {
    const visible = input.type === "password"
    input.type = visible ? "text" : "password"
    eye.classList.toggle("on", visible)
    eye.setAttribute("aria-label", visible ? "隐藏密钥" : "显示密钥")
    eye.innerHTML = visible ? eyeOffIcon() : eyeIcon()
    input.focus()
  })
  form.onsubmit = async event => {
    event.preventDefault()
    const key = input?.value?.trim()
    const button = form.querySelector(".login-submit")
    if (!key || button.disabled) return
    button.disabled = true
    button.textContent = "正在登录…"
    try {
      const res = await fetch(`${API}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }), credentials: "same-origin" })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) throw new Error(data.error || "登录失败")
      await loadState()
    } catch (err) {
      showLogin(err.message)
    }
  }
  input?.focus()
}

async function boot() {
  initTheme()
  const session = await fetch(`${API}/session`, { credentials: "same-origin" })
    .then(res => res.json())
    .catch(() => ({ authenticated: false }))
  state.bot = session.bot || null
  if (!session.authenticated) {
    showLogin()
    return
  }
  try {
    await loadState()
  } catch (err) {
    if ($("#gate").hidden) throw err
  }
}

async function loadState() {
  const data = await api("/state")
  state.data = data
  state.bot = data.system?.bot || state.bot
  $("#brand-subtitle").textContent = data.system?.bot?.nickname || "机器人控制台"
  if (!(await navigate(readRoute(), true, true))) return
  $("#gate").hidden = true
  $("#app").hidden = false
  renderSidebar()
  renderFooter()
  schedulePowerCheck()
  animateContentIn()
}

// 只提交最后一次导航。等待接口期间保留当前画面，避免整页快照冻结交互。
function beginNavigation(loading = false) {
  document.querySelector(".main").toggleAttribute("data-loading", loading)
  return ++navigationId
}

async function loadConfig(name, view = "config") {
  const id = beginNavigation(true)
  let data, raw
  try {
    if (name) {
      data = await api(`/config?name=${encodeURIComponent(name)}`)
      if (id !== navigationId) return false
      if (state.mode === "yaml") raw = await readRaw(name)
    }
  } catch (err) {
    if (id !== navigationId) return false
    throw err
  } finally {
    if (id === navigationId) document.querySelector(".main").removeAttribute("data-loading")
  }
  if (id !== navigationId) return false
  state.view = view
  state.dirty.clear()
  state.removals.clear()
  state.openSections.clear()
  state.openItems.clear()
  resetFormNavigation()
  state.rawDirty = false
  state.draftListItem = null
  state.miaoThemeEdit = ""
  state.miaoThemeEditFile = null
  state.miaoThemeCreateFile = null
  state.miaoStyleTheme = ""
  state.miaoStyleDraft = null
  state.name = name
  state.config = data?.config || null
  if (state.config) {
    const group = groupIdFor(state.config)
    state.expanded.add(group)
    const toggle = document.querySelector(`[data-group="${cssEscape(group)}"]`)
    toggle?.setAttribute("aria-expanded", "true")
    toggle?.nextElementSibling?.classList.remove("collapsed")
  }
  state.raw = raw || null
  renderAll()
  return true
}

async function readRaw(name) {
  const data = await api(`/raw?name=${encodeURIComponent(name)}`)
  return { name, content: data.content, defaultContent: data.defaultContent, revision: data.revision }
}

async function reloadRaw() {
  if (isDirty() && !(await confirmDialog("重新读取配置？", "当前编辑的内容尚未保存，重新读取会丢弃这些修改。", "放弃修改并读取"))) return
  await loadConfig(state.name)
}

async function loadRaw(name) {
  state.raw = await readRaw(name)
  state.rawDirty = false
}

function initTheme() {
  const stored = localStorage.getItem(THEME_KEY)
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches
  state.theme = stored === "dark" || stored === "light" ? stored : prefersDark ? "dark" : "light"
  applyTheme()
}

function applyTheme() {
  document.documentElement.dataset.theme = state.theme
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", state.theme === "dark" ? "#101a1c" : "#f3f6f6")
  const button = $("[data-theme-toggle]")
  const dark = state.theme === "dark"
  button.title = dark ? "切换到浅色模式" : "切换到深色模式"
  button.setAttribute("aria-label", button.title)
  button.innerHTML = dark ? sunIcon() : moonIcon()
}

let themeTransition
function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark"
  localStorage.setItem(THEME_KEY, state.theme)
  themeTransition?.skipTransition()
  if (reduceMotion() || !document.startViewTransition) return applyTheme()

  // 以按钮中心为圆心，覆盖最远的视口角。连续点击时只保留最后一次切换。
  const { left, top, width, height } = $("[data-theme-toggle]").getBoundingClientRect()
  const x = left + width / 2
  const y = top + height / 2
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
  const root = document.documentElement
  root.style.setProperty("--theme-origin", `${x}px ${y}px`)
  root.style.setProperty("--theme-radius", `${Math.ceil(radius)}px`)
  const transition = document.startViewTransition(applyTheme)
  themeTransition = transition
  transition.ready.catch(() => {}) // 主动跳过时 ready 会被拒绝
  transition.finished.finally(() => {
    if (themeTransition === transition) themeTransition = null
  })
}

function sunIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.2"></circle><path d="M12 2.5v2.2M12 19.3v2.2M4.5 12H2.3M21.7 12h-2.2M5.6 5.6 4 4M20 20l-1.6-1.6M18.4 5.6 20 4M4 20l1.6-1.6"></path></svg>`
}

function moonIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 14.1A8.3 8.3 0 0 1 9.9 3.8 8.5 8.5 0 1 0 20.2 14.1Z"></path></svg>`
}

function reloadIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.3"></path><path d="M20 5v6h-6"></path></svg>`
}

function logoutIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3"></path><path d="M10 12h11M18 8l4 4-4 4"></path></svg>`
}

function powerIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v10M6.5 5.8a9 9 0 1 0 11 0"/></svg>`
}

async function forceReload() {
  if (!(await confirmDialog("强制重载", "确定强制重载页面吗？", "重载"))) return
  try {
    if (typeof caches !== "undefined") await Promise.all((await caches.keys()).map(key => caches.delete(key)))
    if (navigator.serviceWorker) {
      const registrations = await navigator.serviceWorker.getRegistrations()
      await Promise.all(registrations.map(registration => registration.unregister()))
    }
  } catch {}
  const url = new URL(location.href)
  url.searchParams.set("_", Date.now().toString(36))
  location.replace(url.toString())
}

async function logout() {
  const message = isDirty() || state.memory.noteDirty ? "当前有未保存的修改，退出后会丢失，确定退出登录吗？" : "退出后需要重新从机器人获取临时密钥才能登录，确定退出吗？"
  if (!(await confirmDialog("退出登录", message, "退出登录"))) return
  try {
    await api("/logout", { method: "POST" })
  } catch (err) {
    if (err.message !== "需要登录") {
      toast(err.message || "退出登录失败", "error")
      return
    }
  }
  state.data = null
  state.config = null
  state.name = null
  state.raw = null
  state.view = "home"
  state.search = ""
  state.dirty.clear()
  state.removals.clear()
  state.rawDirty = false
  state.dashboard = { ...state.dashboard, data: null, loading: false, error: "", filters: null, request: 0, loaded: false }
  state.kb = {
    ...state.kb,
    overview: null,
    loading: false,
    error: "",
    selectedId: "",
    docs: [],
    docsLoading: false,
    docsRequest: 0,
    file: null,
    url: "",
    query: "",
    topK: 5,
    search: null,
    searchLoading: false,
    searchRequest: 0,
    task: null,
    taskToken: 0,
    request: 0,
  }
  state.memory = { ...state.memory, overview: null, owners: [], ownerCursor: "", selectedKey: "", loading: false, error: "", request: 0, ownerRequest: 0, notes: [], stories: [], detail: null, detailRequest: 0, noteDirty: false, notesHasMore: false, storiesHasMore: false }
  const input = $("#config-search")
  if (input) input.value = ""
  $("#content").innerHTML = ""
  $("#config-groups").innerHTML = ""
  $("#sidebar-foot").innerHTML = ""
  showLogin()
}

function pluginDisplay(name) {
  if (!name) return "未识别插件"
  return name
    .replace(/-plugin$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, char => char.toUpperCase())
}

function groupIdFor(config) {
  if (!config) return ""
  if (config.group === "core") return "core"
  if (config.group === "extra") return "extra"
  return `plugin:${config.plugin || "unknown"}`
}

/** 配置导航采用统一的线条图标，文件全路径保留在标题和搜索中。 */
const navigationIcons = {
  bot: "M12 3v4M9 13v2m6-2v2M5 10a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3ZM2 12v4m20-4v4",
  group: "M15 20v-1a5 5 0 0 0-5-5H8a5 5 0 0 0-5 5v1M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7-7a3.5 3.5 0 0 1 0 7m2 3a5 5 0 0 1 3 5v1",
  other: "M12 3l8 3v5c0 5-4 8-8 10-4-2-8-5-8-10V6ZM9 12l2 2 4-5",
  server: "M5 4h14a2 2 0 0 1 2 2v4H3V6a2 2 0 0 1 2-2Zm-2 10h18v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM7 7h1m-1 10h1",
  renderer: "M4 4h16v16H4zM4 17l5-5 3 3 3-4 5 6M9 8h.1",
  db: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
  aigc: "M10 4Q9 12 2 13q7 1 8 8 1-7 8-8-7-1-8-9ZM18 2v6m-3-3h6",
  gsuid: "M9 15l6-6m-4-2 2-2a4.2 4.2 0 1 1 6 6l-2 2m-4 4-2 2a4.2 4.2 0 0 1-6-6l2-2",
  qqbot: "M4 17a9 8 0 1 1 4 2l-5 2ZM8 12h.1m4 0h.1m4 0h.1",
  maint_task: "M12 3a9 9 0 1 0 .1 0M12 7v5l4 2",
  file: "M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4",
}

// 切页时保留侧栏节点，让选中态自然过渡，并保留滚动位置和键盘焦点。
function syncActiveNavigation() {
  const current = consolePages[state.view]?.nav || state.view
  for (const [index, button] of [...document.querySelectorAll(".home-link")].entries()) {
    const active = button.id === (current === "knowledge" ? "kb" : current) + "-nav"
    if (active) button.parentElement.style.setProperty("--nav-index", index)
    button.classList.toggle("active", active)
    button.setAttribute("aria-current", active ? "page" : "false")
  }
  for (const item of document.querySelectorAll("#config-groups [data-name]")) {
    const active = state.view === "config" && item.dataset.name === state.name
    item.classList.toggle("active", active)
    item.setAttribute("aria-current", active ? "page" : "false")
  }
}

function renderSidebar() {
  if (!state.data) return
  const query = state.search.trim().toLowerCase()
  const matches = config => !query || `${config.label} ${config.name} ${config.plugin} ${config.file}`.toLowerCase().includes(query)

  const groups = []
  const core = state.data.configs.filter(config => config.group === "core")
  if (core.length) groups.push({ id: "core", label: "核心配置", items: core })
  const plugins = new Map()
  for (const config of state.data.configs) {
    if (config.group !== "plugin") continue
    const key = config.plugin || "unknown"
    if (!plugins.has(key)) plugins.set(key, { id: `plugin:${key}`, label: pluginDisplay(key), items: [] })
    plugins.get(key).items.push({ ...config, sidebarLabel: config.label.split(" · ").slice(1).join(" · ") || config.label })
  }
  groups.push(...[...plugins.values()].sort((a, b) => a.label.localeCompare(b.label, "zh-CN")))
  const extra = state.data.configs.filter(config => config.group === "extra")
  if (extra.length) groups.push({ id: "extra", label: "其他", items: extra })

  const html = groups
    .map(group => {
      const items = group.items.filter(matches)
      if (!items.length) return ""
      const open = query ? true : state.expanded.has(group.id)
      const panelId = `group-${group.id.replace(/[^A-Za-z0-9_-]/g, "-")}`
      return `<section class="config-group">
        <button class="group-toggle" type="button" data-group="${esc(group.id)}" aria-expanded="${open}" aria-controls="${panelId}"><span class="group-chevron"></span><span class="group-title">${esc(group.label)}</span><span class="group-count">${items.length}</span></button>
        <div class="group-items ${open ? "" : "collapsed"}" id="${panelId}"><div class="group-items-inner">${items
          .map(config => {
            return `<button class="config-item" type="button" data-name="${esc(config.name)}" title="${esc(config.file)}">
              <svg class="config-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${navigationIcons[config.name.replace(/^core:/, "")] || navigationIcons.file}"/></svg>
              <span class="config-meta"><span class="config-name">${esc(config.sidebarLabel || config.label)}</span></span>
            </button>`
          })
          .join("")}</div></div>
      </section>`
    })
    .join("")
  $("#config-groups").innerHTML = html || `<div class="sidebar-empty">${emptyIcon()}<p>${query ? `没有匹配 “${esc(state.search.trim())}” 的配置` : "没有可编辑的配置"}</p>${query ? `<button class="inline-button" type="button" data-action="clear-search">清除搜索</button>` : ""}</div>`
  syncActiveNavigation()
  syncSearchUI()
}

function renderFooter() {
  if (!state.data) return
  const { system, plugins, configs } = state.data
  const version = system.version ? ` · Yunzai v${esc(system.version)}` : ""
  $("#sidebar-foot").innerHTML = `
    <div class="status"><span class="status-dot"></span><span><span data-power-label></span>${version}</span></div>
    <div class="foot-meta">${plugins.length} 个插件 · ${configs.length} 个配置文件</div>
    <div class="foot-actions">
      <div class="foot-actions-group">
        <button class="icon-button" data-action="force-reload" type="button" aria-label="强制重载前端资源" title="强制重载前端资源">${reloadIcon()}</button>
        <button class="icon-button" data-action="logout" type="button" aria-label="退出登录" title="退出登录">${logoutIcon()}</button>
        <button class="icon-button" id="power-toggle" type="button" aria-label="电源" title="电源" aria-controls="power-menu" aria-expanded="false">${powerIcon()}</button>
        <div id="power-menu" role="group" aria-label="机器人电源" hidden>
          <button type="button" data-power="start"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 4 13 8-13 8Z"/></svg>开机</button>
          <button type="button" data-power="restart">${reloadIcon()}重启</button>
          <button type="button" data-power="stop">${powerIcon()}关机</button>
        </div>
      </div>
      <a href="https://github.com/kvcfdd/AIGC-Yunzai" target="_blank" rel="noreferrer">AIGC-Yunzai</a>
    </div>`
  updatePowerControls()
}

function setPowerMenu(open) {
  const menu = $("#power-menu")
  if (!menu || menu.hidden === !open) return
  menu.hidden = !open
  $("#power-toggle").setAttribute("aria-expanded", String(open))
  if (open) {
    enter(menu, { y: 8, duration: 180 })
    if (!powerBusy && state.data.power !== "restarting") schedulePowerCheck(0)
  }
}

function renderAll() {
  syncActiveNavigation()
  renderToolbar()
  renderContent()
  renderDirty()
}

function renderToolbar() {
  const config = state.config
  const home = state.view === "home"
  const kbView = state.view === "knowledge"
  const memoryView = state.view === "memory"
  const flat = isFlatView()
  document.querySelector(".toolbar")?.classList.toggle("is-home", flat)
  const title = home ? "运行概览" : state.view === "logs" ? "实时日志" : kbView ? "知识库" : memoryView ? "记忆管理" : consolePages[state.view]?.title || config?.label || "配置"
  $("#config-title").textContent = title
  $("#config-path").textContent = flat ? "" : config?.file || ""
  const pathRow = $("#config-path")?.closest(".path-row")
  if (pathRow) pathRow.hidden = flat
  const description = $("#config-description")
  if (description) {
    const text = home ? "系统状态、消息收发与 Token 用量统计" : state.view === "logs" ? "最近 500 条 · 日志等级可多选" : kbView ? "导入文档、混合检索与检索测试" : memoryView ? "查看和维护长期记忆便签与故事" : consolePages[state.view]?.description || config?.description || ""
    description.textContent = text
    description.title = text
    description.hidden = !text
  }
  const copy = $("#copy-path")
  if (copy) copy.hidden = flat || !config?.file
  $("#config-history").hidden = flat || !config?.file || config.special === "miao-help"
  const segmented = document.querySelector(".segmented")
  if (segmented) segmented.hidden = flat
  const save = $("#save")
  if (save) save.hidden = flat
  document.title = `${title} · Yunzai`
  if (flat) return
  segmented?.setAttribute("data-mode", state.mode)
  for (const button of document.querySelectorAll(".segmented [data-mode]")) {
    const active = button.dataset.mode === state.mode
    button.classList.toggle("active", active)
    button.setAttribute("aria-selected", String(active))
  }
  const sourceButton = document.querySelector('.segmented [data-mode="yaml"]')
  if (sourceButton) sourceButton.textContent = config?.special === "miao-help" ? "源码" : "YAML"
}

// 导航才触发入场，轮询和表单重绘保留当前画面。
function animateContentIn(title = true) {
  if (reduceMotion()) return
  if (title) enter($("#config-title"), { opacity: 0.6, y: 4, duration: 230 })
  if (state.view === "config") {
    enterCards(content().children, title ? 0 : state.mode === "form" ? -1 : 1)
    if (!$("#form-nav").hidden) enter($("#form-nav"), { opacity: 0.66, y: -4, duration: 220 })
  } else {
    enter(content(), { opacity: 0.55, y: 6 })
  }
}

let closeView

function renderContent() {
  closeView?.()
  closeView = null
  if (state.editorTarget) closeEditor()
  showFormNavigation(false)
  if (!state.data) {
    content().innerHTML = `<div class="empty">正在连接…</div>`
    return
  }
  if (state.view === "home") {
    renderDashboard()
    return
  }
  if (consolePages[state.view]) {
    closeView = showConsole(content(), state.view, { api, toast, navigate, esc, confirmDialog, data: state.data, reloadIcon })
    return
  }
  if (state.view === "logs") {
    closeView = showLogs(content(), API, showLogin)
    return
  }
  if (state.view === "knowledge") {
    renderKnowledge()
    return
  }
  if (state.view === "memory") {
    renderMemory()
    return
  }
  if (!state.config) {
    content().innerHTML = `<div class="empty">${emptyIcon()}<h2>没有配置文件</h2><p>在 config/default_config 或 config 下添加 YAML 后刷新。</p><button class="button" type="button" data-action="refresh-state">重新加载</button></div>`
    return
  }
  const overridable = state.config.file?.startsWith("plugins/") || state.config.file?.startsWith("data/")
  const skipWarnings = state.config.special === "miao-help" && state.mode === "form"
  const warnings = !skipWarnings && state.config.warning?.length ? `<div class="note-card warn">${warningIcon()}<div class="note-stack">${state.config.warning.map(item => `<p>${esc(item)}</p>`).join("")}</div></div>` : ""
  const note = state.config.special === "miao-help" ? "" : overridable ? `<div class="note-card warn">${warningIcon()}<p>插件更新可能覆盖此文件；修改后可能需要重启。</p></div>` : ""
  content().innerHTML = warnings + note + (state.mode === "yaml" ? renderRaw() : renderForm())
  if (state.mode === "form") showFormNavigation(true, state.dirty)
  state.newArrayItem = null
  if (state.config.special === "miao-help" && state.mode === "form") requestAnimationFrame(fitMiaoPreview)
}

const DASH_MAX_DAYS = 30
const DASH_CHANNELS = [
  { key: "main", label: "主模型", color: "var(--accent)" },
  { key: "ambient", label: "旁听", color: "var(--purple)" },
  { key: "multimodal", label: "多模态识别", color: "var(--cyan)" },
  { key: "subagent", label: "子代理", color: "var(--orange)" },
  { key: "worker", label: "后台任务", color: "var(--red)" },
  { key: "memory", label: "记忆整理", color: "var(--indigo)" },
  { key: "webui", label: "控制台测试", color: "var(--secondary)" },
  { key: "default", label: "其他", color: "var(--tertiary)" },
]
const DASH_CHANNEL_MAP = Object.fromEntries(DASH_CHANNELS.map(channel => [channel.key, channel]))

function dashDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function dashboardFilters() {
  if (!state.dashboard.filters) {
    const to = new Date()
    const from = new Date()
    from.setDate(from.getDate() - 6)
    state.dashboard.filters = { bot: "", from: dashDay(from), to: dashDay(to) }
  }
  return state.dashboard.filters
}

/** 起止日期最多 30 天；超出时保留结束日期前的 30 天 */
function dashClampFilters(filters) {
  const from = new Date(`${filters.from}T00:00:00`)
  const to = new Date(`${filters.to}T00:00:00`)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return
  if (from > to) {
    const fromValue = filters.from
    filters.from = filters.to
    filters.to = fromValue
  }
  const start = new Date(`${filters.from}T00:00:00`)
  const end = new Date(`${filters.to}T00:00:00`)
  const span = Math.round((end - start) / 86400000) + 1
  if (span > DASH_MAX_DAYS) {
    const clamped = new Date(end)
    clamped.setDate(clamped.getDate() - (DASH_MAX_DAYS - 1))
    filters.from = dashDay(clamped)
  }
}

function dashChannel(key) {
  return DASH_CHANNEL_MAP[key] || { key, label: key || "其他", color: "var(--tertiary)" }
}

function dashBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  const units = ["KB", "MB", "GB", "TB"]
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
}

function dashDuration(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0))
  const days = Math.floor(value / 86400)
  const hours = Math.floor((value % 86400) / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  if (hours) return `${hours} 小时 ${minutes} 分`
  if (minutes) return `${minutes} 分`
  return `${value} 秒`
}

function dashCompact(value) {
  const number = Number(value) || 0
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}m`
  if (number >= 1000) return `${(number / 1000).toFixed(number >= 10_000 ? 0 : 1)}k`
  if (number > 0 && number < 10) return String(Math.round(number * 10) / 10)
  return String(Math.round(number))
}

function dashNiceMax(value) {
  const number = Math.max(1, Number(value) || 1)
  const power = Math.pow(10, Math.floor(Math.log10(number)))
  const normalized = number / power
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10
  return step * power
}

function dashPercent(value, total) {
  if (!total) return 0
  return Math.max(0, Math.min(100, (Number(value) / Number(total)) * 100))
}

function dashLegend(items) {
  return `<div class="chart-legend">${items.map(item => `<span class="chart-legend-item"><i style="background:${item.color}"></i>${esc(item.label)}</span>`).join("")}</div>`
}

function dashLineChart(series, defs) {
  const width = 488
  const height = 208
  const pad = { left: 43, right: 20, top: 16, bottom: 30 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const max = dashNiceMax(Math.max(1, ...series.flatMap(item => defs.map(def => Number(item[def.key]) || 0))))
  const x = index => (series.length <= 1 ? pad.left + plotW / 2 : pad.left + (index * plotW) / (series.length - 1))
  const y = value => pad.top + plotH - (value / max) * plotH
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map(part => {
      const value = max * part
      return `<line x1="${pad.left}" y1="${y(value)}" x2="${width - pad.right}" y2="${y(value)}" class="dash-grid-line"/><text x="${pad.left - 8}" y="${y(value) + 3.5}" text-anchor="end" class="dash-axis-text">${dashCompact(value)}</text>`
    })
    .join("")
  const labelStep = Math.max(1, Math.ceil(series.length / 7))
  const xLabels = series.map((item, index) => ((index % labelStep === 0 && index <= series.length - 1 - labelStep) || index === series.length - 1 ? `<text x="${x(index)}" y="${height - 7}" text-anchor="middle" class="dash-axis-text">${esc(item.date.slice(5))}</text>` : "")).join("")
  const pointsFor = (def, item, index) => `${x(index)},${y(Number(item[def.key]) || 0)}`
  const areas = defs
    .map((def, i) => {
      if (!series.length) return ""
      const line = `M${series.map((item, index) => pointsFor(def, item, index)).join(" L")}`
      const area = `${line} L${x(series.length - 1)},${pad.top + plotH} L${x(0)},${pad.top + plotH} Z`
      return `<defs><linearGradient id="fade-${i}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${def.color}" stop-opacity=".20"/><stop offset="1" stop-color="${def.color}" stop-opacity=".01"/></linearGradient></defs><path d="${area}" fill="url(#fade-${i})" pointer-events="none"/>`
    })
    .join("")
  const lines = defs
    .map(def => {
      if (!series.length) return ""
      const line = `M${series.map((item, index) => pointsFor(def, item, index)).join(" L")}`
      return `<path d="${line}" fill="none" style="stroke:${def.color};pointer-events:none" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"></path>`
    })
    .join("")
  const dots = defs.map(def => series.map((item, index) => `<circle cx="${x(index)}" cy="${y(Number(item[def.key]) || 0)}" r="3.5" style="fill:${def.color};stroke:var(--card)"><title>${esc(item.date)} ${esc(def.label)}：${fmtNum(item[def.key])}</title></circle>`).join("")).join("")
  return `<svg class="dash-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="趋势图">${grid}${xLabels}<g class="dash-series">${areas}${lines}</g><g class="dash-dots">${dots}</g></svg>`
}

function dashStackedBars(series, channels) {
  const width = 488
  const height = 208
  const pad = { left: 43, right: 20, top: 16, bottom: 30 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom
  const active = channels.filter(channel => channel.total > 0)
  const totalFor = item => active.reduce((sum, channel) => sum + (Number(item.channels?.[channel.channel]?.input) || 0) + (Number(item.channels?.[channel.channel]?.output) || 0), 0)
  const max = dashNiceMax(Math.max(1, ...series.map(totalFor)))
  const slot = series.length ? plotW / series.length : plotW
  const barW = Math.max(3, Math.min(34, slot * 0.56))
  const x = index => pad.left + slot * index + (slot - barW) / 2
  const y = value => pad.top + plotH - (value / max) * plotH
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map(part => {
      const value = max * part
      return `<line x1="${pad.left}" y1="${y(value)}" x2="${width - pad.right}" y2="${y(value)}" class="dash-grid-line"/><text x="${pad.left - 8}" y="${y(value) + 3.5}" text-anchor="end" class="dash-axis-text">${dashCompact(value)}</text>`
    })
    .join("")
  const labelStep = Math.max(1, Math.ceil(series.length / 7))
  const xLabels = series.map((item, index) => ((index % labelStep === 0 && index <= series.length - 1 - labelStep) || index === series.length - 1 ? `<text x="${x(index) + barW / 2}" y="${height - 7}" text-anchor="middle" class="dash-axis-text">${esc(item.date.slice(5))}</text>` : "")).join("")
  const bars = series
    .map((item, index) => {
      let base = pad.top + plotH
      const rects = active
        .map(channel => {
          const bucket = item.channels?.[channel.channel] || {}
          const value = (Number(bucket.input) || 0) + (Number(bucket.output) || 0)
          if (!value) return ""
          const barHeight = (value / max) * plotH
          base -= barHeight
          return `<rect x="${x(index)}" y="${base}" width="${barW}" height="${Math.max(0.5, barHeight)}" rx="1.5" style="fill:${dashChannel(channel.channel).color}"><title>${esc(item.date)} ${esc(dashChannel(channel.channel).label)}：${fmtNum(value)}</title></rect>`
        })
        .join("")
      return rects ? `<g class="dash-stack" style="--i:${index}">${rects}</g>` : ""
    })
    .join("")
  return `<svg class="dash-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Token 类型趋势">${grid}${xLabels}${bars}</svg>`
}

function dashDonut(channels) {
  const items = channels.filter(channel => channel.total > 0)
  const total = items.reduce((sum, channel) => sum + channel.total, 0)
  const radius = 54
  const circumference = 2 * Math.PI * radius
  let offset = 0
  const segments = items
    .map(channel => {
      const fraction = total ? channel.total / total : 0
      const dash = `${fraction * circumference} ${circumference}`
      const rotation = offset * 360 - 90
      offset += fraction
      return `<circle cx="70" cy="70" r="${radius}" fill="none" stroke-width="15" stroke-dasharray="${dash}" transform="rotate(${rotation} 70 70)" style="stroke:${dashChannel(channel.channel).color}"><title>${esc(dashChannel(channel.channel).label)}：${fmtNum(channel.total)}</title></circle>`
    })
    .join("")
  return `<svg class="dash-donut" viewBox="0 0 140 140" role="img" aria-label="Token 类型分布">
    <circle cx="70" cy="70" r="${radius}" fill="none" stroke-width="15" class="dash-donut-track"></circle>
    ${segments}
    <text x="70" y="66" text-anchor="middle" class="dash-donut-value">${dashCompact(total)}</text>
    <text x="70" y="84" text-anchor="middle" class="dash-donut-label">Token</text>
  </svg>`
}

function dashEmpty(text) {
  return `<div class="dash-empty"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="M4 5v22h24M9 21l6-8 5 4 8-10M21 7h7v7"/></svg>${esc(text)}</div>`
}

let powerTimer
let powerBusy = false
let restartDeadline = 0

function updatePowerControls() {
  if (!state.data) return
  const status = state.data.power || (state.data.system.online ? "running" : "offline")
  const labels = { running: "在线", stopped: "已关机", restarting: "重启中", offline: "离线", disconnected: "连接中断" }
  for (const label of document.querySelectorAll("[data-power-label]")) {
    label.textContent = labels[status]
    label.classList.toggle("online", status === "running")
  }
  $(".status-dot")?.classList.toggle("online", status === "running")
  for (const button of document.querySelectorAll("[data-power]")) {
    const action = button.dataset.power
    button.disabled = powerBusy || !["running", "stopped"].includes(status) || (action === "start" && status === "running") || (action === "stop" && status === "stopped")
  }
}

// 开关机也能由聊天命令和定时任务触发。重启后核对进程启动时间，避免把旧进程的响应当作成功。
function schedulePowerCheck(delay) {
  clearTimeout(powerTimer)
  if (!state.data?.power || !$("#gate").hidden) return
  const current = state.data
  const restarting = current.power === "restarting"
  const timer = setTimeout(
    async () => {
      if (!restarting && (document.hidden || (state.view !== "home" && !powerMenuOpen()))) return schedulePowerCheck()
      try {
        const data = await api("/power", { signal: AbortSignal.timeout(4000) })
        if (timer !== powerTimer || current !== state.data) return
        const changed = data.instance !== current.instance
        current.power = data.power
        current.instance = data.instance
        if (restarting && data.power !== "restarting") toast(changed ? "重启完成" : "重启失败，请检查日志", changed ? "success" : "error")
        if (changed && state.view === "home") loadDashboard()
      } catch {
        if (timer !== powerTimer || current !== state.data) return
        if (!restarting || Date.now() > restartDeadline) current.power = "disconnected"
      }
      if (timer !== powerTimer || current !== state.data) return
      updatePowerControls()
      schedulePowerCheck()
    },
    delay ?? (restarting ? 1200 : 5000),
  )
  powerTimer = timer
}

async function changePower(action) {
  const current = state.data
  if (powerBusy || !current) return
  if (action === "stop" && !(await confirmDialog("确认关机？", "将暂停普通插件处理消息。控制台和定时任务继续运行，可在此开机或发送 #开机。", "关机"))) return
  if (action === "restart" && !(await confirmDialog("确认重启？", "正在执行的任务可能中断。控制台会自动重连，重启后保留当前开关机状态。", "重启"))) return
  powerBusy = true
  clearTimeout(powerTimer)
  powerTimer = null
  updatePowerControls()
  try {
    const data = await api("/power", { method: "POST", body: { action }, signal: AbortSignal.timeout(10000) })
    if (current !== state.data) return
    current.power = data.power
    current.instance = data.instance
    if (action === "restart") restartDeadline = Date.now() + 60000
    toast({ restart: "正在重启，等待重新连接…", start: "已开机", stop: "已关机" }[action])
  } catch (err) {
    toast(err.message, "error")
  } finally {
    powerBusy = false
    updatePowerControls()
    schedulePowerCheck(1000)
  }
}

function dashOverview(data) {
  const system = data?.system || state.data.system
  const busy = !data && state.dashboard.loading
  return `
    <section class="dash-overview">
      <header><h2>运行状态</h2><span class="dash-state" data-power-label role="status"></span></header>
      <div class="dash-metrics dash-metrics-strip"${busy ? ' aria-busy="true" aria-hidden="true"' : ""}>
        <div class="dash-metric"><span>Yunzai 版本</span><strong>${system.version ? `v${esc(system.version)}` : "-"}</strong></div>
        <div class="dash-metric"><span>进程运行</span><strong>${dashDuration(system.uptime?.process)}</strong></div>
        <div class="dash-metric"><span>系统运行</span><strong>${dashDuration(system.uptime?.system)}</strong></div>
        <div class="dash-metric"><span>Node.js</span><strong>${esc(system.node || "-")}</strong></div>
        <div class="dash-metric"><span>群 / 好友</span><strong>${fmtNum(system.counts?.groups)} / ${fmtNum(system.counts?.friends)}</strong></div>
      </div>
    </section>`
}

/** 小图使用与趋势图相同的逐日数据，单日统计仅展示数值。 */
function dashKpi(label, key, total, series, icon) {
  const values = series.map(day => Number(day[key]) || 0)
  const max = Math.max(0, ...values)
  let plot = ""
  if (max && values.length > 1) {
    const points = values.map((value, i) => `${((i * 100) / (values.length - 1)).toFixed(2)},${(31 - (27 * value) / max).toFixed(2)}`).join(" ")
    plot = `<svg class="dash-spark" viewBox="0 0 100 36" aria-hidden="true" preserveAspectRatio="none">
      <defs><linearGradient id="spark-${key}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
      <polygon points="0,36 ${points} 100,36" fill="url(#spark-${key})"/>
      <polyline points="${points}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" vector-effect="non-scaling-stroke"/>
    </svg>`
  }
  const value = fmtNum(total)
  return `<article class="dash-kpi ${key}">
    <div class="dash-kpi-label"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon}"/></svg>${label}</div>
    <div class="dash-kpi-main"><strong title="${value}">${value.length > 10 ? dashCompact(total) : value}</strong>${plot}</div>
  </article>`
}

function dashGeetest(data, days) {
  if (!data) return ""
  const { totals, series } = data
  if (!totals.total) return '<section class="card"><header class="card-head geetest-head"><h2>过码统计</h2><span>所选日期暂无过码记录</span></header></section>'

  const rate = item => `${fmtNum(dashPercent(item.success, item.total).toFixed(1))}%`
  const time = ms => (ms >= 1000 ? `${fmtNum(ms / 1000)} <span>秒</span>` : `${fmtNum(Math.round(ms * 10) / 10)} <span>ms</span>`)
  const summary = `
    <span><h2>过码统计</h2><p>全部机器人 · 共 ${fmtNum(totals.total)} 次</p></span>
    <span class="geetest-metrics">
      <span class="geetest-rate" style="--rate:${rate(totals)}"><span>成功率<strong>${rate(totals)}</strong></span></span>
      <span><span class="dash-channel"><i style="background:var(--accent)"></i>成功次数</span><strong>${fmtNum(totals.success)}</strong></span>
      <span><span class="dash-channel"><i style="background:var(--red)"></i>失败次数</span><strong>${fmtNum(totals.failed)}</strong></span>
      <span>平均耗时<strong>${time(totals.averageMs)}</strong></span>
    </span>`
  if (days === 1) return `<section class="card"><header class="card-head geetest-head">${summary}</header></section>`

  const rows = [...series]
    .reverse()
    .map(item => `<tr><td>${esc(item.date)}</td><td>${rate(item)}</td><td>${fmtNum(item.success)}</td><td>${fmtNum(item.failed)}</td><td>${time(item.averageMs)}</td></tr>`)
    .join("")
  return `<details class="card section-card" data-section-key="geetest" ${state.openSections.has("geetest") ? "open" : ""}>
    <summary class="card-head section-head geetest-head">${summary}<span class="geetest-more">每日明细<span class="section-chevron"></span></span></summary>
    <div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>日期</th><th>成功率</th><th>成功</th><th>失败</th><th>平均耗时</th></tr></thead><tbody>${rows}</tbody></table></div>
  </details>`
}

function dashboardBody(data) {
  if (!data) return ""
  const tokens = data.tokens?.totals || { input: 0, output: 0, cacheHit: 0, total: 0 }
  const channels = data.tokens?.channels || []
  const system = data.system || {}
  const activeChannels = channels.filter(channel => channel.total > 0)
  const rangeLabel = data.range ? (data.range.from === data.range.to ? data.range.from : `${data.range.from} ~ ${data.range.to}`) : ""

  const messageSeries = data.messages?.series || []
  const tokenSeries = data.tokens?.series || []
  const hasMessageData = messageSeries.some(item => (Number(item.received) || 0) + (Number(item.sent) || 0) > 0)
  const daily = new Map()
  for (const item of messageSeries) daily.set(item.date, { ...(daily.get(item.date) || {}), ...item })
  for (const item of tokenSeries) daily.set(item.date, { ...(daily.get(item.date) || {}), ...item })
  const dailyRows = [...daily.values()]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(item => `<tr><td>${esc(item.date)}</td><td>${fmtNum(item.received)}</td><td>${fmtNum(item.sent)}</td><td>${fmtNum(item.input)}</td><td>${fmtNum(item.output)}</td><td>${fmtNum(item.cacheHit)}</td></tr>`)
    .join("")

  const channelRows = channels.length ? channels.map(channel => `<tr><td><span class="dash-channel"><i style="background:${dashChannel(channel.channel).color}"></i>${esc(dashChannel(channel.channel).label)}</span></td><td>${fmtNum(channel.input)}</td><td>${fmtNum(channel.output)}</td><td>${fmtNum(channel.cacheHit)}</td><td>${fmtNum(channel.total)}</td></tr>`).join("") : `<tr><td colspan="5" class="dash-table-empty">暂无 Token 数据</td></tr>`

  const cpu = system.cpu || {}
  const memory = system.memory || {}
  const processMemory = memory.process || {}
  const db = system.db || {}
  const load = Array.isArray(cpu.load) ? cpu.load.map(value => Number(value).toFixed(2)).join(" / ") : "-"

  const resources = `
    <section class="card">
      <header class="card-head"><h2>系统资源</h2><p>${esc(system.platform || "")} ${esc(system.arch || "")}${system.hostname ? ` · ${esc(system.hostname)}` : ""}</p></header>
      <div class="dash-resource dash-resource-grid">
        <div class="dash-resource-row"><div class="dash-resource-head"><span>CPU</span><strong>${cpu.usage == null ? "-" : `${cpu.usage.toFixed(1)}%`}</strong></div><div class="dash-bar"><i style="width:${cpu.usage == null ? 0 : Math.min(100, cpu.usage)}%"></i></div><div class="dash-resource-meta">${esc(cpu.model || "未知")} · ${fmtNum(cpu.cores)} 核 · Load ${esc(load)}</div></div>
        <div class="dash-resource-row"><div class="dash-resource-head"><span>系统内存</span><strong>${memory.usage == null ? "-" : `${Number(memory.usage).toFixed(1)}%`}</strong></div><div class="dash-bar"><i style="width:${memory.usage == null ? 0 : Math.min(100, memory.usage)}%"></i></div><div class="dash-resource-meta">${dashBytes(memory.used)} / ${dashBytes(memory.total)}</div></div>
        <div class="dash-resource-row"><div class="dash-resource-head"><span>进程内存</span><strong>${dashBytes(processMemory.rss)}</strong></div><div class="dash-bar"><i style="width:${dashPercent(processMemory.heapUsed, processMemory.heapTotal)}%"></i></div><div class="dash-resource-meta">Heap ${dashBytes(processMemory.heapUsed)} / ${dashBytes(processMemory.heapTotal)} · External ${dashBytes(processMemory.external)}</div></div>
        <div class="dash-resource-row"><div class="dash-resource-head"><span>数据目录</span><strong>${dashBytes(db.size)}</strong></div><div class="dash-resource-meta">${esc(db.file || "")}${db.wal ? ` · WAL ${dashBytes(db.wal)}` : ""}</div></div>
      </div>
    </section>`

  return `
    <div class="dash-kpis">
      ${dashKpi("接收消息", "received", data.messages?.totals?.received, messageSeries, "M4 12v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M12 3v12m-5-5 5 5 5-5")}
      ${dashKpi("发送消息", "sent", data.messages?.totals?.sent, messageSeries, "M3 11 21 3l-7 18-3-7-8-3Zm8 3L21 3")}
      ${dashKpi("输入 Token", "input", tokens.input, tokenSeries, "M10 5V3h10v18H10v-2M3 12h12m-4-4 4 4-4 4")}
      ${dashKpi("输出 Token", "output", tokens.output, tokenSeries, "M13 6V3H4v18h9v-3M9 12h12m-4-4 4 4-4 4")}
    </div>
    ${dashGeetest(data.geetest, data.range?.days)}
    <div class="dash-grid dash-trends">
    <section class="card dash-chart-card">
      <header class="card-head dash-chart-head">
        <div><h2>消息收发</h2><p>${esc(rangeLabel)}</p></div>
        ${dashLegend([
          { label: "接收", color: "var(--accent)" },
          { label: "发送", color: "var(--indigo)" },
        ])}
      </header>
      <div class="dash-chart">${
        hasMessageData
          ? dashLineChart(messageSeries, [
              { key: "received", label: "接收", color: "var(--accent)" },
              { key: "sent", label: "发送", color: "var(--indigo)" },
            ])
          : dashEmpty("暂无消息数据")
      }</div>
    </section>

    <section class="card dash-chart-card">
      <header class="card-head dash-chart-head">
        <div><h2>Token 用量趋势</h2><p>${esc(rangeLabel)} · 按调用类型堆叠</p></div>
        ${dashLegend(activeChannels.length ? activeChannels.map(channel => dashChannel(channel.channel)) : [{ label: "暂无数据", color: "var(--tertiary)" }])}
      </header>
      <div class="dash-chart">${tokenSeries.length && activeChannels.length ? dashStackedBars(tokenSeries, activeChannels) : dashEmpty("暂无 Token 数据")}</div>
    </section>

    </div>
    ${cachePanel(data.tokens || {}, esc, dashChannel, fmtNum)}
    ${resources}
    <div class="dash-grid">
      <section class="card dash-token-card">
        <header class="card-head"><h2>Token 类型分布</h2><p>输入 + 输出 Token</p></header>
        <div class="dash-donut-wrap">
          ${dashDonut(activeChannels)}
          <div class="dash-channel-list">${activeChannels.length ? activeChannels.map(channel => `<div class="dash-channel-row"><span class="dash-channel"><i style="background:${dashChannel(channel.channel).color}"></i>${esc(dashChannel(channel.channel).label)}</span><span>${fmtNum(channel.total)}</span><span class="dash-channel-pct">${dashPercent(channel.total, tokens.total).toFixed(1)}%</span></div>`).join("") : dashEmpty("暂无数据")}</div>
        </div>
      </section>
      <section class="card">
        <header class="card-head"><h2>Token 类型明细</h2><p>缓存命中已包含在输入中</p></header>
        <div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>类型</th><th>输入</th><th>输出</th><th>缓存命中</th><th>合计</th></tr></thead><tbody>${channelRows}</tbody></table></div>
      </section>
    </div>

    <section class="card">
      <header class="card-head"><h2>每日明细</h2><p>${esc(rangeLabel)}</p></header>
      <div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>日期</th><th>接收</th><th>发送</th><th>输入 Token</th><th>输出 Token</th><th>缓存命中</th></tr></thead><tbody>${dailyRows || `<tr><td colspan="6" class="dash-table-empty">暂无数据</td></tr>`}</tbody></table></div>
    </section>

  `
}

function renderDashboard() {
  const filters = dashboardFilters()
  content().innerHTML = `
    <div class="dashboard">
      ${dashOverview(state.dashboard.data)}
      <section class="dash-filter-card">
        <h2>用量统计</h2>
        <label class="dash-field"><span>机器人</span><select id="dash-bot"></select></label>
        <div class="dash-dates" role="group" aria-label="统计日期范围">
        <label class="dash-field"><span>开始日期</span><input id="dash-from" title="开始日期，最多查询 ${DASH_MAX_DAYS} 天" type="date" value="${esc(filters.from)}" /></label>
        <label class="dash-field"><span>结束日期</span><input id="dash-to" title="结束日期，最多查询 ${DASH_MAX_DAYS} 天" type="date" value="${esc(filters.to)}" /></label>
        </div>
        <div class="dash-presets" role="group" aria-label="快捷日期">
          <button type="button" data-dash-days="0">今天</button>
          <button type="button" data-dash-days="7">近 7 天</button>
          <button type="button" data-dash-days="30">近 30 天</button>
        </div>
        <button id="dash-refresh" class="button" type="button" title="刷新统计">${reloadIcon()}</button>
      </section>
      <div id="dash-results"></div>
    </div>`
  bindDashboard()
  updateDashboard()
  if (!state.dashboard.loaded && !state.dashboard.loading) loadDashboard()
}

// 刷新期间保留筛选控件和已有图表，避免焦点丢失或动画重播。
function updateDashboard() {
  const { data, loading, error } = state.dashboard
  const filters = dashboardFilters()
  const refresh = $("#dash-refresh")
  refresh.disabled = loading
  refresh.setAttribute("aria-label", loading ? "刷新中" : "刷新统计")
  const days = filters.to === dashDay() ? Math.round((Date.parse(filters.to) - Date.parse(filters.from)) / 86400000) + 1 : 0
  for (const button of document.querySelectorAll("[data-dash-days]")) {
    button.setAttribute("aria-pressed", String(days === (Number(button.dataset.dashDays) || 1)))
  }
  $("#dash-from").value = filters.from
  $("#dash-to").value = filters.to

  const results = $("#dash-results")
  results.setAttribute("aria-busy", String(loading))
  if (loading && results.childElementCount) return
  const select = $("#dash-bot")
  const bots = state.data?.bots?.length ? state.data.bots : data?.system?.bots || []
  select.replaceChildren(
    new Option("全部机器人", ""),
    ...bots.map(item => {
      const id = String(item.self_id ?? "")
      return new Option(item.nickname ? `${item.nickname} · ${id}` : id, id)
    }),
  )
  if (filters.bot) select.value = filters.bot
  if (data?.generated_at) $("#config-description").textContent = `最近更新于 ${new Date(data.generated_at).toLocaleTimeString("zh-CN", { hour12: false })}`
  $(".dash-overview").outerHTML = dashOverview(data)
  updatePowerControls()
  const warning = error ? `<div class="note-card warn">${warningIcon()}<p>${esc(error)}</p></div>` : ""
  results.innerHTML = warning + (loading && !data ? '<div class="dash-loading"><span></span><span></span><span></span><span></span></div>' : dashboardBody(data))
  if (data) bindCachePanel(results, data.tokens || {}, esc, fmtNum)
}

function bindDashboard() {
  const root = content()
  root.querySelector("#dash-bot")?.addEventListener("change", event => {
    dashboardFilters().bot = event.target.value
    loadDashboard()
  })
  const from = root.querySelector("#dash-from")
  const to = root.querySelector("#dash-to")
  const applyRange = () => {
    const filters = dashboardFilters()
    if (from?.value) filters.from = from.value
    if (to?.value) filters.to = to.value
    dashClampFilters(filters)
    if (from) from.value = filters.from
    if (to) to.value = filters.to
    loadDashboard()
  }
  from?.addEventListener("change", applyRange)
  to?.addEventListener("change", applyRange)
  root.querySelectorAll("[data-dash-days]").forEach(button => {
    button.addEventListener("click", () => {
      const days = Number(button.dataset.dashDays)
      const filters = dashboardFilters()
      const end = new Date()
      const start = new Date()
      start.setDate(start.getDate() - (days > 0 ? days - 1 : 0))
      filters.from = dashDay(start)
      filters.to = dashDay(end)
      dashClampFilters(filters)
      loadDashboard()
    })
  })
  root.querySelector("#dash-refresh")?.addEventListener("click", () => loadDashboard())
}

async function loadDashboard() {
  if (state.view !== "home") return
  const filters = dashboardFilters()
  const firstLoad = !state.dashboard.data
  const request = ++state.dashboard.request
  const powerBefore = state.data.power
  state.dashboard.loading = true
  state.dashboard.error = ""
  updateDashboard()
  const params = new URLSearchParams({ from: filters.from, to: filters.to })
  if (filters.bot) params.set("bot", filters.bot)
  try {
    const data = await api(`/dashboard?${params.toString()}`)
    if (request !== state.dashboard.request) return
    if (data.power && !powerBusy && powerBefore !== "restarting" && powerBefore === state.data.power) state.data.power = data.power
    state.dashboard.data = data
    state.dashboard.loaded = true
  } catch (err) {
    if (request !== state.dashboard.request) return
    state.dashboard.error = err.message
  } finally {
    if (request !== state.dashboard.request) return
    state.dashboard.loading = false
    if (state.view === "home") {
      const dashboard = content().querySelector(".dashboard")
      dashboard.classList.remove("dash-reveal", "dash-update")
      updateDashboard()
      if (!state.dashboard.error && !reduceMotion()) dashboard.classList.add(firstLoad ? "dash-reveal" : "dash-update")
    }
  }
}

function readRoute() {
  const key = location.hash.slice(1)
  if (key.startsWith("config/")) {
    try {
      const name = decodeURIComponent(key.slice(7))
      if (state.data.configs.some(item => item.name === name)) return { name }
    } catch {}
  }
  return ["logs", "knowledge", "memory"].includes(key) || Object.hasOwn(consolePages, key) ? key : "home"
}

function currentHash() {
  if (state.view === "config") return "#config/" + encodeURIComponent(state.name)
  return state.view === "home" ? "" : "#" + state.view
}

function rememberPage(replace = false) {
  const hash = currentHash()
  if (hash !== location.hash) history[replace ? "replaceState" : "pushState"](null, "", location.pathname + location.search + hash)
}

async function navigate(target, historyMove = false, initial = false) {
  try {
    if ($("#save").classList.contains("is-saving")) return false
    const view = target.name ? "config" : target
    const same = !initial && state.view === view && (view !== "config" || state.name === target.name)
    const id = beginNavigation()
    if (same && !["knowledge", "memory", "home"].includes(view)) {
      setSidebar(false)
      return true
    }
    if (!initial && isDirty() && !(await confirmDialog("放弃未保存的修改？", "当前配置有未保存的修改，切换后会丢失。", "放弃修改"))) return false
    if (!initial && !(await confirmMemoryDiscard())) return false
    if (id !== navigationId) return false
    if (view === "config") {
      if (!(await loadConfig(target.name))) return false
    } else {
      state.dirty.clear()
      state.removals.clear()
      state.rawDirty = false
      state.view = view
      if (!same) renderAll()
      if (view === "knowledge") loadKnowledge()
      if (view === "memory") loadMemory()
      if (view === "home" && !state.dashboard.loading && (same || state.dashboard.loaded)) loadDashboard()
    }
    setSidebar(false)
    if (!same) {
      window.scrollTo(0, 0)
      if (!initial) animateContentIn()
    }
    if (!historyMove) rememberPage()
    return true
  } catch (err) {
    if (initial) throw err
    toast(err.message, "error")
    return false
  } finally {
    if (historyMove) rememberPage(true)
  }
}

async function loadKnowledge() {
  const request = ++state.kb.request
  state.kb.loading = true
  state.kb.error = ""
  if (state.view === "knowledge") renderContent()
  try {
    const data = await api("/kb")
    if (request !== state.kb.request) return
    state.kb.overview = data
    const ids = (data.kbs || []).map(item => item.id)
    if (!ids.includes(state.kb.selectedId)) {
      state.kb.selectedId = ids[0] || ""
      state.kb.docs = []
      state.kb.search = null
      state.kb.searchRequest++
      state.kb.task = null
      state.kb.taskToken++
    }
    if (state.kb.selectedId) await loadKbDocs(state.kb.selectedId)
    else {
      state.kb.docs = []
      state.kb.docsLoading = false
    }
  } catch (err) {
    if (request !== state.kb.request) return
    state.kb.error = err.message
  } finally {
    if (request === state.kb.request) {
      state.kb.loading = false
      if (state.view === "knowledge") renderContent()
    }
  }
}

async function loadKbDocs(id) {
  const request = ++state.kb.docsRequest
  state.kb.docsLoading = true
  if (state.view === "knowledge") renderContent()
  try {
    const data = await api(`/kb/${encodeURIComponent(id)}/documents`)
    if (request !== state.kb.docsRequest) return
    state.kb.docs = data.documents || []
  } catch (err) {
    if (request === state.kb.docsRequest) state.kb.error = err.message
  } finally {
    if (request === state.kb.docsRequest) {
      state.kb.docsLoading = false
      if (state.view === "knowledge") renderContent()
    }
  }
}

async function selectKb(id) {
  if (!id || state.kb.selectedId === id) return
  state.kb.selectedId = id
  state.kb.docs = []
  state.kb.search = null
  state.kb.searchRequest++
  state.kb.file = null
  state.kb.task = null
  state.kb.taskToken++
  state.kb.error = ""
  renderContent()
  await loadKbDocs(id)
}

function kbTime(value) {
  const date = new Date(Number(value) || Date.now())
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { hour12: false })
}

function renderKbTask(task) {
  if (!task) return ""
  const labels = { queued: "排队中", running: "处理中", done: "已完成", error: "失败" }
  const label = labels[task.status] || task.status || ""
  const progress = Math.max(0, Math.min(100, Number(task.progress) || 0))
  const stage = task.stage && task.status !== "done" && task.status !== "error" && task.stage !== label ? ` · ${esc(task.stage)}` : ""
  return `<div class="kb-task-card ${task.status === "error" ? "error" : ""}">
    <div class="kb-task-line"><span>${esc(label)}${stage}${task.label ? ` · ${esc(task.label)}` : ""}</span><span>${task.status === "error" ? "" : `${progress}%`}</span></div>
    ${task.status === "error" ? `<p>${esc(task.error || "未知错误")}</p>` : `<div class="kb-progress"><span style="width:${progress}%"></span></div>`}
  </div>`
}

function renderKbSearch(search) {
  if (!search) return ""
  if (search.error) return `<div class="note-card warn">${warningIcon()}<p>${esc(search.error)}</p></div>`
  if (!search.results?.length) return `<p class="kb-empty">没有找到相关内容</p>`
  return `<div class="kb-results">${search.results
    .map(
      item => `<article class="kb-hit">
        <header><span>${esc(item.kb_name)} / ${esc(item.doc_name)}</span><span class="kb-score">${(Number(item.score || 0) * 100).toFixed(1)}%</span></header>
        ${item.heading ? `<p class="kb-hit-heading">${esc(item.heading)}</p>` : ""}
        <p class="kb-hit-content">${esc(item.content)}</p>
      </article>`,
    )
    .join("")}</div>`
}

function renderKnowledge() {
  const kb = state.kb
  if (!state.data) return
  if (kb.loading && !kb.overview) {
    content().innerHTML = `<div class="empty"><h2>正在加载知识库…</h2></div>`
    return
  }
  if (kb.error && !kb.overview) {
    content().innerHTML = `<div class="empty"><h2>无法加载知识库</h2><p>${esc(kb.error)}</p><button class="button" type="button" data-kb-action="refresh">重试</button></div>`
    return
  }

  const overview = kb.overview || { enabled: false, mode: "tool", embedding: false, kbs: [] }
  const selected = overview.kbs.find(item => item.id === kb.selectedId) || null
  const auto = overview.mode === "auto"
  const notice = !overview.enabled ? `<div class="note-card warn">${warningIcon()}<p>可以管理文档。启用知识库后，模型才能使用这些内容。 <button type="button" class="settings-link" data-setting="knowledge.enable">前往知识库设置 ↗</button></p></div>` : !overview.embedding ? `<div class="note-card warn">${warningIcon()}<p>当前仅支持关键词检索。启用向量模型后可使用语义检索。 <button type="button" class="settings-link" data-setting="embeddings.enable">前往向量设置 ↗</button></p></div>` : ""

  const rows = overview.kbs.length
    ? overview.kbs
        .map(
          item => `<button class="kb-item ${item.id === kb.selectedId ? "active" : ""}" type="button" data-kb-select="${esc(item.id)}">
            <span class="kb-item-main"><span class="kb-item-name">${esc(item.name)}</span><span class="kb-item-desc">${esc(item.description || "无描述")}</span></span>
            <span class="kb-item-stats">${fmtNum(item.doc_count)} 文档 · ${fmtNum(item.chunk_count)} 块${item.vector_count ? ` · ${fmtNum(item.vector_count)} 向量` : ""}</span>
          </button>`,
        )
        .join("")
    : `<div class="kb-empty kb-start"><svg viewBox="0 0 32 32" aria-hidden="true"><path d="m3 9 13-6 13 6-13 6ZM3 16l13 6 13-6M3 23l13 6 13-6"/></svg><strong>创建第一个知识库</strong><span>填写名称后即可上传文档或导入网页</span></div>`

  const docs = kb.docsLoading
    ? `<p class="kb-empty">正在加载文档…</p>`
    : kb.docs.length
      ? kb.docs
          .map(
            doc => `<div class="kb-doc">
              <div class="kb-doc-main"><span class="kb-doc-name">${esc(doc.name)}</span><span class="kb-doc-meta">${esc(doc.source_type === "url" ? doc.source : doc.mime || "文件")} · ${fmtNum(doc.chunk_count)} 块 · ${fmtNum(doc.vector_count)} 向量 · ${esc(kbTime(doc.created_at))}</span></div>
              <button class="button" type="button" data-kb-action="delete-doc" data-doc-id="${esc(doc.id)}">删除</button>
            </div>`,
          )
          .join("")
      : `<p class="kb-empty">还没有文档，上传文件或导入网页后会自动分块与索引。</p>`

  content().innerHTML = `<div class="kb-page">
    ${kb.error ? `<div class="note-card warn">${warningIcon()}<p>${esc(kb.error)}</p><button class="inline-button" type="button" data-kb-action="refresh">重试</button></div>` : ""}
    ${notice}
    <section class="card">
      <div class="card-head"><h2>知识库</h2><p>文档导入后自动分块；${auto ? "当前为自动检索模式，主对话每轮会先检索并注入实时上下文" : "当前为工具检索模式，检索由对话中的 kb_search 工具按需调用"}</p></div>
      <div class="card-body kb-body">
        <div class="kb-list">${rows}</div>
        <div class="kb-create">
          <input id="kb-name" class="input" placeholder="新知识库名称" maxlength="64" autocomplete="off" />
          <input id="kb-desc" class="input" placeholder="描述（可选）" maxlength="500" autocomplete="off" />
          <button class="button primary" type="button" data-kb-action="create">新建知识库</button>
          <button class="button" type="button" data-kb-action="refresh">刷新</button>
        </div>
      </div>
    </section>
    ${
      selected
        ? `<section class="card">
      <div class="card-head"><h2>${esc(selected.name)}</h2><p>${esc(selected.description || "上传文档或导入网页，导入完成即可被检索。")}</p></div>
      <div class="card-body kb-body">
        <div class="kb-actions">
          <label class="button kb-file-button">选择文件<input type="file" data-kb-file accept=".md,.markdown,.txt,.csv,.tsv,.json,.xml,.yaml,.yml,.html,.htm,.docx,.xlsx,.xls,.log" hidden /></label>
          <span class="kb-file-name">${kb.file ? esc(kb.file.name) : "支持 md / txt / csv / json / html / docx / xlsx"}</span>
          <button class="button primary" type="button" data-kb-action="upload" ${kb.file ? "" : "disabled"}>导入文件</button>
          <button class="button" type="button" data-kb-action="reindex" ${overview.embedding && selected.chunk_count > 0 ? "" : "disabled"}>重建向量</button>
          <button class="button" type="button" data-kb-action="rename">重命名</button>
          <button class="button danger" type="button" data-kb-action="delete">删除知识库</button>
        </div>
        <div class="kb-actions">
          <input id="kb-url" class="input" placeholder="https://example.com/page" value="${esc(kb.url)}" autocomplete="off" />
          <button class="button" type="button" data-kb-action="import-url">导入网页</button>
        </div>
        <div id="kb-task">${renderKbTask(kb.task)}</div>
        <div class="kb-docs">${docs}</div>
      </div>
    </section>
    <section class="card">
      <div class="card-head"><h2>检索测试</h2><p>在当前知识库内测试混合检索，结果显示来源、章节与相关度。</p></div>
      <div class="card-body kb-body">
        <div class="kb-actions">
          <input id="kb-query" class="input" placeholder="输入查询，例如：如何配置环境变量" value="${esc(kb.query)}" autocomplete="off" />
          <input id="kb-topk" class="input kb-topk" type="number" min="1" max="20" value="${kb.topK}" />
          <button class="button primary" type="button" data-kb-action="search" ${kb.searchLoading ? "disabled" : ""}>${kb.searchLoading ? "检索中…" : "检索"}</button>
        </div>
        ${renderKbSearch(kb.search)}
      </div>
    </section>`
        : ""
    }
  </div>`
}

function updateKbTaskUi(task) {
  state.kb.task = task
  const box = document.getElementById("kb-task")
  if (box) box.innerHTML = renderKbTask(task)
}

async function pollKbTask(taskId) {
  const token = ++state.kb.taskToken
  while (token === state.kb.taskToken) {
    await new Promise(resolve => setTimeout(resolve, 800))
    if (token !== state.kb.taskToken) return
    let data
    try {
      data = await api(`/kb/tasks/${encodeURIComponent(taskId)}`)
    } catch (err) {
      updateKbTaskUi({ status: "error", error: err.message })
      return
    }
    if (token !== state.kb.taskToken) return
    const task = data.task
    updateKbTaskUi(task)
    if (task.status === "done") {
      toast(task.type === "reindex" ? "向量重建完成" : `导入完成：${task.result?.name || ""}`)
      await loadKnowledge()
      return
    }
    if (task.status === "error") {
      toast(task.error || "任务失败", "error")
      return
    }
  }
}

async function createKbFromUi() {
  const name = document.getElementById("kb-name")?.value.trim()
  const description = document.getElementById("kb-desc")?.value.trim()
  if (!name) return toast("请输入知识库名称", "error")
  try {
    const data = await api("/kb", { method: "POST", body: { name, description } })
    state.kb.selectedId = data.kb.id
    toast("知识库已创建")
    await loadKnowledge()
  } catch (err) {
    toast(err.message, "error")
  }
}

async function renameKbFromUi(id) {
  const item = state.kb.overview?.kbs.find(kb => kb.id === id)
  if (!item) return
  const name = await textDialog("重命名知识库", "输入新的知识库名称。", item.name)
  if (!name || name === item.name) return
  try {
    await api(`/kb/${encodeURIComponent(id)}`, { method: "PATCH", body: { name } })
    toast("知识库已重命名")
    await loadKnowledge()
  } catch (err) {
    toast(err.message, "error")
  }
}

async function uploadKbFile(id) {
  const file = state.kb.file
  if (!file) return toast("请先选择文件", "error")
  try {
    // 不能用 application/octet-stream：会被服务端全局 express.raw() 提前消费（默认 100KB 上限）
    const res = await fetch(`${API}/kb/${encodeURIComponent(id)}/import?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || "application/octet-stream")}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-binary" },
      body: file,
      credentials: "same-origin",
    })
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
    if (res.status === 401) {
      showLogin()
      throw new Error("需要登录")
    }
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
    state.kb.file = null
    state.kb.task = data.task
    toast("已开始导入")
    renderContent()
    pollKbTask(data.task.id)
  } catch (err) {
    toast(err.message, "error")
  }
}

async function importKbUrl(id) {
  const url = document.getElementById("kb-url")?.value.trim() || state.kb.url.trim()
  if (!url) return toast("请输入网页地址", "error")
  state.kb.url = url
  try {
    const data = await api(`/kb/${encodeURIComponent(id)}/import`, { method: "POST", body: { url } })
    state.kb.task = data.task
    toast("已开始导入网页")
    renderContent()
    pollKbTask(data.task.id)
  } catch (err) {
    toast(err.message, "error")
  }
}

async function reindexKb(id) {
  if (!(await confirmDialog("重建向量索引？", "将为该知识库中缺少向量的文档重新计算向量，可能需要较长时间。", "开始重建"))) return
  try {
    const data = await api(`/kb/${encodeURIComponent(id)}/reindex`, { method: "POST" })
    state.kb.task = data.task
    toast("已开始重建向量")
    renderContent()
    pollKbTask(data.task.id)
  } catch (err) {
    toast(err.message, "error")
  }
}

async function deleteKbFromUi(id) {
  const item = state.kb.overview?.kbs.find(kb => kb.id === id)
  if (!(await confirmDialog("删除知识库？", `将删除「${item?.name || id}」及其全部文档、分块与向量，无法恢复。`, "删除"))) return
  try {
    await api(`/kb/${encodeURIComponent(id)}`, { method: "DELETE" })
    state.kb.selectedId = ""
    state.kb.search = null
    state.kb.searchRequest++
    state.kb.task = null
    state.kb.taskToken++
    toast("知识库已删除")
    await loadKnowledge()
  } catch (err) {
    toast(err.message, "error")
  }
}

async function deleteKbDocument(kbId, docId) {
  if (!(await confirmDialog("删除文档？", "将删除该文档的全部文本块与向量，无法恢复。", "删除"))) return
  try {
    await api(`/kb/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(docId)}`, { method: "DELETE" })
    state.kb.search = null
    state.kb.searchRequest++
    toast("文档已删除")
    await loadKnowledge()
  } catch (err) {
    toast(err.message, "error")
  }
}

async function searchKb(id) {
  const query = document.getElementById("kb-query")?.value.trim() || state.kb.query.trim()
  const topK = Number(document.getElementById("kb-topk")?.value) || state.kb.topK
  if (!query) return toast("请输入查询内容", "error")
  state.kb.query = query
  state.kb.topK = Math.max(1, Math.min(20, topK))
  state.kb.searchLoading = true
  state.kb.search = null
  const request = ++state.kb.searchRequest
  renderContent()
  try {
    const data = await api(`/kb/${encodeURIComponent(id)}/search`, { method: "POST", body: { query, top_k: state.kb.topK } })
    if (request === state.kb.searchRequest) state.kb.search = { results: data.results || [] }
  } catch (err) {
    if (request === state.kb.searchRequest) state.kb.search = { error: err.message }
  } finally {
    if (request === state.kb.searchRequest) {
      state.kb.searchLoading = false
      renderContent()
    }
  }
}

function handleKbAction(button) {
  const action = button.dataset.kbAction
  if (action === "refresh") return loadKnowledge()
  if (action === "create") return createKbFromUi()
  const id = state.kb.selectedId
  if (!id) return
  if (action === "upload") return uploadKbFile(id)
  if (action === "import-url") return importKbUrl(id)
  if (action === "reindex") return reindexKb(id)
  if (action === "rename") return renameKbFromUi(id)
  if (action === "delete") return deleteKbFromUi(id)
  if (action === "delete-doc") return deleteKbDocument(id, button.dataset.docId)
  if (action === "search") return searchKb(id)
}

const MEMORY_PAGE_SIZE = 100
const MEMORY_CATEGORIES = [
  { value: "preference", label: "偏好" },
  { value: "fact", label: "事实" },
  { value: "todo", label: "待办" },
  { value: "other", label: "其他" },
]
const MEMORY_STATUS = [
  { value: "active", label: "有效" },
  { value: "done", label: "已完成" },
  { value: "expired", label: "已过期" },
]

function memoryDateTime(value) {
  const date = new Date(Number(value) || 0)
  if (!Number(value) || Number.isNaN(date.getTime())) return ""
  const pad = n => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** YYYY-MM-DD[ HH:mm] → 本地时间戳；只写日期时取当天结束，非法返回 NaN */
function memoryExpiresValue(text) {
  const raw = String(text || "").trim()
  if (!raw) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(raw)
  if (!match) return NaN
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4] || 0)
  const minute = Number(match[5] || 0)
  const date = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || setHoursCheck(date, hour, minute) === false) return NaN
  if (match[4] == null) date.setHours(23, 59, 59, 999)
  return date.getTime()
}

function setHoursCheck(date, hour, minute) {
  return hour <= 23 && minute <= 59 && date.getHours() === hour && date.getMinutes() === minute
}

function memoryOwners(overview) {
  const map = new Map()
  const ensure = (selfId, scope, ownerId) => {
    const key = `${selfId}:${scope}:${ownerId}`
    let owner = map.get(key)
    if (!owner) {
      owner = { key, self_id: String(selfId), scope, owner_id: String(ownerId), notes: 0, active_notes: 0, stories: 0, days: 0 }
      map.set(key, owner)
    }
    return owner
  }
  for (const item of overview?.noteOwners || []) {
    const owner = ensure(item.self_id, item.scope, item.owner_id)
    owner.notes = Number(item.notes) || 0
    owner.active_notes = Number(item.active_notes) || 0
  }
  for (const item of overview?.storyOwners || []) {
    const owner = ensure(item.self_id, "user", item.user_id)
    owner.stories = Number(item.stories) || 0
    owner.days = Number(item.days) || 0
    owner.first_day = item.first_day
    owner.last_day = item.last_day
  }
  for (const item of overview?.recentOwners || []) {
    const owner = ensure(item.self_id, "user", item.user_id)
    owner.recent = item.recent
  }
  return overview.ownerKeys ? overview.ownerKeys.map(key => map.get(key)).filter(Boolean) : [...map.values()]
}

function selectedMemoryOwner() {
  return state.memory.owners.find(owner => owner.key === state.memory.selectedKey) || null
}

async function confirmMemoryDiscard() {
  if (!state.memory.noteDirty) return true
  const ok = await confirmDialog("放弃未保存的便签修改？", "当前便签有未保存的修改，继续会丢失。", "放弃修改")
  if (ok) state.memory.noteDirty = false
  return ok
}

async function loadMemory() {
  const request = ++state.memory.request
  state.memory.loading = true
  state.memory.error = ""
  if (state.view === "memory") renderContent()
  try {
    const data = await api("/memory")
    if (request !== state.memory.request) return
    state.memory.overview = data
    state.memory.owners = memoryOwners(data)
    state.memory.ownerCursor = data.nextCursor || ""
    if (!state.memory.owners.some(owner => owner.key === state.memory.selectedKey)) {
      state.memory.selectedKey = state.memory.owners[0]?.key || ""
    }
    await loadMemoryOwner()
  } catch (err) {
    if (request !== state.memory.request) return
    state.memory.error = err.message
  } finally {
    if (request === state.memory.request) {
      state.memory.loading = false
      if (state.view === "memory") renderContent()
    }
  }
}

async function loadMoreMemoryOwners(button) {
  const memo = state.memory
  if (memo.loading || !memo.overview?.hasMore || !memo.ownerCursor) return
  const request = memo.request
  memo.loading = true
  button.disabled = true
  button.textContent = "加载中…"
  try {
    const data = await api(`/memory?cursor=${encodeURIComponent(memo.ownerCursor)}`)
    if (state.memory !== memo || request !== memo.request || state.view !== "memory") return
    const page = memoryOwners(data)
    memo.ownerCursor = data.nextCursor || ""
    memo.overview = data
    const known = new Set(memo.owners.map(owner => owner.key))
    const added = page.filter(owner => !known.has(owner.key))
    const list = content().querySelector(".memory-owners")
    const start = memo.owners.length
    memo.owners.push(...added)
    list.insertAdjacentHTML("beforeend", added.map((owner, i) => memoryOwnerButton(owner, start + i)).join(""))
    const first = list.children[start]
    const origin = list.firstElementChild
    if (first) list.scrollTo(first.offsetLeft - origin.offsetLeft, first.offsetTop - origin.offsetTop)
  } catch (err) {
    if (state.memory === memo && request === memo.request && state.view === "memory") toast(err.message, "error")
  } finally {
    if (state.memory === memo && request === memo.request) {
      memo.loading = false
      const more = content().querySelector('[data-memory-action="more-owners"]')
      if (more) {
        more.hidden = !memo.overview.hasMore
        more.disabled = false
        more.textContent = "加载更多"
      }
    }
  }
}

async function loadMemoryOwner() {
  const owner = selectedMemoryOwner()
  const request = ++state.memory.ownerRequest
  state.memory.error = ""
  state.memory.notes = []
  state.memory.stories = []
  state.memory.detail = null
  state.memory.detailRequest++
  state.memory.notesHasMore = false
  state.memory.storiesHasMore = false
  state.memory.notesLoadingMore = false
  state.memory.storiesLoadingMore = false
  if (!owner) {
    if (state.view === "memory") renderContent()
    return
  }
  if (state.view === "memory") renderContent()
  try {
    const query = `self_id=${encodeURIComponent(owner.self_id)}&scope=${encodeURIComponent(owner.scope)}&owner_id=${encodeURIComponent(owner.owner_id)}&limit=${MEMORY_PAGE_SIZE}&offset=0`
    const storiesQuery = `self_id=${encodeURIComponent(owner.self_id)}&user_id=${encodeURIComponent(owner.owner_id)}&limit=${MEMORY_PAGE_SIZE}&offset=0`
    const [notesData, storiesData] = await Promise.all([api(`/memory/notes?${query}`), owner.scope === "user" ? api(`/memory/stories?${storiesQuery}`) : Promise.resolve({ stories: [] })])
    if (request !== state.memory.ownerRequest) return
    state.memory.notes = notesData.notes || []
    state.memory.stories = storiesData.stories || []
    state.memory.notesHasMore = state.memory.notes.length === MEMORY_PAGE_SIZE
    state.memory.storiesHasMore = state.memory.stories.length === MEMORY_PAGE_SIZE
    state.memory.noteDirty = false
  } catch (err) {
    if (request === state.memory.ownerRequest) state.memory.error = err.message
  } finally {
    if (request === state.memory.ownerRequest && state.view === "memory") renderContent()
  }
}

async function selectMemoryOwner(index) {
  const owner = state.memory.owners[index]
  if (!owner || owner.key === state.memory.selectedKey) return
  if (!(await confirmMemoryDiscard())) return
  state.memory.selectedKey = owner.key
  await loadMemoryOwner()
}

async function loadMoreMemoryNotes() {
  if (state.memory.notesLoadingMore) return
  const owner = selectedMemoryOwner()
  if (!owner || !(await confirmMemoryDiscard())) return
  const request = state.memory.ownerRequest
  const ownerKey = state.memory.selectedKey
  const offset = state.memory.notes.length
  state.memory.notesLoadingMore = true
  if (state.view === "memory") renderContent()
  try {
    const query = `self_id=${encodeURIComponent(owner.self_id)}&scope=${encodeURIComponent(owner.scope)}&owner_id=${encodeURIComponent(owner.owner_id)}&limit=${MEMORY_PAGE_SIZE}&offset=${offset}`
    const data = await api(`/memory/notes?${query}`)
    if (request !== state.memory.ownerRequest || ownerKey !== state.memory.selectedKey) return
    const list = data.notes || []
    state.memory.notes.push(...list)
    state.memory.notesHasMore = list.length === MEMORY_PAGE_SIZE
  } catch (err) {
    if (request === state.memory.ownerRequest && ownerKey === state.memory.selectedKey) toast(err.message, "error")
  } finally {
    if (request === state.memory.ownerRequest && ownerKey === state.memory.selectedKey) {
      state.memory.notesLoadingMore = false
      if (state.view === "memory") renderContent()
    }
  }
}

async function loadMoreMemoryStories() {
  if (state.memory.storiesLoadingMore) return
  const owner = selectedMemoryOwner()
  if (!owner || owner.scope !== "user" || !(await confirmMemoryDiscard())) return
  const request = state.memory.ownerRequest
  const ownerKey = state.memory.selectedKey
  const offset = state.memory.stories.length
  state.memory.storiesLoadingMore = true
  if (state.view === "memory") renderContent()
  try {
    const query = `self_id=${encodeURIComponent(owner.self_id)}&user_id=${encodeURIComponent(owner.owner_id)}&limit=${MEMORY_PAGE_SIZE}&offset=${offset}`
    const data = await api(`/memory/stories?${query}`)
    if (request !== state.memory.ownerRequest || ownerKey !== state.memory.selectedKey) return
    const list = data.stories || []
    state.memory.stories.push(...list)
    state.memory.storiesHasMore = list.length === MEMORY_PAGE_SIZE
  } catch (err) {
    if (request === state.memory.ownerRequest && ownerKey === state.memory.selectedKey) toast(err.message, "error")
  } finally {
    if (request === state.memory.ownerRequest && ownerKey === state.memory.selectedKey) {
      state.memory.storiesLoadingMore = false
      if (state.view === "memory") renderContent()
    }
  }
}

const memoryRelations = { continues: "延续", updates: "更新", resolves: "解决", contradicts: "冲突", related: "相关" }
const memorySources = { explicit: "手动确认", inferred: "故事提炼", legacy: "历史记录", tool: "对话工具" }

function memoryNoteRow(note) {
  const visibility =
    note.visibility === "group"
      ? '<span class="control-hint">仅本群</span>'
      : `<select class="input memory-select" aria-label="便签可见范围" data-note-field="visibility">${Object.entries({ private: "仅本人", public: "公开给提及者" })
          .map(([key, label]) => `<option value="${key}" ${note.visibility === key ? "selected" : ""}>${label}</option>`)
          .join("")}</select>`
  const versions = note.revisions?.length
    ? `<details class="memory-meta"><summary>修改历史 · ${note.revisions.length}</summary>${[...note.revisions]
        .reverse()
        .map(v => `<p>${esc(memoryDateTime(v.updated_at))} · ${esc(v.content)} · ${esc(v.status)}</p>`)
        .join("")}</details>`
    : ""
  const categories = MEMORY_CATEGORIES.map(item => `<option value="${item.value}" ${item.value === note.category ? "selected" : ""}>${item.label}</option>`).join("")
  const statuses = MEMORY_STATUS.map(item => `<option value="${item.value}" ${item.value === note.status ? "selected" : ""}>${item.label}</option>`).join("")
  return `<div class="memory-note" data-note-id="${note.id}">
    <div class="memory-note-head">
      <select class="input memory-select" data-note-field="category">${categories}</select>
      <select class="input memory-select" data-note-field="status">${statuses}</select>
      ${visibility}
      <input class="input memory-expires" data-note-field="expires_at" value="${esc(memoryDateTime(note.expires_at))}" placeholder="过期时间，留空表示长期" />
      <button class="button" type="button" data-memory-action="save-note" data-note-id="${note.id}">保存</button>
      <button class="button danger" type="button" data-memory-action="delete-note" data-note-id="${note.id}">删除</button>
    </div>
    <textarea class="input textarea memory-content" data-note-field="content" rows="2" spellcheck="false">${esc(note.content)}</textarea>
    <p class="memory-meta">#${note.id}${note.fact_key ? " · " + esc(note.fact_key) : ""} · ${esc(memorySources[note.source_type] || "历史记录")} · 可信权重 ${Math.round(note.confidence * 100)}% · 来源故事 ${note.source_story_id || "无"} · 更新 ${esc(memoryDateTime(note.updated_at))}</p>
    ${versions}
  </div>`
}

function memoryOwnerButton(item, index) {
  const label = item.scope === "group" ? `群 ${item.owner_id}` : `用户 ${item.owner_id}`
  const meta = `${item.notes} 便签（有效 ${item.active_notes}）${item.recent ? ` · ${item.recent} 近期` : ""} · ${item.stories} 故事${item.days ? ` · ${item.days} 天` : ""}`
  return `<button class="memory-owner ${item.key === state.memory.selectedKey ? "active" : ""}" type="button" data-memory-owner="${index}">
    <span class="memory-owner-name">${esc(label)}</span>
    <span class="memory-owner-meta">${esc(meta)}</span>
    <span class="memory-owner-bot">Bot ${esc(item.self_id)}</span>
  </button>`
}

function renderMemory() {
  const memo = state.memory
  if (!state.data) return
  if (memo.loading && !memo.overview) {
    content().innerHTML = `<div class="empty"><h2>正在加载记忆…</h2></div>`
    return
  }
  if (memo.error && !memo.overview) {
    content().innerHTML = `<div class="empty"><h2>无法加载记忆</h2><p>${esc(memo.error)}</p><button class="button" type="button" data-memory-action="refresh">重试</button></div>`
    return
  }
  if (!memo.owners.length) {
    if (memo.error) {
      content().innerHTML = `<div class="empty"><h2>无法加载记忆</h2><p>${esc(memo.error)}</p><button class="button" type="button" data-memory-action="refresh">重试</button></div>`
      return
    }
    content().innerHTML = `<section class="card"><div class="empty">${emptyIcon()}<h2>还没有长期记忆</h2><p>启用记忆后，云崽会每天将对话整理成故事与便签。</p><button class="button primary" type="button" data-setting="memory.enable">前往记忆设置</button> <button class="button" type="button" data-memory-action="refresh">刷新</button></div></section>`
    return
  }

  const owner = selectedMemoryOwner()
  const notice = memo.overview?.enabled ? "" : `<div class="note-card warn">${warningIcon()}<p>长期记忆未启用：在 AIGC 配置中开启 aigc.memory.enable 后才会生成新的记忆故事；现有便签仍会注入和手动维护。</p></div>`
  const error = memo.error ? `<div class="note-card warn">${warningIcon()}<p>${esc(memo.error)}</p><button class="inline-button" type="button" data-memory-action="refresh">重试</button></div>` : ""
  const list = content().querySelector(".memory-owners")
  const position = list && { left: list.scrollLeft, top: list.scrollTop }
  const ownerButtons = memo.owners.map(memoryOwnerButton).join("")
  const moreOwners = memo.overview?.hasMore ? `<button class="inline-button" type="button" data-memory-action="more-owners" ${memo.loading ? "disabled" : ""}>加载更多</button>` : ""

  const notes = memo.notes.length ? memo.notes.map(memoryNoteRow).join("") : `<p class="control-hint">这个归属还没有便签。</p>`
  const notesMore = memo.notesHasMore ? `<div class="memory-more"><button class="button" type="button" data-memory-action="more-notes" ${memo.notesLoadingMore ? "disabled" : ""}>${memo.notesLoadingMore ? "加载中…" : "加载更多便签"}</button></div>` : ""
  const stories = owner?.scope !== "user" ? "" : memo.stories.length ? memo.stories.map(memoryStoryRow).join("") : `<p class="control-hint">这个用户还没有记忆故事。</p>`
  const storiesMore = memo.storiesHasMore ? `<div class="memory-more"><button class="button" type="button" data-memory-action="more-stories" ${memo.storiesLoadingMore ? "disabled" : ""}>${memo.storiesLoadingMore ? "加载中…" : "加载更多故事"}</button></div>` : ""
  const detail = memo.detail ? `<div class="memory-detail"><div class="memory-detail-head"><h3>故事 #${memo.detail.id} · ${esc(memo.detail.day)}</h3><button class="inline-button" type="button" data-memory-action="close-story">关闭</button></div>${memoryEventInfo(memo.detail)}<pre class="memory-raw">${esc(memo.detail.raw || "（这条故事没有保存原文）")}</pre></div>` : ""
  const storyCard = owner?.scope === "user" ? `<section class="card"><div class="card-head"><h2>记忆故事</h2><p>每天按话题整理的长期记忆，可查看原始对话</p></div><div class="card-body memory-stories">${stories}${storiesMore}${detail}</div></section>` : ""

  content().innerHTML = `${notice}${error}<div class="memory-layout">
    <section class="card memory-owners-card"><div class="card-head"><h2>记忆归属${moreOwners}</h2><p>按最近更新时间排序</p></div><div class="card-body memory-owners">${ownerButtons}</div></section>
    <div class="memory-main">
      <section class="card"><div class="card-head"><h2>长期便签</h2><p>可直接修改、标记状态或删除；过期时间留空表示长期有效</p></div><div class="card-body memory-notes">${notes}${notesMore}</div></section>
      ${
        owner?.scope === "user"
          ? `<section class="card"><div class="card-head"><h2>召回测试</h2><p>预览该用户的续聊线索、检索词和关联故事</p></div><div class="card-body">
        <div class="memory-note-head"><input class="input memory-expires" maxlength="500" aria-label="记忆检索词" placeholder="例如，接着昨天那个项目" data-memory-query><button class="button" type="button" data-memory-action="recall">测试召回</button></div>
        <label class="control-hint"><input type="checkbox" data-memory-models> 使用已配置的向量和重排模型（默认仅本地检索）</label>
        <div data-memory-result aria-live="polite"></div>
      </div></section>`
          : ""
      }
      ${storyCard}
    </div>
  </div>`
  if (position) content().querySelector(".memory-owners").scrollTo(position)
}

function memoryEventInfo(detail) {
  const links = (detail.links || []).map(link => `<p class="memory-story-summary">${link.subsequent ? "后续" : "前序"} · ${esc(memoryRelations[link.relation])} · #${link.id} · ${esc(link.day)}<br>${esc(link.summary)}</p>`).join("")
  const sources = (detail.sources || []).map(s => s.turn).join("、")
  return `<p class="memory-meta">${esc(detail.topic || "未标注话题")}${sources ? " · 来源轮次 " + esc(sources) : ""}</p>${links}`
}

async function previewMemory(button) {
  const owner = selectedMemoryOwner()
  if (owner?.scope !== "user") return
  const query = content().querySelector("[data-memory-query]").value.trim()
  if (!query) return toast("请输入检索内容", "error")
  const output = content().querySelector("[data-memory-result]")
  const useModels = content().querySelector("[data-memory-models]").checked
  button.disabled = true
  output.textContent = "正在检索…"
  try {
    const { plan, hits } = await api("/memory/recall", { method: "POST", body: { self_id: owner.self_id, user_id: owner.owner_id, query, useModels } })
    const mode = { light: "轻量", normal: "常规", deep: "深度" }[plan.mode]
    const recent = plan.selected.map(r => `<p class="memory-story-summary">近期 · ${esc(r.topic)}<br>${esc(r.progress)}</p>`).join("")
    const rows = hits.map(r => `<p class="memory-story-summary">#${r.id} · ${esc(r.day)} · ${r.relation ? esc(memoryRelations[r.relation]) : "检索命中"}<br>${esc(r.summary)}</p>`).join("")
    output.innerHTML = `<p class="memory-meta">${mode} · ${esc(plan.byDate ? "按昨天的日期检索" : plan.query || "跳过故事检索")} · ${hits.length} 条故事 · 预算 ${plan.budget} 字</p>${recent}${rows}`
  } catch (err) {
    output.textContent = err.message
  } finally {
    button.disabled = false
  }
}

function memoryStoryRow(story) {
  const start = memoryDateTime(story.start_at)
  const end = memoryDateTime(story.end_at)
  const time = start && end ? `${start.slice(11, 16)}-${end.slice(11, 16)}` : ""
  return `<div class="memory-story">
    <div class="memory-story-head">
      <span class="memory-story-title">${esc(story.day)}${time ? ` ${esc(time)}` : ""} · 重要性 ${story.importance}</span>
      <span class="memory-story-actions">
        <button class="inline-button" type="button" data-memory-action="view-story" data-story-id="${story.id}">查看原文</button>
        <button class="inline-button danger" type="button" data-memory-action="delete-story" data-story-id="${story.id}">删除</button>
      </span>
    </div>
    <p class="memory-story-summary">${esc(story.summary)}</p>
  </div>`
}

/** 当前 DOM 中是否有与已加载便签不一致的编辑 */
function memoryNotesDirty() {
  for (const row of content().querySelectorAll(".memory-note")) {
    const original = state.memory.notes.find(note => note.id === Number(row.dataset.noteId))
    if (!original) continue
    const value = name => row.querySelector(`[data-note-field="${name}"]`)?.value ?? ""
    if (value("content").trim() !== original.content) return true
    if (original.visibility !== "group" && value("visibility") !== original.visibility) return true
    if (value("category") !== original.category) return true
    if (value("status") !== original.status) return true
    if (value("expires_at").trim() !== memoryDateTime(original.expires_at)) return true
  }
  return false
}

async function saveMemoryNote(id) {
  const row = content().querySelector(`.memory-note[data-note-id="${id}"]`)
  const original = state.memory.notes.find(note => note.id === id)
  if (!row || !original) return
  const saveButton = row.querySelector('[data-memory-action="save-note"]')
  if (saveButton?.disabled) return
  const value = name => row.querySelector(`[data-note-field="${name}"]`)?.value ?? ""
  const patch = {}
  if (value("content").trim() !== original.content) patch.content = value("content").trim()
  if (original.visibility !== "group" && value("visibility") !== original.visibility) patch.visibility = value("visibility")
  if (value("category") !== original.category) patch.category = value("category")
  if (value("status") !== original.status) patch.status = value("status")
  if (value("expires_at").trim() !== memoryDateTime(original.expires_at)) {
    const time = memoryExpiresValue(value("expires_at"))
    if (Number.isNaN(time)) {
      toast("过期时间格式无效，应为 YYYY-MM-DD HH:mm", "error")
      return
    }
    patch.expires_at = time
  }
  if (!Object.keys(patch).length) {
    toast("没有修改")
    return
  }
  if (saveButton) saveButton.disabled = true
  try {
    const data = await api(`/memory/notes/${id}`, { method: "PATCH", body: { ...patch, updated_at: original.updated_at } })
    const index = state.memory.notes.findIndex(note => note.id === id)
    if (index >= 0) state.memory.notes[index] = data.note
    row.outerHTML = memoryNoteRow(data.note)
    state.memory.noteDirty = memoryNotesDirty()
    toast(`便签 #${data.note.id} 已保存`)
  } catch (err) {
    toast(err.message, "error")
  } finally {
    if (saveButton?.isConnected) saveButton.disabled = false
  }
}

async function deleteMemoryNote(id) {
  if (!(await confirmDialog("删除这条便签？", "删除后无法恢复。", "删除"))) return
  if (!(await confirmMemoryDiscard())) return
  try {
    await api(`/memory/notes/${id}`, { method: "DELETE" })
    toast("便签已删除")
  } catch (err) {
    toast(err.message, "error")
  }
  await loadMemory()
}

async function viewMemoryStory(id) {
  if (!(await confirmMemoryDiscard())) return
  const request = ++state.memory.detailRequest
  const ownerKey = state.memory.selectedKey
  try {
    const data = await api(`/memory/stories/${id}`)
    if (request !== state.memory.detailRequest || ownerKey !== state.memory.selectedKey || !state.memory.stories.some(story => story.id === id)) return
    state.memory.detail = data.story
    if (state.view === "memory") {
      renderContent()
      requestAnimationFrame(() => document.querySelector(".memory-detail")?.scrollIntoView({ block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" }))
    }
  } catch (err) {
    state.memory.noteDirty = memoryNotesDirty()
    toast(err.message, "error")
  }
}

async function deleteMemoryStory(id) {
  if (!(await confirmDialog("删除这条记忆故事？", "将删除故事原文、关联和对应近期摘录，来源于这条故事的便签会过期。此操作无法撤销。", "删除"))) return
  if (!(await confirmMemoryDiscard())) return
  try {
    await api(`/memory/stories/${id}`, { method: "DELETE" })
    state.memory.detailRequest++
    if (state.memory.detail?.id === id) state.memory.detail = null
    toast("记忆故事已删除")
    await loadMemory()
  } catch (err) {
    state.memory.noteDirty = memoryNotesDirty()
    toast(err.message, "error")
  }
}

async function handleMemoryAction(button) {
  const action = button.dataset.memoryAction
  if (action === "more-owners") return loadMoreMemoryOwners(button)
  if (action === "refresh") return (await confirmMemoryDiscard()) ? loadMemory() : undefined
  if (action === "recall") return previewMemory(button)
  if (action === "save-note") return saveMemoryNote(Number(button.dataset.noteId))
  if (action === "delete-note") return deleteMemoryNote(Number(button.dataset.noteId))
  if (action === "more-notes") return loadMoreMemoryNotes()
  if (action === "view-story") return viewMemoryStory(Number(button.dataset.storyId))
  if (action === "delete-story") return deleteMemoryStory(Number(button.dataset.storyId))
  if (action === "more-stories") return loadMoreMemoryStories()
  if (action === "close-story") {
    if (!(await confirmMemoryDiscard())) return
    state.memory.detailRequest++
    state.memory.detail = null
    if (state.view === "memory") renderContent()
  }
}

const MIAO_STYLE_FIELDS = [
  ["fontColor", "主文字颜色"],
  ["descColor", "描述文字颜色"],
  ["contBgColor", "面板底色"],
  ["headerBgColor", "分组标题底色"],
  ["rowBgColor1", "奇数行底色"],
  ["rowBgColor2", "偶数行底色"],
  ["fontShadow", "主文字阴影"],
  ["descShadow", "描述文字阴影"],
]

const MIAO_THEME_BASE_STYLE = {
  fontColor: "#ceb78b",
  descColor: "#eee",
  contBgColor: "rgba(43, 52, 61, 0.8)",
  headerBgColor: "rgba(34, 41, 51, .4)",
  rowBgColor1: "rgba(34, 41, 51, .2)",
  rowBgColor2: "rgba(34, 41, 51, .4)",
  fontShadow: "none",
  descShadow: "none",
  contBgBlur: 3,
}

function miaoHelpCfg() {
  const cfg = { ...(state.config?.effective?.helpCfg || {}) }
  for (const [path, value] of state.dirty) if (path.startsWith("helpCfg.")) cfg[path.slice(8)] = value
  return cfg
}

function miaoHelpGroups() {
  const groups = currentValue("helpList", state.config?.effective?.helpList)
  return Array.isArray(groups) ? clone(groups) : []
}

function miaoPreviewTheme(cfg) {
  const themes = state.config?.themes || []
  if (state.miaoStyleTheme) {
    const overrideTheme = themes.find(item => item.name === state.miaoStyleTheme)
    if (overrideTheme) return overrideTheme
  }
  const names = themes.map(item => item.name)
  const exclude = Array.isArray(cfg.themeExclude) ? cfg.themeExclude.map(String) : cfg.themeExclude ? [String(cfg.themeExclude)] : ["default"]
  let picked = []
  if (Array.isArray(cfg.theme)) picked = cfg.theme.map(String).filter(name => names.includes(name))
  else if (cfg.theme === "all" || cfg.theme == null) picked = names.slice()
  else if (typeof cfg.theme === "string" && names.includes(cfg.theme)) picked = [cfg.theme]
  if (exclude.length) picked = picked.filter(name => !exclude.includes(name))
  if (!picked.length) picked = names.includes("default") ? ["default"] : names.slice(0, 1)
  return themes.find(item => item.name === picked[0]) || { name: "default", main: "", bg: "", style: {} }
}

function miaoPreviewStyle(cfg, theme) {
  const base = { ...(theme?.style || {}), ...(state.miaoStyleDraft?.theme === theme?.name ? state.miaoStyleDraft.style : {}) }
  const pick = key => base[key] ?? cfg[key] ?? MIAO_THEME_BASE_STYLE[key]
  return {
    fontColor: pick("fontColor"),
    descColor: pick("descColor"),
    contBgColor: pick("contBgColor"),
    headerBgColor: pick("headerBgColor"),
    rowBgColor1: pick("rowBgColor1"),
    rowBgColor2: pick("rowBgColor2"),
    fontShadow: pick("fontShadow"),
    descShadow: pick("descShadow"),
    blur: cfg.bgBlur === false ? "none" : `blur(${base.contBgBlur ?? cfg.contBgBlur ?? 3}px)`,
  }
}

function helpIconPosition(icon) {
  const x = (icon - 1) % 10
  const y = (icon - x - 1) / 10
  return `background-position:-${x * 50}px -${y * 50}px`
}

function renderMiaoCell(item, gi, ii, iconUrl) {
  const icon = Math.max(0, Math.floor(Number(item.icon) || 0))
  const iconStyle = icon ? helpIconPosition(icon) : "display:none"
  return `<div class="hp-td" data-hp-cell><span class="hp-icon" style="background-image:url('${esc(iconUrl)}');${iconStyle}"></span><input class="hp-icon-input" type="number" min="0" step="1" value="${icon}" data-hp-group="${gi}" data-hp-item="${ii}" data-hp-field="icon" aria-label="图标编号" /><strong class="hp-title-text" contenteditable="plaintext-only" data-placeholder="命令" data-hp-group="${gi}" data-hp-item="${ii}" data-hp-field="title" spellcheck="false">${esc(item.title || "")}</strong><span class="hp-desc" contenteditable="plaintext-only" data-placeholder="说明" data-hp-group="${gi}" data-hp-item="${ii}" data-hp-field="desc" spellcheck="false">${esc(item.desc || "")}</span><button class="hp-remove" type="button" data-action="miao-remove-item" data-group="${gi}" data-item="${ii}" title="删除该帮助项">×</button></div>`
}

function renderMiaoPreviewGroup(group, gi, colCount, iconUrl) {
  const list = Array.isArray(group.list) ? group.list : []
  const rows = []
  for (let start = 0; start < list.length; start += colCount) {
    const cells = list.slice(start, start + colCount)
    const empties = Array.from({ length: colCount - cells.length }, () => `<div class="hp-td is-empty"></div>`).join("")
    rows.push(`<div class="hp-tr">${cells.map((item, offset) => renderMiaoCell(item, gi, start + offset, iconUrl)).join("")}${empties}</div>`)
  }
  const auth = group.auth === "master" ? "master" : ""
  return `<div class="hp-cont"><div class="hp-group" contenteditable="plaintext-only" data-placeholder="分组名称" data-hp-group="${gi}" data-hp-field="group" spellcheck="false">${esc(group.group || "")}</div>${rows.length ? `<div class="hp-table">${rows.join("")}</div>` : ""}<div class="hp-tools"><button class="inline-button" type="button" data-action="miao-add-item" data-group="${gi}">+ 添加帮助项</button><select class="hp-auth" data-hp-group="${gi}" data-hp-field="auth" aria-label="分组权限"><option value=""${auth ? "" : " selected"}>所有人</option><option value="master"${auth ? " selected" : ""}>仅主人</option></select><button class="inline-button" type="button" data-action="miao-remove-group" data-group="${gi}">删除分组</button></div></div>`
}

function renderMiaoPreviewHtml(cfg, groups) {
  const theme = miaoPreviewTheme(cfg)
  const style = miaoPreviewStyle(cfg, theme)
  const colCount = Math.min(5, Math.max(parseInt(cfg.colCount) || 3, 2))
  const colWidth = Math.min(500, Math.max(parseInt(cfg.colWidth) || 265, 100))
  const width = Math.min(2500, Math.max(800, colCount * colWidth + 30))
  const bg = theme.bg || (state.config?.themes || []).find(item => item.name === "default")?.bg || ""
  const main = theme.main || ""
  const iconUrl = state.config?.iconUrl || ""
  const groupsHtml = groups.map((group, gi) => renderMiaoPreviewGroup(group, gi, colCount, iconUrl)).join("")
  const vars = `--hp-font:${style.fontColor};--hp-desc:${style.descColor};--hp-cont:${style.contBgColor};--hp-head:${style.headerBgColor};--hp-row1:${style.rowBgColor1};--hp-row2:${style.rowBgColor2};--hp-font-shadow:${style.fontShadow};--hp-desc-shadow:${style.descShadow};--hp-blur:${style.blur};--hp-cols:${colCount}`
  const styleAttr = `width:${width}px;${vars};background-image:url('${bg}')`
  return `<div class="help-preview" data-help-preview-width="${width}" style="${esc(styleAttr)}"><div class="help-preview-main" style="${esc(`background-image:url('${main}')`)}"><div class="help-preview-head"><div class="hp-title">${esc(cfg.title || "使用帮助")}</div><div class="hp-label">${esc(cfg.subTitle || "Yunzai-Bot & Miao-Plugin")}</div></div>${groupsHtml || `<div class="help-preview-empty">还没有帮助内容，点击下方「添加分组」开始。</div>`}</div></div>`
}

function fitMiaoPreview() {
  const shell = content().querySelector(".help-preview-shell")
  const outer = shell?.querySelector("#help-preview")
  const preview = outer?.querySelector(".help-preview")
  if (!shell || !outer || !preview) return
  const width = Number(preview.dataset.helpPreviewWidth) || 0
  const available = shell.clientWidth
  if (!width || !available) return
  const fit = available / width
  const compact = window.matchMedia("(max-width: 820px)").matches
  const scale = Math.min(1, Math.max(fit, compact ? 0.65 : 0))
  const scaledWidth = Math.ceil(width * scale)
  const scrollable = scaledWidth > available
  preview.style.zoom = ""
  preview.style.transform = `scale(${scale})`
  preview.style.transformOrigin = "top left"
  preview.style.marginLeft = scrollable ? "0" : `${Math.max(0, (available - scaledWidth) / 2)}px`
  preview.style.marginRight = "0"
  outer.style.width = `${scrollable ? scaledWidth : available}px`
  outer.style.height = `${Math.ceil(preview.offsetHeight * scale)}px`
  outer.style.overflow = "hidden"
  shell.style.overflowX = scrollable ? "auto" : "hidden"
  const hint = content().querySelector(".help-preview-scroll-hint")
  if (hint) hint.hidden = !scrollable
}

function refreshMiaoPreview() {
  const container = content().querySelector("#help-preview")
  if (!container) return
  container.innerHTML = renderMiaoPreviewHtml(miaoHelpCfg(), miaoHelpGroups())
  requestAnimationFrame(fitMiaoPreview)
}

function renderMiaoField(label, control, hint = "") {
  return `<div class="field"><div class="field-info"><label>${esc(label)}</label>${hint ? `<p>${esc(hint)}</p>` : ""}</div><div class="field-control">${control}</div></div>`
}

function renderMiaoSettings(cfg, themes) {
  const themeAll = cfg.theme === "all" || cfg.theme == null
  const themeList = Array.isArray(cfg.theme) ? cfg.theme.map(String) : typeof cfg.theme === "string" && cfg.theme !== "all" ? [cfg.theme] : []
  const excluded = Array.isArray(cfg.themeExclude) ? cfg.themeExclude.map(String) : cfg.themeExclude ? [String(cfg.themeExclude)] : ["default"]
  const themeChecks = themes.map(item => `<label class="multi-option"><input type="checkbox" data-miao-theme="${esc(item.name)}" ${themeAll || themeList.includes(item.name) ? "checked" : ""}/><span class="multi-check"></span><span class="multi-text">${esc(item.name)}</span></label>`).join("")
  const excludeChecks = themes.map(item => `<label class="multi-option"><input type="checkbox" data-miao-theme-exclude="${esc(item.name)}" ${excluded.includes(item.name) ? "checked" : ""}/><span class="multi-check"></span><span class="multi-text">${esc(item.name)}</span></label>`).join("")
  const previewTheme = miaoPreviewTheme(cfg)
  const previewStyle = { ...(previewTheme?.style || {}), ...(state.miaoStyleDraft?.theme === previewTheme?.name ? state.miaoStyleDraft.style : {}) }
  const blurValue = previewStyle.contBgBlur ?? MIAO_THEME_BASE_STYLE.contBgBlur
  const blurControl = `<div class="miao-blur-row"><label class="switch"><input type="checkbox" data-miao-cfg="bgBlur" ${cfg.bgBlur === false ? "" : "checked"}/><span class="switch-track"><span class="switch-knob"></span></span></label><span class="miao-blur-label">面板模糊度</span><input class="input mono miao-blur-input" type="number" min="0" max="10" step="0.5" data-miao-blur data-miao-blur-theme="${esc(previewTheme?.name || "")}" value="${esc(blurValue)}" ${previewTheme?.custom ? "" : "disabled"} />${previewTheme?.custom ? "" : `<span class="control-hint">当前主题不可修改</span>`}</div>`
  return `<section class="card"><header class="card-head"><h2>帮助设置</h2><p>标题、主题与布局；配色和背景由主题皮肤提供。</p></header><div class="card-body">${renderMiaoField("帮助标题", `<input class="input" data-miao-cfg="title" value="${esc(cfg.title ?? "")}" placeholder="喵喵帮助" spellcheck="false" />`)}${renderMiaoField("帮助副标题", `<input class="input" data-miao-cfg="subTitle" value="${esc(cfg.subTitle ?? "")}" placeholder="Yunzai-Bot & Miao-Plugin" spellcheck="false" />`)}${renderMiaoField(
    "表格列数",
    `<input class="input mono" type="number" min="2" max="5" step="1" data-miao-cfg="colCount" value="${esc(cfg.colCount ?? 3)}" />`,
    "2-5 列",
  )}${renderMiaoField("单列宽度", `<input class="input mono" type="number" min="100" max="500" step="1" data-miao-cfg="colWidth" value="${esc(cfg.colWidth ?? 265)}" />`, "100-500")}${renderMiaoField(
    "主题皮肤",
    `<div class="help-theme-grid"><label class="multi-option"><input type="checkbox" data-miao-theme-all ${themeAll ? "checked" : ""}/><span class="multi-check"></span><span class="multi-text">全部主题（随机）</span></label>${themeChecks}</div>`,
    themes.length ? "勾选参与随机的主题；全部勾选时等同 all（新主题也会加入）" : "未发现可用主题",
  )}${renderMiaoField("排除主题", `<div class="help-theme-grid">${excludeChecks || `<span class="control-hint">暂无主题</span>`}</div>`, "选中后不会参与随机")}${renderMiaoField("内容面板毛玻璃", blurControl, "作用于分组/表格面板的毛玻璃，不是整页背景图；模糊度属于当前预览主题，随下方「保存配色」保存")}${renderMiaoThemeStyleInline(cfg, themes)}</div></section>`
}

const MIAO_SHADOW_PRESETS = [
  ["none", "无"],
  ["0px 0px 1px rgba(0, 0, 0, .9)", "描边"],
  ["0px 0px 4px rgba(0, 0, 0, .35)", "柔和阴影"],
  ["1px 1px 3px rgba(0, 0, 0, .6)", "普通阴影"],
  ["1px 1px 4px rgba(0, 0, 0, .9)", "强阴影"],
]

function parseCssColor(value) {
  const text = String(value || "").trim()
  let match = /^#([0-9a-f]{3,8})$/i.exec(text)
  if (match) {
    let hex = match[1]
    if (hex.length === 3 || hex.length === 4)
      hex = hex
        .split("")
        .map(char => char + char)
        .join("")
    if (hex.length !== 6 && hex.length !== 8) return null
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    }
  }
  match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(text)
  if (!match) return null
  const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0))
  const alpha = match[4] == null ? 1 : match[4].endsWith("%") ? Number(match[4]) / 100 : Number(match[4])
  return {
    r: Math.round(clamp(match[1], 0, 255)),
    g: Math.round(clamp(match[2], 0, 255)),
    b: Math.round(clamp(match[3], 0, 255)),
    a: clamp(alpha, 0, 1),
  }
}

function colorToHex(color) {
  const hex = value =>
    Math.round(clampNumber(value, 0, 255))
      .toString(16)
      .padStart(2, "0")
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`
}

function colorToCss(color) {
  if (color.a >= 0.999) return colorToHex(color)
  return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${Number(color.a.toFixed(3))})`
}

function renderMiaoColorControl(key, value) {
  const color = parseCssColor(value) || { r: 0, g: 0, b: 0, a: 1 }
  const hex = colorToHex(color)
  const alpha = Math.round(color.a * 100)
  return `<div class="miao-color-control" data-miao-color="${esc(key)}"><input type="color" class="miao-color-picker" data-miao-color-picker value="${hex}" aria-label="${esc(key)} 颜色" /><div class="miao-color-alpha"><input type="range" min="0" max="100" step="1" value="${alpha}" data-miao-color-alpha aria-label="${esc(key)} 透明度" /><span class="miao-color-alpha-value">${alpha}%</span></div><input class="input mono miao-color-value" data-miao-theme-style="${esc(key)}" data-miao-color-value value="${esc(value ?? "")}" spellcheck="false" /></div>`
}

function renderMiaoShadowControl(key, value) {
  const current = String(value ?? "none")
  const preset = MIAO_SHADOW_PRESETS.some(([presetValue]) => presetValue === current)
  const options = MIAO_SHADOW_PRESETS.map(([presetValue, label]) => `<option value="${esc(presetValue)}" ${presetValue === current ? "selected" : ""}>${esc(label)}</option>`).join("")
  return `<div class="miao-shadow-control" data-miao-shadow-control="${esc(key)}"><div class="select-wrap"><select class="input select" data-miao-shadow="${esc(key)}" aria-label="${esc(key)} 类型">${options}<option value="__custom" ${preset ? "" : "selected"}>自定义</option></select></div><input class="input mono" data-miao-theme-style="${esc(key)}" data-miao-shadow-custom value="${esc(current)}" placeholder="0px 0px 1px rgba(0,0,0,.9)" spellcheck="false" ${preset ? "hidden" : ""} /></div>`
}

function renderMiaoThemeStyleInline(cfg, themes) {
  const theme = miaoPreviewTheme(cfg)
  if (!theme?.name) return ""
  const options = themes.map(item => `<option value="${esc(item.name)}" ${state.miaoStyleTheme === item.name ? "selected" : ""}>${esc(item.name)}${item.custom ? "" : "（默认，不可编辑）"}</option>`).join("")
  const select = `<div class="select-wrap miao-style-select"><select class="input select" data-miao-style-theme aria-label="编辑主题"><option value="" ${state.miaoStyleTheme ? "" : "selected"}>跟随主题皮肤选择</option>${options}</select></div>`
  if (!theme.custom) {
    return `<div class="field"><div class="field-info"><label>主题配色</label><p>默认主题不可修改；选择或创建一个自定义主题后，可在这里调整配色。</p></div><div class="field-control">${select}</div></div>`
  }
  const style = state.miaoStyleDraft?.theme === theme.name ? { ...(theme.style || {}), ...state.miaoStyleDraft.style } : theme.style || {}
  const fields = MIAO_STYLE_FIELDS.map(([key, label]) => {
    const value = style[key] ?? MIAO_THEME_BASE_STYLE[key] ?? ""
    const control = key === "fontShadow" || key === "descShadow" ? renderMiaoShadowControl(key, value) : renderMiaoColorControl(key, value)
    return `<div class="help-style-field"><span>${esc(label)}</span>${control}</div>`
  }).join("")
  return `<div class="field"><div class="field-info"><label>主题配色</label><p>切换编辑主题会加载对应 config.js 并用于预览（不写入随机选择）；保存后写回该主题。</p></div><div class="field-control"><div class="miao-theme-style-inline" data-miao-theme-style-theme="${esc(theme.name)}">${select}<div class="help-style-grid">${fields}</div><div class="miao-theme-actions"><button class="button" type="button" data-action="miao-theme-style-save" data-theme="${esc(theme.name)}">保存配色</button></div></div></div></div>`
}

function miaoThemeStatus(cfg, name) {
  const excluded = Array.isArray(cfg.themeExclude) ? cfg.themeExclude.map(String) : cfg.themeExclude ? [String(cfg.themeExclude)] : ["default"]
  if (excluded.includes(name)) return "已排除"
  const theme = cfg.theme
  if (theme === "all" || theme == null) return "已加入随机池"
  if (Array.isArray(theme)) return theme.map(String).includes(name) ? "已加入随机池" : "未加入随机池"
  return String(theme) === name ? "已加入随机池" : "未加入随机池"
}

function renderMiaoThemeEditor(theme) {
  const file = state.miaoThemeEditFile
  return `<div class="miao-theme-editor" data-miao-theme-editor="${esc(theme.name)}"><div class="field"><div class="field-info"><label>主题名称</label></div><div class="field-control"><input class="input" data-miao-theme-name value="${esc(theme.name)}" spellcheck="false" /></div></div><div class="field"><div class="field-info"><label>主图（main.png）</label><p>${file ? `已选择：${esc(file.name)}` : "选择新图片后保存生效"}</p></div><div class="field-control"><div class="miao-theme-bg-edit"><div class="miao-theme-thumb" style="${esc(`background-image:url('${theme.main}')`)}"></div><label class="inline-button upload">更换主图<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-miao-theme-file hidden /></label></div></div></div><p class="control-hint">配色在「帮助设置 → 主题配色」中选择该主题后调整。</p><div class="miao-theme-actions"><button class="button" type="button" data-action="miao-theme-save" data-theme="${esc(theme.name)}">保存主题</button><button class="inline-button" type="button" data-action="miao-theme-cancel">取消</button></div></div>`
}

function renderMiaoThemeManager(cfg, themes) {
  const custom = themes.filter(theme => theme.custom)
  const rows = custom
    .map(theme => {
      const active = state.miaoThemeEdit === theme.name
      return `<div class="miao-theme-item"><div class="miao-theme-row"><div class="miao-theme-thumb" style="${esc(`background-image:url('${theme.main}')`)}"></div><div class="miao-theme-meta"><strong>${esc(theme.name)}</strong><span>${esc(miaoThemeStatus(cfg, theme.name))}</span></div><button class="inline-button" type="button" data-action="miao-theme-edit" data-theme="${esc(theme.name)}">${active ? "收起" : "编辑"}</button><button class="inline-button danger" type="button" data-action="miao-theme-delete" data-theme="${esc(theme.name)}">删除</button></div>${active ? renderMiaoThemeEditor(theme) : ""}</div>`
    })
    .join("")
  const file = state.miaoThemeCreateFile
  return `<section class="card"><header class="card-head"><h2>自定义主题</h2><p>上传图片作为主题主图（main.png）创建主题；背景会回退到默认主题，主题可参与随机选择。</p></header><div class="card-body"><div class="miao-theme-list">${rows || `<p class="control-hint">还没有自定义主题。</p>`}</div><div class="miao-theme-create"><input class="input" data-miao-theme-create placeholder="新主题名称（字母/数字/-/_）" autocomplete="off" spellcheck="false" /><label class="inline-button upload">选择主图<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-miao-theme-create-file hidden /></label><span class="control-hint">${file ? esc(file.name) : "未选择图片"}</span><button class="button" type="button" data-action="miao-theme-create">创建主题</button><button class="inline-button" type="button" data-action="miao-theme-refresh">刷新列表</button></div></div></section>`
}

function renderMiaoHelpForm() {
  const config = state.config
  const cfg = miaoHelpCfg()
  const themes = config.themes || []
  const warning = config.warning?.length ? `<div class="note-card warn">${warningIcon()}<p>${esc(config.warning.join("；"))}</p></div>` : ""
  const preview = `<div class="help-preview-shell"><div id="help-preview">${renderMiaoPreviewHtml(cfg, miaoHelpGroups())}</div></div>`
  const actions = `<div class="help-preview-actions"><button class="button" type="button" data-action="miao-add-group">+ 添加分组</button><span class="control-hint">直接点击预览中的文字即可修改；悬停单元格可改图标编号或删除。</span><span class="control-hint help-preview-scroll-hint" hidden>可左右滑动查看完整预览</span></div>`
  return `${warning}<div class="note-card">${infoIcon()}<p>首次保存会生成 help.js；源码模式可保留注释。</p></div>${renderMiaoSettings(cfg, themes)}${renderMiaoThemeManager(cfg, themes)}${renderCard("帮助内容", "", preview + actions)}`
}

function groupKeyRank(key) {
  const text = String(key)
  if (text === "default") return 0
  if (text.endsWith(":default")) return 1
  if (text.includes(":")) return 3
  return 2
}

function renderForm() {
  const config = state.config
  if (config.special === "miao-help") return renderMiaoHelpForm()
  const effective = { ...(config.effective || {}) }

  for (const [path, value] of state.dirty) if (!path.includes(".") && isObj(value)) effective[path] = value
  const entries = Object.entries(effective)
  if (!entries.length) {
    return `<div class="card"><div class="empty">${emptyIcon()}<h2>这个配置还没有内容</h2><p>切换到 YAML 模式可以直接写入。</p></div></div>`
  }
  const parts = []
  const pending = new Map(entries)
  if (state.name === "core:aigc") {
    for (const { label, sections } of aigcGroups) {
      for (const section of sections) {
        if (Array.isArray(section)) {
          const [title, ...keys] = section
          const rows = keys.filter(key => pending.has(key)).map(key => renderRow([key], key, pending.get(key)))
          if (rows.length) parts.push(renderCard(title, "", rows.join(""), label))
          for (const key of keys) pending.delete(key)
        } else if (isObj(pending.get(section)) && Object.keys(pending.get(section)).length) {
          parts.push(renderObjectCard([section], section, pending.get(section), label))
          pending.delete(section)
        }
      }
    }
  }
  const scalar = []
  const objects = []
  for (const [key, value] of pending) {
    if (isObj(value) && !isJsonKey(key) && Object.keys(value).length) objects.push([key, value])
    else scalar.push([key, value])
  }
  if (state.name === "core:group") objects.sort((a, b) => groupKeyRank(a[0]) - groupKeyRank(b[0]))
  if (scalar.length) parts.push(renderCard("常规", "", scalar.map(([key, value]) => renderRow([key], key, value)).join("")))
  for (const [key, value] of objects) {
    if (state.name === "core:group" && state.removals.has(key)) continue
    parts.push(renderObjectCard([key], key, value))
  }
  if (state.name === "core:group") parts.push(renderGroupAddCard())
  return parts.join("")
}

function renderGroupAddCard() {
  return `<section class="card"><header class="card-head"><h2>单独设置</h2><p>为指定机器人或群添加覆盖默认的配置段。</p></header><div class="card-body"><div class="group-add"><button class="button" type="button" data-action="add-group-section">+ 添加单独设置</button></div></div></section>`
}

function renderObjectCard(prefix, key, value, category) {
  const path = prefix.join(".")
  const comment = state.config.comments[path] || ""
  const section = state.name === "core:group" && prefix.length === 1 && key !== "default"
  const label = section ? groupSectionLabel(key) : labelFor(path, key, comment).replace(/开关$/, "").trim() || KEY_LABELS[key] || humanize(key)
  let hint = hintFor(path, key, comment)
  if (section && (!hint || hint === label)) hint = "仅对该范围内的会话生效，未填写的项沿用默认设置"
  const tools = section ? `<div class="group-section-tools"><button class="inline-button danger" type="button" data-action="remove-group-section" data-key="${esc(key)}">删除该设置</button></div>` : ""
  const body = tools + renderObjectRows(value, prefix)
  const text = hint && hint !== label ? hint : ""
  if (state.name === "core:group" && prefix.length === 1) return renderSectionCard(key, label, text, body)
  return renderCard(label, text, body, category)
}

/** 语音配置补齐缺失的列表字段，白名单即使未写入配置也能直接多选 */
function voiceObjectEntries(object, prefix) {
  const entries = Object.entries(object)
  if (state.name !== "core:aigc" || prefix.length !== 1 || prefix[0] !== "voice") return entries
  const seen = new Set(entries.map(([key]) => key))
  for (const path of Object.keys(state.config?.typeHints || {})) {
    if (!path.startsWith("voice.")) continue
    const key = path.slice("voice.".length)
    if (!key.includes(".") && !seen.has(key)) entries.push([key, null])
  }
  return entries
}

function renderObjectRows(object, prefix) {
  const rows = []
  for (const [key, value] of voiceObjectEntries(object, prefix)) {
    if (isObj(value) && !isJsonKey(key) && Object.keys(value).length) {
      const path = [...prefix, key].join(".")
      const comment = state.config.comments[path] || ""
      const hint = hintFor(path, key, comment)
      const label = labelFor(path, key, comment)
      rows.push(`<div class="subgroup"><div class="subgroup-head"><h3>${esc(label)}</h3>${hint && hint !== label ? `<p>${esc(hint)}</p>` : ""}</div>${renderObjectRows(value, [...prefix, key])}</div>`)
    } else {
      rows.push(renderRow([...prefix, key], key, value))
    }
  }
  return rows.join("")
}

function renderCard(title, hint, rows, category = "") {
  return `<section class="card" data-category="${esc(category)}"><header class="card-head"><h2>${esc(title)}</h2>${hint ? `<p>${esc(hint)}</p>` : ""}</header><div class="card-body">${rows}</div></section>`
}

function renderSectionCard(key, title, hint, rows) {
  const open = state.openSections.has(key)
  return `<details class="card section-card" data-section-key="${esc(key)}" ${open ? "open" : ""}><summary class="card-head section-head"><span class="section-title"><h2>${esc(title)}</h2>${hint ? `<p>${esc(hint)}</p>` : ""}</span><span class="section-chevron"></span></summary><div class="card-body">${rows}</div></details>`
}

function renderRow(prefix, key, value) {
  const path = prefix.join(".")
  const typeHint = state.config?.typeHints?.[path]
  const info = { ...(state.config.types[path] || {}), ...(typeHint ? { type: typeHint } : {}) }
  if (typeHint === "list") info.forceList = true
  const comment = state.config.comments[path] || ""
  const label = labelFor(path, key, comment)
  const current = currentValue(path, value)
  const choices = choicesFor(path, key)
  if (choices.length) info.choices = choices
  if (state.config?.emptyChoices?.[path]) info.allowEmpty = true
  if (state.config?.readonly?.[path]) info.readonly = true
  if (isObj(current) && (isJsonKey(key) || !Object.keys(current).length)) info.jsonObject = true
  if (isSwitch01(key) && typeof current === "number") info.switch01 = true
  const multi = multiOptionsFor(path, key)
  if (multi) info.multiOptions = multi
  const limit = numericLimit(path, key)
  if (limit) info.limit = limit
  const kind = info.readonly ? "只读" : multi ? "多选" : showAsKeyField(key, current) ? "密钥" : isCronField(key) && !choices.length && (current == null || typeof current === "string") ? "定时" : choices.length ? "选择" : info.switch01 ? "开关" : valueKind(current, key, info)
  const id = `f-${path.replace(/[^A-Za-z0-9_-]/g, "-")}`
  const hint = state.name === "core:aigc" && key === "subagents" ? "按任务配置模型、工具和调用范围。后台任务始终等待子代理完成。" : hintFor(path, key, comment)
  const undo = `<button type="button" class="field-undo" data-action="undo-field" aria-label="撤销对${esc(label)}的修改" title="撤销此项未保存的修改"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5 3 10l5 5M4 10h11a5 5 0 0 1 0 10h-4"/></svg>${info.itemType === "object" ? "撤销整组" : "撤销"}</button>`
  return `<div class="field" data-field="${esc(path)}">
    <div class="field-info"><label for="${id}">${esc(label)}<span class="type-badge">${kind}</span></label><span class="field-key">${esc(path)}</span>${undo}${hint && hint !== label ? `<p>${esc(hint)}</p>` : ""}</div>
    <div class="field-control">${renderControl(id, path, key, current, info)}</div>
  </div>`
}

function isSecret(key) {
  if (/^max_/i.test(key)) return false
  return /(^|_)(?:api_?keys?|keys?|tokens?|secret|password|passwd|authorization|cookie)$/i.test(key)
}

function isLongText(key, value) {
  return typeof value === "string" && (value.includes("\n") || value.length > 120 || /prompt|description|content|comment|help|reply|message|template|script/i.test(key))
}

function listLike(key) {
  return /(list|keys|prefixes|filters)$/i.test(key)
}

function renderSelect(id, value, info, common) {
  const options = info.choices.map(option => (option && typeof option === "object" ? { value: option.value, label: option.label ?? option.value } : { value: option, label: String(option) })).filter(option => option.value !== undefined && option.value !== null)
  const numeric = typeof value === "number" || info.type === "number" || options.some(option => typeof option.value === "number")
  const kind = numeric ? "number" : "string"
  const current = value === null || value === undefined ? "" : String(value)
  const known = options.some(option => String(option.value) === current)
  const readonly = info.readonly ? ` disabled aria-readonly="true"` : ""
  const parts = []
  if (kind === "string" && info.required) {
    if (!current) parts.push(`<option value="" selected disabled>请选择</option>`)
  } else if (kind === "string" && info.allowEmpty) {
    parts.push(`<option value=""${current ? "" : " selected"}>默认（留空）</option>`)
  } else if (kind === "string" && !current) {
    parts.push(`<option value="" selected disabled>请选择</option>`)
  }
  if (current && !known) parts.push(`<option value="${esc(current)}" selected>${esc(current)}（当前值）</option>`)
  for (const option of options) {
    const optionValue = String(option.value)
    const optionLabel = option.label === undefined || option.label === null ? optionValue : String(option.label)
    parts.push(`<option value="${esc(optionValue)}"${optionValue === current ? " selected" : ""}>${esc(optionLabel)}</option>`)
  }
  return `<div class="select-wrap"><select class="input select" id="${id}" ${common} data-kind="${kind}"${readonly}>${parts.join("")}</select></div>`
}

function pad2(value) {
  return String(Math.max(0, Math.round(Number(value) || 0))).padStart(2, "0")
}

function clampNumber(value, min, max) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

function splitCron(expr) {
  const parts = String(expr || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 6) return { sec: parts[0], rest: parts.slice(1), six: true }
  if (parts.length === 5) return { sec: "0", rest: parts, six: false }
  return null
}

function parseCron(expr) {
  const raw = String(expr ?? "").trim()
  if (!raw) return { mode: "custom", raw, six: false }
  const split = splitCron(raw)
  if (!split) return { mode: "custom", raw, six: false }
  const [min, hour, dom, month, dow] = split.rest
  const base = { raw, six: split.six, sec: split.sec }
  const isNumber = value => /^\d+$/.test(value)
  let match
  if (min === "*" && hour === "*" && dom === "*" && month === "*" && dow === "*") return { ...base, mode: "minute", interval: 1 }
  if ((match = /^\*\/(\d+)$/.exec(min)) && hour === "*" && dom === "*" && month === "*" && dow === "*") return { ...base, mode: "minute", interval: Number(match[1]) || 1 }
  if (isNumber(min) && hour === "*" && dom === "*" && month === "*" && dow === "*") return { ...base, mode: "hour", minute: Number(min), interval: 1 }
  if (isNumber(min) && (match = /^\*\/(\d+)$/.exec(hour)) && dom === "*" && month === "*" && dow === "*") return { ...base, mode: "hour", minute: Number(min), interval: Number(match[1]) || 1 }
  if (isNumber(min) && isNumber(hour) && dom === "*" && month === "*" && dow === "*") return { ...base, mode: "day", minute: Number(min), hour: Number(hour) }
  if (isNumber(min) && isNumber(hour) && dom === "*" && month === "*" && /^[\d,]+$/.test(dow)) {
    return {
      ...base,
      mode: "week",
      minute: Number(min),
      hour: Number(hour),
      weekdays: dow
        .split(",")
        .map(Number)
        .filter(day => day >= 0 && day <= 6),
    }
  }
  if (isNumber(min) && isNumber(hour) && /^[\d,]+$/.test(dom) && month === "*" && dow === "*") {
    return {
      ...base,
      mode: "month",
      minute: Number(min),
      hour: Number(hour),
      days: dom
        .split(",")
        .map(Number)
        .filter(day => day >= 1 && day <= 31),
    }
  }
  return { ...base, mode: "custom" }
}

function describeCron(expr) {
  const raw = String(expr ?? "").trim()
  if (!raw) return "未设置（不会执行）"
  const parsed = parseCron(raw)
  const time = `${pad2(parsed.hour ?? 0)}:${pad2(parsed.minute ?? 0)}`
  switch (parsed.mode) {
    case "minute":
      return parsed.interval > 1 ? `每 ${parsed.interval} 分钟` : "每分钟"
    case "hour":
      return parsed.interval > 1 ? `每 ${parsed.interval} 小时（第 ${parsed.minute} 分）` : `每小时（第 ${parsed.minute} 分）`
    case "day":
      return `每天 ${time}`
    case "week":
      return `每周${(parsed.weekdays || []).map(day => CRON_MODE_LABELS[day]).join("、") || "日"} ${time}`
    case "month":
      return `每月 ${(parsed.days || []).join("、") || "1"} 日 ${time}`
    default:
      return "自定义表达式"
  }
}

function cronDetail(parsed) {
  const hour = parsed.hour ?? 4
  const minute = parsed.minute ?? 0
  const time = `${pad2(hour)}:${pad2(minute)}`
  switch (parsed.mode) {
    case "minute":
      return `<label class="cron-field">每 <input class="input cron-number" type="number" min="1" max="59" step="1" value="${parsed.interval || 1}" data-cron-field="interval" /> 分钟执行</label>`
    case "hour":
      return `<label class="cron-field">每 <input class="input cron-number" type="number" min="1" max="23" step="1" value="${parsed.interval || 1}" data-cron-field="hourInterval" /> 小时</label><label class="cron-field">第 <input class="input cron-number" type="number" min="0" max="59" step="1" value="${minute}" data-cron-field="minute" /> 分执行</label>`
    case "day":
      return `<label class="cron-field">每天 <input class="input cron-time" type="time" value="${time}" data-cron-field="time" /></label>`
    case "week":
      return `<label class="cron-field"><input class="input cron-time" type="time" value="${time}" data-cron-field="time" /></label><div class="cron-weekdays">${CRON_WEEKDAYS.map(day => `<label class="cron-weekday"><input type="checkbox" data-cron-field="weekday" value="${day.value}" ${(parsed.weekdays || [1]).includes(day.value) ? "checked" : ""} /><span>${day.label}</span></label>`).join("")}</div>`
    case "month":
      return `<label class="cron-field"><input class="input cron-time" type="time" value="${time}" data-cron-field="time" /></label><label class="cron-field">每月第 <input class="input cron-number" type="number" min="1" max="31" step="1" value="${parsed.days?.[0] || 1}" data-cron-field="day" /> 天</label>`
    default:
      return `<p class="cron-hint">自定义表达式：直接编辑下方表达式（分 时 日 月 周）。</p>`
  }
}

function renderCron(id, value, common) {
  const parsed = parseCron(value)
  return `<div class="cron-control" data-cron>
    <div class="cron-builder">
      <div class="cron-mode-row"><div class="select-wrap"><select class="input select cron-mode" data-cron-mode aria-label="定时频率">${CRON_MODES.map(item => `<option value="${item.value}"${item.value === parsed.mode ? " selected" : ""}>${item.label}</option>`).join("")}</select></div><span class="cron-hint" data-cron-hint>${esc(describeCron(value))}</span></div>
      <div class="cron-detail" data-cron-detail>${cronDetail(parsed)}</div>
    </div>
    <div class="control-row cron-expr-row"><span class="cron-expr-label">表达式</span><input class="input mono cron-expr" id="${id}" ${common} data-kind="string" data-cron-expr value="${esc(value ?? "")}" placeholder="分 时 日 月 周" spellcheck="false" /></div>
  </div>`
}

function cronValues(control) {
  const parsed = parseCron(control.querySelector("[data-cron-expr]")?.value || "")
  const read = field => control.querySelector(`[data-cron-field="${field}"]`)
  const number = field => {
    const input = read(field)
    const value = input ? Number(input.value) : NaN
    return Number.isFinite(value) ? value : undefined
  }
  let hour = parsed.hour ?? 4
  let minute = parsed.minute ?? 0
  const timeInput = read("time")
  if (timeInput?.value) {
    const [h, m] = timeInput.value.split(":").map(Number)
    if (Number.isFinite(h)) hour = h
    if (Number.isFinite(m)) minute = m
  }
  const minuteInput = number("minute")
  if (minuteInput != null) minute = minuteInput
  const weekdays = [...control.querySelectorAll('[data-cron-field="weekday"]:checked')].map(input => Number(input.value))
  return { hour, minute, interval: number("interval"), hourInterval: number("hourInterval"), day: number("day"), weekdays, six: parsed.six, sec: parsed.sec || "0" }
}

function cronExpression(mode, values) {
  const minute = clampNumber(values.minute ?? 0, 0, 59)
  const hour = clampNumber(values.hour ?? 0, 0, 23)
  let fields
  if (mode === "minute") {
    const interval = clampNumber(values.interval ?? 1, 1, 59)
    fields = [interval > 1 ? `*/${interval}` : "*", "*", "*", "*", "*"]
  } else if (mode === "hour") {
    const interval = clampNumber(values.hourInterval ?? 1, 1, 23)
    fields = [String(minute), interval > 1 ? `*/${interval}` : "*", "*", "*", "*"]
  } else if (mode === "day") {
    fields = [String(minute), String(hour), "*", "*", "*"]
  } else if (mode === "week") {
    const days = [...new Set(values.weekdays || [])].sort((a, b) => a - b)
    fields = [String(minute), String(hour), "*", "*", days.length ? days.join(",") : "*"]
  } else if (mode === "month") {
    fields = [String(minute), String(hour), String(clampNumber(values.day ?? 1, 1, 31)), "*", "*"]
  } else {
    return null
  }
  return (values.six ? [values.sec || "0", ...fields] : fields).join(" ")
}

function updateCronHint(control, expr) {
  const hint = control?.querySelector("[data-cron-hint]")
  if (hint) hint.textContent = describeCron(expr)
}

function updateCronFromBuilder(control) {
  if (!control) return
  const mode = control.querySelector("[data-cron-mode]")?.value || "custom"
  const expr = control.querySelector("[data-cron-expr]")
  if (!expr) return
  const values = cronValues(control)
  if (mode === "week" && !values.weekdays.length) {
    values.weekdays = [1]
    const first = control.querySelector('[data-cron-field="weekday"][value="1"]')
    if (first) first.checked = true
  }
  const next = cronExpression(mode, values)
  if (next == null) return
  if (expr.value !== next) {
    expr.value = next
    handleEdit(expr)
  }
  updateCronHint(control, next)
}

function changeCronMode(control) {
  if (!control) return
  const mode = control.querySelector("[data-cron-mode]")?.value || "custom"
  const parsed = parseCron(control.querySelector("[data-cron-expr]")?.value || "")
  const values = cronValues(control)
  const keep = parsed.mode === mode
  const next = {
    ...parsed,
    mode,
    minute: values.minute ?? 0,
    hour: values.hour ?? 4,
    interval: keep ? parsed.interval || 1 : 1,
    weekdays: keep && parsed.weekdays?.length ? parsed.weekdays : [1],
    days: keep && parsed.days?.length ? parsed.days : [1],
  }
  const detail = control.querySelector("[data-cron-detail]")
  if (detail) detail.innerHTML = cronDetail(next)
  updateCronFromBuilder(control)
}

function syncCronFromExpression(control) {
  if (!control) return
  const expr = control.querySelector("[data-cron-expr]")
  const parsed = parseCron(expr?.value || "")
  const select = control.querySelector("[data-cron-mode]")
  if (select) select.value = parsed.mode
  const detail = control.querySelector("[data-cron-detail]")
  if (detail) detail.innerHTML = cronDetail(parsed)
  updateCronHint(control, expr?.value || "")
}

function renderJsonObject(id, value, common) {
  const object = isObj(value) ? value : {}
  const text = JSON.stringify(object, null, 2)
  const count = Object.keys(object).length
  const sensitive = /"(?:api_?keys?|keys?|token|secret|password|authorization|cookie)"\s*:/i.test(text)
  return `<details class="json-control"><summary class="json-summary"><span>JSON 对象 · ${count} 个键</span><span class="json-summary-hint">${sensitive ? "含敏感字段，展开编辑" : "展开编辑"}</span></summary><textarea class="input textarea mono ${sensitive ? "secret" : ""}" id="${id}" ${common} data-kind="json" rows="${Math.min(16, Math.max(4, text.split("\n").length))}" spellcheck="false">${esc(text)}</textarea><div class="json-tools"><span>键名不固定，可直接增删</span><span class="json-actions">${sensitive ? `<button class="inline-button" type="button" data-action="reveal" data-target="${id}">显示</button>` : ""}<button class="inline-button" type="button" data-action="format-json" data-target="${id}">格式化</button></span></div></details>`
}

function multiPreview(values) {
  if (!values.length) return '<span class="multi-empty">未选择</span>'
  const tags = values.map(item => `<span class="multi-tag">${esc(item)}</span>`).join("")
  return tags + (values.length > 5 ? `<span class="multi-more">另有 ${values.length - 5} 项</span>` : "")
}

function multiOption({ value, label, extra }, order) {
  const type = typeof value === "number" ? "number" : "string"
  return `<label class="multi-option" title="${esc(label)}"><input type="checkbox" data-multi-option data-multi-value="${esc(value)}" data-multi-type="${type}" ${order == null ? "" : `checked data-order="${order}"`}/><span class="multi-check"></span><span class="multi-text">${esc(label)}</span>${extra ? '<span class="multi-extra">自定义</span>' : ""}</label>`
}

function renderMultiSelect(value, info, common) {
  const options = info.multiOptions.map(option => (option && typeof option === "object" ? { value: option.value, label: option.label ?? String(option.value) } : { value: option, label: String(option) }))
  const selected = Array.isArray(value) ? value : value == null || value === "" ? [] : [value]
  const known = new Set(options.map(option => String(option.value)))
  const extras = selected.filter(item => !known.has(String(item))).map(item => ({ value: item, label: String(item), extra: true }))
  const all = [...options, ...extras]
  const order = new Map(selected.map((item, index) => [String(item), index]))
  const rows = all.map(option => multiOption(option, order.get(String(option.value)))).join("")
  const search = all.length > 8 ? '<input class="input multi-search" data-multi-search placeholder="搜索选项…" aria-label="搜索选项" autocomplete="off" spellcheck="false" />' : ""
  return `<details class="multi-select" data-multi ${common}>
    <summary><span class="multi-preview">${multiPreview(selected)}</span><span class="multi-count">已选 ${selected.length} 项</span><span class="array-chevron"></span></summary>
    <div class="multi-body">${search}<div class="multi-list">${rows}</div>
      <p class="control-hint" ${all.length ? "hidden" : ""}>暂无可选项，可在下方手动添加。</p>
      <div class="multi-manual"><input class="input" data-multi-input placeholder="手动添加 ID 或名称" aria-label="手动添加 ID 或名称" autocomplete="off" spellcheck="false" /><button class="inline-button" type="button" data-action="multi-add">添加</button></div>
    </div></details>`
}

function renderListEditor(path, key, value, info, common, context) {
  const owner = context ? `${context.arrayPath}#${context.itemIndex}#${context.itemPath}` : path
  const listAttrs = context ? `data-list-array-path="${esc(context.arrayPath)}" data-list-item-index="${context.itemIndex}" data-list-item-path="${esc(context.itemPath)}"` : `data-list-path="${esc(path)}"`
  const itemType = info.itemType || (value.length ? typeof value[0] : "string")
  const type = itemType === "number" ? "number" : itemType === "boolean" ? "boolean" : "string"
  const prefix = `li-${owner.replace(/[^A-Za-z0-9_-]/g, "-")}`
  const row = (item, index, draft = false) => {
    const controlId = `${prefix}-${index}`
    const attrs = `${listAttrs} data-list-owner="${esc(owner)}" data-list-index="${index}" data-list-type="${type}"${draft ? ' data-list-draft="1"' : ""}`
    const control = type === "boolean" ? `<label class="switch"><input id="${controlId}" type="checkbox" ${attrs} data-kind="bool" ${item ? "checked" : ""}/><span class="switch-track"><span class="switch-knob"></span></span></label>` : `<input class="input mono" id="${controlId}" type="${type === "number" ? "number" : "text"}" ${attrs} data-kind="${type === "number" ? "number" : "string"}" value="${draft ? "" : esc(item)}" spellcheck="false" />`
    return `<div class="list-item${draft ? " is-draft" : ""}"><span class="list-index">${index + 1}</span>${control}<button class="inline-button" type="button" data-action="remove-list-item" ${attrs}>${draft ? "取消" : "删除"}</button></div>`
  }
  const rows = value.map((item, index) => row(item, index)).join("")
  const draft = state.draftListItem?.owner === owner && state.draftListItem.index === value.length ? row(null, value.length, true) : ""
  const empty = value.length || draft ? "" : `<p class="control-hint">还没有项目，点击下方添加。</p>`
  return `<div class="list-editor" data-list-owner="${esc(owner)}">${rows}${draft}${empty}<button class="inline-button add-item" type="button" data-action="add-list-item" ${listAttrs} data-list-type="${type}">+ 添加一项</button></div>`
}

function renderControl(id, path, key, value, info, context = null) {
  const common = context ? `data-array-path="${esc(context.arrayPath)}" data-item-index="${context.itemIndex}" data-item-path="${esc(context.itemPath)}"` : `data-path="${esc(path)}"`
  const secret = isSecret(key)
  if (showAsKeyField(key, value)) {
    const text = Array.isArray(value) ? value.join(", ") : value == null ? "" : String(value)
    const count = text.split(/[,;\s]+/).filter(Boolean).length
    const reveal = secret ? `<button class="inline-button" type="button" data-action="reveal" data-target="${id}">显示</button>` : ""
    return `<div class="control-stack"><textarea class="input textarea mono ${secret ? "secret" : ""}" id="${id}" ${common} data-kind="string" rows="3" placeholder="多个密钥用逗号、分号或换行分隔" spellcheck="false">${esc(text)}</textarea><div class="control-tools"><span>${count} 个密钥 · ${fmtNum(text.length)} 字符</span>${reveal}</div></div>`
  }
  if (Array.isArray(info.multiOptions)) {
    return renderMultiSelect(value, info, common)
  }
  if (Array.isArray(info.choices) && info.choices.length && !secret && (value === null || value === undefined || typeof value === "string" || typeof value === "number")) {
    return renderSelect(id, value, info, common)
  }
  if (isCronField(key) && !secret && (value === null || value === undefined || typeof value === "string")) {
    return renderCron(id, value, common)
  }
  if (isObj(value)) {
    return renderJsonObject(id, value, common)
  }
  if (typeof value === "boolean") {
    return `<label class="switch"><input id="${id}" type="checkbox" ${common} data-kind="bool" ${value ? "checked" : ""}/><span class="switch-track"><span class="switch-knob"></span></span></label>`
  }
  if (info.switch01) {
    return `<label class="switch"><input id="${id}" type="checkbox" ${common} data-kind="switch01" ${value ? "checked" : ""}/><span class="switch-track"><span class="switch-knob"></span></span></label>`
  }
  if (typeof value === "number") {
    const limit = info.limit || {}
    const { min, max } = limit
    const step = limit.step ?? (Number.isInteger(value) ? 1 : "any")
    const attrs = `${min != null ? ` min="${esc(min)}"` : ""}${max != null ? ` max="${esc(max)}"` : ""} step="${esc(step)}"`
    const data = `${min != null ? ` data-min="${esc(min)}"` : ""}${max != null ? ` data-max="${esc(max)}"` : ""}`
    const hint = rangeLabel(limit)
    return `<div class="control-row number-row"><input class="input mono" id="${id}" type="number" ${common} data-kind="number" value="${esc(value)}"${attrs}${data} />${hint ? `<span class="range-hint">${esc(hint)}</span>` : ""}</div>`
  }
  if (typeof value === "string") {
    if (isLongText(key, value) && !secret) {
      const text = String(value)
      const lines = text.split("\n").length
      const rows = key === "system_prompt" ? Math.min(24, Math.max(10, lines + 1)) : Math.min(12, Math.max(4, lines + 1))
      return `<div class="control-stack"><textarea class="input textarea mono${key === "system_prompt" ? " prompt-editor" : ""}" id="${id}" ${common} data-kind="string" rows="${rows}">${esc(value)}</textarea><div class="control-tools"><span>${lines} 行 · ${fmtNum(text.length)} 字符</span><button class="inline-button" type="button" data-action="expand" data-target="${id}">放大编辑</button></div></div>`
    }
    const type = secret ? "password" : "text"
    const reveal = secret ? `<button class="inline-button" type="button" data-action="reveal" data-target="${id}">显示</button>` : ""
    const urlAttrs = info.httpUrl ? ` data-validate="http-url" aria-required="true" placeholder="https://…"` : ""
    const readonly = info.readonly ? ` readonly aria-readonly="true"` : ""
    return `<div class="control-row"><input class="input ${secret ? "secret-input" : ""}" id="${id}" type="${type}" ${common} data-kind="string" value="${esc(value)}" spellcheck="false"${urlAttrs}${readonly} />${reveal}</div>`
  }
  if (Array.isArray(value)) {
    const itemType = info.itemType || (value.length ? typeof value[0] : "")
    if (!context && itemType === "object" && value.every(isObj)) return renderObjectArray(path, key, value)
    const primitive = value.every(item => item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean")
    const asJson = !primitive || (!info.forceList && (itemType === "object" || itemType === "array" || itemType === "mixed" || (!value.length && !listLike(key))))
    if (asJson) {
      const jsonText = JSON.stringify(value, null, 2)
      const sensitive = /"(?:api_?keys?|keys?|token|secret|password|authorization|cookie)"\s*:/i.test(jsonText)
      return `<details class="json-control"><summary class="json-summary"><span>JSON · ${value.length} 项</span><span class="json-summary-hint">${sensitive ? "含敏感字段，展开编辑" : "展开编辑"}</span></summary><textarea class="input textarea mono ${sensitive ? "secret" : ""}" id="${id}" ${common} data-kind="json" rows="${Math.min(16, Math.max(6, jsonText.split("\n").length))}" spellcheck="false">${esc(jsonText)}</textarea><div class="json-tools"><span>JSON 数组</span><span class="json-actions">${sensitive ? `<button class="inline-button" type="button" data-action="reveal" data-target="${id}">显示</button>` : ""}<button class="inline-button" type="button" data-action="format-json" data-target="${id}">格式化</button></span></div></details>`
    }
    return renderListEditor(path, key, value, info, common, context)
  }
  if (value === null || value === undefined) {
    if (info.type === "list") {
      return renderListEditor(path, key, [], info, common, context)
    }
    if (info.httpUrl) {
      return `<div class="control-row"><input class="input" id="${id}" type="text" ${common} data-kind="string" data-validate="http-url" aria-required="true" value="" placeholder="https://…" spellcheck="false" /></div><p class="control-hint">必填，需以 http:// 或 https:// 开头。</p>`
    }
    const type = secret ? "password" : "text"
    const reveal = secret ? `<button class="inline-button" type="button" data-action="reveal" data-target="${id}">显示</button>` : ""
    return `<div class="control-row"><input class="input" id="${id}" type="${type}" ${common} data-kind="any" value="" placeholder="空值" spellcheck="false" />${reveal}</div><p class="control-hint">空值；可填字符串，或 JSON 数组/对象。</p>`
  }
  return `<input class="input" id="${id}" ${common} data-kind="string" value="${esc(value)}" />`
}

const SUBAGENT_DEFAULTS = { scope: "front", context_window_k: 700 }

function itemHint(item, arrayPath) {
  if (arrayPath === "subagents") {
    const scope = item?.scope ?? SUBAGENT_DEFAULTS.scope
    const label = choicesFor("subagents.scope", "scope").find(option => option.value === scope)?.label
    const windowK = item?.context_window_k ?? SUBAGENT_DEFAULTS.context_window_k
    return [scope === "all" ? "前台和后台" : label || "分配范围无效", windowK === 0 ? "压缩已关闭" : `${windowK}k`, item?.adapter].filter(Boolean).join(" · ")
  }
  if (arrayPath === "voice.models") return VOICE_PROVIDER_LABELS[item?.name] || String(item?.name || "")
  if (arrayPath === "transcription.models") return TRANSCRIPTION_PROVIDER_LABELS[item?.name] || String(item?.name || "")
  return String(item?.api || item?.model || item?.type || item?.adapter || item?.command || item?.url || "")
}

function renderObjectArray(path, key, value) {
  const items = value
    .map((item, index) => {
      const open = state.openItems.has(`${path}#${index}`)
      const fresh = state.newArrayItem?.path === path && state.newArrayItem?.index === index
      const description = path === "subagents" ? `<span class="agent-description">${esc(item?.description || "")}</span>` : ""
      return `<details class="array-item ${fresh ? "is-new" : ""}" data-array-path="${esc(path)}" data-index="${index}" ${open ? "open" : ""}>
        <summary class="array-item-head"><span class="array-item-title">${esc(itemLabel(item, index))}</span>${description}<span class="array-item-hint">${esc(itemHint(item, path))}</span><span class="array-chevron"></span></summary>
        <div class="array-item-body">${renderArrayItemFields(item, path, index, "")}<div class="array-item-tools"><button class="inline-button danger" type="button" data-action="remove-array-item" data-array-path="${esc(path)}" data-index="${index}">删除此项</button></div></div></details>`
    })
    .join("")
  return `<div class="array-editor">${items}<button class="inline-button add-item" type="button" data-action="add-array-item" data-array-path="${esc(path)}">+ 添加一项</button></div>`
}

/** 已有语音模型按服务商模板补齐缺失字段，新增开关无需手改 YAML；子代理补齐可选默认字段 */
function arrayItemEntries(item, arrayPath, itemPath) {
  const entries = Object.entries(item)
  if (itemPath) return entries
  if (arrayPath === "subagents") {
    const keys = new Set(entries.map(([key]) => key))
    const defaults = [
      ["scope", SUBAGENT_DEFAULTS.scope],
      ["model_config", null],
      ["adapter", null],
      ["background", false],
      ["context_window_k", SUBAGENT_DEFAULTS.context_window_k],
      ["max_turns", 15],
      ["timeout_ms", 180000],
      ["skills", []],
    ]
    const extras = defaults.filter(([key]) => !keys.has(key))
    if (!extras.length) return entries
    const toolsIndex = entries.findIndex(([key]) => key === "tools")
    entries.splice(toolsIndex < 0 ? entries.length : toolsIndex, 0, ...extras)
    return entries
  }
  if (arrayPath !== "voice.models" || !VOICE_TEMPLATES[item?.name]) return entries
  const keys = new Set(entries.map(([key]) => key))
  for (const [key, value] of Object.entries(VOICE_TEMPLATES[item.name]())) {
    if (!keys.has(key)) entries.push([key, value])
  }
  return entries
}

function renderArrayItemFields(item, arrayPath, index, itemPath) {
  if (!isObj(item)) return renderArrayField(arrayPath, index, itemPath, "", item)
  const parts = []
  for (const [key, value] of arrayItemEntries(item, arrayPath, itemPath)) {
    if (arrayPath === "voice.models" && key === "api") continue
    const full = itemPath ? `${itemPath}.${key}` : key
    if (isObj(value) && !isJsonKey(key) && Object.keys(value).length) {
      const path = `${arrayPath}.${full}`
      const indexedPath = `${arrayPath}.${index}.${full}`
      const comment = state.config?.comments?.[indexedPath] || state.config?.comments?.[path] || ""
      const label = labelFor(path, key, comment)
      const hint = hintFor(path, key, comment)
      parts.push(`<div class="array-subgroup"><h4>${esc(label)}</h4>${hint && hint !== label ? `<p class="subgroup-hint">${esc(hint)}</p>` : ""}${renderArrayItemFields(value, arrayPath, index, full)}</div>`)
    } else {
      parts.push(renderArrayField(arrayPath, index, itemPath, key, value))
    }
  }
  return parts.join("")
}

function arrayFieldEdited(path, index, key, draft) {
  if (!draft) return false
  const original = getPath(state.config.effective, path)
  if (original?.length !== draft.length) return false
  return JSON.stringify(getPath(original[index], key)) !== JSON.stringify(getPath(draft[index], key))
}

function renderArrayField(arrayPath, index, itemPath, key, value) {
  const full = itemPath ? `${itemPath}.${key}` : key
  const id = `af-${arrayPath.replace(/[^A-Za-z0-9_-]/g, "-")}-${index}-${full.replace(/[^A-Za-z0-9_-]/g, "-")}`
  const lookupPath = full ? `${arrayPath}.${full}` : ""
  const indexedPath = full ? `${arrayPath}.${index}.${full}` : ""
  const info = infoForValue(value)
  const typeHint = lookupPath ? state.config?.typeHints?.[lookupPath] : ""
  if (typeHint && (value === null || value === undefined)) info.type = typeHint
  if (typeHint === "list") info.forceList = true
  const choices = lookupPath ? choicesFor(lookupPath, key) : []
  if (choices.length) info.choices = choices
  if (lookupPath && state.config?.emptyChoices?.[lookupPath]) info.allowEmpty = true
  // name 是 model_config 的引用键，改名会导致引用失效，只读展示
  if ((arrayPath === "voice.models" || arrayPath === "transcription.models") && key === "name") info.readonly = true
  if (arrayPath === "mcp.servers" && key === "url") info.httpUrl = true
  if (isObj(value) && (isJsonKey(key) || !Object.keys(value).length)) info.jsonObject = true
  if (isSwitch01(key) && typeof value === "number") info.switch01 = true
  const multi = multiOptionsFor(lookupPath, key)
  if (multi) info.multiOptions = multi
  const limit = numericLimit(lookupPath, key)
  if (limit) info.limit = limit
  const kind = info.readonly ? "只读" : multi ? "多选" : showAsKeyField(key, value) ? "密钥" : isCronField(key) && !choices.length && (value == null || typeof value === "string") ? "定时" : choices.length ? "选择" : info.switch01 ? "开关" : valueKind(value, key, info)
  const comment = full ? state.config?.comments?.[indexedPath] || state.config?.comments?.[lookupPath] || "" : ""
  const label = key ? labelFor(lookupPath, key, comment) : `第 ${index + 1} 项`
  const hint = key ? hintFor(lookupPath, key, comment) : ""
  const context = { arrayPath, itemIndex: index, itemPath: full }
  const edited = arrayFieldEdited(arrayPath, index, full, state.dirty.get(arrayPath))
  return `<div class="field array-field" data-key="${esc(lookupPath)}" ${edited ? "data-edited" : ""}><div class="field-info"><label for="${id}">${esc(label)}<span class="type-badge">${kind}</span></label><span class="field-key">${esc(full)}</span>${hint && hint !== label ? `<p>${esc(hint)}</p>` : ""}</div><div class="field-control">${renderControl(id, "", key, value, info, context)}</div></div>`
}

function readControl(element) {
  const kind = element.dataset.kind
  if (kind === "bool") return { ok: true, value: element.checked }
  if (kind === "switch01") return { ok: true, value: element.checked ? 1 : 0 }
  if (kind === "number") {
    if (element.value.trim() === "") return { ok: false, message: "数字不能为空" }
    const number = Number(element.value)
    if (!Number.isFinite(number)) return { ok: false, message: "数字格式不正确" }
    return { ok: true, value: number }
  }
  if (kind === "list") {
    const type = element.dataset.itemType || "string"
    const items = element.value
      .split(/\r?\n/)
      .map(item => item.trim())
      .filter(Boolean)
    if (type === "number") {
      const numbers = items.map(Number)
      if (numbers.some(number => !Number.isFinite(number))) return { ok: false, message: "列表里有非数字项" }
      return { ok: true, value: numbers }
    }
    if (type === "boolean") return { ok: true, value: items.map(item => item === "true") }
    return { ok: true, value: items }
  }
  if (kind === "json") {
    try {
      const value = JSON.parse(element.value)
      return { ok: true, value }
    } catch (err) {
      return { ok: false, message: `JSON 格式错误：${err.message}` }
    }
  }
  if (kind === "any") {
    const text = element.value.trim()
    if (!text) return { ok: true, value: null }
    if (/^[[{]/.test(text)) {
      try {
        return { ok: true, value: JSON.parse(text) }
      } catch (err) {
        return { ok: false, message: `JSON 格式错误：${err.message}` }
      }
    }
    if (text === "true" || text === "false") return { ok: true, value: text === "true" }
    if (/^-?\d+(?:\.\d+)?$/.test(text)) return { ok: true, value: Number(text) }
    return { ok: true, value: text }
  }
  return { ok: true, value: element.value }
}

function clampNumberInput(element) {
  const min = element.dataset.min === undefined ? null : Number(element.dataset.min)
  const max = element.dataset.max === undefined ? null : Number(element.dataset.max)
  if (min == null && max == null) return
  const value = Number(element.value)
  if (!Number.isFinite(value)) return
  const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, value))
  if (clamped === value) return
  element.value = String(clamped)
  handleEdit(element)
}

function clampAllNumberInputs() {
  for (const element of content().querySelectorAll('input[data-kind="number"][data-min], input[data-kind="number"][data-max]')) clampNumberInput(element)
}

function checkHttpUrl(input) {
  const item = input.closest("details.array-item")
  if (item?.querySelector('select[data-item-path="type"]')?.value === "stdio") {
    input.classList.remove("invalid")
    return true
  }
  const value = input.value.trim()
  const ok = /^https?:\/\/\S+$/i.test(value)
  input.classList.toggle("invalid", !ok)
  if (ok && input.value !== value) {
    input.value = value
    handleEdit(input)
  }
  return ok
}

function listOwner(element) {
  const arrayPath = element.dataset.listArrayPath
  if (arrayPath) return `${arrayPath}#${element.dataset.listItemIndex}#${element.dataset.listItemPath || ""}`
  return element.dataset.listPath || ""
}

function listControlId(owner, index) {
  return `li-${owner.replace(/[^A-Za-z0-9_-]/g, "-")}-${index}`
}

function listTarget(element) {
  const arrayPath = element.dataset.listArrayPath || ""
  if (arrayPath) {
    const arrayIndex = Number(element.dataset.listItemIndex)
    const itemPath = element.dataset.listItemPath || ""
    const array = clone(state.dirty.get(arrayPath) ?? getPath(state.config.effective, arrayPath) ?? [])
    const raw = itemPath ? getPath(array[arrayIndex], itemPath) : array[arrayIndex]
    return { arrayPath, arrayIndex, itemPath, array, list: Array.isArray(raw) ? clone(raw) : [] }
  }
  const path = element.dataset.listPath || ""
  const raw = state.dirty.get(path) ?? getPath(state.config.effective, path)
  return { path, list: Array.isArray(raw) ? clone(raw) : [] }
}

function commitList(target) {
  if (target.arrayPath) {
    if (target.itemPath) setPath(target.array[target.arrayIndex], target.itemPath, target.list)
    else target.array[target.arrayIndex] = target.list
    setDirty(target.arrayPath, target.array)
    return
  }
  if (target.path) setDirty(target.path, target.list)
}

function handleListEdit(element) {
  const type = element.dataset.listType || "string"
  const draft = element.dataset.listDraft === "1"
  let value = element.value
  if (type === "number") {
    if (element.value.trim() === "") {
      if (draft) return

      value = null
    } else {
      value = Number(element.value)
      if (!Number.isFinite(value)) {
        if (!draft) element.classList.add("invalid")
        return
      }
    }
  } else if (type === "boolean") {
    value = element.checked
  }
  element.classList.remove("invalid")
  const target = listTarget(element)
  if (draft) {
    if (value === "" || value === null) return
    element.dataset.listDraft = "0"
    state.draftListItem = null
    target.list.push(value)
    commitList(target)
    return
  }
  const index = Number(element.dataset.listIndex)
  if (index < 0 || index >= target.list.length) return
  target.list[index] = value
  commitList(target)
}

function addListItem(button) {
  const target = listTarget(button)
  const owner = listOwner(button)
  if (target.arrayPath) state.openItems.add(`${target.arrayPath}#${target.arrayIndex}`)
  state.draftListItem = { owner, index: target.list.length }
  state.focusListItem = listControlId(owner, target.list.length)
  renderContent()
  requestAnimationFrame(() => {
    const node = document.getElementById(state.focusListItem)
    state.focusListItem = null
    if (!node) return
    node.focus()
    node.scrollIntoView({ block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" })
  })
}

function removeListItem(button) {
  if (button.dataset.listDraft === "1") {
    state.draftListItem = null
    renderContent()
    return
  }
  const target = listTarget(button)
  const index = Number(button.dataset.listIndex)
  if (index < 0 || index >= target.list.length) return
  target.list.splice(index, 1)
  if (target.arrayPath) state.openItems.add(`${target.arrayPath}#${target.arrayIndex}`)
  commitList(target)
  renderContent()
}

function commitFieldValue(element, value) {
  if (element.dataset.arrayPath) {
    const arrayPath = element.dataset.arrayPath
    const index = Number(element.dataset.itemIndex)
    const itemPath = element.dataset.itemPath || ""
    const array = clone(state.dirty.get(arrayPath) ?? getPath(state.config.effective, arrayPath) ?? [])
    if (!Array.isArray(array) || !isObj(array[index])) return
    if (itemPath) setPath(array[index], itemPath, value)
    else array[index] = value
    element.closest(".array-field")?.toggleAttribute("data-edited", arrayFieldEdited(arrayPath, index, itemPath, array))
    if (arrayPath === "subagents") {
      const header = element.closest(".array-item")?.querySelector(".array-item-head")
      if (header) {
        header.querySelector(".array-item-title").textContent = itemLabel(array[index], index)
        header.querySelector(".agent-description").textContent = array[index].description || ""
        header.querySelector(".array-item-hint").textContent = itemHint(array[index], arrayPath)
      }
    }
    setDirty(arrayPath, array)
    return
  }
  setDirty(element.dataset.path, value)
}

async function undoField(row) {
  const path = row.dataset.field
  if (row.querySelector(".array-editor") && !(await confirmDialog("撤销整组修改？", "将恢复此列表上次保存的内容，包括已添加或移除的项目。其他配置项保持不变。", "撤销整组"))) return
  state.dirty.delete(path)
  const owner = state.draftListItem?.owner
  if (owner === path || owner?.startsWith(`${path}#`)) state.draftListItem = null
  const parts = path.split(".")
  const value = state.dirty.has(parts[0]) ? getPath(state.dirty.get(parts[0]), parts.slice(1).join(".")) : getPath(state.config.effective, path)
  const top = row.getBoundingClientRect().top
  row.outerHTML = renderRow(parts, parts.at(-1), value)
  showFormNavigation(true, state.dirty)
  renderDirty()
  const restored = content().querySelector(`[data-field="${cssEscape(path)}"]`)
  if (!restored?.getClientRects().length) return
  window.scrollBy(0, restored.getBoundingClientRect().top - top)
  restored.querySelector("input, textarea, select, summary")?.focus({ preventScroll: true })
}

function handleEdit(element) {
  const result = readControl(element)
  element.classList.toggle("invalid", !result.ok)
  if (!result.ok) return
  commitFieldValue(element, result.value)
}

function updateMulti(box) {
  // 保留原有配置顺序，避免勾选一个选项时重排其他项。
  const checked = [...box.querySelectorAll("[data-multi-option]:checked")]
  checked.sort((a, b) => (a.dataset.order ?? Number.MAX_SAFE_INTEGER) - (b.dataset.order ?? Number.MAX_SAFE_INTEGER))
  const values = checked.map(input => (input.dataset.multiType === "number" ? Number(input.dataset.multiValue) : input.dataset.multiValue))
  box.querySelector(".multi-preview").innerHTML = multiPreview(values)
  box.querySelector(".multi-count").textContent = `已选 ${values.length} 项`
  commitFieldValue(box, values)
}

function addMultiValue(button) {
  const box = button.closest("[data-multi]")
  const input = box?.querySelector("[data-multi-input]")
  const text = input?.value.trim()
  if (!text) return
  const options = new Map([...box.querySelectorAll("[data-multi-option]")].map(option => [option.dataset.multiValue, option]))
  for (const token of new Set(text.split(/[,，\s]+/).filter(Boolean))) {
    if (options.has(token)) {
      options.get(token).checked = true
      continue
    }
    const value = /^\d+$/.test(token) ? Number(token) : token
    box.querySelector(".multi-list").insertAdjacentHTML("beforeend", multiOption({ value, label: token, extra: true }, options.size))
  }
  input.value = ""
  updateMulti(box)
  filterMultiOptions(box)
  input.focus()
}

function filterMultiOptions(box) {
  const query = box.querySelector("[data-multi-search]")?.value.trim().toLowerCase()
  for (const option of box.querySelectorAll(".multi-option")) option.hidden = !!query && !option.textContent.toLowerCase().includes(query)
  const hint = box.querySelector(".control-hint")
  hint.hidden = !!box.querySelector(".multi-option:not([hidden])")
  hint.textContent = query ? "未找到匹配的选项" : "暂无可选项，可在下方手动添加。"
}

async function removeGroupSection(key) {
  if (!key || key === "default" || !state.config) return
  const exists = Object.prototype.hasOwnProperty.call(state.config.effective, key)
  const ok = await confirmDialog("删除单独设置？", exists ? `将删除「${groupSectionLabel(key)}」的覆盖设置，保存后生效。` : `将移除尚未保存的「${groupSectionLabel(key)}」。`, "删除")
  if (!ok) return
  for (const path of [...state.dirty.keys()]) if (path === key || path.startsWith(`${key}.`)) state.dirty.delete(path)
  if (exists) {
    state.removals.add(key)
    toast("已标记删除，保存后生效")
  } else {
    state.removals.delete(key)
    toast("已移除该设置")
  }
  renderContent()
  renderDirty()
}

async function addGroupSection() {
  if (!state.config) return
  const bots = state.data?.bots || []
  const groups = state.data?.groups || []
  const type = await chooseDialog("添加单独设置", "选择配置生效的范围。", [
    { value: "bot", label: "机器人单独设置", description: "该机器人下所有群共用的设置" },
    { value: "group", label: "群单独设置", description: "所有机器人在该群的设置" },
    { value: "both", label: "机器人群单独设置", description: "指定机器人在指定群的设置" },
  ])
  if (!type) return
  let botId = ""
  let groupId = ""
  if (type === "bot" || type === "both") {
    if (bots.length) {
      botId = await chooseDialog(
        "选择机器人",
        "选择该设置适用的机器人。",
        bots.map(item => ({ value: item.self_id, label: item.nickname ? `${item.nickname}（${item.self_id}）` : item.self_id })),
      )
      if (!botId) return
    } else {
      botId = await textDialog("机器人账号", "当前没有已连接的机器人，请手动输入机器人账号。", "例如 114514")
      if (!botId) return
      if (!/^[\w-]+$/.test(String(botId))) return toast("机器人账号格式不正确", "error")
    }
  }
  if (type === "group" || type === "both") {
    const candidates = type === "both" ? groups.filter(group => (group.bot_ids || []).some(id => String(id) === String(botId))) : groups
    if (candidates.length) {
      groupId = await chooseDialog(
        "选择群",
        "选择该设置适用的群。",
        candidates.map(group => ({ value: group.group_id, label: `${group.group_name}（${group.group_id}）` })),
      )
      if (!groupId) return
    } else {
      groupId = await textDialog("群号", "没有从在线机器人获取到群列表，请手动输入群号。", "例如 123456789")
      if (!groupId) return
      if (!/^\d+$/.test(String(groupId))) return toast("群号必须是数字", "error")
    }
  }
  const key = type === "bot" ? `${botId}:default` : type === "group" ? String(groupId) : `${botId}:${groupId}`
  if (state.removals.has(key)) {
    state.removals.delete(key)
    renderContent()
    return toast("已恢复该设置")
  }
  if (Object.prototype.hasOwnProperty.call(state.config.effective, key) || state.dirty.has(key)) return toast("该设置已存在", "error")
  const base = isObj(state.config.effective.default) ? clone(state.config.effective.default) : {}
  state.openSections.add(key)
  setDirty(key, base)
  renderContent()
  requestAnimationFrame(() => {
    const label = groupSectionLabel(key)
    const target = [...content().querySelectorAll(".card")].find(card => card.querySelector(".card-head h2")?.textContent === label)
    target?.scrollIntoView({ block: "start", behavior: reduceMotion() ? "auto" : "smooth" })
  })
}

function revealSecret(button) {
  const target = document.getElementById(button.dataset.target)
  if (!target) return
  if (target.tagName === "INPUT") {
    target.type = target.type === "password" ? "text" : "password"
    button.textContent = target.type === "password" ? "显示" : "隐藏"
  } else {
    target.classList.toggle("revealed")
    button.textContent = target.classList.contains("revealed") ? "隐藏" : "显示"
  }
}

function formatJson(button) {
  const target = document.getElementById(button.dataset.target)
  if (!target) return
  try {
    target.value = JSON.stringify(JSON.parse(target.value), null, 2)
    handleEdit(target)
  } catch (err) {
    toast(`JSON 格式错误：${err.message}`, "error")
  }
}

function syncEditorMeta() {
  const area = $("#editor-area")
  const meta = $("#editor-meta")
  if (!area || !meta) return
  const text = area.value
  meta.textContent = `${text.split(/\r?\n/).length} 行 · ${fmtNum(text.length)} 字符`
}

function openEditor(target) {
  const overlay = $("#editor")
  const area = $("#editor-area")
  if (!overlay || !area || !target) return
  state.editorTarget = target
  const field = target.closest(".field")
  const label = field?.querySelector(".field-info label")
  const title = $("#editor-title")
  if (title) title.textContent = label ? label.childNodes[0]?.textContent?.trim() || "编辑文本" : "编辑文本"
  area.value = target.value
  syncEditorMeta()
  showModal(overlay, area)
}

function closeEditor() {
  const overlay = $("#editor")
  if (!overlay?.classList.contains("open")) return
  const target = state.editorTarget
  state.editorTarget = null
  hideLayer(overlay)
  target?.focus?.()
}

function arrayDraft(path) {
  return clone(state.dirty.get(path) ?? getPath(state.config.effective, path) ?? [])
}

function uniqueName(base, array) {
  const names = new Set((Array.isArray(array) ? array : []).map(item => (typeof item?.name === "string" ? item.name.trim() : "")).filter(Boolean))
  let name = base
  let suffix = 2
  while (names.has(name)) name = `${base}-${suffix++}`
  return name
}

function modelTemplate(type, array) {
  const template = MODEL_TEMPLATES[type] || MODEL_TEMPLATES.gemini
  return { name: uniqueName(type, array), ...template() }
}

function voiceTemplate(provider) {
  const template = VOICE_TEMPLATES[provider] || VOICE_TEMPLATES.wusound
  return { name: provider, ...template() }
}

function transcriptionTemplate(provider) {
  const template = TRANSCRIPTION_TEMPLATES[provider] || TRANSCRIPTION_TEMPLATES.deepseek
  return { name: provider, ...template() }
}

function mcpTemplate(type, array) {
  const template = MCP_TEMPLATES[type] || MCP_TEMPLATES.http
  return { name: uniqueName(type, array), ...template() }
}

async function addArrayItem(path) {
  const array = arrayDraft(path)
  if (!Array.isArray(array)) return
  let item
  if (state.name === "core:aigc" && path === "models") {
    const type = await chooseDialog("添加模型配置", "先选择模型类型，之后只会生成该类型支持的配置项。", MODEL_API_OPTIONS)
    if (!type) return
    item = modelTemplate(type, array)
  } else if (state.name === "core:aigc" && path === "voice.models") {
    const used = new Set(
      array
        .map(item =>
          String(item?.name || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    )
    const options = VOICE_PROVIDER_OPTIONS.filter(option => !used.has(option.value))
    if (!options.length) return toast("每个服务商只能添加一份配置")
    const provider = await chooseDialog("添加语音模型", "每个服务商只能添加一份配置，之后只需填写该模板需要的字段。", options)
    if (!provider) return
    item = voiceTemplate(provider)
  } else if (state.name === "core:aigc" && path === "transcription.models") {
    const used = new Set(
      array
        .map(item =>
          String(item?.name || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    )
    const options = TRANSCRIPTION_PROVIDER_OPTIONS.filter(option => !used.has(option.value))
    if (!options.length) return toast("每个服务商只能添加一份配置")
    const provider = await chooseDialog("添加转写模型", "每个服务商只能添加一份配置，之后只需填写该模板需要的字段。", options)
    if (!provider) return
    item = transcriptionTemplate(provider)
  } else if (state.name === "core:aigc" && path === "mcp.servers") {
    const type = await chooseDialog("添加 MCP 服务器", "先选择连接类型，之后只会生成该类型支持的配置项。", MCP_TYPE_OPTIONS)
    if (!type) return
    item = mcpTemplate(type, array)
  } else if (state.name === "core:aigc" && path === "subagents") {
    item = { name: "", description: "", prompt: "", ...SUBAGENT_DEFAULTS, tools: [] }
  } else {
    item = array.length && isObj(array[0]) ? emptyLike(array[0]) : {}
  }
  array.push(item)
  const index = array.length - 1
  state.openItems.add(`${path}#${index}`)
  state.newArrayItem = { path, index }
  setDirty(path, array)
  renderContent()
  requestAnimationFrame(() => {
    const target = content().querySelector(`details.array-item[data-array-path="${cssEscape(path)}"][data-index="${index}"]`)
    target?.scrollIntoView({ block: "start", behavior: reduceMotion() ? "auto" : "smooth" })
  })
}

function removeArrayItem(path, index) {
  const array = arrayDraft(path)
  if (!Array.isArray(array)) return
  array.splice(index, 1)
  for (let i = index; i <= array.length; i++) {
    const id = `${path}#${i}`
    if (state.openItems.has(`${path}#${i + 1}`)) state.openItems.add(id)
    else state.openItems.delete(id)
  }
  setDirty(path, array)
  renderContent()
}

function handleMiaoCfgInput(element) {
  const key = element.dataset.miaoCfg
  if (!key) return
  let value
  if (element.type === "checkbox") value = element.checked
  else if (element.type === "number") {
    if (element.value.trim() === "") return
    value = Number(element.value)
    if (!Number.isFinite(value)) return
    const min = element.min === "" ? null : Number(element.min)
    const max = element.max === "" ? null : Number(element.max)
    if (min != null) value = Math.max(min, value)
    if (max != null) value = Math.min(max, value)
    if (String(value) !== element.value) element.value = String(value)
  } else value = element.value
  setDirty(`helpCfg.${key}`, value)
  refreshMiaoPreview()
}

function setMiaoThemeAll(input) {
  setDirty("helpCfg.theme", input.checked ? "all" : [])
  renderContent()
}

function setMiaoThemeItem() {
  const themes = state.config?.themes || []
  const checked = [...content().querySelectorAll("[data-miao-theme]:checked")].map(input => input.dataset.miaoTheme)
  setDirty("helpCfg.theme", themes.length && checked.length === themes.length ? "all" : checked)
  renderContent()
}

function setMiaoThemeExclude() {
  const checked = [...content().querySelectorAll("[data-miao-theme-exclude]:checked")].map(input => input.dataset.miaoThemeExclude)
  setDirty("helpCfg.themeExclude", checked)
  renderContent()
}

function applyMiaoThemeResult(result) {
  if (Array.isArray(result?.themes)) state.config.themes = result.themes
  if (state.miaoStyleTheme && !(state.config.themes || []).some(theme => theme.name === state.miaoStyleTheme)) state.miaoStyleTheme = ""
  if (state.miaoStyleDraft && !(state.config.themes || []).some(theme => theme.name === state.miaoStyleDraft.theme)) state.miaoStyleDraft = null
  const cfg = state.config?.effective?.helpCfg
  if (!result?.helpCfg || !cfg) return
  if (result.helpCfg.theme !== undefined) {
    cfg.theme = result.helpCfg.theme
    state.dirty.delete("helpCfg.theme")
  }
  if (result.helpCfg.themeExclude !== undefined) {
    cfg.themeExclude = result.helpCfg.themeExclude
    state.dirty.delete("helpCfg.themeExclude")
  }
}

async function uploadMiaoThemeImage(url, file, method) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": file.type || "image/png" },
    body: await file.arrayBuffer(),
    credentials: "same-origin",
  })
  if (res.status === 401) {
    showLogin()
    throw new Error("需要登录")
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function toggleMiaoThemeEdit(name) {
  state.miaoThemeEdit = state.miaoThemeEdit === name ? "" : name
  state.miaoThemeEditFile = null
  renderContent()
}

async function createMiaoThemeFromUi() {
  const input = content().querySelector("[data-miao-theme-create]")
  const name = input?.value.trim() || ""
  const file = state.miaoThemeCreateFile
  if (!name) return toast("请输入主题名称", "error")
  if (!file) return toast("请选择主图", "error")
  try {
    const result = await uploadMiaoThemeImage(`${API}/miao-help/themes?name=${encodeURIComponent(name)}`, file, "POST")
    state.miaoThemeCreateFile = null
    state.miaoStyleDraft = null
    applyMiaoThemeResult(result)
    state.miaoStyleTheme = name
    renderContent()
    const made = (result.themes || []).find(theme => theme.name === name)
    toast("主题已创建，可在「主题配色」中调整")
  } catch (err) {
    toast(err.message, "error")
  }
}

async function saveMiaoThemeFromUi(name) {
  const panel = content().querySelector(`[data-miao-theme-editor="${cssEscape(name)}"]`)
  if (!panel) return
  const newName = panel.querySelector("[data-miao-theme-name]")?.value.trim() || name
  let current = name
  try {
    if (newName !== name) {
      const wasStyleTheme = state.miaoStyleTheme === name
      const draft = state.miaoStyleDraft?.theme === name ? state.miaoStyleDraft : null
      const renamed = await api(`/miao-help/themes/${encodeURIComponent(name)}`, { method: "PATCH", body: { name: newName } })
      applyMiaoThemeResult(renamed)
      if (wasStyleTheme) state.miaoStyleTheme = newName
      if (draft) state.miaoStyleDraft = { theme: newName, style: draft.style }
      current = newName
      state.miaoThemeEdit = newName
    }
    if (state.miaoThemeEditFile) {
      const uploaded = await uploadMiaoThemeImage(`${API}/miao-help/themes/${encodeURIComponent(current)}/main`, state.miaoThemeEditFile, "PUT")
      applyMiaoThemeResult(uploaded)
      state.miaoThemeEditFile = null
    }
    renderContent()
    toast("主题已保存")
  } catch (err) {
    toast(err.message, "error")
  }
}

async function saveMiaoThemeStyleFromUi(name) {
  const scope = content().querySelector(`[data-miao-theme-style-theme="${cssEscape(name)}"]`)
  if (!scope) return
  const style = { ...(state.miaoStyleDraft?.theme === name ? state.miaoStyleDraft.style : {}) }
  for (const input of scope.querySelectorAll("[data-miao-theme-style]")) style[input.dataset.miaoThemeStyle] = input.type === "number" ? Number(input.value) : input.value
  try {
    const result = await api(`/miao-help/themes/${encodeURIComponent(name)}/style`, { method: "PUT", body: { style } })
    state.miaoStyleDraft = null
    applyMiaoThemeResult(result)
    renderContent()
    toast("主题配色已保存")
  } catch (err) {
    toast(err.message, "error")
  }
}

async function refreshMiaoThemeList() {
  try {
    const result = await api("/miao-help/themes")
    applyMiaoThemeResult(result)
    renderContent()
    toast("主题列表已刷新")
  } catch (err) {
    toast(err.message, "error")
  }
}

function updateMiaoStyleDraftFor(themeName, key, value) {
  if (!themeName) return
  const theme = (state.config.themes || []).find(item => item.name === themeName)
  const base = { ...(theme?.style || {}), ...(state.miaoStyleDraft?.theme === themeName ? state.miaoStyleDraft.style : {}) }
  base[key] = value
  state.miaoStyleDraft = { theme: themeName, style: base }
  refreshMiaoPreview()
}

function updateMiaoStyleDraft(element, key, value) {
  const scope = element.closest("[data-miao-theme-style-theme]")
  updateMiaoStyleDraftFor(scope?.dataset.miaoThemeStyleTheme, key, value)
}

function handleMiaoStyleInput(input) {
  const key = input.dataset.miaoThemeStyle
  if (!key) return
  let value = input.type === "number" ? Number(input.value) : input.value
  if (input.type === "number" && (input.value.trim() === "" || !Number.isFinite(value))) return
  if (input.matches("[data-miao-color-value]")) {
    const parsed = parseCssColor(value)
    const control = input.closest(".miao-color-control")
    if (parsed && control) {
      const picker = control.querySelector("[data-miao-color-picker]")
      const alpha = control.querySelector("[data-miao-color-alpha]")
      const label = control.querySelector(".miao-color-alpha-value")
      if (picker) picker.value = colorToHex(parsed)
      if (alpha) alpha.value = String(Math.round(parsed.a * 100))
      if (label) label.textContent = `${Math.round(parsed.a * 100)}%`
    }
  }
  updateMiaoStyleDraft(input, key, value)
}

function handleMiaoColorInput(input) {
  const control = input.closest("[data-miao-color]")
  if (!control) return
  const picker = control.querySelector("[data-miao-color-picker]")
  const alpha = control.querySelector("[data-miao-color-alpha]")
  const text = control.querySelector("[data-miao-color-value]")
  const label = control.querySelector(".miao-color-alpha-value")
  const parsed = parseCssColor(picker?.value) || { r: 0, g: 0, b: 0, a: 1 }
  const value = Number(alpha?.value ?? 100) / 100
  const css = colorToCss({ ...parsed, a: value })
  if (text) text.value = css
  if (label) label.textContent = `${Math.round(value * 100)}%`
  updateMiaoStyleDraft(control, control.dataset.miaoColor, css)
}

function handleMiaoShadowSelect(select) {
  const control = select.closest(".miao-shadow-control")
  const key = control?.dataset.miaoShadowControl
  const custom = control?.querySelector("[data-miao-shadow-custom]")
  if (!key || !custom) return
  if (select.value === "__custom") {
    custom.hidden = false
    custom.focus()
    updateMiaoStyleDraft(custom, key, custom.value)
    return
  }
  custom.value = select.value
  custom.hidden = true
  updateMiaoStyleDraft(custom, key, select.value)
}

async function deleteMiaoThemeFromUi(name) {
  const ok = await confirmDialog("删除主题？", `将删除主题「${name}」及其背景和配色，无法恢复。`, "删除")
  if (!ok) return
  try {
    const result = await api(`/miao-help/themes/${encodeURIComponent(name)}`, { method: "DELETE" })
    applyMiaoThemeResult(result)
    if (state.miaoThemeEdit === name) state.miaoThemeEdit = ""
    state.miaoThemeEditFile = null
    renderContent()
    toast("主题已删除")
  } catch (err) {
    toast(err.message, "error")
  }
}

function handleHelpContentEdit(element) {
  const gi = Number(element.dataset.hpGroup)
  const itemIndex = element.dataset.hpItem
  const field = element.dataset.hpField
  const groups = miaoHelpGroups()
  const group = groups[gi]
  if (!group) return
  if (itemIndex == null) {
    if (field === "group") group.group = element.textContent
    else if (field === "auth") {
      if (element.value) group.auth = element.value
      else delete group.auth
    } else return
  } else {
    const ii = Number(itemIndex)
    const item = group.list?.[ii]
    if (!item) return
    if (field === "icon") {
      const icon = Math.max(0, Math.floor(Number(element.value) || 0))
      item.icon = icon
      const iconEl = element.parentElement?.querySelector(".hp-icon")
      if (iconEl) {
        iconEl.style.display = icon ? "" : "none"
        if (icon) iconEl.style.backgroundPosition = helpIconPosition(icon).replace("background-position:", "")
      }
    } else if (field === "title" || field === "desc") item[field] = element.textContent
    else return
  }
  setDirty("helpList", groups)
}

function addMiaoGroup() {
  const groups = miaoHelpGroups()
  groups.push({ group: "新分组", list: [] })
  setDirty("helpList", groups)
  renderContent()
}

async function removeMiaoGroup(index) {
  const groups = miaoHelpGroups()
  const group = groups[index]
  if (!group) return
  const ok = await confirmDialog("删除帮助分组？", `将删除「${group.group || "未命名分组"}」及其下所有帮助项，保存后生效。`, "删除")
  if (!ok) return
  groups.splice(index, 1)
  setDirty("helpList", groups)
  renderContent()
}

function addMiaoItem(groupIndex) {
  const groups = miaoHelpGroups()
  const group = groups[groupIndex]
  if (!group) return
  if (!Array.isArray(group.list)) group.list = []
  group.list.push({ icon: 1, title: "", desc: "" })
  setDirty("helpList", groups)
  renderContent()
  requestAnimationFrame(() => {
    const node = content().querySelector(`[data-hp-group="${groupIndex}"][data-hp-item="${group.list.length - 1}"][data-hp-field="title"]`)
    node?.focus()
  })
}

function removeMiaoItem(groupIndex, itemIndex) {
  const groups = miaoHelpGroups()
  if (!Array.isArray(groups[groupIndex]?.list)) return
  groups[groupIndex].list.splice(itemIndex, 1)
  setDirty("helpList", groups)
  renderContent()
}

function beginSave() {
  beginNavigation()
  content().inert = true
  $("#editor-area").readOnly = true
  const button = $("#save")
  clearTimeout(state.saveTimer)
  button.classList.remove("is-saved")
  button.classList.add("is-saving")
  button.setAttribute("aria-busy", "true")
  button.disabled = true
  button.textContent = "保存中…"
  document.querySelector(".toolbar")?.classList.add("is-saving")
}

function endSave(ok) {
  content().inert = false
  $("#editor-area").readOnly = false
  const button = $("#save")
  document.querySelector(".toolbar")?.classList.remove("is-saving")
  button.classList.remove("is-saving")
  button.removeAttribute("aria-busy")
  if (!ok) {
    button.textContent = "保存"
    renderDirty()
    return
  }
  button.classList.add("is-saved")
  button.textContent = "已保存"
  state.saveTimer = setTimeout(() => {
    button.classList.remove("is-saved")
    button.textContent = "保存"
    renderDirty()
  }, 1500)
}

function shakeField(element) {
  element.classList.remove("invalid")
  void element.offsetWidth
  element.classList.add("invalid")
}

function savedNotice() {
  if (state.name === "core:aigc") return "已保存，MCP 服务配置变更请重连，增删服务后请重启"
  if (state.name === "core:bot") return "已保存，端口等启动设置重启后生效"
  return "已保存"
}

async function save() {
  if ($("#save").classList.contains("is-saving")) return
  if (!state.config) return
  if (state.mode === "yaml") return saveRaw()
  clampAllNumberInputs()
  let invalidUrl = null
  for (const input of content().querySelectorAll('[data-validate="http-url"]')) if (!checkHttpUrl(input)) invalidUrl ||= input
  if (invalidUrl) {
    revealSetting(invalidUrl)
    shakeField(invalidUrl)
    return toast("MCP 服务地址必填，且需以 http:// 或 https:// 开头", "error")
  }
  if (!state.dirty.size && !state.removals.size) return toast("没有需要保存的修改")
  const invalid = content().querySelector("[data-kind].invalid")
  if (invalid) {
    revealSetting(invalid)
    shakeField(invalid)
    return toast("请先修正高亮的字段", "error")
  }
  beginSave()
  try {
    const result = await api("/config", { method: "PUT", body: { name: state.name, revision: state.config.revision, patch: buildPatch(), remove: [...state.removals] } })
    state.config = result.config
    state.raw = null
    state.dirty.clear()
    state.removals.clear()
    state.draftListItem = null
    renderAll()
    endSave(true)
    toast(savedNotice())
  } catch (err) {
    endSave(false)
    toast(err.message, "error")
  }
}

async function saveRaw() {
  if (!state.raw || !state.rawDirty) return toast("没有需要保存的修改")
  beginSave()
  try {
    const result = await api("/raw", { method: "PUT", body: { name: state.name, revision: state.raw.revision, content: $("#raw-editor").value } })
    state.config = result.config
    await loadRaw(state.name)
    renderAll()
    endSave(true)
    toast(savedNotice())
  } catch (err) {
    endSave(false)
    toast(err.message, "error")
  }
}

function renderRaw() {
  const special = state.config?.special === "miao-help"
  if (!state.raw) return `<div class="card"><div class="empty">正在读取${special ? "源码" : " YAML"}…</div></div>`
  const lines = state.raw.content.split(/\r?\n/).length
  const title = special ? "JS 源码" : "原始 YAML"
  const copy = special ? "help.js 源码；首次保存会生成 help.js。" : "原始 YAML；保存前会校验语法。"
  return `<section class="card raw-card"><header class="card-head"><h2>${title}</h2><p>${copy}</p></header><div class="card-body"><textarea id="raw-editor" class="input textarea mono raw-editor" spellcheck="false">${esc(state.raw.content)}</textarea><div class="raw-meta"><span>${lines} 行</span><span>${fmtNum(state.raw.content.length)} 字符</span><button class="inline-button" type="button" data-action="reload-raw">重新读取</button></div></div></section>`
}

function switchConfig(name) {
  return navigate({ name })
}

async function switchMode(mode) {
  if ($("#save").classList.contains("is-saving")) return
  const id = beginNavigation()
  if (mode === state.mode) return
  if (isDirty() && !(await confirmDialog("放弃未保存的修改？", "切换编辑模式会丢弃当前未保存的修改。", "放弃修改"))) return
  if (mode === "yaml" && state.raw?.name !== state.name) {
    $(".main").setAttribute("data-loading", "")
    try {
      const raw = await readRaw(state.name)
      if (id !== navigationId) return
      state.raw = raw
    } finally {
      if (id === navigationId) $(".main").removeAttribute("data-loading")
    }
  }
  if (id !== navigationId) return
  state.mode = mode
  resetFormNavigation()
  state.dirty.clear()
  state.removals.clear()
  state.rawDirty = false
  state.draftListItem = null
  renderAll()
  animateContentIn(false)
}

function confirmDialog(title, message, label) {
  return new Promise(resolve => {
    const dialog = $("#dialog")
    state.dialogResolve = resolve
    dialog.innerHTML = `<div class="dialog-card" role="dialog" aria-modal="true" aria-labelledby="dialog-title"><div class="dialog-body"><h2 id="dialog-title">${esc(title)}</h2><p>${esc(message)}</p></div><div class="dialog-actions"><button class="button" type="button" data-dialog="cancel">取消</button><button class="button primary" type="button" data-dialog="ok">${esc(label)}</button></div></div>`
    showModal(dialog, dialog.querySelector('[data-dialog="cancel"]'))
  })
}

function chooseDialog(title, message, options) {
  return new Promise(resolve => {
    const dialog = $("#dialog")
    state.dialogResolve = resolve
    const items = options.map(option => `<button class="choice-item" type="button" data-choice="${esc(option.value)}"><span class="choice-copy"><span class="choice-label">${esc(option.label)}</span>${option.description ? `<span class="choice-desc">${esc(option.description)}</span>` : ""}</span><span class="choice-tag">${esc(option.value)}</span></button>`).join("")
    const search = options.length > 10 ? `<input class="input choice-search" data-choice-search placeholder="搜索…" autocomplete="off" spellcheck="false" />` : ""
    dialog.innerHTML = `<div class="dialog-card dialog-choices" role="dialog" aria-modal="true" aria-labelledby="dialog-title"><div class="dialog-body"><h2 id="dialog-title">${esc(title)}</h2><p>${esc(message)}</p></div><div class="choice-list">${search}${items}</div><div class="dialog-actions dialog-actions-single"><button class="button" type="button" data-dialog="cancel">取消</button></div></div>`
    showModal(dialog, dialog.querySelector(".choice-item"))
  })
}

function textDialog(title, message, placeholder = "") {
  return new Promise(resolve => {
    const dialog = $("#dialog")
    state.dialogResolve = resolve
    dialog.innerHTML = `<div class="dialog-card" role="dialog" aria-modal="true" aria-labelledby="dialog-title"><div class="dialog-body"><h2 id="dialog-title">${esc(title)}</h2><p>${esc(message)}</p><input id="dialog-input" class="input dialog-input" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" /></div><div class="dialog-actions"><button class="button" type="button" data-dialog="cancel">取消</button><button class="button primary" type="button" data-dialog="ok">确定</button></div></div>`
    showModal(dialog, dialog.querySelector("#dialog-input"))
  })
}

function updateModalLock() {
  const dialog = $("#dialog")
  const editor = $("#editor")
  document.body.classList.toggle("modal-open", Boolean(dialog && !dialog.hidden) || Boolean(editor && !editor.hidden))
}

function closeDialog(result) {
  const dialog = $("#dialog")
  if (!dialog.classList.contains("open")) return
  const resolve = state.dialogResolve
  state.dialogResolve = null
  hideLayer(dialog)
  resolve?.(result)
}

function bindEvents() {
  const gate = $("#gate")
  let gateFrame = 0
  gate?.addEventListener("pointermove", event => {
    if (reduceMotion() || event.pointerType === "touch" || gateFrame) return
    gateFrame = requestAnimationFrame(() => {
      gateFrame = 0
      const rect = gate.getBoundingClientRect()
      const x = ((event.clientX - rect.left) / rect.width - 0.5) * 28
      const y = ((event.clientY - rect.top) / rect.height - 0.5) * 22
      gate.style.setProperty("--gate-x", `${x.toFixed(2)}px`)
      gate.style.setProperty("--gate-y", `${y.toFixed(2)}px`)
    })
  })
  gate?.addEventListener("pointerleave", () => {
    cancelAnimationFrame(gateFrame)
    gateFrame = 0
    gate.style.setProperty("--gate-x", "0px")
    gate.style.setProperty("--gate-y", "0px")
  })

  $("#config-search").addEventListener("input", event => {
    state.search = event.target.value
    renderSidebar()
  })

  $("#config-search-clear")?.addEventListener("click", () => {
    const input = $("#config-search")
    input.value = ""
    state.search = ""
    renderSidebar()
    input.focus()
  })

  for (const button of document.querySelectorAll(".home-link")) {
    const name = button.id.slice(0, -4)
    button.addEventListener("click", () => navigate(name === "kb" ? "knowledge" : name === "agent" ? "sessions" : name))
  }
  $("#sidebar-toggle")?.addEventListener("click", () => setSidebar(!sidebarOpen()))
  $("#sidebar-close")?.addEventListener("click", () => setSidebar(false))
  $("#sidebar-backdrop")?.addEventListener("click", () => setSidebar(false))

  $("#config-groups").addEventListener("click", event => {
    if (event.target.closest('[data-action="clear-search"]')) {
      const input = $("#config-search")
      input.value = ""
      state.search = ""
      renderSidebar()
      input.focus()
      return
    }
    const toggle = event.target.closest("[data-group]")
    if (toggle) {
      const id = toggle.dataset.group
      const open = toggle.getAttribute("aria-expanded") !== "true"
      toggle.setAttribute("aria-expanded", String(open))
      toggle.nextElementSibling?.classList.toggle("collapsed", !open)
      if (!state.search.trim()) {
        if (open) state.expanded.add(id)
        else state.expanded.delete(id)
        saveExpanded()
      }
      return
    }
    const item = event.target.closest("[data-name]")
    if (item) {
      switchConfig(item.dataset.name).then(switched => {
        if (switched) setSidebar(false)
      })
    }
  })

  $("#config-history").addEventListener("click", () => {
    if ($("#save").classList.contains("is-saving")) return
    if (isDirty()) return toast("请先保存或撤销当前修改，再载入历史版本")
    showHistory(state.name, {
      api,
      esc,
      restore({ current, content: previous }) {
        if (state.view !== "config" || state.name !== current.name) return
        beginNavigation()
        state.mode = "yaml"
        state.raw = current
        resetFormNavigation()
        renderAll()
        const editor = $("#raw-editor")
        editor.value = previous
        editor.dispatchEvent(new Event("input", { bubbles: true }))
        editor.focus()
        toast("历史版本已载入草稿，保存后生效")
      },
    })
  })
  $("#copy-path")?.addEventListener("click", async () => {
    const file = state.config?.file
    if (!file) return
    try {
      await navigator.clipboard.writeText(file)
      toast("路径已复制")
    } catch {
      toast("无法复制路径", "error")
    }
  })

  $("[data-theme-toggle]").addEventListener("click", toggleTheme)

  $("#sidebar-foot")?.addEventListener("click", event => {
    if (event.target.closest("#power-toggle")) return setPowerMenu(!powerMenuOpen())
    const option = event.target.closest("[data-power]")
    if (option && !option.disabled) {
      setPowerMenu(false)
      $("#power-toggle").focus({ preventScroll: true })
      return void changePower(option.dataset.power)
    }
    if (event.target.closest('[data-action="force-reload"]')) void forceReload()
    else if (event.target.closest('[data-action="logout"]')) void logout()
  })

  for (const type of ["pointerdown", "focusin"]) {
    document.addEventListener(type, event => {
      if (!event.target.closest("#power-toggle, #power-menu")) setPowerMenu(false)
    })
  }

  document.addEventListener(
    "touchmove",
    event => {
      if (!document.body.classList.contains("modal-open")) return
      const target = event.target
      if (target instanceof Element && target.closest(".dialog-card, .editor-card")) return
      if (event.cancelable) event.preventDefault()
    },
    { passive: false },
  )

  document.querySelector(".segmented").addEventListener("click", event => {
    const button = event.target.closest("[data-mode]")
    if (button) switchMode(button.dataset.mode).catch(err => toast(err.message, "error"))
  })

  $("#save").addEventListener("click", save)

  content().addEventListener("input", event => {
    if ($(".main").hasAttribute("data-loading")) beginNavigation()
    if (event.target.matches("[data-note-field]")) {
      state.memory.noteDirty = true
      return
    }
    if (event.target.id === "kb-url") {
      state.kb.url = event.target.value
      return
    }
    if (event.target.id === "kb-query") {
      state.kb.query = event.target.value
      return
    }
    if (event.target.id === "kb-topk") {
      state.kb.topK = Number(event.target.value) || 5
      return
    }
    if (event.target.id === "raw-editor") {
      if ($(".main").hasAttribute("data-loading")) beginNavigation()
      state.rawDirty = event.target.value !== (state.raw?.content || "")
      renderDirty()
      return
    }
    if (event.target.matches("[data-miao-color-picker], [data-miao-color-alpha]")) {
      handleMiaoColorInput(event.target)
      return
    }
    if (event.target.matches("[data-miao-blur]")) {
      if (event.target.value.trim() === "") return
      updateMiaoStyleDraftFor(event.target.dataset.miaoBlurTheme, "contBgBlur", Number(event.target.value))
      return
    }
    if (event.target.matches("[data-miao-theme-style]")) {
      handleMiaoStyleInput(event.target)
      return
    }
    if (event.target.matches("[data-miao-cfg]") && event.target.type !== "checkbox") {
      handleMiaoCfgInput(event.target)
      return
    }
    if (event.target.matches("[data-hp-field]")) {
      handleHelpContentEdit(event.target)
      return
    }
    if (event.target.matches("[data-cron-field]")) {
      updateCronFromBuilder(event.target.closest("[data-cron]"))
      return
    }
    if (event.target.matches("[data-cron-expr]")) {
      updateCronHint(event.target.closest("[data-cron]"), event.target.value)
    }
    if (event.target.matches("[data-multi-search]")) {
      filterMultiOptions(event.target.closest("[data-multi]"))
      return
    }
    if (event.target.matches("[data-list-index]")) {
      handleListEdit(event.target)
      return
    }
    if (event.target.matches("[data-path], [data-array-path]")) handleEdit(event.target)
  })

  content().addEventListener("change", event => {
    if (event.target.matches("[data-note-field]")) {
      state.memory.noteDirty = true
      return
    }
    if (event.target.matches("[data-kb-file]")) {
      state.kb.file = event.target.files?.[0] || null
      renderContent()
      return
    }
    if (event.target.matches("[data-miao-style-theme]")) {
      state.miaoStyleTheme = event.target.value
      state.miaoStyleDraft = null
      renderContent()
      return
    }
    if (event.target.matches("[data-miao-shadow]")) {
      handleMiaoShadowSelect(event.target)
      return
    }
    if (event.target.matches("[data-miao-theme-file]")) {
      state.miaoThemeEditFile = event.target.files?.[0] || null
      const hint = event.target.closest("[data-miao-theme-editor]")?.querySelector(".field-info p")
      if (hint) hint.textContent = state.miaoThemeEditFile ? `已选择：${state.miaoThemeEditFile.name}` : "选择新图片后保存生效"
      return
    }
    if (event.target.matches("[data-miao-theme-create-file]")) {
      state.miaoThemeCreateFile = event.target.files?.[0] || null
      const hint = event.target.closest(".miao-theme-create")?.querySelector(".control-hint")
      if (hint) hint.textContent = state.miaoThemeCreateFile ? state.miaoThemeCreateFile.name : "未选择图片"
      return
    }
    if (event.target.matches("[data-miao-theme-all]")) {
      setMiaoThemeAll(event.target)
      return
    }
    if (event.target.matches("[data-miao-theme]")) {
      setMiaoThemeItem()
      return
    }
    if (event.target.matches("[data-miao-theme-exclude]")) {
      setMiaoThemeExclude()
      return
    }
    if (event.target.matches("[data-miao-cfg]") && event.target.type === "checkbox") {
      handleMiaoCfgInput(event.target)
      return
    }
    if (event.target.matches('[data-hp-field="auth"]')) {
      handleHelpContentEdit(event.target)
      return
    }
    if (event.target.matches('[data-validate="http-url"]')) {
      checkHttpUrl(event.target)
      return
    }
    if (event.target.matches("[data-multi-option]")) {
      updateMulti(event.target.closest("[data-multi]"))
      return
    }
    if (event.target.matches('input[data-kind="number"][data-min], input[data-kind="number"][data-max]')) {
      clampNumberInput(event.target)
      return
    }
    if (event.target.matches("[data-cron-mode]")) {
      changeCronMode(event.target.closest("[data-cron]"))
      return
    }
    if (event.target.matches("[data-cron-field]")) {
      updateCronFromBuilder(event.target.closest("[data-cron]"))
      return
    }
    if (event.target.matches("[data-cron-expr]")) syncCronFromExpression(event.target.closest("[data-cron]"))
  })

  content().addEventListener(
    "toggle",
    event => {
      const card = event.target
      if (card.dataset.autoOpen) return
      if (card.matches(".array-item")) {
        const id = `${card.dataset.arrayPath}#${card.dataset.index}`
        if (card.open) state.openItems.add(id)
        else state.openItems.delete(id)
        return
      }
      if (!card.matches(".section-card")) return
      const key = card.dataset.sectionKey
      if (!key) return
      if (card.open) state.openSections.add(key)
      else state.openSections.delete(key)
    },
    true,
  )

  content().addEventListener("click", event => {
    const shortcut = event.target.closest("[data-setting]")
    if (shortcut) {
      switchConfig("core:aigc")
        .then(async switched => {
          if (!switched) return
          if (state.mode !== "form") await switchMode("form")
          const target = content().querySelector(`[data-field="${cssEscape(shortcut.dataset.setting)}"]`)
          if (target) revealSetting(target.querySelector("input") || target)
        })
        .catch(err => toast(err.message, "error"))
      return
    }
    const memoryButton = event.target.closest("[data-memory-action]")
    if (memoryButton) {
      Promise.resolve(handleMemoryAction(memoryButton)).catch(err => toast(err.message, "error"))
      return
    }
    const memoryOwner = event.target.closest("[data-memory-owner]")
    if (memoryOwner) {
      selectMemoryOwner(Number(memoryOwner.dataset.memoryOwner)).catch(err => toast(err.message, "error"))
      return
    }
    const select = event.target.closest("[data-kb-select]")
    if (select) {
      selectKb(select.dataset.kbSelect).catch(err => toast(err.message, "error"))
      return
    }
    const kbButton = event.target.closest("[data-kb-action]")
    if (kbButton) {
      Promise.resolve(handleKbAction(kbButton)).catch(err => toast(err.message, "error"))
      return
    }
    const button = event.target.closest("[data-action]")
    if (!button) return
    if (button.dataset.action === "undo-field") undoField(button.closest("[data-field]")).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "reveal") revealSecret(button)
    else if (button.dataset.action === "format-json") formatJson(button)
    else if (button.dataset.action === "expand") openEditor(document.getElementById(button.dataset.target))
    else if (button.dataset.action === "add-array-item") addArrayItem(button.dataset.arrayPath).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "remove-array-item") removeArrayItem(button.dataset.arrayPath, Number(button.dataset.index))
    else if (button.dataset.action === "add-list-item") addListItem(button)
    else if (button.dataset.action === "remove-list-item") removeListItem(button)
    else if (button.dataset.action === "multi-add") addMultiValue(button)
    else if (button.dataset.action === "add-group-section") addGroupSection().catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "remove-group-section") removeGroupSection(button.dataset.key).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-add-group") addMiaoGroup()
    else if (button.dataset.action === "miao-remove-group") removeMiaoGroup(Number(button.dataset.group)).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-add-item") addMiaoItem(Number(button.dataset.group))
    else if (button.dataset.action === "miao-remove-item") removeMiaoItem(Number(button.dataset.group), Number(button.dataset.item))
    else if (button.dataset.action === "miao-theme-edit") toggleMiaoThemeEdit(button.dataset.theme)
    else if (button.dataset.action === "miao-theme-cancel") {
      state.miaoThemeEdit = ""
      state.miaoThemeEditFile = null
      renderContent()
    } else if (button.dataset.action === "miao-theme-save") saveMiaoThemeFromUi(button.dataset.theme).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-theme-style-save") saveMiaoThemeStyleFromUi(button.dataset.theme).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-theme-refresh") refreshMiaoThemeList().catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-theme-delete") deleteMiaoThemeFromUi(button.dataset.theme).catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "miao-theme-create") createMiaoThemeFromUi().catch(err => toast(err.message, "error"))
    else if (button.dataset.action === "reload-raw") {
      reloadRaw().catch(err => toast(err.message, "error"))
    } else if (button.dataset.action === "refresh-state") {
      loadState().catch(err => toast(err.message, "error"))
    }
  })

  $("#dialog").addEventListener("click", event => {
    if (event.target.id === "dialog") closeDialog(false)
    const choice = event.target.closest("[data-choice]")
    if (choice) {
      closeDialog(choice.dataset.choice)
      return
    }
    const button = event.target.closest("[data-dialog]")
    if (button) {
      const input = $("#dialog-input")
      if (button.dataset.dialog === "ok" && input) closeDialog(input.value.trim() || false)
      else closeDialog(button.dataset.dialog === "ok")
    }
  })

  $("#dialog").addEventListener("input", event => {
    if (!event.target.matches("[data-choice-search]")) return
    const query = event.target.value.trim().toLowerCase()
    for (const item of event.target.parentElement.querySelectorAll(".choice-item")) item.hidden = !!query && !item.textContent.toLowerCase().includes(query)
  })

  $("#dialog").addEventListener("keydown", event => {
    if (event.key !== "Enter") return
    const input = $("#dialog-input")
    if (!input || event.target !== input) return
    event.preventDefault()
    closeDialog(input.value.trim() || false)
  })

  const editor = $("#editor")
  editor?.addEventListener("click", event => {
    if (event.target === editor) closeEditor()
  })
  $("#editor-close")?.addEventListener("click", closeEditor)
  $("#editor-done")?.addEventListener("click", closeEditor)
  $("#editor-area")?.addEventListener("input", () => {
    const area = $("#editor-area")
    syncEditorMeta()
    const target = state.editorTarget
    if (!target || !area) return
    target.value = area.value
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })

  document.addEventListener("keydown", event => {
    if (document.querySelector("dialog[open]")) return
    const active = document.activeElement
    const typing = !!active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable)
    const dialogOpen = !$("#dialog").hidden
    const gateOpen = !$("#gate").hidden
    const editorOpen = !$("#editor")?.hidden
    const search = $("#config-search")

    if (event.key === "Escape" && powerMenuOpen()) {
      setPowerMenu(false)
      $("#power-toggle").focus({ preventScroll: true })
      return
    }
    if (active?.closest("#power-toggle, #power-menu") && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault()
      setPowerMenu(true)
      const options = [...document.querySelectorAll("#power-menu button:enabled")]
      if (!options.length) return
      const index = options.indexOf(active)
      const next = event.key === "ArrowUp" ? (index < 1 ? options.length - 1 : index - 1) : (index + 1) % options.length
      options[next].focus({ preventScroll: true })
      return
    }

    if (event.key === "Enter" && event.target.matches?.("[data-multi-input]")) {
      event.preventDefault()
      const add = event.target.closest("[data-multi]")?.querySelector('[data-action="multi-add"]')
      if (add) addMultiValue(add)
      return
    }
    if (event.key === "Enter" && event.target.matches?.("[contenteditable][data-hp-field]")) {
      event.preventDefault()
      event.target.blur()
      return
    }
    if (editorOpen && event.key === "Escape") {
      event.preventDefault()
      closeEditor()
      return
    }
    const findFile = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k"
    const findField = !typing && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "/"
    if (!event.isComposing && !dialogOpen && !editorOpen && !gateOpen && (findField || findFile)) {
      event.preventDefault()
      if (findFile || sidebarOpen() || !focusFieldSearch()) focusSearch()
      return
    }
    if (event.key === "Escape") {
      if (dialogOpen) {
        closeDialog(false)
        return
      }
      if (active === search && search.value) {
        search.value = ""
        state.search = ""
        renderSidebar()
        syncSearchUI()
        return
      }
      if (sidebarOpen()) setSidebar(false)
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault()
      if (!dialogOpen && !gateOpen && state.view === "config") save()
    }
  })

  window.addEventListener("beforeunload", event => {
    if (!isDirty() && !state.memory.noteDirty) return
    event.preventDefault()
    event.returnValue = ""
  })

  const mobileViewport = window.matchMedia("(max-width: 820px)")
  mobileViewport.addEventListener?.("change", event => {
    if (!event.matches) setSidebar(false)
  })

  window.addEventListener("resize", () => {
    if (state.config?.special === "miao-help" && state.mode === "form") requestAnimationFrame(fitMiaoPreview)
  })

  window.addEventListener("popstate", () => {
    if (!state.data || !$("#gate").hidden) return
    if (document.querySelector("dialog[open]") || !$("#dialog").hidden) return rememberPage(true)
    navigate(readRoute(), true)
  })
}

function emptyIcon() {
  return `<svg class="empty-icon" viewBox="0 0 48 48" aria-hidden="true"><rect x="8" y="7" width="32" height="34" rx="7"></rect><path d="M16 16h16M16 23h16M16 30h10"></path></svg>`
}

bindEvents()
boot().catch(err => {
  if (!$("#gate").hidden) return
  $("#app").hidden = false
  content().innerHTML = `<div class="empty"><h2>无法连接控制台</h2><p>${esc(err.message)}</p></div>`
})
