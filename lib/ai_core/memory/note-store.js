import db, { DEFAULT_FILE } from "../../db.js"
import cfg from "../../config/config.js"

const READY = new WeakSet()
const TABLE = "aigc_memory_note"
const USER_LIMIT = 2000
const GROUP_LIMIT = 1500
export const MAX_ACTIVE_NOTES = 80
const DEFAULT_LIST_LIMIT = 80
/** 便签清理每批行数，页间让出事件循环 */
const CLEAR_BATCH = 200

export const NOTE_CATEGORIES = Object.freeze(["preference", "fact", "todo", "other"])
const CATEGORY_LABEL = { preference: "偏好", fact: "事实", todo: "待办", other: "其他" }

/** 常见密钥形态 — 拒绝写入便签 */
const SECRET_RE = /(sk-[A-Za-z0-9]{16,}|as_sk_[A-Za-z0-9]+|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  self_id           TEXT    NOT NULL,
  scope             TEXT    NOT NULL CHECK (scope IN ('user','group')),
  owner_id          TEXT    NOT NULL,
  category          TEXT    NOT NULL DEFAULT 'fact',
  content           TEXT    NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'active',
  source_story_id   INTEGER,
  expires_at        INTEGER,
  last_confirmed_at INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (self_id, scope, owner_id, content)
);
CREATE INDEX IF NOT EXISTS ${TABLE}_owner ON ${TABLE} (self_id, scope, owner_id, status);
CREATE INDEX IF NOT EXISTS ${TABLE}_updated ON ${TABLE} (updated_at);
CREATE INDEX IF NOT EXISTS ${TABLE}_story ON ${TABLE} (source_story_id);
`

export function openDb(database) {
  return database || db.open(cfg.db?.storage || DEFAULT_FILE)
}

export function ensureNoteSchema(database) {
  if (READY.has(database)) return database
  database.exec(SCHEMA)
  const columns = new Set(database.pragma("table_info(aigc_memory_note)").map(row => row.name))
  for (const [name, definition] of Object.entries({ fact_key: "TEXT NOT NULL DEFAULT ''", visibility: "TEXT NOT NULL DEFAULT 'private'", source_type: "TEXT NOT NULL DEFAULT 'legacy'", confidence: "REAL NOT NULL DEFAULT 0.7", revisions: "TEXT NOT NULL DEFAULT '[]'" })) {
    if (!columns.has(name)) database.exec(`ALTER TABLE aigc_memory_note ADD COLUMN ${name} ${definition}`)
  }
  // 过期状态由查询按 expires_at 实时判断，避免启动后首次访问便签时全表更新
  READY.add(database)
  return database
}

export function noteLimit(scope) {
  return scope === "group" ? GROUP_LIMIT : USER_LIMIT
}

export function categoryLabel(category) {
  return CATEGORY_LABEL[category] || CATEGORY_LABEL.other
}

function normalizeCategory(category) {
  const value = String(category || "").trim()
  return NOTE_CATEGORIES.includes(value) ? value : "fact"
}

/** 单行便签：去空白、限长、拒绝标题/注释/密钥 */
export function normalizeNoteContent(content) {
  const line = String(content ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-\s*/, "")
  if (!line) throw new Error("内容不能为空")
  if (line.length > 300) throw new Error("单行不能超过 300 字")
  if (/^#\s/.test(line) || /^<!--/.test(line)) throw new Error("条目不能是标题或注释行")
  if (SECRET_RE.test(line)) throw new Error("疑似密钥内容，拒绝写入记忆")
  return line
}

function assertFuture(ms) {
  if (ms <= Date.now()) throw new Error("expires_at 必须晚于当前时间")
  return ms
}

function parseTime(value) {
  if (value == null || value === "") return null
  if (typeof value === "number") return Number.isFinite(value) ? assertFuture(value) : null
  const text = String(value).trim()
  if (/^\d{13}$/.test(text)) return assertFuture(Number(text))
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(text)
  if (!match) throw new Error("expires_at 格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm")
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4] || 0)
  const minute = Number(match[5] || 0)
  if (hour > 23 || minute > 59) throw new Error("expires_at 不是有效时间")
  const date = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) throw new Error("expires_at 不是有效时间")
  // 只写日期时按当天结束处理
  if (match[4] == null) date.setHours(23, 59, 59, 999)
  return assertFuture(date.getTime())
}

export function normalizeExpiresAt(value) {
  return parseTime(value)
}

function rowOut(row) {
  const expiresAt = Number(row.expires_at) || 0
  const expired = !!expiresAt && expiresAt <= Date.now()
  return {
    id: Number(row.id),
    self_id: row.self_id,
    scope: row.scope,
    owner_id: row.owner_id,
    category: normalizeCategory(row.category),
    content: row.content,
    fact_key: row.fact_key,
    visibility: row.scope === "group" ? "group" : row.visibility === "public" ? "public" : "private",
    source_type: row.source_type,
    confidence: row.confidence,
    revisions: JSON.parse(row.revisions || "[]"),
    status: expired && row.status === "active" ? "expired" : row.status,
    source_story_id: row.source_story_id == null ? null : Number(row.source_story_id),
    expires_at: expiresAt || null,
    last_confirmed_at: Number(row.last_confirmed_at) || 0,
    created_at: Number(row.created_at) || 0,
    updated_at: Number(row.updated_at) || 0,
  }
}

function activeClause() {
  return "status = 'active' AND (expires_at IS NULL OR expires_at > ?)"
}

/** 活跃便签；旁听注入与容量统计都只看未过期条目 */
export function listActiveNotes(database, { selfId, scope, ownerId, limit = DEFAULT_LIST_LIMIT } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh
    .prepare(`SELECT * FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? AND ${activeClause()} ORDER BY id ASC LIMIT ?`)
    .all(selfId, scope, ownerId, Date.now(), Math.max(1, Math.min(200, Number(limit) || DEFAULT_LIST_LIMIT)))
    .map(rowOut)
}

/** 管理页使用的便签，含已完成与已过期；支持分页 */
export function listNotes(database, { selfId, scope, ownerId, limit = 200, offset = 0 } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh
    .prepare(`SELECT * FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? ORDER BY CASE WHEN status = 'active' AND (expires_at IS NULL OR expires_at > ?) THEN 0 WHEN status = 'done' THEN 1 ELSE 2 END, updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(selfId, scope, ownerId, Date.now(), Math.max(1, Math.min(500, Number(limit) || 200)), Math.max(0, Number(offset) || 0))
    .map(rowOut)
}

export function getNote(database, id) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  const row = dbh.prepare(`SELECT * FROM ${TABLE} WHERE id = ?`).get(Number(id))
  return row ? rowOut(row) : null
}

/** 活跃便签占用，字符数包含类别前缀与截止时间的近似开销 */
export function activeChars(database, { selfId, scope, ownerId, excludeId = 0 } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh.prepare(`SELECT COALESCE(SUM(LENGTH(content) + 8 + CASE WHEN expires_at IS NULL THEN 0 ELSE 24 END), 0) AS n FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? AND id != ? AND ${activeClause()}`).get(selfId, scope, ownerId, Number(excludeId) || 0, Date.now())?.n || 0
}

export function activeCount(database, { selfId, scope, ownerId, excludeId = 0 } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? AND id != ? AND ${activeClause()}`).get(selfId, scope, ownerId, Number(excludeId) || 0, Date.now())?.n || 0
}

function assertCapacity(database, { selfId, scope, ownerId, content, excludeId = 0, isNew = false, overhead = 8 }) {
  const limit = noteLimit(scope)
  const used = activeChars(database, { selfId, scope, ownerId, excludeId })
  const count = activeCount(database, { selfId, scope, ownerId, excludeId })
  if (used + content.length + overhead <= limit && count + (isNew ? 1 : 0) <= MAX_ACTIVE_NOTES) return
  const entries = listActiveNotes(database, { selfId, scope, ownerId, limit: MAX_ACTIVE_NOTES }).map(note => note.content)
  throw new Error(`记忆已满（${used}/${limit} 字，${count}/${MAX_ACTIVE_NOTES} 条），新内容会超出上限。当前条目：\n${entries.length ? entries.map(line => `- ${line}`).join("\n") : "（无）"}\n请合并或删除过时条目后重试。`)
}

function isActiveRow(row) {
  return row?.status === "active" && (!row.expires_at || Number(row.expires_at) > Date.now())
}

function normalizeFactKey(factKey) {
  const key = String(factKey || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .slice(0, 48)
  if (key && (SECRET_RE.test(key) || /[<>]/.test(key))) throw new Error("事实键不能包含标签或密钥")
  return key
}

/** 写入便签；相同内容重新确认时保留未提供的截止时间与来源 */
export function addNote(database, { selfId, scope, ownerId, content, category, expiresAt, sourceStoryId, revive = false, source = "explicit", factKey } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  const line = normalizeNoteContent(content)
  const key = normalizeFactKey(factKey)
  if (key) {
    const conflict = dbh.prepare(`SELECT id FROM ${TABLE} WHERE self_id=? AND scope=? AND owner_id=? AND fact_key=? AND content!=? AND ${activeClause()} LIMIT 1`).get(selfId, scope, ownerId, key, line, Date.now())
    if (conflict) throw new Error("同一事实键已存在其他内容，请确认变化后替换原便签")
  }
  const confidence = source === "inferred" ? 0.6 : source === "explicit" ? 1 : 0.85
  const now = Date.now()
  const existing = dbh.prepare(`SELECT * FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? AND content = ?`).get(selfId, scope, ownerId, line)

  if (!existing) {
    const nextExpires = normalizeExpiresAt(expiresAt)
    assertCapacity(dbh, { selfId, scope, ownerId, content: line, isNew: true, overhead: nextExpires ? 32 : 8 })
    dbh
      .prepare(
        `INSERT INTO ${TABLE} (self_id, scope, owner_id, category, content, status, source_story_id, expires_at, last_confirmed_at, created_at, updated_at,source_type,confidence,fact_key)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(selfId, scope, ownerId, normalizeCategory(category), line, sourceStoryId || null, nextExpires, now, now, now, source, confidence, key)
    return getNote(dbh, dbh.prepare(`SELECT id FROM ${TABLE} WHERE self_id = ? AND scope = ? AND owner_id = ? AND content = ?`).get(selfId, scope, ownerId, line).id)
  }

  // 模型重复 add 不是用户确认，不刷新时间、来源或已结束的便签。
  if (source === "inferred" || (existing.status === "done" && !revive)) return rowOut(existing)
  // 重启已过期的事实时，复用更新路径的事实键冲突、容量和版本检查。
  return updateNote(dbh, existing.id, { status: "active", category, expiresAt, sourceStoryId, source, factKey: factKey === undefined ? undefined : key })
}

/** 更新便签；从非活跃变为活跃或内容变化时重新检查容量；传入 guard 时校验归属 */
export function updateNote(database, id, { content, category, status, expiresAt, sourceStoryId, visibility, source, factKey } = {}, guard = null) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  const existing = getNote(dbh, id)
  if (!existing) return null
  if (guard && (existing.self_id !== guard.selfId || existing.scope !== guard.scope || existing.owner_id !== guard.ownerId)) return null

  if (source === "inferred" && (existing.source_type !== "inferred" || guard?.version !== existing.updated_at)) return null
  if (visibility !== undefined && (!["private", "public"].includes(visibility) || existing.scope !== "user")) throw new Error("仅用户画像可修改可见范围")
  const nextContent = content == null ? existing.content : normalizeNoteContent(content)
  const nextStatus = status == null ? existing.status : ["active", "done", "expired"].includes(String(status)) ? String(status) : "active"
  let nextExpires = expiresAt === undefined ? existing.expires_at : normalizeExpiresAt(expiresAt)
  // 明确把状态改回有效时，旧的已过期时间自动清空，避免刚激活又立即失效
  if (nextStatus === "active" && expiresAt === undefined && nextExpires && nextExpires <= Date.now()) nextExpires = null
  const willActive = nextStatus === "active" && (!nextExpires || nextExpires > Date.now())
  const wasActive = isActiveRow(existing)
  const currentFactKey = String(existing.fact_key || "")
  const nextFactKey = factKey === undefined ? currentFactKey : normalizeFactKey(factKey)
  if (willActive && nextFactKey) {
    const conflict = dbh.prepare(`SELECT id FROM ${TABLE} WHERE self_id=? AND scope=? AND owner_id=? AND fact_key=? AND id!=? AND ${activeClause()} LIMIT 1`).get(existing.self_id, existing.scope, existing.owner_id, nextFactKey, existing.id, Date.now())
    if (conflict) throw new Error(nextFactKey === currentFactKey ? "该事实已有新版本，不能同时激活" : "同一事实键已存在其他内容，请确认变化后替换原便签")
  }
  if (willActive) assertCapacity(dbh, { selfId: existing.self_id, scope: existing.scope, ownerId: existing.owner_id, content: nextContent, excludeId: existing.id, isNew: !wasActive, overhead: nextExpires ? 32 : 8 })

  const fields = ["content = ?", "category = ?", "status = ?", "expires_at = ?"]
  const params = [nextContent, category == null ? normalizeCategory(existing.category) : normalizeCategory(category), nextStatus, nextExpires]
  if (visibility !== undefined) {
    fields.push("visibility = ?")
    params.push(visibility)
  }
  if (factKey !== undefined && nextFactKey !== currentFactKey) {
    fields.push("fact_key = ?")
    params.push(nextFactKey)
  }
  if (source) {
    fields.push("source_type = ?", "confidence = ?")
    params.push(source, source === "inferred" ? 0.6 : source === "tool" ? 0.85 : 1)
  }
  if (nextContent !== existing.content || nextStatus !== existing.status) {
    const versions = existing.revisions
    versions.push({ content: existing.content, status: existing.status, source_type: existing.source_type, updated_at: existing.updated_at, source_story_id: existing.source_story_id })
    fields.push("revisions = ?")
    params.push(JSON.stringify(versions.slice(-10)))
    // 修改已公开的正文时重新收回，避免新的私密事实沿用旧可见性。
    if (nextContent !== existing.content && visibility === undefined) fields.push("visibility = 'private'")
  }
  if (sourceStoryId !== undefined) {
    fields.push("source_story_id = ?")
    params.push(sourceStoryId || null)
  }
  fields.push("last_confirmed_at = ?", "updated_at = ?")
  params.push(Date.now(), Math.max(Date.now(), existing.updated_at + 1), existing.id)
  try {
    dbh.prepare(`UPDATE ${TABLE} SET ${fields.join(", ")} WHERE id = ?`).run(...params)
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new Error("该内容已存在，无需替换")
    throw err
  }
  return getNote(dbh, existing.id)
}

/** 故事被删除时，相关便签标记过期，避免继续注入悬空来源 */
export function expireNotesByStory(database, storyId) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh.prepare(`UPDATE ${TABLE} SET status = CASE WHEN status = 'active' THEN 'expired' ELSE status END, source_story_id = NULL, updated_at = ? WHERE source_story_id = ?`).run(Date.now(), Number(storyId)).changes
}

export function deleteNote(database, id) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return dbh.prepare(`DELETE FROM ${TABLE} WHERE id = ?`).run(Number(id)).changes
}

/** 按 id 水位分批删除便签，页间让出事件循环 */
async function deleteNotesChunked(database, { where = "", params = [], batch = CLEAR_BATCH } = {}) {
  const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
  const filter = where ? ` AND ${where}` : ""
  const pick = database.prepare(`SELECT id FROM ${TABLE} WHERE id > ?${filter} ORDER BY id LIMIT ?`)
  const del = database.prepare(`DELETE FROM ${TABLE} WHERE id = ?`)
  let lastId = 0
  let removed = 0
  for (;;) {
    const rows = pick.all(lastId, ...params, size)
    if (!rows.length) break
    removed += database.transaction(() => {
      let count = 0
      for (const row of rows) count += del.run(row.id).changes
      return count
    })()
    lastId = rows[rows.length - 1].id
    await new Promise(resolve => setImmediate(resolve))
  }
  return removed
}

export async function clearOwnerNotes(database, { selfId, scope, ownerId, batch = CLEAR_BATCH } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return await deleteNotesChunked(dbh, { where: "self_id = ? AND scope = ? AND owner_id = ?", params: [selfId, scope, ownerId], batch })
}

/** 清除所有用户便签；群便签不属于个人记忆，保持不变 */
export async function clearAllUserNotes(database, { batch = CLEAR_BATCH } = {}) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  return await deleteNotesChunked(dbh, { where: "scope = 'user'", batch })
}

/** 只统计管理页当前展示的归属。 */
export function listNoteOwners(database, owners, now = Date.now()) {
  const dbh = openDb(database)
  ensureNoteSchema(dbh)
  const stats = dbh.prepare(`SELECT COUNT(*) AS notes, COUNT(*) FILTER (WHERE ${activeClause()}) AS active_notes FROM ${TABLE} WHERE self_id=? AND scope=? AND owner_id=?`)
  return owners.map(owner => ({ ...owner, ...stats.get(now, owner.self_id, owner.scope, owner.owner_id) })).filter(row => row.notes)
}
