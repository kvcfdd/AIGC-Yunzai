import nodeSchedule from "node-schedule"
import cfg from "../../config/config.js"
import db, { DEFAULT_FILE } from "../../db.js"
import { formatDate } from "../helpers/time.js"
import { INJECT_SOURCE } from "../perception/injected-event.js"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS aigc_schedule (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  self_id     TEXT    NOT NULL,
  user_id     TEXT    NOT NULL,
  group_id    TEXT,
  prompt      TEXT    NOT NULL,
  cron        TEXT,
  at          INTEGER,
  created_at  INTEGER NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER,
  failures    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  reply_json  TEXT
);
CREATE INDEX IF NOT EXISTS aigc_schedule_next ON aigc_schedule (next_run_at);
`

const MAX_PER_OWNER = 10
const MAX_TOTAL = 500
const MAX_PROMPT = 1000
/** 一次性任务投递失败后的最大尝试次数 */
const MAX_ONE_SHOT_ATTEMPTS = 3
/** 注入文本前缀 —— 让落盘历史也能直接看出这是一次定时任务触发 */
const SCHEDULE_PREFIX = "[定时任务]"
/** 一次性任务错过后的补执行窗口 */
const ONE_SHOT_GRACE_MS = 24 * 3600 * 1000
/** Bot 不在线或一次性任务投递失败时推迟重试 */
const OFFLINE_RETRY_MS = 10 * 60 * 1000
/** 启动时已过期的一次性任务延迟执行，等 Bot 上线 */
const OVERDUE_DELAY_MS = 5 * 1000

/** 解析本地时间 YYYY-MM-DD HH:mm[:ss] */
export function parseAt(input) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(input ?? "").trim())
  if (!match) throw new Error("at 格式应为 YYYY-MM-DD HH:mm")
  const [, ys, mos, ds, hs, mis, ss] = match
  const [y, mo, d, h, mi] = [ys, mos, ds, hs, mis].map(Number)
  const sec = ss == null ? 0 : Number(ss)
  const date = new Date(y, mo - 1, d, h, mi, sec, 0)
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d || date.getHours() !== h || date.getMinutes() !== mi || date.getSeconds() !== sec) {
    throw new Error("at 不是有效时间")
  }
  if (date.getTime() <= Date.now()) throw new Error("at 必须晚于当前时间")
  return date
}

/** 校验 5 段 cron 表达式，返回规范化后的字符串 */
export function validateCron(input) {
  const expr = String(input ?? "")
    .trim()
    .replace(/\s+/g, " ")
  if (expr.split(" ").length !== 5) throw new Error("cron 必须是 5 段：分 时 日 月 周")
  let probe
  try {
    probe = nodeSchedule.scheduleJob(expr, () => {})
    if (!probe?.nextInvocation()) throw new Error("无可执行时间")
  } catch (err) {
    probe?.cancel?.()
    throw new Error(`无效的 cron 表达式: ${err.message}`)
  }
  probe.cancel()
  return expr
}

/** 定时任务存储 + 调度 — 持久化在 SQLite，触发时通过注入器唤醒对话流程 */
export class ScheduleStore {
  constructor() {
    this._db = null
    this._inject = null
    this._ready = false
    this._jobs = new Map()
    this._running = new Map()
  }

  async init({ inject, database } = {}) {
    if (this._ready) return
    if (typeof inject === "function") this._inject = inject
    this._db = database || db.open(cfg.db?.storage || DEFAULT_FILE)
    this._prepare(this._db)
    this._ready = true

    for (const row of this._db.prepare("SELECT * FROM aigc_schedule").all()) {
      try {
        this._schedule(row)
      } catch (err) {
        logger.error(`定时任务 #${row.id} 恢复失败: ${err.message}`)
      }
    }
  }

  _prepare(database) {
    database.exec(SCHEMA)
    const columns = database.pragma("table_info(aigc_schedule)")
    if (!columns.some(column => column.name === "failures")) database.exec("ALTER TABLE aigc_schedule ADD COLUMN failures INTEGER NOT NULL DEFAULT 0")
    if (!columns.some(column => column.name === "reply_json")) database.exec("ALTER TABLE aigc_schedule ADD COLUMN reply_json TEXT")
    if (!columns.some(column => column.name === "last_error")) database.exec("ALTER TABLE aigc_schedule ADD COLUMN last_error TEXT")
  }

  _open() {
    if (this._db) return this._db
    this._db = db.open(cfg.db?.storage || DEFAULT_FILE)
    this._prepare(this._db)
    return this._db
  }

  _validate({ prompt, cron, at }) {
    const promptText = String(prompt ?? "").trim()
    if (!promptText) throw new Error("prompt 不能为空")
    if (promptText.length > MAX_PROMPT) throw new Error(`prompt 不能超过 ${MAX_PROMPT} 字符`)
    const hasCron = cron != null && String(cron).trim() !== ""
    const hasAt = at != null && String(at).trim() !== ""
    if (hasCron === hasAt) throw new Error("cron 与 at 必须二选一")
    return { promptText, cronExpr: hasCron ? validateCron(cron) : null, when: hasAt ? parseAt(at).getTime() : null }
  }

  create({ self_id, user_id, group_id, ...input }) {
    const { promptText, cronExpr, when } = this._validate(input)
    const d = this._open()
    const ownerCount = d.prepare("SELECT COUNT(*) AS n FROM aigc_schedule WHERE self_id = ? AND user_id = ?").get(String(self_id), String(user_id)).n
    if (ownerCount >= MAX_PER_OWNER) throw new Error(`每个用户最多 ${MAX_PER_OWNER} 个定时任务`)
    const total = d.prepare("SELECT COUNT(*) AS n FROM aigc_schedule").get().n
    if (total >= MAX_TOTAL) throw new Error(`定时任务总数已达上限 ${MAX_TOTAL}`)

    const info = d.prepare("INSERT INTO aigc_schedule (self_id, user_id, group_id, prompt, cron, at, created_at, next_run_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(String(self_id), String(user_id), group_id ? String(group_id) : null, promptText, cronExpr, when, Date.now(), when)

    const row = this.get(Number(info.lastInsertRowid))
    try {
      this._schedule(row)
    } catch (err) {
      this._deleteRow(row.id)
      throw err
    }
    return this.get(row.id)
  }

  list({ self_id, user_id, all = false } = {}) {
    const d = this._open()
    if (all) return d.prepare("SELECT * FROM aigc_schedule ORDER BY id").all()
    return d.prepare("SELECT * FROM aigc_schedule WHERE self_id = ? AND user_id = ? ORDER BY id").all(String(self_id), String(user_id))
  }

  get(id) {
    return this._open().prepare("SELECT * FROM aigc_schedule WHERE id = ?").get(id) || null
  }

  isRunning(id) {
    return this._running.has(id)
  }

  /** 保留原会话和编号。新计时器和数据库均就绪后才替换旧计时器。 */
  edit(id, input) {
    const row = this.get(id)
    if (!row || this.isRunning(id)) throw new Error("任务不存在或正在执行")
    if (row.reply_json || row.failures) throw new Error("任务已进入投递或重试流程，请先核对执行结果")
    const { promptText, cronExpr, when } = this._validate(input)
    const job = nodeSchedule.scheduleJob(cronExpr || new Date(when), () => this._fireSafely(id))
    if (!job) throw new Error("无可执行时间")
    try {
      this._open().prepare("UPDATE aigc_schedule SET prompt = ?, cron = ?, at = ?, next_run_at = ?, last_error = NULL WHERE id = ?").run(promptText, cronExpr, when, job.nextInvocation().getTime(), id)
    } catch (err) {
      job.cancel()
      throw err
    }
    this._cancel(id)
    this._jobs.set(id, job)
  }

  remove(id) {
    if (!this.get(id)) return false
    this._deleteRow(id)
    return true
  }

  shutdown() {
    for (const job of this._jobs.values()) job?.cancel?.()
    this._jobs.clear()
    this._ready = false
  }

  _schedule(row) {
    const id = Number(row.id)
    if (row.cron) {
      const job = nodeSchedule.scheduleJob(row.cron, () => {
        this._fireSafely(id)
      })
      if (!job) throw new Error("无效的 cron 表达式")
      this._jobs.set(id, job)
      this._setNext(id, job.nextInvocation()?.getTime() ?? null)
      return
    }
    if (!row.next_run_at && Number(row.failures) > 0) return

    let when = Number(row.at)
    if (!Number.isFinite(when)) throw new Error("任务时间无效")
    const now = Date.now()
    if (when <= now) {
      if (now - when > ONE_SHOT_GRACE_MS && !row.reply_json && !(Number(row.failures) > 0)) {
        this._deleteRow(id)
        return
      }
      when = now + OVERDUE_DELAY_MS
      this._open().prepare("UPDATE aigc_schedule SET at = ?, next_run_at = ? WHERE id = ?").run(when, when, id)
    }
    const job = nodeSchedule.scheduleJob(new Date(when), () => {
      this._fireSafely(id)
    })
    this._jobs.set(id, job)
    this._setNext(id, when)
  }

  _fireSafely(id) {
    this._fire(id).catch(err => logger.error(`定时任务 #${id} 调度异常: ${err.message}`))
  }

  async _fire(id) {
    const row = this.get(id)
    if (!row) {
      this._cancel(id)
      return
    }
    if (!row.cron && !row.next_run_at && Number(row.failures) > 0) return

    if (!globalThis.Bot?.bots?.[String(row.self_id)]) {
      if (row.cron) this._setNext(id, this._jobs.get(id)?.nextInvocation()?.getTime() ?? null)
      else this._deferOneShot(row)
      return
    }

    // 同一轮合并的通知共用一份待发送内容。任一计时器触发后，只补发一次并逐条结算。
    const rows = row.reply_json ? this._open().prepare("SELECT * FROM aigc_schedule WHERE reply_json = ? AND next_run_at IS NOT NULL").all(row.reply_json) : [row]
    if (!rows.length || (!row.cron && rows.some(item => this.isRunning(item.id)))) return
    for (const item of rows) this._running.set(item.id, (this._running.get(item.id) || 0) + 1)
    try {
      await this._dispatch(row, rows)
    } finally {
      for (const item of rows) {
        const count = this._running.get(item.id)
        if (count > 1) this._running.set(item.id, count - 1)
        else this._running.delete(item.id)
      }
    }
  }

  /** 将一次性任务的重试范围限制在尚未执行的内容。 */
  _attempt(row, rows) {
    const pending = row.reply_json && JSON.parse(row.reply_json)
    const batchId = pending?.id || row.id
    return {
      effects: 0,
      parts: pending?.parts,
      rows: rows.map(({ id, failures }) => ({ id, failures })),
      // 写操作开始前就停止原指令的自动重放，进程意外退出时也保留待核对记录。
      protect: () => {
        this._open()
          .prepare("UPDATE aigc_schedule SET failures = ?, last_run_at = ?, next_run_at = NULL WHERE id = ?")
          .run(row.failures + 1, Date.now(), row.id)
      },
      saveReply: (batch, parts) => {
        const db = this._open()
        const json = JSON.stringify({ id: batchId, parts })
        const save = db.prepare("UPDATE aigc_schedule SET reply_json = ?, next_run_at = at, failures = ? WHERE id = ?")
        db.transaction(() => {
          for (const item of batch) save.run(json, item.failures, item.id)
        })()
      },
    }
  }

  async _dispatch(row, rows) {
    const id = row.id
    const attempt = row.cron ? null : this._attempt(row, rows)
    let failure = null
    if (typeof this._inject === "function") {
      try {
        const res = await this._inject({ self_id: row.self_id, user_id: row.user_id, group_id: row.group_id || undefined, text: `${SCHEDULE_PREFIX} ${row.prompt}`, source: INJECT_SOURCE.SCHEDULE }, attempt)
        if (res?.accepted === false) failure = res.reason || "注入被拒绝"
        else if (res?.delivered === false) failure = res.deliveryError || "发送失败"
      } catch (err) {
        failure = err?.message || String(err)
      }
    } else {
      failure = "未初始化注入器"
    }
    if (failure) {
      for (const item of rows) {
        const saved = this.get(item.id)
        if (!saved) continue
        const stop = !saved.reply_json && (attempt?.effects > 0 || failure === "partial_sent")
        this._handleFailure(item, failure, stop)
      }
      return
    }

    if (row.cron) {
      this._open()
        .prepare("UPDATE aigc_schedule SET last_run_at = ?, next_run_at = ?, failures = 0, last_error = NULL WHERE id = ?")
        .run(Date.now(), this._jobs.get(id)?.nextInvocation()?.getTime() ?? null, id)
    } else {
      for (const item of rows) this._deleteRow(item.id)
    }
  }

  _handleFailure(row, failure, stop) {
    const message = String(failure).slice(0, 500)
    if (row.cron) {
      logger.warn(`定时任务 #${row.id} 本次执行失败: ${failure}`)
      this._open()
        .prepare("UPDATE aigc_schedule SET last_run_at = ?, next_run_at = ?, last_error = ? WHERE id = ?")
        .run(Date.now(), this._jobs.get(row.id)?.nextInvocation()?.getTime() ?? null, message, row.id)
      return
    }
    const id = Number(row.id)
    const failures = Number(row.failures || 0) + 1
    this._cancel(id)
    if (stop || failures >= MAX_ONE_SHOT_ATTEMPTS) {
      logger.error(`定时任务 #${id} 投递失败，${stop ? "操作可能已执行，停止自动重试" : "已达重试上限"}: ${failure}`)
      this._open().prepare("UPDATE aigc_schedule SET last_error = ?, failures = ?, last_run_at = ?, next_run_at = NULL WHERE id = ?").run(message, failures, Date.now(), id)
      return
    }
    const when = Date.now() + OFFLINE_RETRY_MS
    this._open().prepare("UPDATE aigc_schedule SET last_error = ?, failures = ?, last_run_at = ?, at = ?, next_run_at = ? WHERE id = ?").run(message, failures, Date.now(), when, when, id)
    const job = nodeSchedule.scheduleJob(new Date(when), () => {
      this._fireSafely(id)
    })
    this._jobs.set(id, job)
    logger.warn(`定时任务 #${id} 投递失败，第 ${failures} 次，推迟到 ${formatDate(new Date(when), "compact").slice(0, 16)}: ${failure}`)
  }

  _deferOneShot(row) {
    const id = Number(row.id)
    const when = Date.now() + OFFLINE_RETRY_MS
    this._open().prepare("UPDATE aigc_schedule SET at = ?, next_run_at = ?, last_error = ? WHERE id = ?").run(when, when, "机器人离线，已推迟执行", id)
    this._cancel(id)
    const job = nodeSchedule.scheduleJob(new Date(when), () => {
      this._fireSafely(id)
    })
    this._jobs.set(id, job)
    logger.warn(`定时任务 #${id}: Bot ${row.self_id} 不在线，推迟到 ${formatDate(new Date(when), "compact").slice(0, 16)}`)
  }

  _cancel(id) {
    const job = this._jobs.get(id)
    if (job) {
      job.cancel()
      this._jobs.delete(id)
    }
  }

  _deleteRow(id) {
    this._cancel(id)
    this._open().prepare("DELETE FROM aigc_schedule WHERE id = ?").run(id)
  }

  _setNext(id, at) {
    this._open()
      .prepare("UPDATE aigc_schedule SET next_run_at = ? WHERE id = ?")
      .run(at ?? null, id)
  }
}

export default new ScheduleStore()
