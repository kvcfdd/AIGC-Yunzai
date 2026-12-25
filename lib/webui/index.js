import express from "express"
import fs from "node:fs"
import path from "node:path"
import sharp from "sharp"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { finished } from "node:stream/promises"
import { power } from "../plugins/power.js"
import { streamLogs } from "./logs.js"
import cfg from "../config/config.js"
import util from "../util.js"
import * as knowledge from "../ai_core/knowledge/index.js"
import { resolveKnowledgeConfig } from "../ai_core/knowledge/config.js"
import * as store from "./store.js"
import * as memory from "./memory.js"
import { getDashboard } from "./dashboard.js"
import { getTasks, controlTask, getSchedules, changeSchedule } from "./tasks.js"
import { getAgents, manageAgent } from "./agents.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = path.join(__dirname, "public")
const MOUNT = "/yunzai"
const LEGACY_MOUNT = "/aigc_yunzai"
const SESSION_COOKIE = "yunzai_webui_session"
const SESSION_PREFIX = "webui:session:"
const LOGIN_PREFIX = "webui:login:"
const SESSION_TTL = 12 * 3600
const MIAO_HELP_DIR = path.resolve("plugins/miao-plugin/resources/help")
const MIAO_THEME_DIR = path.join(MIAO_HELP_DIR, "theme")

function wrap(fn) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(err => {
        const status = Number(err?.status) || 500
        if (status >= 500) util.makeLog("error", ["WebUI", err?.stack || err], "WebUI")
        if (res.headersSent) return
        res.status(status).json({ ok: false, error: err?.message || "服务器错误" })
      })
  }
}

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("X-Robots-Tag", "noindex, nofollow")
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'")
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store")
  next()
}

function body(req) {
  return req.body && typeof req.body === "object" ? req.body : {}
}

function log(action, detail) {
  util.makeLog("mark", ["WebUI", action, detail].filter(Boolean), "WebUI")
}

function powerStatus() {
  return { power: power.state, instance: performance.timeOrigin }
}

function miaoThemeFile(name, file) {
  if (!/^[\w-]+$/.test(String(name || ""))) return null
  if (!/^(main\.png|bg\.(?:jpe?g|png|webp))$/i.test(String(file || ""))) return null
  const base = path.join(MIAO_THEME_DIR, name)
  const target = path.join(base, file)
  if (!target.startsWith(base + path.sep)) return null
  return fs.existsSync(target) ? target : null
}

const MAX_THEME_IMAGE = 16 * 1024 * 1024

function readRawBody(req, limit = MAX_THEME_IMAGE, message = "请求体过大") {
  return new Promise((resolve, reject) => {
    // 全局 express.raw/text 已消费请求体时，data/end 不会再触发，直接报错避免挂起
    if (req.readableEnded) return reject(new store.HttpError(400, "请求体已被提前解析，请更换 Content-Type"))
    const chunks = []
    let size = 0
    req.on("data", chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new store.HttpError(413, message))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

async function toThemePng(buffer) {
  if (!buffer.length) throw new store.HttpError(400, "图片数据为空")
  try {
    return await sharp(buffer).rotate().resize({ width: 1600, withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer()
  } catch {
    throw new store.HttpError(400, "无法识别的图片，请上传 png / jpg / webp / gif")
  }
}

function startupUrl(bot) {
  const origin = String(bot?.url || cfg.server?.url || `http://localhost:${cfg.server?.port || 2536}`).replace(/\/+$/, "")
  return `${origin}${MOUNT}`
}

/** 静态资源版本号：app.js / style.css 变更后自动换 URL，避免浏览器缓存旧前端 */
function assetVersion() {
  try {
    return Math.max(fs.statSync(path.join(PUBLIC_DIR, "app.js")).mtimeMs, fs.statSync(path.join(PUBLIC_DIR, "style.css")).mtimeMs).toString(36)
  } catch {
    return Date.now().toString(36)
  }
}

function indexHtml() {
  const version = assetVersion()
  return fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8").replace('href="/yunzai/style.css"', `href="/yunzai/style.css?v=${version}"`).replace('src="/yunzai/app.js"', `src="/yunzai/app.js?v=${version}"`)
}

function getCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=")
    if (index === -1) continue
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim())
  }
  return ""
}

function sessionCookie(req, token, maxAge = SESSION_TTL) {
  const secure =
    req.secure ||
    String(req.headers["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim() === "https"
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=${MOUNT}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`
}

function setSessionCookie(req, res, token) {
  res.setHeader("Set-Cookie", sessionCookie(req, token))
}

function clearSessionCookie(req, res) {
  res.setHeader("Set-Cookie", sessionCookie(req, "", 0))
}

async function hasSession(req) {
  const token = getCookie(req, SESSION_COOKIE)
  if (!token || !globalThis.redis) return false
  return !!(await globalThis.redis.get(SESSION_PREFIX + token))
}

async function requireSession(req, res, next) {
  try {
    if (await hasSession(req)) return next()
  } catch {}
  res.status(401).json({ ok: false, error: "需要登录" })
}

export function registerWebUI(bot, { database = null } = {}) {
  const app = bot.express
  for (const mount of [MOUNT, LEGACY_MOUNT]) {
    if (!app.skip_auth.includes(mount)) app.skip_auth.push(mount)
    if (Array.isArray(app.quiet) && !app.quiet.includes(mount)) app.quiet.push(mount)
  }

  const router = express.Router()
  router.use(securityHeaders)

  router.get("/api/auth", (req, res) => {
    res.json({ ok: true, login: true, session: true, bot: store.getBotInfo(bot) })
  })

  router.get(
    "/api/session",
    wrap(async (req, res) => {
      res.json({ ok: true, authenticated: await hasSession(req), bot: store.getBotInfo(bot) })
    }),
  )

  router.post(
    "/api/login",
    wrap(async (req, res) => {
      const key = String(body(req).key || "").trim()
      if (!key) return res.status(400).json({ ok: false, error: "请输入临时密钥" })
      if (!globalThis.redis) throw new Error("Redis 未初始化")
      const removed = await globalThis.redis.del(LOGIN_PREFIX + key)
      if (!removed) return res.status(401).json({ ok: false, error: "密钥无效或已过期" })
      const token = randomBytes(32).toString("base64url")
      await globalThis.redis.set(SESSION_PREFIX + token, "1", { EX: SESSION_TTL })
      setSessionCookie(req, res, token)
      log("登录成功")
      res.json({ ok: true, expires_in: SESSION_TTL })
    }),
  )

  router.use("/api", requireSession)
  for (const view of ["sessions", "models", "mcp", "skills"]) {
    router.get(
      "/api/" + view,
      wrap(async (req, res) => {
        res.json({ ok: true, ...(await getAgents(bot.aigc, database, view, req.query)) })
      }),
    )
    router.post(
      "/api/" + view,
      wrap(async (req, res) => {
        if (!req.is("application/json")) throw new store.HttpError(400, "请使用 JSON 请求")
        const result = await manageAgent(bot.aigc, database, view, body(req))
        log("智能体管理", view + " " + body(req).action)
        res.json({ ok: true, ...result })
      }),
    )
  }

  router.get(
    "/api/tasks",
    wrap(async (req, res) => {
      res.json({ ok: true, ...(await getTasks(bot.aigc, req.query.selected)) })
    }),
  )
  router.post(
    "/api/tasks/:id",
    wrap(async (req, res) => {
      if (!req.is("application/json")) throw new store.HttpError(400, "请使用 JSON 请求")
      await controlTask(bot.aigc, req.params.id, body(req))
      log("管理任务", req.params.id + " " + req.body.action)
      res.json({ ok: true })
    }),
  )
  router.get(
    "/api/schedules",
    wrap((req, res) => {
      res.json({ ok: true, ...getSchedules(bot.aigc.schedule) })
    }),
  )
  router.post(
    "/api/schedules/:id",
    wrap((req, res) => {
      if (!req.is("application/json")) throw new store.HttpError(400, "请使用 JSON 请求")
      changeSchedule(bot.aigc.schedule, Number(req.params.id), body(req))
      log("管理定时任务", req.params.id + " " + req.body.action)
      res.json({ ok: true })
    }),
  )

  router.get("/api/logs", (req, res) => streamLogs(req, res, hasSession))
  router.get("/api/power", (req, res) => res.json({ ok: true, ...powerStatus() }))
  router.post(
    "/api/power",
    wrap(async (req, res) => {
      const { action } = body(req)
      if (!req.is("application/json") || !["start", "stop", "restart"].includes(action)) throw new store.HttpError(400, "无效的电源操作")
      if (power.restarting) throw new store.HttpError(409, "机器人正在重启")
      if (action !== "restart") {
        if (!power[action]()) throw new store.HttpError(409, action === "start" ? "机器人已开机" : "机器人已关机")
        log(action === "start" ? "开机" : "关机")
        return res.json({ ok: true, ...powerStatus() })
      }
      if (typeof bot.restart !== "function") throw new store.HttpError(503, "当前实例不支持重启")
      power.restarting = true
      try {
        log("重启机器人")
        await power.saveRestart()
        res.status(202).json({ ok: true, ...powerStatus() })
        await finished(res)
        await bot.restart()
      } catch (err) {
        if (power.stoppedAt) await globalThis.redis.del(power.restartKey)
        throw err
      } finally {
        power.restarting = false
      }
    }),
  )

  router.post(
    "/api/logout",
    wrap(async (req, res) => {
      const token = getCookie(req, SESSION_COOKIE)
      if (token && globalThis.redis) {
        try {
          await globalThis.redis.del(SESSION_PREFIX + token)
        } catch {}
      }
      clearSessionCookie(req, res)
      log("退出登录")
      res.json({ ok: true })
    }),
  )

  router.get(
    "/api/state",
    wrap(async (req, res) => {
      res.json({ ok: true, ...(await store.getState(bot)), ...powerStatus() })
    }),
  )

  router.get(
    "/api/dashboard",
    wrap(async (req, res) => {
      res.json({ ok: true, ...(await getDashboard(bot, req.query)), ...powerStatus() })
    }),
  )

  router.get(
    "/api/memory",
    wrap(async (req, res) => {
      res.json({ ok: true, ...memory.getOverview(database, req.query) })
    }),
  )

  router.get(
    "/api/memory/notes",
    wrap(async (req, res) => {
      res.json({ ok: true, notes: memory.getNotes({ selfId: req.query.self_id, scope: req.query.scope, ownerId: req.query.owner_id, limit: req.query.limit, offset: req.query.offset, database }) })
    }),
  )

  router.patch(
    "/api/memory/notes/:id",
    wrap(async (req, res) => {
      const note = memory.updateNote(req.params.id, body(req), database)
      log("更新记忆便签", `${note.owner_id} #${note.id}`)
      res.json({ ok: true, note })
    }),
  )

  router.delete(
    "/api/memory/notes/:id",
    wrap(async (req, res) => {
      const note = memory.deleteNote(req.params.id, database)
      log("删除记忆便签", `#${note.id}`)
      res.json({ ok: true, note })
    }),
  )

  router.post(
    "/api/memory/recall",
    wrap(async (req, res) => {
      res.json({ ok: true, ...(await memory.previewRecall(body(req), database)) })
    }),
  )

  router.get(
    "/api/memory/stories",
    wrap(async (req, res) => {
      res.json({ ok: true, stories: memory.getStories({ selfId: req.query.self_id, userId: req.query.user_id, limit: req.query.limit, offset: req.query.offset, database }) })
    }),
  )

  router.get(
    "/api/memory/stories/:id",
    wrap(async (req, res) => {
      res.json({ ok: true, story: memory.getStory(req.params.id, database) })
    }),
  )

  router.delete(
    "/api/memory/stories/:id",
    wrap(async (req, res) => {
      const story = await memory.removeStory(req.params.id, database)
      log("删除记忆故事", `#${story.id}`)
      res.json({ ok: true, story })
    }),
  )

  const kbOrThrow = id => {
    const kb = knowledge.findKb(String(id || ""))
    if (!kb) throw new store.HttpError(404, "知识库不存在")
    return kb
  }

  router.get(
    "/api/kb",
    wrap(async (req, res) => {
      res.json({ ok: true, ...knowledge.getOverview(cfg) })
    }),
  )

  router.post(
    "/api/kb",
    wrap(async (req, res) => {
      const payload = body(req)
      const kb = knowledge.createKb({ name: payload.name, description: payload.description })
      log("创建知识库", kb.name)
      res.json({ ok: true, kb })
    }),
  )

  router.patch(
    "/api/kb/:id",
    wrap(async (req, res) => {
      kbOrThrow(req.params.id)
      const payload = body(req)
      const kb = knowledge.updateKb(req.params.id, { name: payload.name, description: payload.description })
      log("更新知识库", kb.name)
      res.json({ ok: true, kb })
    }),
  )

  router.delete(
    "/api/kb/:id",
    wrap(async (req, res) => {
      const kb = await knowledge.deleteKb(req.params.id)
      log("删除知识库", kb.name)
      res.json({ ok: true })
    }),
  )

  router.get(
    "/api/kb/:id/documents",
    wrap(async (req, res) => {
      kbOrThrow(req.params.id)
      res.json({ ok: true, documents: knowledge.listDocuments(req.params.id) })
    }),
  )

  router.delete(
    "/api/kb/:id/documents/:docId",
    wrap(async (req, res) => {
      kbOrThrow(req.params.id)
      const doc = await knowledge.deleteDocument(req.params.id, req.params.docId)
      log("删除知识库文档", doc.name)
      res.json({ ok: true })
    }),
  )

  router.post(
    "/api/kb/:id/import",
    wrap(async (req, res) => {
      const kb = kbOrThrow(req.params.id)
      const isJson = String(req.headers["content-type"] || "").includes("application/json")
      if (isJson) {
        const url = String(body(req).url || "").trim()
        if (!url) throw new store.HttpError(400, "缺少网页地址")
        const task = knowledge.startUrlImport({ kbId: kb.id, url, config: cfg })
        log("导入知识库网页", kb.name, url)
        return res.json({ ok: true, task })
      }

      const kc = resolveKnowledgeConfig(cfg)
      const raw = await readRawBody(req, kc.maxFileMb * 1024 * 1024, `文件超过 ${kc.maxFileMb}MB 限制`)
      const name = String(req.query.name || req.headers["x-file-name"] || "未命名文档")
      const mime = String(req.query.mime || req.headers["content-type"] || "")
      const task = knowledge.startFileImport({ kbId: kb.id, name, buffer: raw, mime, config: cfg })
      log("导入知识库文件", kb.name, name)
      res.json({ ok: true, task })
    }),
  )

  router.get(
    "/api/kb/tasks/:taskId",
    wrap(async (req, res) => {
      const task = knowledge.getTask(req.params.taskId)
      if (!task) throw new store.HttpError(404, "任务不存在或已过期")
      res.json({ ok: true, task })
    }),
  )

  router.post(
    "/api/kb/:id/search",
    wrap(async (req, res) => {
      const kb = kbOrThrow(req.params.id)
      const query = String(body(req).query || "").trim()
      if (!query) throw new store.HttpError(400, "请输入查询内容")
      const topK = Number(body(req).top_k) || undefined
      const results = await knowledge.search(query, { config: cfg, kbIds: [kb.id], topK })
      res.json({ ok: true, results, formatted: knowledge.formatSearchResults(results) })
    }),
  )

  router.post(
    "/api/kb/:id/reindex",
    wrap(async (req, res) => {
      const kb = kbOrThrow(req.params.id)
      const task = knowledge.startReindex({ kbId: kb.id, config: cfg })
      log("重建知识库向量", kb.name)
      res.json({ ok: true, task })
    }),
  )

  router.get(
    "/api/config",
    wrap(async (req, res) => {
      res.json({ ok: true, config: await store.getConfig(String(req.query.name || "")) })
    }),
  )

  router.put(
    "/api/config",
    wrap(async (req, res) => {
      const payload = body(req)
      const config = await store.saveConfig(payload.name, payload.patch, payload.remove, payload.revision)
      log("保存配置", payload.name)
      res.json({ ok: true, config })
    }),
  )

  router.get(
    "/api/config/history",
    wrap((req, res) => {
      res.json({ ok: true, ...store.configHistory(String(req.query.name || ""), req.query.id) })
    }),
  )

  router.get(
    "/api/raw",
    wrap(async (req, res) => {
      res.json({ ok: true, ...store.getRaw(String(req.query.name || "")) })
    }),
  )

  router.put(
    "/api/raw",
    wrap(async (req, res) => {
      const payload = body(req)
      const config = await store.saveRaw(payload.name, payload.content, payload.revision)
      log("保存原始配置", payload.name)
      res.json({ ok: true, config })
    }),
  )

  router.get(
    "/api/miao-help/theme/:name/:file",
    wrap(async (req, res) => {
      const target = miaoThemeFile(req.params.name, req.params.file)
      if (!target) return res.status(404).json({ ok: false, error: "主题文件不存在" })
      res.sendFile(target)
    }),
  )

  router.get(
    "/api/miao-help/icon",
    wrap(async (req, res) => {
      const target = path.join(MIAO_HELP_DIR, "icon.png")
      if (!fs.existsSync(target)) return res.status(404).json({ ok: false, error: "图标文件不存在" })
      res.sendFile(target)
    }),
  )

  router.get(
    "/api/miao-help/themes",
    wrap(async (req, res) => {
      res.json({ ok: true, themes: await store.listMiaoThemes() })
    }),
  )

  router.post(
    "/api/miao-help/themes",
    wrap(async (req, res) => {
      const name = String(req.query.name || "")
      const themes = await store.createMiaoTheme(name, await toThemePng(await readRawBody(req)))
      log("创建帮助主题", name)
      res.json({ ok: true, themes })
    }),
  )

  router.put(
    "/api/miao-help/themes/:name/main",
    wrap(async (req, res) => {
      const themes = await store.updateMiaoThemeMain(req.params.name, await toThemePng(await readRawBody(req)))
      log("更新帮助主题主图", req.params.name)
      res.json({ ok: true, themes })
    }),
  )

  router.put(
    "/api/miao-help/themes/:name/style",
    wrap(async (req, res) => {
      const themes = await store.updateMiaoThemeStyle(req.params.name, body(req).style)
      log("更新帮助主题样式", req.params.name)
      res.json({ ok: true, themes })
    }),
  )

  router.patch(
    "/api/miao-help/themes/:name",
    wrap(async (req, res) => {
      const next = String(body(req).name || "")
      const result = await store.renameMiaoTheme(req.params.name, next)
      log("重命名帮助主题", `${req.params.name} -> ${next}`)
      res.json({ ok: true, ...result })
    }),
  )

  router.delete(
    "/api/miao-help/themes/:name",
    wrap(async (req, res) => {
      const result = await store.deleteMiaoTheme(req.params.name)
      log("删除帮助主题", req.params.name)
      res.json({ ok: true, ...result })
    }),
  )

  router.get(["/", "/index.html"], (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.type("html").send(indexHtml())
  })

  router.use(
    express.static(PUBLIC_DIR, {
      index: "index.html",
      maxAge: 0,
      etag: true,
      setHeaders(res, filePath) {
        res.setHeader("Cache-Control", /\.html?$/i.test(filePath) ? "no-store" : "no-cache")
      },
    }),
  )

  app.use(MOUNT, router)

  app.use(LEGACY_MOUNT, (req, res) => {
    const suffix = req.originalUrl.slice(LEGACY_MOUNT.length) || "/"
    res.redirect(302, `${MOUNT}${suffix.startsWith("/") ? "" : "/"}${suffix}`)
  })

  const url = startupUrl(bot)
  util.makeLog("mark", `Yunzai WebUI：${url}`, "WebUI")
}
