import { neutralizeReservedTags } from "../helpers/xml.js"

const events = new WeakMap()

function safeMessage(value) {
  return String(value)
    .slice(0, 2000)
    .replace(/https?:\/\/[^\s"'<>]+/gi, url => shortUrl(url))
    .replace(/(?:cookie|authorization|bearer|password|passwd|token|secret|api[-_]?key|密码|密钥)["']?\s*[:=\s].*/gi, "[已隐藏]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300)
}

function shortUrl(input) {
  try {
    const url = new URL(input)
    return /^https?:$/.test(url.protocol) ? (url.origin + url.pathname).slice(0, 240) : url.protocol
  } catch {
    return "[网址]"
  }
}

/** 每页只保留有限的诊断摘要，避免将请求参数、头或正文交给模型。 */
export function observePage(page) {
  const list = []
  const requests = new WeakMap()
  events.set(page, list)
  const add = (kind, text) => {
    const item = { kind, text }
    if (list.length >= 100) list.shift()
    list.push(item)
    return item
  }
  page.on("console", msg => add("console", msg.type() + " " + safeMessage(msg.text())))
  page.on("pageerror", err => add("errors", safeMessage(err.message)))
  page.on("request", request => {
    requests.set(request, add("network", request.method() + " " + request.resourceType() + " " + shortUrl(request.url())))
  })
  page.on("response", response => {
    const entry = requests.get(response.request())
    if (entry) entry.status = response.status()
  })
  page.on("requestfailed", request => {
    const entry = requests.get(request)
    if (entry) entry.status = safeMessage(request.failure()?.errorText || "失败")
  })
}

export function debugPage(page, kind = "all") {
  const lines = (events.get(page) ?? []).filter(item => kind === "all" || item.kind === kind).slice(-25)
  return neutralizeReservedTags(lines.map(({ kind, text, status }) => "[" + kind + "] " + text + (status ? " " + status : "")).join("\n") || "当前标签页暂无相关记录")
}

export function checkPoint(page, x, y) {
  const viewport = page.viewportSize()
  if (x >= viewport.width || y >= viewport.height) throw new Error("坐标超出当前视口 " + viewport.width + "×" + viewport.height)
}

export async function drag(page, args, target) {
  if (target) return target.dragTo(page.getByRef(args.to_ref))
  await page.mouse.move(args.x, args.y)
  await page.mouse.down()
  try {
    await page.mouse.move(args.to_x, args.to_y, { steps: 15 })
  } finally {
    await page.mouse.up()
  }
}

/** 使用 Chromium 的真实触摸输入，让页面自身处理滚动、惯性和触摸监听。 */
export async function swipe(page, args) {
  const session = await page.context().newCDPSession(page)
  const touch = (type, touchPoints = []) => session.send("Input.dispatchTouchEvent", { type, touchPoints })
  try {
    const { x, y, to_x, to_y } = args
    await touch("touchStart", [{ x, y }])
    for (let i = 1; i <= 12; i++) {
      await touch("touchMove", [{ x: x + ((to_x - x) * i) / 12, y: y + ((to_y - y) * i) / 12 }])
    }
    await touch("touchEnd")
  } catch (err) {
    await touch("touchCancel").catch(() => {})
    throw err
  } finally {
    await session.detach().catch(() => {})
  }
}
