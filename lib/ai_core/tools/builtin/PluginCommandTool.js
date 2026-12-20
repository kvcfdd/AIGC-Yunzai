import fs from "node:fs/promises"
import { ulid } from "ulid"
import tools from "../tool-registry.js"
import { imageFileToDataUris, mediaToFile, MAX_IMAGE_BYTES } from "../../media/ingest.js"

const MAX_COMMAND_CHARS = 1000
/** 本地插件与早柚回包的等待上限 */
const COMMAND_TIMEOUT_MS = 10_000
/** 早柚回包的空闲收尾时间 */
const GSUID_IDLE_MS = 1200

/** 插件调度器延迟导入地址；单独导出便于测试校验路径 */
export const PLUGINS_LOADER_URL = new URL("../../../plugins/loader.js", import.meta.url)

/** 不构成消息内容的段，只有它们时不发送 */
const DECORATOR_TYPES = new Set(["at", "reply"])

/** 当前事件复制成插件命令事件：保留用户身份与群聊上下文，替换消息内容 */
export function createCommandEvent(event, command) {
  const e = Object.create(event)
  const message = []
  if (event.isGroup) message.push({ type: "at", qq: event.self_id })
  message.push({ type: "text", text: command })

  Object.assign(e, {
    msg: undefined,
    raw_message: command,
    message,
    at: undefined,
    atBot: !!event.isGroup,
    img: undefined,
    video: undefined,
    audio: undefined,
    file: undefined,
    reply_id: undefined,
    getReply: undefined,
    recall: undefined,
    message_id: undefined,
    hasAlias: false,
    only_reply_at: true,
    logFnc: undefined,
    logText: undefined,
    game: undefined,
    sender: { ...(event.sender || {}) },
    _agent_tool: true,
    _skipCD: true,
    _skipCount: true,
    _plugin_matched: false,
    _injected: false,
    _inject_source: undefined,
  })
  return e
}

/** 回复拆成模型文本、待发送段与图片来源 */
function splitReply(msg) {
  const items = Array.isArray(msg) ? msg : [msg]
  const texts = []
  const send = []
  const images = []

  for (const item of items) {
    if (item == null) continue

    if (typeof item === "string") {
      if (item.trim()) texts.push(item)
      continue
    }

    if (Buffer.isBuffer(item)) {
      const segment = globalThis.segment?.image?.(item)
      if (segment) {
        send.push(segment)
        images.push(item)
      }
      continue
    }

    if (typeof item !== "object") {
      const text = String(item)
      if (text.trim()) texts.push(text)
      continue
    }

    if (item.type === "text") {
      const text = String(item.text ?? item.data?.text ?? "")
      if (text.trim()) texts.push(text)
      continue
    }

    if (item.type === "image") {
      const source = item.url || item.file
      if (!source) continue
      send.push(item)
      images.push(source)
      continue
    }

    send.push(item)
  }

  return { texts, send, images, hasContent: send.some(item => !DECORATOR_TYPES.has(item?.type)) }
}

/** 插件图片 → 模型可消费的 data URI 数组 */
async function toModelImage(source, { logger, signal } = {}) {
  if (Buffer.isBuffer(source)) return imageFileToDataUris(source, signal)
  if (typeof source !== "string") return []

  const value = source.trim()
  if (!value) return []

  if (/^https?:\/\//i.test(value)) {
    const { file } = await mediaToFile(value, { kind: "image", maxBytes: MAX_IMAGE_BYTES, signal })
    return file ? imageFileToDataUris(file, signal) : []
  }

  if (value.startsWith("data:")) {
    const comma = value.indexOf(",")
    if (comma < 0) return []
    if (!/;base64$/i.test(value.slice(0, comma))) return [value]
    return imageFileToDataUris(Buffer.from(value.slice(comma + 1), "base64"), signal)
  }

  if (value.startsWith("base64://")) return imageFileToDataUris(Buffer.from(value.slice("base64://".length), "base64"), signal)

  try {
    await fs.access(value)
    return await imageFileToDataUris(value, signal)
  } catch {}

  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(value)) {
    try {
      return await imageFileToDataUris(Buffer.from(value.replace(/\s+/g, ""), "base64"), signal)
    } catch (err) {
      logger?.debug?.(`插件图片解码失败: ${err.message}`)
    }
  }
  return []
}

/** 执行插件命令：复用当前用户事件，拦截文本并收集图片 */
export async function executePluginCommand({ event, command, dispatch, bot, logger, signal, timeoutMs = COMMAND_TIMEOUT_MS, enqueueSend }) {
  const text = String(command ?? "").trim()
  if (!text) throw new Error("command 必填")
  if (text.length > MAX_COMMAND_CHARS) throw new Error(`command 不能超过 ${MAX_COMMAND_CHARS} 字符`)
  if (!event?.user_id) throw new Error("无法获取当前用户上下文")
  if (typeof dispatch !== "function") throw new Error("缺少插件调度器")

  const e = createCommandEvent(event, text)
  const texts = []
  const images = []
  let sent = false

  const target = e.isGroup ? e.group : e.friend
  const sendMsg = target?.sendMsg?.bind(target)
  const fallbackReply = typeof event.reply === "function" ? event.reply.bind(event) : null
  const queueSend = typeof enqueueSend === "function" ? enqueueSend : task => task()

  e.reply = async msg => {
    const reply = splitReply(msg)
    texts.push(...reply.texts)

    if (!reply.hasContent) return true

    const payload = reply.send.filter(Boolean)
    const res = await queueSend(async () => (sendMsg ? await sendMsg(payload) : fallbackReply ? await fallbackReply(payload) : null))
    sent = true

    for (const source of reply.images) {
      try {
        const list = await toModelImage(source, { logger, signal })
        if (list.length) images.push(list.length === 1 ? list[0] : list)
      } catch (err) {
        logger?.debug?.(`插件图片处理失败: ${err.message}`)
      }
    }
    return res
  }

  // 上报给早柚核心；连接正常时等待同 msg_id 的回包
  const gsuid = bot?.adapter?.find?.(item => item?.id === "GSUIDClient")
  const gsuidMsgId = ulid()
  e._gsuid_msg_id = gsuidMsgId
  const capturePromise = gsuid?.status === 1 && typeof gsuid.waitForResponse === "function" ? gsuid.waitForResponse(gsuidMsgId, { timeoutMs, idleMs: GSUID_IDLE_MS }) : null
  if (gsuid?.onMessage) {
    try {
      Promise.resolve(gsuid.onMessage(e)).catch(err => logger?.debug?.(`GSUID 上报失败: ${err?.message || err}`))
    } catch (err) {
      logger?.debug?.(`GSUID 上报失败: ${err?.message || err}`)
    }
  }

  // 本地插件执行超时后不再等待，返回已产生的内容
  let dispatchError = null
  const dispatchPromise = Promise.resolve()
    .then(() => dispatch(e))
    .catch(err => {
      dispatchError = err
    })
  let dispatchTimer
  const timedOut = await Promise.race([
    dispatchPromise.then(() => false),
    new Promise(resolve => {
      dispatchTimer = setTimeout(() => resolve(true), timeoutMs)
    }),
  ])
  clearTimeout(dispatchTimer)
  if (dispatchError) throw dispatchError

  const localMatched = !!e._plugin_matched || sent || texts.length > 0 || images.length > 0
  // 本地已命中时不再等待早柚回包；结束捕获并立即取回已到达的内容
  if (capturePromise && localMatched) gsuid?.finishResponse?.(gsuidMsgId)

  let gsuidResponded = false
  if (capturePromise) {
    const captured = await capturePromise
    gsuidResponded = !!captured.responded
    texts.push(...(captured.texts || []))
    for (const source of captured.images || []) {
      try {
        const list = await toModelImage(source, { logger, signal })
        if (list.length) images.push(list.length === 1 ? list[0] : list)
      } catch (err) {
        logger?.debug?.(`早柚回包图片处理失败: ${err.message}`)
      }
    }
  }

  const resultText = texts.join("\n").trim()
  if (!localMatched && !gsuidResponded) return "没有返回信息，可能是正则错误或功能还在执行中。"
  if (resultText || images.length) return { text: resultText || "插件发送了图片", images }
  if (timedOut && localMatched) return "命令仍在执行中，暂时没有返回内容。"
  return "插件已执行，没有返回内容"
}

tools.register({
  name: "plugin_command",
  requiresSession: true,
  description: "以当前用户身份触发插件正则指令。使用时机：代替当前用户使用正则指令触发 bot 插件的功能，效果等同于用户自己发送该指令。",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的插件命令，如 #今日运势" },
    },
    required: ["command"],
  },
  execute: async (args, ctx) => {
    const { default: PluginsLoader } = await import(PLUGINS_LOADER_URL.href)
    return executePluginCommand({
      event: ctx?.event,
      command: args?.command,
      dispatch: e => PluginsLoader.deal(e),
      bot: ctx?.bot,
      logger: ctx?.logger,
      signal: ctx?.signal,
      enqueueSend: ctx?.enqueueSend,
    })
  },
})
