import { withAttachmentIndex } from "../media/attachment-refs.js"
import { AttachmentStore, initAttachmentTables } from "../media/attachments.js"
import cfg from "../../config/config.js"
import db, { DEFAULT_FILE } from "../../db.js"
import { HISTORY_TURN, prepareForPersist } from "../memory/persist.js"

/** 任务结果字符上限，manager 与工具共用 */
export const WORKER_MAX_SUMMARY = 4000
export const WORKER_MAX_DETAIL = 12000
/** 单次删除行数上限 */
const CLEAR_BATCH = 200

/** 后台任务状态 */
export const WORKER_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  PAUSED: "paused",
  NEED_INPUT: "need_input",
  DONE: "done",
  INCOMPLETE: "incomplete",
  FAILED: "failed",
  CANCELLED: "cancelled",
  INTERRUPTED: "interrupted",
})

/** 占用并发名额的状态 */
export const WORKER_RUNNING_STATUSES = Object.freeze([WORKER_STATUS.QUEUED, WORKER_STATUS.RUNNING])
/** 会话内仍在展示的活跃状态 */
export const WORKER_ACTIVE_STATUSES = Object.freeze([...WORKER_RUNNING_STATUSES, WORKER_STATUS.PAUSED, WORKER_STATUS.NEED_INPUT, WORKER_STATUS.INTERRUPTED])
/** 已产生结果、等待投递的终态 */
export const WORKER_FINISHED_STATUSES = Object.freeze([WORKER_STATUS.DONE, WORKER_STATUS.INCOMPLETE, WORKER_STATUS.FAILED])
/** 需要投递的终态，含等待用户回答 */
export const WORKER_DELIVERABLE_STATUSES = Object.freeze([...WORKER_FINISHED_STATUSES, WORKER_STATUS.NEED_INPUT])
/** 已经结束、不再接收结果的状态 */
export const WORKER_CANCELLED_STATUSES = Object.freeze([WORKER_STATUS.CANCELLED, WORKER_STATUS.INTERRUPTED])
/** 不可续聊的状态 */
export const WORKER_NON_RESUMABLE_STATUSES = Object.freeze([...WORKER_RUNNING_STATUSES, WORKER_STATUS.CANCELLED])

/** 状态数组 → SQL IN 列表 */
const sqlList = statuses => statuses.map(status => `'${status}'`).join(",")

const SCHEMA = `
CREATE TABLE IF NOT EXISTS aigc_worker_task (
  task_id         TEXT PRIMARY KEY,
  self_id         TEXT    NOT NULL,
  user_id         TEXT    NOT NULL,
  group_id        TEXT,
  status          TEXT    NOT NULL,
  prompt          TEXT    NOT NULL,
  messages_json   TEXT,
  context_summary TEXT,
  progress_json   TEXT    NOT NULL DEFAULT '{}',
  pending_json    TEXT    NOT NULL DEFAULT '[]',
  result_summary  TEXT,
  result_detail   TEXT,
  error           TEXT,
  tokens          INTEGER NOT NULL DEFAULT 0,
  turns           INTEGER NOT NULL DEFAULT 0,
  delivery_status TEXT    NOT NULL DEFAULT 'pending',
  delivery_error  TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS aigc_worker_task_session ON aigc_worker_task (self_id, user_id, group_id, updated_at);
CREATE INDEX IF NOT EXISTS aigc_worker_task_status ON aigc_worker_task (status);
`

/** 可更新字段白名单 */
const WRITABLE = new Set(["progress_json", "pending_json", "status", "messages_json", "context_summary", "result_summary", "result_detail", "error", "tokens", "turns", "delivery_status", "delivery_error"])

/** 消息数组 → JSON；显式保存轮次，读回时恢复 HISTORY_TURN
 *  Symbol 不进入 JSON，落盘前统一转成 turn 字段 */
function packMessages(messages, fallbackTurn) {
  const turn = Math.max(1, Math.floor(Number(fallbackTurn) || 1))
  return JSON.stringify(
    (messages || []).map(m => {
      const copy = { ...m }
      prepareForPersist(copy)
      const savedTurn = Math.max(1, Math.floor(Number(m?.[HISTORY_TURN] ?? m?.turn ?? turn) || turn))
      return { ...copy, turn: savedTurn }
    }),
  )
}

/** JSON → 消息数组；恢复轮次标记 */
function unpackMessages(json) {
  let list
  try {
    list = JSON.parse(json || "[]")
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.map(row => {
    const { turn, ...rest } = row || {}
    const message = { ...rest }
    message[HISTORY_TURN] = Math.max(1, Number(turn) || 1)
    return message
  })
}

/** 后台任务存储 — 复用主库，按 task_id 保存上下文与投递状态 */
export class WorkerStore {
  constructor() {
    this.attachments = new AttachmentStore(() => this._open())
    this._db = null
    this._ready = false
    this._explicit = false
  }

  init({ database } = {}) {
    // 首次调用可能已经懒加载了默认库；显式传入 database 时允许切到测试/临时库
    if (this._ready && (!database || this._explicit)) return
    this._db = database || db.open(cfg.db?.storage || DEFAULT_FILE)
    this._db.exec(SCHEMA)
    const columns = this._db.pragma("table_info(aigc_worker_task)")
    for (const [name, initial] of [
      ["progress_json", "{}"],
      ["pending_json", "[]"],
    ]) {
      if (!columns.some(c => c.name === name)) this._db.exec(`ALTER TABLE aigc_worker_task ADD COLUMN ${name} TEXT NOT NULL DEFAULT '${initial}'`)
    }
    initAttachmentTables(this._db)
    this._ready = true
    this._explicit = Boolean(database)
  }

  _open() {
    if (!this._ready) this.init()
    return this._db
  }

  /** 同步事务；用于任务记录与首条指令的原子写入 */
  transaction(fn) {
    return this._open().transaction(fn)()
  }

  create({ task_id, self_id, user_id, group_id, status = WORKER_STATUS.QUEUED, prompt }) {
    const now = Date.now()
    this._open()
      .prepare(
        `INSERT INTO aigc_worker_task
          (task_id, self_id, user_id, group_id, status, prompt, messages_json, context_summary, result_summary, result_detail, error, tokens, turns, delivery_status, delivery_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, NULL, NULL, NULL, 0, 0, 'pending', NULL, ?, ?)`,
      )
      .run(String(task_id), String(self_id), String(user_id), group_id ? String(group_id) : null, status, String(prompt ?? ""), now, now)
    return this.get(task_id)
  }

  get(taskId) {
    return this._open().prepare("SELECT * FROM aigc_worker_task WHERE task_id = ?").get(String(taskId)) || null
  }

  /** 控制台轮询只读任务概要，执行记录和附件按需查询。 */
  listForConsole() {
    const fields = "task_id, self_id, user_id, group_id, status, substr(prompt, 1, 160) AS prompt, turns, delivery_status, created_at, updated_at"
    const active = sqlList(WORKER_ACTIVE_STATUSES)
    const d = this._open()
    return [...d.prepare(`SELECT ${fields} FROM aigc_worker_task WHERE status IN (${active}) ORDER BY updated_at DESC`).all(), ...d.prepare(`SELECT ${fields} FROM aigc_worker_task WHERE status NOT IN (${active}) ORDER BY updated_at DESC LIMIT 100`).all()]
  }

  update(taskId, fields = {}) {
    const keys = Object.keys(fields).filter(key => WRITABLE.has(key))
    if (!keys.length) return
    const sets = keys.map(key => `${key} = ?`).join(", ")
    this._open()
      .prepare(`UPDATE aigc_worker_task SET ${sets}, updated_at = ? WHERE task_id = ?`)
      .run(...keys.map(key => fields[key]), Date.now(), String(taskId))
  }

  /** 追加一条待执行的 user 指令；轮次递增 */
  appendUserMessage(taskId, content, attachments = []) {
    const row = this.get(taskId)
    if (!row) return null
    const turn = (Number(row.turns) || 0) + 1
    const { messages } = this.loadMessages(row)
    // 排队或首次模型请求时重启，前一条指令可能尚未生成带附件标签的快照。
    const last = messages.at(-1)
    if (last?.role === "user" && last.attachments?.length && !last.content?.includes(last.attachments[0])) {
      last.content = withAttachmentIndex(last.content || "", last.attachments)
    }
    for (const pending of JSON.parse(row.pending_json)) messages.push({ ...pending, [HISTORY_TURN]: turn })
    messages.push({ role: "user", content: String(content || ""), ...(attachments.length ? { attachments } : {}), [HISTORY_TURN]: turn })
    this.update(taskId, { messages_json: packMessages(messages, turn), turns: turn, pending_json: "[]" })
    return this.get(taskId)
  }

  loadMessages(row) {
    if (!row) return { messages: [], summary: "" }
    return { messages: unpackMessages(row.messages_json), summary: row.context_summary || "" }
  }

  /** 保存模型上下文；messages 是历史 + 本轮待发送版本，summary 是压缩摘要 */
  saveState(taskId, { messages, summary, tokens, turns, progress } = {}) {
    const row = this.get(taskId)
    if (!row) return
    const fields = {}
    if (messages !== undefined) {
      const turn = Math.max(Number(turns) || Number(row.turns) || 1, 1)
      fields.messages_json = packMessages(messages, turn)
      fields.turns = turn
    } else if (turns !== undefined) {
      fields.turns = Math.max(Number(turns) || 1, 1)
    }
    if (progress) fields.progress_json = JSON.stringify(progress)
    if (summary !== undefined) fields.context_summary = String(summary || "")
    if (tokens !== undefined) fields.tokens = Math.max(0, Math.floor(Number(tokens) || 0))
    this.update(taskId, fields)
  }

  /** 压缩期间写回上下文快照；不改变任务状态 */
  saveContext(taskId, messages, summary = "") {
    const row = this.get(taskId)
    if (!row) return false
    this.update(taskId, { messages_json: packMessages(messages, row.turns || 1), context_summary: String(summary || "") })
    return true
  }

  setDelivery(taskId, status, error = null) {
    this.update(taskId, { delivery_status: String(status || "pending"), delivery_error: error ? String(error) : null })
  }

  /** 续聊会递增 turns 且可能再次进入相同终态，迟到的回执只属于原轮次 */
  setDeliveryIfPending({ task_id, turns, status: expectedStatus }, status, error = null) {
    return this._open()
      .prepare("UPDATE aigc_worker_task SET delivery_status = ?, delivery_error = ?, updated_at = ? WHERE task_id = ? AND turns = ? AND status = ? AND delivery_status = 'pending'")
      .run(String(status || "pending"), error ? String(error) : null, Date.now(), task_id, turns, expectedStatus).changes
  }

  /** 当前会话需要展示的任务：运行中、等待输入、中断，以及尚未投递的终态 */
  listForSession({ self_id, user_id, group_id, limit = 5 }) {
    return this._open()
      .prepare(
        `SELECT task_id, status, prompt, result_summary, updated_at, progress_json
         FROM aigc_worker_task
         WHERE self_id = ? AND user_id = ? AND COALESCE(group_id, '') = ?
           AND (status IN (${sqlList(WORKER_ACTIVE_STATUSES)}) OR (status IN (${sqlList(WORKER_FINISHED_STATUSES)}) AND delivery_status != 'delivered'))
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(String(self_id), String(user_id), String(group_id || ""), Math.max(1, Math.min(Number(limit) || 5, 10)))
  }

  listActive() {
    return this._open()
      .prepare(`SELECT task_id, status, delivery_status, result_summary FROM aigc_worker_task WHERE status IN (${sqlList(WORKER_ACTIVE_STATUSES)})`)
      .all()
  }

  listActiveForSession({ self_id, user_id, group_id }) {
    return this._open()
      .prepare(`SELECT task_id, status, delivery_status, result_summary FROM aigc_worker_task WHERE self_id = ? AND user_id = ? AND COALESCE(group_id, '') = ? AND status IN (${sqlList(WORKER_ACTIVE_STATUSES)})`)
      .all(String(self_id), String(user_id), String(group_id || ""))
  }

  countActive({ self_id, user_id, group_id }) {
    return this._open()
      .prepare(`SELECT COUNT(*) AS n FROM aigc_worker_task WHERE self_id = ? AND user_id = ? AND COALESCE(group_id, '') = ? AND status IN (${sqlList(WORKER_RUNNING_STATUSES)})`)
      .get(String(self_id), String(user_id), String(group_id || "")).n
  }

  /** 启动恢复：上次进程遗留的 queued/running 任务标记为中断，保留上下文供 resume */
  recover() {
    const info = this._open()
      .prepare(`UPDATE aigc_worker_task SET status = 'interrupted', error = '进程重启，任务中断', updated_at = ? WHERE status IN (${sqlList(WORKER_RUNNING_STATUSES)})`)
      .run(Date.now())
    return info.changes
  }

  /** 按 rowid 水位分批删除任务，页间让出事件循环 */
  async _deleteChunked({ where = "", params = [], batch = CLEAR_BATCH, attachments = false } = {}) {
    const table = attachments ? "aigc_attachment" : "aigc_worker_task"
    if (attachments) where = (where ? "(" + where + ") AND " : "") + "NOT EXISTS (SELECT 1 FROM aigc_worker_attachment w WHERE w.id=aigc_attachment.id)"
    const dbh = this._open()
    const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
    const filter = where ? ` AND ${where}` : ""
    const pick = dbh.prepare(`SELECT rowid AS rid FROM ${table} WHERE rowid > ?${filter} ORDER BY rowid LIMIT ?`)
    const del = dbh.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
    let lastRowid = 0
    let removed = 0
    for (;;) {
      const rows = pick.all(lastRowid, ...params, size)
      if (!rows.length) break
      removed += dbh.transaction(() => {
        let count = 0
        for (const row of rows) count += del.run(row.rid).changes
        return count
      })()
      lastRowid = rows[rows.length - 1].rid
      await new Promise(resolve => setImmediate(resolve))
    }
    return removed
  }

  /** 仅清除没有任务引用的过期元数据，原文件仍由媒体缓存管理。 */
  async pruneAttachments(days) {
    if (!Number.isFinite(days) || days <= 0) return
    await this._deleteChunked({ attachments: true, where: "updated_at < ?", params: [Date.now() - days * 86400000] })
  }

  /** 清理过期且未在运行的任务；等待输入与中断任务超过保留期后也会删除 */
  async prune(days, { batch = CLEAR_BATCH } = {}) {
    const n = Number(days)
    if (!Number.isFinite(n) || n <= 0) return 0
    const cutoff = Date.now() - n * 86400000
    return await this._deleteChunked({ where: `status NOT IN (${sqlList(WORKER_RUNNING_STATUSES)}) AND updated_at < ?`, params: [cutoff], batch })
  }

  /** 清除某个会话的全部后台任务数据 */
  async deleteForSession({ self_id, user_id, group_id, batch = CLEAR_BATCH } = {}) {
    const filter = { where: "self_id = ? AND user_id = ? AND COALESCE(group_id, '') = ?", params: [String(self_id), String(user_id), String(group_id || "")], batch }
    const removed = await this._deleteChunked(filter)
    await this._deleteChunked({ ...filter, attachments: true })
    return removed
  }

  /** 清除全部后台任务数据 */
  async deleteAll({ batch = CLEAR_BATCH } = {}) {
    const removed = await this._deleteChunked({ batch })
    await this._deleteChunked({ batch, attachments: true })
    return removed
  }
}
