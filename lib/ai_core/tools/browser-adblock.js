import fs from "node:fs/promises"
import path from "node:path"
import { FiltersEngine, Request } from "@ghostery/adblocker"
import { fetch } from "undici"
import { readBounded } from "../helpers/http-fetch.js"
import { writeFileAtomic } from "./workspace.js"

const LISTS = ["https://easylist.to/easylist/easylist.txt", "https://easylist.to/easylist/easyprivacy.txt", "https://easylist-downloads.adblockplus.org/easylistchina.txt"]
const DAY = 86400000
const MAX_BYTES = 8 * 1024 * 1024
const CACHE = path.resolve("data/aigc/browser")
const FALLBACK = ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com", "hm.baidu.com", "cpro.baidu.com", "pos.baidu.com", "tanx.com"].map(host => "||" + host + "^").join("\n")
let pending
let refreshAt = 0

async function subscription(url, dispatcher) {
  const file = path.join(CACHE, path.basename(url))
  let cached = ""
  try {
    const stat = await fs.stat(file)
    if (stat.size <= MAX_BYTES) cached = await fs.readFile(file, "utf8")
    if (!cached.startsWith("[Adblock Plus") || cached.length < 10000) cached = ""
    if (cached && Date.now() - stat.mtimeMs < DAY) return cached
  } catch {}
  try {
    const response = await fetch(url, { dispatcher, redirect: "error", signal: AbortSignal.timeout(8000) })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error("HTTP " + response.status)
    }
    const { buffer, truncated } = await readBounded(response, MAX_BYTES)
    if (truncated) throw new Error("订阅内容过大")
    const text = new TextDecoder().decode(buffer)
    if (!text.startsWith("[Adblock Plus") || text.length < 10000) throw new Error("订阅格式异常")
    cached = text
    await fs.mkdir(CACHE, { recursive: true })
    await writeFileAtomic(file, text)
  } catch (err) {
    globalThis.logger?.warn("[浏览器] 广告规则更新失败 " + path.basename(url) + "，沿用已有规则：" + err.message)
  }
  return cached
}

// 公网浏览器按需共用同一份规则。某个订阅不可用时，保留其旧版和其他可用订阅。
export function browserFilters(dispatcher) {
  if (!pending || Date.now() >= refreshAt) {
    refreshAt = Date.now() + DAY
    pending = Promise.all(LISTS.map(url => subscription(url, dispatcher)))
      .then(lists => {
        if (lists.some(list => !list)) refreshAt = Date.now() + 3600000
        return FiltersEngine.parse([FALLBACK, ...lists].join("\n"), { loadCSPFilters: false })
      })
      .catch(err => {
        globalThis.logger?.warn("[浏览器] 广告规则解析失败，使用内置规则：" + err.message)
        return FiltersEngine.parse(FALLBACK)
      })
  }
  return pending
}

/** 保留主文档导航，按发起页面和资源类型匹配子请求及 iframe。 */
export function blockedResource(filters, request, url) {
  let type = request.resourceType()
  let frame
  try {
    frame = request.frame()
  } catch {}
  if (type === "document") {
    const parent = frame?.parentFrame()
    if (!parent && request.headers()["sec-fetch-dest"] !== "iframe") return false
    frame = parent
    type = "sub_frame"
  }
  const sourceUrl = frame?.url() || request.headers().referer || url
  return filters.match(Request.fromRawDetails({ url, sourceUrl, type })).match
}

/** 由 Playwright 在每份公网文档初始化时注入，无需页面调用宿主接口。 */
export function hideAdSlots() {
  const slots = ':is(div, aside, ins, iframe):is(.ad, .ads, #ad, #ads), .adsbygoogle, [data-ad-slot], [data-ad-client], [data-ad-unit], [id^="div-gpt-ad-"], iframe[id^="google_ads_iframe_"], .advertisement, .ad-banner, #ad-banner, .ad-container, .ad-slot, .ad-sidebar, .ad-floating, .floating-ad, [aria-label="广告"], [aria-label="Advertisement" i]'
  const overlays = '.ad-popup, .ad-overlay, .ad-mask, .ad-modal, #ad-overlay, #ad-popup, [data-ad-overlay], dialog[aria-label="广告"], dialog[aria-label="Advertisement" i]'
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(slots + ", " + overlays + " { display: none !important; }")
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]

  // 广告弹窗可能锁住页面滚动，移除时保留站点自身的对话框和遮罩。
  const observer = new MutationObserver(records => {
    let removed = false
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.target.matches(overlays)) {
          record.target.remove()
          removed = true
        }
        continue
      }
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue
        for (const ad of node.matches(overlays) ? [node] : node.querySelectorAll(overlays)) {
          ad.remove()
          removed = true
        }
      }
    }
    if (!removed || document.querySelector('dialog[open], [aria-modal="true"]')) return
    for (const el of [document.documentElement, document.body]) {
      if (el?.style.overflow === "hidden") el.style.removeProperty("overflow")
    }
  })
  observer.observe(document, { subtree: true, childList: true, attributeFilter: ["id", "class", "aria-label", "data-ad-overlay"] })
}

/** 只采用订阅匹配的隐藏选择器。样式表在快照和截图前随当前文档更新。 */
export async function applyAdStyles(page, filters) {
  if (!filters) return
  try {
    const url = page.url()
    const hints = await page.evaluate(() => {
      const ids = new Set()
      const classes = new Set()
      const hrefs = new Set()
      for (const el of document.querySelectorAll("[id],[class],a[href]")) {
        if (el.id) ids.add(el.id.slice(0, 128))
        for (const name of el.classList) classes.add(name.slice(0, 128))
        if (el.localName === "a") hrefs.add(el.getAttribute("href")?.slice(0, 256) || "")
        if (classes.size + ids.size + hrefs.size >= 3000) break
      }
      return { ids: [...ids], classes: [...classes], hrefs: [...hrefs] }
    })
    const { hostname, domain } = Request.fromRawDetails({ url })
    const { styles } = filters.getCosmeticsFilters({ url, hostname, domain, ...hints, getInjectionRules: false, getExtendedRules: false })
    await page.evaluate(css => {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(css)
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSStyleRule)) return
        rule.style.cssText = "display: none !important"
      }
      sheet.yunzaiAds = true
      document.adoptedStyleSheets = [...document.adoptedStyleSheets.filter(s => !s.yunzaiAds), sheet]
    }, styles)
  } catch {
    // 异步跳转会销毁旧文档，后续快照会重新匹配新页面。
    globalThis.logger?.debug?.("[浏览器] 当前文档未能应用广告隐藏样式")
  }
}
