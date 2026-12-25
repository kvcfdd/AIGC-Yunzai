import { WORKER_MANDATORY_TOOLS } from "../tools/tool-policy.js"
import { truncateText } from "../helpers/text.js"
import { normalizeToolResult, TOOL_MEDIA_FIELDS } from "../tools/tool-result.js"

function parseArguments(fn) {
  if (!fn?.name) throw new Error("工具调用缺少 function.name")
  let args
  try {
    args = JSON.parse(fn.arguments || "{}")
  } catch {
    throw new Error(`工具 ${fn.name} 的参数不是合法 JSON`)
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error(`工具 ${fn.name} 的参数必须是 JSON 对象`)
  return args
}

/** 单个工具的参数、执行或序列化失败只影响该调用，其他结果仍能按 id 闭环。 */
async function executeCall(call, tools, ctx) {
  const name = call.function?.name || "unknown"
  const message = { role: "tool", tool_call_id: call.id, name, signature: call.signature || null }
  try {
    ctx.signal?.throwIfAborted()
    const result = await tools.execute(name, parseArguments(call.function), ctx)
    if ("error" in result) return { ...message, is_error: true, content: String(result.error) }
    const normalized = normalizeToolResult(result.result)
    if (typeof normalized.content !== "string") throw new Error("工具返回值无法序列化")
    for (const key of TOOL_MEDIA_FIELDS) {
      if (normalized[key]?.length) message[key] = normalized[key]
    }
    message.content = normalized.content
    if (result.attachments?.length) message.attachments = result.attachments
    if (ctx.attachments && TOOL_MEDIA_FIELDS.some(key => message[key]?.length)) {
      await ctx.attachments.annotate(message, { event: ctx.event, taskId: ctx.workerState?.taskId, signal: ctx.signal, logger: ctx.logger })
    }
    return { ...message, is_error: false }
  } catch (err) {
    for (const key of TOOL_MEDIA_FIELDS) delete message[key]
    delete message.attachments
    return { ...message, is_error: true, content: err?.message || String(err) }
  }
}

/** 写入工作区的工具串行执行，其余工具并发，按调用顺序回传。 */
export async function executeToolBatch(calls, tools, ctx) {
  ctx.signal?.throwIfAborted()
  const log = ctx.logger || globalThis.logger
  log.info(`调用工具: ${calls.map(call => call.function?.name || "unknown").join(",")}`)
  // 提问和提交结果是独占操作，混合批次整批拒绝，避免确认前已有副作用。
  if (ctx.workerState && !ctx.toolPolicy?.isSubagent && calls.length > 1 && calls.some(c => WORKER_MANDATORY_TOOLS.includes(c.function?.name))) {
    return calls.map(c => ({ role: "tool", tool_call_id: c.id, name: c.function?.name || "unknown", signature: c.signature || null, is_error: true, skipped: true, content: "整批未执行。request_input、worker_finish、update_plan 必须单独调用。" }))
  }
  let writeChain = Promise.resolve()
  const isWrite = name => {
    const capabilities = tools?.tools?.get?.(name)?.capabilities
    return Array.isArray(capabilities) && capabilities.includes("workspace_write")
  }
  const results = await Promise.all(
    calls.map(call => {
      if (!isWrite(call.function?.name)) return executeCall(call, tools, ctx)
      const run = writeChain.then(() => executeCall(call, tools, ctx))
      writeChain = run
      return run
    }),
  )
  ctx.signal?.throwIfAborted()
  for (const msg of results) log.info(`工具 ${msg.name}: ${msg.is_error ? "❌" : "✅"} ${truncateText(msg.content, 120)}`)
  return results
}
