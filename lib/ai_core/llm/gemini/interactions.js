import { formatMsgTime } from "../../helpers/time.js"
import { neutralizeReservedTags } from "../../helpers/xml.js"
import { CURRENT_TURN, STATUS_BAR, filePathNote } from "../message-builders.js"
import { isAnimatedFrames, animatedFramesNote } from "../../media/animated.js"

const MAX_VISION_IMAGES = 20 // 单条消息的源图数上限
const MAX_IMAGE_PARTS = 60 // 单条消息发出的图片部件总数上限
const MAX_VIDEO_INPUTS = 2
const MAX_AUDIO_INPUTS = 5
const API_REVISION = "2026-05-20"

/** 解析 data URI，返回 mime 与数据 */
function parseBase64DataUri(uri) {
  if (typeof uri !== "string") throw new Error("无效的 data URI")
  const idx = uri.indexOf(";base64,")
  if (idx < 0) throw new Error("缺少 ;base64, 数据段")
  const mimeType = uri.slice(5, idx)
  const data = uri.slice(idx + 8)
  if (!mimeType || !data) throw new Error("data URI 内容为空")
  return { mimeType, data }
}

/** data URI mime → 部件类型 */
function partTypeFromUri(uri) {
  const semi = typeof uri === "string" ? uri.indexOf(";") : -1
  if (semi > 0) {
    const mime = uri.slice(5, semi)
    if (mime.startsWith("video/")) return "video"
    if (mime.startsWith("audio/")) return "audio"
  }
  return "image"
}

/** 将 data URI 转为 Interactions API 输入格式；未指定 type 时按 mime 自适应 */
function dataUriToInput(uri, type) {
  const { mimeType, data } = parseBase64DataUri(uri)
  return { type: type || partTypeFromUri(uri), data, mime_type: mimeType }
}

// 各类媒体 → 输入部件的编码配置
const MEDIA_KINDS = [
  { key: "images", label: "图片", placeholder: "[图像异常]", limit: MAX_VISION_IMAGES, encode: uri => dataUriToInput(uri) },
  { key: "videos", label: "视频", placeholder: "[视频异常]", limit: MAX_VIDEO_INPUTS, encode: uri => dataUriToInput(uri, "video") },
  { key: "audios", label: "音频", placeholder: "[音频异常]", limit: MAX_AUDIO_INPUTS, encode: uri => dataUriToInput(uri, "audio") },
]

/** 媒体项归属标签: "图片 2/3 第 1/4 段" / "图片 2/3" / "图片 第 1/4 段"
 *  单图单段时返回空串
 *  @param {number} idx 源项序号(从 0 起) @param {number} srcCount 源项总数
 *  @param {number} seg 段序号(从 0 起) @param {number} segCount 段数
 *  @param {string} label 媒体类型名称 */
function mediaLabel(idx, srcCount, seg, segCount, label = "图片", animated = false) {
  if (animated) return `[动图 第 ${seg + 1}/${segCount} 帧]`
  if (srcCount <= 1 && segCount <= 1) return ""
  const who = srcCount > 1 ? `${label} ${idx + 1}/${srcCount}` : label
  const which = segCount > 1 ? `第 ${seg + 1}/${segCount} 段` : ""
  return `[${who}${which ? ` ${which}` : ""}]`
}

/** 将消息中的媒体数组追加为 Interactions 输入部件；
 *  超数量上限截断，异常占位符/编码失败降级为文本提示
 *  图片项为数组时表示超长图切段：逐段前置归属标签，并先发一条 header 说明
 *  「部件数 ≠ 图片数」，否则模型会把同一张图的 N 个切片当成 N 张图
 *  单图单段完全不加标注，保持与改动前一致
 *  注: N 是该条 user 消息的图片数 */
function appendMediaParts(content, msg) {
  let imageParts = 0 // 已发出的图片部件数(含切段)，用于总量兜底
  let imagePartsSkipped = false // 是否真发生过部件数截断

  for (const { key, label, placeholder, limit, encode } of MEDIA_KINDS) {
    const list = msg[key]
    if (!list?.length) continue
    const count = Math.min(list.length, limit)
    const omitted = list.length - count
    // 标签分母用实际发出的源图数而非 list.length —— 超上限截断时
    // 用 list.length 会标注出根本不存在的图
    const srcCount = key === "images" ? count : 0

    // 多图、存在切段或源图超上限时先说明一次，避免模型把切片数误当成图片数
    if (srcCount) {
      const segTotal = list.slice(0, count).reduce((n, it) => n + (Array.isArray(it) && !isAnimatedFrames(it) ? it.length : 1), 0)
      const sliced = segTotal > srcCount
      if (srcCount > 1 || sliced || omitted > 0) {
        const bits = [`共 ${srcCount} 张图片`]
        if (sliced) bits.push("超长图已纵向切成多段，相邻段之间有重叠，各段自上而下按顺序排列")
        if (omitted > 0) bits.push(`另有 ${omitted} 张超出单条消息上限，已省略`)
        content.push({ type: "text", text: `[${bits.join("；")}]` })
      }
    }

    for (let i = 0; i < count; i++) {
      if (key === "images" && imageParts >= MAX_IMAGE_PARTS) {
        imagePartsSkipped = true
        break
      }
      const item = list[i]

      // 超长图切段 / 动画 GIF 抽帧
      if (Array.isArray(item)) {
        const animated = isAnimatedFrames(item)
        if (animated) content.push({ type: "text", text: animatedFramesNote(item.length) })
        for (let j = 0; j < item.length; j++) {
          if (key === "images" && imageParts >= MAX_IMAGE_PARTS) {
            imagePartsSkipped = true
            break
          }
          const tag = mediaLabel(i, srcCount, j, item.length, label, animated)
          if (tag) content.push({ type: "text", text: tag })
          try {
            content.push(encode(item[j]))
            if (key === "images") imageParts++
          } catch (err) {
            logger.debug(`${key}切段处理失败: ${err.message}`)
            content.push({ type: "text", text: placeholder })
          }
        }
        continue
      }

      if (item === placeholder) {
        content.push({ type: "text", text: placeholder })
        continue
      }
      // 非 data URI 项（如异常占位文本）→ 直接文本占位，避免编码出坏部件
      if (typeof item !== "string" || !item.startsWith("data:")) {
        content.push({ type: "text", text: String(item) })
        continue
      }
      try {
        content.push(encode(item))
        if (key === "images") imageParts++
      } catch (err) {
        logger.debug(`${key}处理失败: ${err.message}`)
        content.push({ type: "text", text: placeholder })
      }
    }

    if (key === "images" && imagePartsSkipped) {
      content.push({ type: "text", text: "[图片过多，其余已省略]" })
      logger.warn(`图片部件数超上限 ${MAX_IMAGE_PARTS}，本轮剩余图片已省略`)
      imagePartsSkipped = false
    } else if (omitted > 0 && key !== "images") {
      content.push({ type: "text", text: `[${label}过多，其余已省略]` })
      logger.warn(`${label}数量超上限 ${limit}，本轮其余${label}已省略`)
    }
  }
  const note = filePathNote(msg)
  if (note) content.push({ type: "text", text: note })
}

/** 拆分工具消息媒体: function_result.result 仅支持 text/image 部件，
 *  video/audio 部件改由独立 user_input 消息携带，
 *  返回 { resultParts, extraParts } */
function splitToolMedia(msg) {
  const resultParts = []
  const extraParts = []
  let imageParts = 0
  let imageSkipped = false
  if (msg.content) resultParts.push({ type: "text", text: msg.content })
  const note = filePathNote(msg)
  if (note) resultParts.push({ type: "text", text: note })
  for (const { key, label, placeholder, limit, encode } of MEDIA_KINDS) {
    const list = msg[key]
    if (!list?.length) continue
    const count = Math.min(list.length, limit)
    for (let i = 0; i < count; i++) {
      // 工具图与用户图走同一套编码，故 item 可能是切段后的 data URI 数组；
      // 若按标量处理会被 String() 成逗号拼接的整段 base64 文本，不报错却把 context 撑爆
      const items = Array.isArray(list[i]) ? list[i] : [list[i]]
      const animated = isAnimatedFrames(items)
      if (animated && key === "images") resultParts.push({ type: "text", text: animatedFramesNote(items.length) })
      for (let j = 0; j < items.length; j++) {
        const one = items[j]
        let part
        if (one === placeholder) {
          part = { type: "text", text: placeholder }
        } else if (typeof one !== "string" || !one.startsWith("data:")) {
          part = { type: "text", text: String(one) }
        } else {
          try {
            part = encode(one)
          } catch (err) {
            logger.debug(`${key}处理失败: ${err.message}`)
            part = { type: "text", text: placeholder }
          }
        }
        const isImagePart = key === "images" && partTypeFromUri(one) === "image"
        if (isImagePart && imageParts >= MAX_IMAGE_PARTS) {
          imageSkipped = true
          continue
        }
        const bucket = isImagePart ? resultParts : extraParts
        // 标签与其部件同桶，避免切段后归属信息与部件分离；
        // 单图单段时 mediaLabel 返回空串，多图/多段才加标注
        const tag = mediaLabel(i, count, j, items.length, label, animated)
        if (tag) bucket.push({ type: "text", text: tag })
        bucket.push(part)
        if (isImagePart) imageParts++
      }
    }
  }
  if (imageSkipped) {
    resultParts.push({ type: "text", text: "[图片过多，其余已省略]" })
    logger.warn(`工具图片部件数超上限 ${MAX_IMAGE_PARTS}，本轮剩余图片已省略`)
  }
  return { resultParts, extraParts }
}

/** 思考等级 → 该模型世代可接受的下发档位
 *  2.5 世代仅接受 low/high
 *  3.8 及以上最低 low
 *  3 ~ 3.6 不变 */
function resolveThinkingLevel(model, level) {
  const m = /^gemini-(\d+)(?:[.\-](\d+))?/i.exec(model)
  if (!m) return level
  const major = Number(m[1])
  const minor = Number(m[2] ?? 0)
  const lv = String(level).toLowerCase()
  if (major < 3) return lv === "high" ? "high" : "low"
  if (major === 3 && minor <= 6) return level
  return lv === "minimal" ? "low" : level
}

/** Interactions API usage → 统一用量对象 */
export function parseInteractionUsage(usage) {
  if (!usage) return null
  const cached = usage.total_cached_tokens ?? (Array.isArray(usage.cached_tokens_by_modality) ? usage.cached_tokens_by_modality.reduce((sum, m) => sum + (m.tokens || 0), 0) : 0)
  return {
    prompt_tokens: usage.total_input_tokens ?? 0,
    completion_tokens: usage.total_output_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
    cached_tokens: cached,
    reasoning_tokens: usage.total_thought_tokens ?? Math.max(0, (usage.total_tokens ?? 0) - (usage.total_input_tokens ?? 0) - (usage.total_output_tokens ?? 0)),
  }
}

/** 内部消息格式 → Interactions API 格式
 *  @returns {{ input: Array, system_instruction: string|null, tools: Array|null }} */
function convertToInteractions(messages, toolDefs) {
  const input = []
  let systemInstruction = null
  const tcMap = new Map() // tool_call_id → function name

  // function_result.result 只接受 text/image 部件，视频/音频由 user_input 携带
  // 先累积，待这一轮工具全部返回，再合并成一条发出
  let pendingMedia = []
  const flushMedia = () => {
    if (!pendingMedia.length) return
    input.push({ type: "user_input", content: pendingMedia })
    pendingMedia = []
  }

  for (const msg of messages) {
    if (msg.role !== "tool") flushMedia()

    if (msg.role === "system") {
      systemInstruction = msg.content
      continue
    }

    if (msg.role === "user") {
      const content = []
      if (msg.content) {
        const withTime = msg.time && !msg[CURRENT_TURN]
        let ctx = ""
        if (withTime && msg.chat_type) {
          ctx = msg.chat_type === "群聊" && msg.group_name ? ` ${msg.chat_type} ${msg.group_name}` : ` ${msg.chat_type}`
        }
        const text = withTime ? `[${formatMsgTime(msg.time)}${ctx}] ${msg.content}` : String(msg.content)
        content.push({ type: "text", text: msg.pre_sanitized ? text : neutralizeReservedTags(text) })
      }

      appendMediaParts(content, msg)
      if (msg.runtime_context) content.push({ type: "text", text: msg.runtime_context })

      input.push({
        type: "user_input",
        content: content.length ? content : [{ type: "text", text: "" }],
      })
      continue
    }

    if (msg.role === "assistant") {
      // 无状态模式：回传带签名的思考步骤，避免签名缺失错误
      if (msg.reasoning_parts?.length) {
        for (const rp of msg.reasoning_parts) {
          const step = {
            type: "thought",
          }
          if (rp.text) {
            step.summary = [{ type: "text", text: rp.text }]
          }
          if (rp.signature) {
            step.signature = rp.signature
          }
          input.push(step)
        }
      }

      // 文本内容作为一个 model_output 回合
      if (msg.content) {
        input.push({
          type: "model_output",
          content: [{ type: "text", text: msg.content }],
        })
      }

      // 工具调用作为独立的 function_call 回合
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          let args = {}
          try {
            args = JSON.parse(tc.function.arguments)
          } catch {
            /* pass */
          }
          tcMap.set(tc.id, tc.function.name)
          const fcStep = {
            type: "function_call",
            id: tc.id,
            name: tc.function.name,
            arguments: args,
          }
          if (tc.signature) {
            fcStep.signature = tc.signature
          }
          input.push(fcStep)
        }
      }

      // 如果既无 content 也无 tool_calls，至少推一个空回合
      if (!msg.content && !msg.tool_calls) {
        input.push({
          type: "model_output",
          content: [{ type: "text", text: "" }],
        })
      }
      continue
    }

    if (msg.role === "tool") {
      const { resultParts, extraParts } = splitToolMedia(msg)
      if (msg[STATUS_BAR]) resultParts.push({ type: "text", text: msg[STATUS_BAR] })
      const callId = msg.tool_call_id || "unknown"
      const name = msg.name || tcMap.get(callId) || "unknown"
      const frStep = {
        type: "function_result",
        call_id: callId,
        name,
        result: resultParts.length ? resultParts : [{ type: "text", text: "" }],
      }
      if (msg.signature) {
        frStep.signature = msg.signature
      }
      input.push(frStep)
      if (extraParts.length) {
        // 同一工具可能被并行调用多次，标签带上 call_id 才能区分归属
        pendingMedia.push({ type: "text", text: `[工具 ${name} (call_id: ${callId}) 返回的媒体]` }, ...extraParts)
      }
      continue
    }
  }
  flushMedia()

  let tools = null
  if (toolDefs?.length) {
    tools = toolDefs.map(t => ({
      type: "function",
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }))
  }

  return { input, system_instruction: systemInstruction, tools }
}

/** 服务端未返回 id 时生成唯一兜底 id */
let fallbackCallSeq = 0

/** 解析 Interactions API steps[] → 统一返回格式 */
function parseInteractionSteps(steps, usage) {
  let content = ""
  const tool_calls = []
  const reasoningParts = []

  for (const step of steps) {
    if (step.type === "thought") {
      const thoughtContent = step.summary || step.content || []
      const thoughtText = thoughtContent
        .filter(c => c.type === "text")
        .map(c => c.text)
        .join("")
      reasoningParts.push({
        text: thoughtText || "",
        signature: step.signature || null,
      })
    }

    if (step.type === "model_output") {
      if (step.content) {
        for (const c of step.content) {
          if (c.type === "text" && c.text) {
            content += c.text
          }
        }
      }
    }

    if (step.type === "function_call") {
      tool_calls.push({
        id: step.id || `call_${Date.now().toString(36)}_${fallbackCallSeq++}`,
        type: "function",
        function: {
          name: step.name,
          arguments: JSON.stringify(step.arguments || {}),
        },
        signature: step.signature || null,
      })
    }
  }

  const reasoning_content = reasoningParts.length ? reasoningParts.map(p => p.text).join("") : undefined

  return {
    content,
    tool_calls: tool_calls.length ? tool_calls : undefined,
    reasoning_content,
    reasoning_parts: reasoningParts.length ? reasoningParts : undefined,
    usage: parseInteractionUsage(usage),
  }
}

export { API_REVISION, resolveThinkingLevel, convertToInteractions, parseInteractionSteps }
