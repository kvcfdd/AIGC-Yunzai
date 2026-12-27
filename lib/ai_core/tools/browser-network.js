import dns from "node:dns"
import fs from "node:fs/promises"
import path from "node:path"
import { Agent, fetch } from "undici"
import { abortable } from "../helpers/abortable.js"
import { isHostnameSafe, isPrivateIp } from "../helpers/ssrf.js"
import { xmlAttr } from "../helpers/xml.js"
import { getProxyDispatcher } from "../llm/network-proxy.js"
import { blockedResource, browserFilters, hideAdSlots } from "./browser-adblock.js"
import { resolveWorkspacePath } from "./workspace.js"

const LOCAL_ORIGIN = "https://preview.invalid"
const MAX_BYTES = 10 * 1024 * 1024

/** 浏览器离线运行，公网请求由宿主转发。连接时复核实际解析结果，避免两次解析间地址变化。 */
const direct = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dns.lookup(hostname, { ...options, all: true }, (error, records) => {
        if (error) return callback(error)
        if (!records.length || records.some(r => isPrivateIp(r.address))) return callback(new Error("禁止连接内网地址"))
        if (options.all) return callback(null, records)
        callback(null, records[0].address, records[0].family)
      })
    },
  },
})

export async function publicUrl(input) {
  if (typeof input !== "string" || !/^https?:\/\//i.test(input) || !URL.canParse(input)) throw new Error("请提供完整的 HTTP 或 HTTPS 网址")
  const url = new URL(input)
  if (url.username || url.password) throw new Error("网址中不能包含账号或密码")
  if (!(await isHostnameSafe(url.hostname))) throw new Error("禁止访问内网、保留或无法解析的地址")
  return url.href
}

async function publicResponse(request, network, url = request.url(), depth = 0) {
  const { signal, filters, dispatcher } = network
  if (blockedResource(filters, request, url)) throw new Error("已拦截广告或追踪请求")
  url = await publicUrl(url)
  const headers = await request.allHeaders()
  for (const key of ["connection", "host", "content-length", "accept-encoding", "proxy-authorization"]) delete headers[key]
  const response = await fetch(url, {
    method: request.method(),
    headers,
    body: request.postDataBuffer() ?? undefined,
    redirect: "manual",
    dispatcher,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  })
  try {
    const location = response.headers.get("location")
    if (location && [301, 302, 303, 307, 308].includes(response.status)) {
      const next = new URL(location, url).href
      // Chromium 只拦截重定向链的首个请求。让文档发起一次新导航，每一跳都经过地址和连接检查。
      if (request.isNavigationRequest()) {
        await publicUrl(next)
        if ([307, 308].includes(response.status) && request.method() !== "GET") throw new Error("不自动重放表单")
        const headers = { "content-type": "text/html; charset=utf-8" }
        if (response.headers.has("set-cookie")) headers["set-cookie"] = response.headers.getSetCookie().join("\n")
        return { status: 200, headers, body: '<meta http-equiv="refresh" content="0;url=' + xmlAttr(next) + '">' }
      }
      if (depth >= 5 || new URL(url).origin !== new URL(next).origin || request.method() !== "GET") throw new Error("不支持该资源重定向")
      return publicResponse(request, network, next, depth + 1)
    }
    const chunks = []
    let size = 0
    if (response.body)
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > MAX_BYTES) throw new Error("页面资源超过 10 MB")
        chunks.push(chunk)
      }
    const result = Object.fromEntries(response.headers)
    for (const key of ["content-length", "content-encoding", "transfer-encoding", "connection"]) delete result[key]
    if (result["set-cookie"]) result["set-cookie"] = response.headers.getSetCookie().join("\n")
    return { status: response.status, headers: result, body: Buffer.concat(chunks) }
  } finally {
    await response.body?.cancel().catch(() => {})
  }
}

function inside(root, file) {
  const rel = path.relative(root, file)
  return rel && !path.isAbsolute(rel) && !rel.startsWith("..")
}

export async function browserTempFile(input) {
  const temp = resolveWorkspacePath("temp")
  const file = resolveWorkspacePath(input)
  if (!inside(temp, file)) throw new Error("只允许使用 temp/ 下的文件")
  const real = await fs.realpath(file)
  if (!inside(temp, real)) throw new Error("本地文件真实路径越界")
  return real
}

/** 本地预览使用虚拟源。只向页面提供入口所在目录内的静态资源，拒绝链接越界和外部请求。 */
export async function localPreview(input) {
  if (!/\.html?$/i.test(input)) throw new Error("只允许预览 temp/ 下的 HTML 文件")
  const real = await browserTempFile(input)
  if (!/\.html?$/i.test(real)) throw new Error("只允许预览 HTML 文件")
  const root = path.dirname(real)
  return {
    url: LOCAL_ORIGIN + "/" + encodeURIComponent(path.basename(real)),
    async respond(request) {
      const url = new URL(request.url())
      if (url.origin !== LOCAL_ORIGIN || request.method() !== "GET") throw new Error("本地预览禁止外部请求")
      const name = decodeURIComponent(url.pathname.slice(1))
      if (!/\.(?:html?|css|m?js|json|svg|png|webp|avif|gif|jpe?g|ico|woff2?|ttf|otf|mp3|wav|mp4|webm)$/i.test(name) || /[:\\\0]/.test(name)) throw new Error("不支持的预览资源")
      const target = path.resolve(root, name)
      if (!inside(root, target)) throw new Error("资源路径越界")
      const actual = await fs.realpath(target)
      if (!inside(root, actual) || path.extname(actual) !== path.extname(target)) throw new Error("资源路径越界")
      const stat = await fs.stat(actual)
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("预览资源不是普通文件或超过 10 MB")
      return { path: actual }
    },
  }
}

export async function guardBrowserContext(context, preview, useProxy = false) {
  const controller = new AbortController()
  context.once("close", () => controller.abort())
  const dispatcher = useProxy && !preview ? getProxyDispatcher(true) : direct
  if (!dispatcher) throw new Error("使用代理前请先配置 aigc.proxy")
  const filters = preview ? null : await abortable(browserFilters(dispatcher), controller.signal)
  const network = { filters, dispatcher, signal: controller.signal }
  if (filters) await context.addInitScript(hideAdSlots)
  await context.routeWebSocket("**/*", socket => socket.close())
  await context.route("**/*", async route => {
    try {
      const request = route.request()
      const response = preview ? await preview.respond(request) : await publicResponse(request, network)
      await route.fulfill(response)
    } catch {
      await route.abort("blockedbyclient").catch(() => {})
    }
  })
  return filters
}
