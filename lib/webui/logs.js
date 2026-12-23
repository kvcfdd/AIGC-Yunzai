import { format, stripVTControlCharacters } from "node:util"

const limit = 500
const records = []
const loginKeys = new Set()
let sequence = 0

// 适配器也会记录私聊回包，生成密钥后立即登记，直到密钥过期。
export function hideLoginKey(key, ttl) {
  loginKeys.add(key)
  setTimeout(() => loginKeys.delete(key), ttl * 1000).unref()
}

// 只缓存纯文本，避免保留插件传入的大对象。日志内的常见凭据在入队前遮盖。
export function appendLog(event) {
  let message = stripVTControlCharacters(format(...event.data))
    .replace(/(\b(?:authorization|cookie|set-cookie|yunzai_webui_session|api[_-]?key|access[_-]?token|token|password|secret)["']?\s*[:=]\s*)[^\r\n]*/gi, "$1***")
    .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer ***")
  for (const key of loginKeys) message = message.replaceAll(key, "***")
  records.push({ time: event.startTime.getTime(), level: event.level.levelStr, message: message.length > 4096 ? message.slice(0, 4096) + "…" : message })
  sequence++
  if (records.length > limit) records.shift()
}

export function streamLogs(req, res, hasSession) {
  res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" })
  if (req.method === "HEAD") return res.end()
  res.write("retry: 2000\n\n")
  const [instance, last] = String(req.get("Last-Event-ID") || req.query.after || "").split(":")
  let cursor = instance === String(performance.timeOrigin) && Number.isSafeInteger(+last) && +last <= sequence && +last >= 0 ? +last : 0
  let heartbeat = Date.now()
  let pending = false
  // 慢连接只保留游标，恢复写入时从共享缓存补发。每批发送和空闲心跳都复查会话。
  async function flush() {
    if (pending || res.writableNeedDrain || (cursor === sequence && Date.now() - heartbeat < 15000)) return
    pending = true
    try {
      if (!(await hasSession(req))) return res.end("event: expired\ndata: {}\n\n")
      if (res.destroyed) return
      heartbeat = Date.now()
      if (cursor === sequence) return res.write(": ping\n\n")
      const batch = records.slice(cursor - sequence)
      cursor = sequence
      res.write(`id: ${performance.timeOrigin}:${cursor}\ndata: ${JSON.stringify(batch)}\n\n`)
    } catch {
      res.end()
    } finally {
      pending = false
    }
  }
  const timer = setInterval(flush, 250)
  res.once("close", () => clearInterval(timer))
  void flush()
}
