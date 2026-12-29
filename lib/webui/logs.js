import { format, stripVTControlCharacters } from "node:util"

const limit = 500
const MAX_MESSAGE_CHARS = 4096
const records = []
let sequence = 0

// 截断时复制为独立字符串，避免切片继续引用完整原始日志
function truncateMessage(message) {
  if (message.length <= MAX_MESSAGE_CHARS) return message
  return Buffer.from(message.slice(0, MAX_MESSAGE_CHARS), "utf16le").toString("utf16le") + "…"
}

// 只缓存纯文本，避免保留插件传入的大对象。
export function appendLog(event) {
  const message = stripVTControlCharacters(format(...event.data))
  records.push({ time: event.startTime.getTime(), level: event.level.levelStr, message: truncateMessage(message) })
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
