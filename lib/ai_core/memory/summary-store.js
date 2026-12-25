import { clearBatches, ensureEvents, indexEvent, eventDetail, eventLinks } from "./events.js"
import { clearRecent, removeRecentSources } from "./recent.js"
import db, { DEFAULT_FILE } from "../../db.js"
import cfg from "../../config/config.js"
import { embedTexts, resolveEmbeddingConfig, validateVector } from "../embeddings/index.js"
import { rerankDocuments } from "../knowledge/rerank.js"
import { expireNotesByStory } from "./note-store.js"

const READY = new WeakSet()
const FTS_READY = new WeakMap()
const SCHEMA_READY = new WeakMap()
const VEC_LOADED = new WeakSet()
const RRF_K = 60
const MAX_RESULTS = 5
const CANDIDATE_FACTOR = 4
const RERANK_TOP_N = 10
const DAY_MS = 86400000
/** 记忆清理每批行数，页间让出事件循环 */
const CLEAR_BATCH = 200

const TABLE = "aigc_memory_story"
const FTS_TABLE = "aigc_memory_story_fts"
const VEC_TABLE = "aigc_memory_story_vec"
const STORY_COLS = ["id", "self_id", "user_id", "day", "story_index", "start_at", "end_at", "summary", "importance", "chats", "is_empty", "notes_done", "notes_attempts", "vector_status", "created_at", "updated_at"]
const cols = prefix => STORY_COLS.map(name => `${prefix}.${name}`).join(", ")

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  self_id       TEXT    NOT NULL,
  user_id       TEXT    NOT NULL,
  day           TEXT    NOT NULL,
  story_index   INTEGER NOT NULL DEFAULT 0,
  start_at      INTEGER NOT NULL,
  end_at        INTEGER NOT NULL,
  summary       TEXT    NOT NULL,
  importance    INTEGER NOT NULL DEFAULT 3,
  raw           TEXT,
  chats         TEXT    NOT NULL DEFAULT '[]',
  is_empty      INTEGER NOT NULL DEFAULT 0,
  notes_done    INTEGER NOT NULL DEFAULT 0,
  notes_attempts INTEGER NOT NULL DEFAULT 0,
  vector_status INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (self_id, user_id, day, story_index)
);
CREATE INDEX IF NOT EXISTS ${TABLE}_user ON ${TABLE} (self_id, user_id, day);
CREATE TABLE IF NOT EXISTS aigc_memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(
  summary,
  content='${TABLE}',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS ${FTS_TABLE}_ai AFTER INSERT ON ${TABLE} BEGIN
  INSERT INTO ${FTS_TABLE}(rowid, summary) VALUES (new.id, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS ${FTS_TABLE}_ad AFTER DELETE ON ${TABLE} BEGIN
  INSERT INTO ${FTS_TABLE}(${FTS_TABLE}, rowid, summary) VALUES ('delete', old.id, old.summary);
END;
CREATE TRIGGER IF NOT EXISTS ${FTS_TABLE}_au AFTER UPDATE ON ${TABLE} BEGIN
  INSERT INTO ${FTS_TABLE}(${FTS_TABLE}, rowid, summary) VALUES ('delete', old.id, old.summary);
  INSERT INTO ${FTS_TABLE}(rowid, summary) VALUES (new.id, new.summary);
END;
`

function tableExists(database, name) {
  return !!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, char => `\\${char}`)
}

/** 本地日期 → YYYY-MM-DD */
export function dayKey(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

/** YYYY-MM-DD → 当天 0 点时间戳 */
export function dayStart(day) {
  const [year, month, date] = String(day || "")
    .split("-")
    .map(Number)
  if (!year || !month || !date) return 0
  return new Date(year, month - 1, date).getTime()
}

export function openDb(database) {
  return database || db.open(cfg.db?.storage || DEFAULT_FILE)
}

/** 旧表结构不兼容时清空 FTS 与故事表，按空记忆重建 */
function recreateStoryTable(database) {
  database.exec(`
    DROP TRIGGER IF EXISTS ${FTS_TABLE}_ai;
    DROP TRIGGER IF EXISTS ${FTS_TABLE}_ad;
    DROP TRIGGER IF EXISTS ${FTS_TABLE}_au;
    DROP TABLE IF EXISTS ${FTS_TABLE};
    DROP TABLE IF EXISTS ${TABLE};
  `)
  database.exec(SCHEMA)
}

export function ensureSchema(database) {
  if (READY.has(database)) return database
  database.exec(SCHEMA)

  const existing = new Set(
    database
      .prepare(`PRAGMA table_info(${TABLE})`)
      .all()
      .map(row => row.name),
  )
  const missing = STORY_COLS.filter(name => !existing.has(name))
  if (missing.length) {
    // 旧表结构不兼容：空表直接按当前结构重建，有数据时按空记忆处理，不做迁移
    const count = database.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get().n
    if (count === 0) {
      recreateStoryTable(database)
    } else {
      SCHEMA_READY.set(database, false)
      READY.add(database)
      logger.debug(`记忆故事表结构过旧，按空记忆处理: 缺少 ${missing.join(", ")}`)
      return database
    }
  }
  database.exec(`CREATE INDEX IF NOT EXISTS ${TABLE}_updated ON ${TABLE} (updated_at) WHERE is_empty=0`)
  ensureEvents(database)
  SCHEMA_READY.set(database, true)

  try {
    const existed = tableExists(database, FTS_TABLE)
    database.exec(FTS_SCHEMA)
    if (!existed) database.exec(`INSERT INTO ${FTS_TABLE}(${FTS_TABLE}) VALUES('rebuild')`)
    FTS_READY.set(database, true)
  } catch (err) {
    FTS_READY.set(database, false)
    logger.debug(`记忆故事 FTS5 不可用，关键词检索回退 LIKE: ${err.message}`)
  }
  READY.add(database)
  return database
}

/** 记忆故事表是否可用；结构过旧且有数据时按空记忆处理 */
export function isSchemaReady(database) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  return SCHEMA_READY.get(dbh) !== false
}

function hasFts(database) {
  ensureSchema(database)
  return FTS_READY.get(database) === true
}

async function loadVecExtension(database) {
  if (VEC_LOADED.has(database)) return true
  try {
    const sqliteVec = await import("sqlite-vec")
    sqliteVec.load(database)
    VEC_LOADED.add(database)
    return true
  } catch (err) {
    logger.warn(`sqlite-vec 加载失败，记忆故事向量检索不可用: ${err.message}`)
    return false
  }
}

function getMeta(database, key) {
  return database.prepare("SELECT value FROM aigc_memory_meta WHERE key = ?").get(key)?.value ?? null
}

function setMeta(database, key, value) {
  database.prepare("INSERT INTO aigc_memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value))
}

/** 按当前向量模型签名准备 vec 表；模型或维度变化时清空旧向量，故事本身保留 */
export async function ensureVectorTable(database, ec) {
  if (!ec) return false
  if (!(await loadVecExtension(database))) return false
  ensureSchema(database)

  const signature = `${ec.adapterName}:${ec.embeddingModel}:${ec.dimensions}:cosine:story`
  const saved = getMeta(database, "vector_signature")
  if (saved !== signature) {
    if (tableExists(database, VEC_TABLE)) {
      database.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`)
      database.prepare(`UPDATE ${TABLE} SET vector_status = 0`).run()
      logger.info(`记忆故事向量模型或维度变更，已清空旧向量: ${signature}`)
    }
    setMeta(database, "vector_signature", signature)
  }

  database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${VEC_TABLE} USING vec0(
    memory_id INTEGER PRIMARY KEY,
    scope TEXT PARTITION KEY,
    day TEXT,
    embedding FLOAT[${ec.dimensions}] distance_metric=cosine
  )`)
  return true
}

function scopeOf(sid) {
  return `${sid.self_id}:${sid.user_id}`
}

const deletedDayKey = (sid, day) => `memory_deleted_day:${scopeOf(sid)}:${day}`

/** 某天是否被管理员整日删除；删除后的日子不再由夜间任务重建 */
export function isDayDeleted(database, sid, day) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  return !!getMeta(dbh, deletedDayKey(sid, day))
}

/** 分批删除按天墓碑，页间让出事件循环 */
async function clearDeletedDays(database, sid = null) {
  const pattern = sid ? escapeLike(`memory_deleted_day:${scopeOf(sid)}:`) + "%" : "memory_deleted_day:%"
  const pick = database.prepare("SELECT key FROM aigc_memory_meta WHERE key LIKE ? ESCAPE '\\' AND key > ? ORDER BY key LIMIT ?")
  const del = database.prepare("DELETE FROM aigc_memory_meta WHERE key = ?")
  let lastKey = ""
  for (;;) {
    const rows = pick.all(pattern, lastKey, CLEAR_BATCH)
    if (!rows.length) break
    database.transaction(() => {
      for (const row of rows) del.run(row.key)
    })()
    lastKey = rows[rows.length - 1].key
    await new Promise(resolve => setImmediate(resolve))
  }
}

/** 某天的全部故事，按生成顺序 */
export function getStories(database, sid, day) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return []
  return database.prepare(`SELECT * FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND day = ? ORDER BY story_index`).all(sid.self_id, sid.user_id, day)
}

/** 写入某天的故事；story_index 由数组顺序决定，重复写入保持幂等 */
export function insertStories(database, { sid, day, stories }) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return []
  const now = Date.now()
  const stmt = database.prepare(
    `INSERT INTO ${TABLE} (self_id, user_id, day, story_index, start_at, end_at, summary, importance, raw, chats, is_empty, vector_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
     ON CONFLICT(self_id, user_id, day, story_index) DO NOTHING`,
  )
  database.transaction(() => {
    ;(stories || []).forEach((story, index) => {
      const importance = Math.max(1, Math.min(5, Math.round(Number(story.importance) || 3)))
      const inserted = stmt.run(sid.self_id, sid.user_id, day, index, Number(story.start_at) || dayStart(day), Number(story.end_at) || dayStart(day) + DAY_MS, String(story.summary || ""), importance, story.raw || null, JSON.stringify(story.chats || []), story.isEmpty ? 1 : 0, now, now)
      if (inserted.changes) indexEvent(database, sid, Number(inserted.lastInsertRowid), story)
    })
  })()
  return getStories(database, sid, day)
}

export function listMissingVectors(database, sid, limit = 20) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return []
  return database.prepare(`SELECT * FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND is_empty = 0 AND vector_status = 0 ORDER BY day DESC LIMIT ?`).all(sid.self_id, sid.user_id, Math.max(1, Math.min(100, Number(limit) || 20)))
}

/** 写入单条故事的向量；向量表必须已准备 */
export function storeVector(database, row, vector) {
  const exists = database.prepare(`SELECT 1 FROM ${TABLE} WHERE id = ?`)
  const del = database.prepare(`DELETE FROM ${VEC_TABLE} WHERE memory_id = ?`)
  const ins = database.prepare(`INSERT INTO ${VEC_TABLE} (memory_id, scope, day, embedding) VALUES (?, ?, ?, ?)`)
  const upd = database.prepare(`UPDATE ${TABLE} SET vector_status = 1 WHERE id = ?`)
  database.transaction(() => {
    // 故事可能在向量生成期间被删除，避免写回孤儿向量
    if (!exists.get(row.id)) return
    del.run(BigInt(row.id))
    ins.run(BigInt(row.id), scopeOf(row), row.day, JSON.stringify(vector))
    upd.run(row.id)
  })()
}

/** 为一条故事生成并写入向量；失败只记日志，故事仍可关键词检索 */
export async function embedStory(database, row, { config = cfg, signal, embed } = {}) {
  if (!row || row.is_empty) return false
  let ec
  try {
    ec = resolveEmbeddingConfig(config)
  } catch (err) {
    logger.warn(`记忆故事向量配置不可用: ${err.message}`)
    return false
  }
  if (!ec) return false
  if (!(await ensureVectorTable(database, ec))) return false
  try {
    const [vector] = await embedTexts([row.summary], { config, signal, taskType: "document", embedOverride: embed })
    validateVector(vector, ec)
    storeVector(database, row, vector)
    return true
  } catch (err) {
    if (!signal?.aborted) logger.warn(`记忆故事向量化失败 (${row.self_id}:${row.user_id} ${row.day}): ${err.message}`)
    return false
  }
}

/** 补齐某个用户缺失的故事向量 */
export async function backfillStoryVectors(sid, { database, config = cfg, signal, embed, limit = 20 } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return 0
  let ec
  try {
    ec = resolveEmbeddingConfig(config)
  } catch {
    return 0
  }
  if (!ec) return 0
  const rows = listMissingVectors(dbh, sid, limit)
  let done = 0
  for (const row of rows) {
    if (signal?.aborted) break
    if (await embedStory(dbh, row, { config, signal, embed })) done++
  }
  return done
}

/** 按 id 水位分批删除故事行，页间让出事件循环；FTS 由触发器同步 */
async function deleteStoryRowsChunked(database, { where = "", params = [], batch = CLEAR_BATCH, collectIds = false } = {}) {
  const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
  const filter = where ? ` AND ${where}` : ""
  const pick = database.prepare(`SELECT id FROM ${TABLE} WHERE id > ?${filter} ORDER BY id LIMIT ?`)
  const del = database.prepare(`DELETE FROM ${TABLE} WHERE id = ?`)
  const ids = []
  let lastId = 0
  let removed = 0
  for (;;) {
    const rows = pick.all(lastId, ...params, size)
    if (!rows.length) break
    removed += database.transaction(() => {
      let count = 0
      for (const row of rows) {
        count += del.run(row.id).changes
        if (collectIds) ids.push(row.id)
      }
      return count
    })()
    lastId = rows[rows.length - 1].id
    await new Promise(resolve => setImmediate(resolve))
  }
  return { removed, ids }
}

/** 删除向量行；vec0 是虚拟表，必须先加载扩展 */
async function deleteStoryVectors(database, ids, batch = CLEAR_BATCH) {
  if (!ids.length || !tableExists(database, VEC_TABLE)) return
  if (!(await loadVecExtension(database))) return
  const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
  const del = database.prepare(`DELETE FROM ${VEC_TABLE} WHERE memory_id = ?`)
  for (let index = 0; index < ids.length; index += size) {
    const slice = ids.slice(index, index + size)
    database.transaction(() => {
      for (const id of slice) del.run(BigInt(id))
    })()
    await new Promise(resolve => setImmediate(resolve))
  }
}

/** 删除用户的故事；FTS 由触发器同步，向量尽力删除 */
export async function clearUserStories(sid, { database, batch = CLEAR_BATCH } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  const { removed, ids } = await deleteStoryRowsChunked(dbh, { where: "self_id = ? AND user_id = ?", params: [sid.self_id, sid.user_id], batch, collectIds: true })
  try {
    await deleteStoryVectors(dbh, ids, batch)
  } catch (err) {
    logger.warn(`记忆故事向量清理失败，保留孤儿向量: ${err.message}`)
  }
  return removed
}

/** 记忆清除时间点的 meta 键；总结任务只处理该时间点之后的消息 */
const CLEAR_ALL_KEY = "memory_clear_all"
const clearMarkKey = sid => `memory_clear:${scopeOf(sid)}`

/** 用户的有效记忆清除时间点 */
export function getClearMark(database, sid) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  const all = Number(getMeta(dbh, CLEAR_ALL_KEY)) || 0
  const own = Number(getMeta(dbh, clearMarkKey(sid))) || 0
  return Math.max(all, own)
}

/** 清除用户的长期记忆，并记录清除时间点 */
export async function clearUserMemory(sid, { database, now = Date.now() } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  // 清除标记必须先于任何 await 落库，向量清理失败不影响“旧消息不再总结”
  setMeta(dbh, clearMarkKey(sid), now)
  await Promise.all([clearRecent(dbh, sid), clearBatches(dbh, sid)])
  await clearDeletedDays(dbh, sid)
  return await clearUserStories(sid, { database: dbh })
}

/** 清除全部用户的长期记忆，并记录全局清除时间点 */
export async function clearAllUserMemory({ database, now = Date.now() } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  setMeta(dbh, CLEAR_ALL_KEY, now)
  await Promise.all([clearRecent(dbh), clearBatches(dbh)])
  await clearDeletedDays(dbh)
  return await clearAllStories({ database: dbh })
}

/** 删除全部故事 */
export async function clearAllStories({ database, batch = CLEAR_BATCH } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)

  let seq = 0
  try {
    seq = dbh.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(TABLE)?.seq ?? 0
  } catch {}

  const hasVec = tableExists(dbh, VEC_TABLE)
  if (hasVec) await loadVecExtension(dbh)

  let removed = 0
  try {
    // 先摘掉 FTS 触发器与索引再分批删除，避免逐行维护索引；清理期间检索回退 LIKE
    FTS_READY.set(dbh, false)
    dbh.exec(`
      DROP TRIGGER IF EXISTS ${FTS_TABLE}_ai;
      DROP TRIGGER IF EXISTS ${FTS_TABLE}_ad;
      DROP TRIGGER IF EXISTS ${FTS_TABLE}_au;
      DROP TABLE IF EXISTS ${FTS_TABLE};
    `)
    removed = (await deleteStoryRowsChunked(dbh, { batch })).removed
    dbh.exec(`DROP TABLE IF EXISTS ${TABLE}`)
    if (hasVec) {
      try {
        dbh.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`)
      } catch (err) {
        logger.warn(`记忆故事向量表清理失败: ${err.message}`)
      }
    }
    dbh.exec(SCHEMA)
    ensureEvents(dbh)
    SCHEMA_READY.set(dbh, true)
    if (seq) {
      dbh.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(TABLE)
      dbh.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(TABLE, seq)
    }
  } catch (err) {
    READY.delete(dbh)
    FTS_READY.delete(dbh)
    SCHEMA_READY.delete(dbh)
    throw err
  }

  try {
    dbh.exec(FTS_SCHEMA)
    FTS_READY.set(dbh, true)
  } catch (err) {
    FTS_READY.set(dbh, false)
    logger.debug(`记忆故事 FTS5 不可用，关键词检索回退 LIKE: ${err.message}`)
  }
  READY.add(dbh)
  return removed
}

function queryTerms(query) {
  const segments = String(query || "")
    .split(/[\s，。！？；：、,.!?;:()[\]{}"'“”‘’<>《》【】/\\|]+/)
    .map(term => term.trim())
    .filter(Boolean)
  const terms = new Set()
  for (const segment of segments) {
    const ascii = /^[\x00-\x7F]+$/.test(segment)
    if (ascii || segment.length <= 4) {
      terms.add(segment)
      continue
    }
    // 长中文句子拆 trigram，避免整句作为短语只能精确命中原句
    const step = Math.max(1, Math.floor((segment.length - 2) / 8))
    for (let i = 0; i + 2 < segment.length && terms.size < 8; i += step) terms.add(segment.slice(i, i + 3))
  }
  return [...terms].slice(0, 8)
}

function ftsQuery(terms) {
  return terms.map(term => `"${term.replace(/"/g, '""')}"`).join(" OR ")
}

function parseChats(value) {
  try {
    const list = JSON.parse(value || "[]")
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function rowOut(row) {
  return {
    id: Number(row.id),
    day: row.day,
    story_index: Number(row.story_index) || 0,
    start_at: Number(row.start_at) || 0,
    end_at: Number(row.end_at) || 0,
    summary: row.summary,
    importance: Math.max(1, Math.min(5, Number(row.importance) || 3)),
    chats: parseChats(row.chats),
    is_empty: row.is_empty ? 1 : 0,
    notes_done: row.notes_done ? 1 : 0,
    notes_attempts: Number(row.notes_attempts) || 0,
    created_at: Number(row.created_at) || 0,
  }
}

/** 关键词检索；query 为空时按日期倒序取当天范围内的故事 */
function keywordSearch(database, sid, query, { startDay, endDay, limit }) {
  const filters = ["d.self_id = ?", "d.user_id = ?", "d.is_empty = 0"]
  const params = [sid.self_id, sid.user_id]
  if (startDay) {
    filters.push("d.day >= ?")
    params.push(startDay)
  }
  if (endDay) {
    filters.push("d.day <= ?")
    params.push(endDay)
  }

  const q = String(query || "").trim()
  if (!q) {
    return database
      .prepare(`SELECT ${cols("d")} FROM ${TABLE} d WHERE ${filters.join(" AND ")} ORDER BY d.day DESC, d.story_index ASC LIMIT ?`)
      .all(...params, limit)
      .map(row => ({ row, rank: 0 }))
  }

  const terms = queryTerms(q)
  if (!terms.length) return []

  if (hasFts(database) && terms.every(term => term.length >= 3)) {
    try {
      const rows = database
        .prepare(
          `SELECT ${cols("d")}, bm25(${FTS_TABLE}) AS rank
             FROM ${FTS_TABLE}
             JOIN ${TABLE} d ON d.id = ${FTS_TABLE}.rowid
            WHERE ${FTS_TABLE} MATCH ? AND ${filters.join(" AND ")}
            ORDER BY rank
            LIMIT ?`,
        )
        .all(ftsQuery(terms), ...params, limit)
      // FTS 短语没命中时继续走 LIKE，覆盖“整句查询、故事里只有片段”的情况
      if (rows.length) return rows.map(row => ({ row, rank: -Number(row.rank) || 0 }))
    } catch (err) {
      logger.debug(`记忆故事 FTS 查询失败，回退 LIKE: ${err.message}`)
    }
  }

  const likes = terms.map(() => "d.summary LIKE ? ESCAPE '\\'")
  return database
    .prepare(`SELECT ${cols("d")} FROM ${TABLE} d WHERE ${filters.join(" AND ")} AND (${likes.join(" AND ")}) ORDER BY d.day DESC, d.story_index ASC LIMIT ?`)
    .all(...params, ...terms.map(term => `%${escapeLike(term)}%`), limit)
    .map(row => {
      const summary = String(row.summary || "")
      const score = terms.reduce((sum, term) => sum + (summary.includes(term) ? 1 : 0), 0)
      return { row, rank: score }
    })
}

/** 向量检索；失败时返回空数组，由调用方回退关键词 */
async function vectorSearch(database, sid, query, { config, signal, startDay, endDay, limit, embed, minSimilarity = 0 }) {
  let ec
  try {
    ec = resolveEmbeddingConfig(config)
  } catch (err) {
    logger.debug(`记忆故事向量配置不可用，仅关键词检索: ${err.message}`)
    return []
  }
  if (!ec) return []
  if (!(await ensureVectorTable(database, ec))) return []
  // 没有可用向量时不必花一次 query embedding
  if (!database.prepare(`SELECT 1 FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND is_empty = 0 AND vector_status = 1 LIMIT 1`).get(sid.self_id, sid.user_id)) return []

  try {
    const [vector] = await embedTexts([query], { config, signal, taskType: "query", embedOverride: embed })
    validateVector(vector, ec)
    const k = Math.max(limit * 5, 20)
    const dayClauses = []
    const params = [JSON.stringify(vector), scopeOf(sid)]
    if (startDay) {
      dayClauses.push("AND day >= ?")
      params.push(startDay)
    }
    if (endDay) {
      dayClauses.push("AND day <= ?")
      params.push(endDay)
    }
    const hits = database.prepare(`SELECT memory_id, distance FROM ${VEC_TABLE} WHERE embedding MATCH ? AND k = ${k} AND scope = ? ${dayClauses.join(" ")} ORDER BY distance`).all(...params)
    if (!hits.length) return []

    const ids = hits.map(hit => Number(hit.memory_id))
    const marks = ids.map(() => "?").join(",")
    const rows = database.prepare(`SELECT ${cols("d")} FROM ${TABLE} d WHERE d.id IN (${marks}) AND d.self_id = ? AND d.user_id = ? AND d.is_empty = 0`).all(...ids, sid.self_id, sid.user_id)
    const byId = new Map(rows.map(row => [Number(row.id), row]))
    const out = []
    for (const hit of hits) {
      const row = byId.get(Number(hit.memory_id))
      if (!row) continue
      if (startDay && row.day < startDay) continue
      if (endDay && row.day > endDay) continue
      const score = Math.max(-1, Math.min(1, 1 - Number(hit.distance)))
      const floor = Math.max(Number(ec.retrieval.minSimilarity) || 0, Number(minSimilarity) || 0)
      if (floor > 0 && score < floor) continue
      out.push({ row, rank: score })
      if (out.length >= limit) break
    }
    return out
  } catch (err) {
    if (signal?.aborted) throw err
    logger.debug(`记忆故事向量检索失败，回退关键词: ${err.message}`)
    return []
  }
}

function recencyFactor(day) {
  const days = Math.max(0, (Date.now() - dayStart(day)) / DAY_MS)
  return 0.7 + 0.3 * Math.exp(-days / 180)
}

/** 重要性只做弱信号，避免小模型打分波动主导排序 */
function importanceFactor(value) {
  const n = Math.max(1, Math.min(5, Number(value) || 3))
  return 0.8 + 0.2 * ((n - 1) / 4)
}

function fuse(keywordRows, vectorRows, { limit, hasQuery }) {
  const merged = new Map()
  const ensure = row => {
    let item = merged.get(row.id)
    if (!item) {
      item = { row, kwRank: null, vecRank: null }
      merged.set(row.id, item)
    }
    return item
  }

  keywordRows.forEach(({ row }, index) => {
    ensure(row).kwRank = index
  })
  vectorRows.forEach(({ row }, index) => {
    ensure(row).vecRank = index
  })

  const list = [...merged.values()].map(item => {
    const rrf = (item.kwRank == null ? 0 : 1 / (RRF_K + item.kwRank + 1)) + (item.vecRank == null ? 0 : 1 / (RRF_K + item.vecRank + 1))
    const score = (hasQuery ? rrf : 0) * recencyFactor(item.row.day) * importanceFactor(item.row.importance)
    return { ...rowOut(item.row), score }
  })

  return list.sort((a, b) => b.score - a.score || b.day.localeCompare(a.day) || a.story_index - b.story_index).slice(0, limit)
}

/** 记忆故事语义检索的重排模型（aigc.memory.rerank_model）；未选择模型时跳过 */
function resolveMemoryRerank(config) {
  const modelConfig = String(config?.aigc?.memory?.rerank_model || "").trim()
  if (!modelConfig) return null
  return { enable: true, modelConfig, topN: RERANK_TOP_N }
}

/** 对融合候选重排；未配置、返回空或失败时回退融合顺序 */
async function rerankStories(query, rows, { config, signal }) {
  const rerank = resolveMemoryRerank(config)
  if (!rerank || !rows.length) return null
  try {
    const ranked = await rerankDocuments(
      query,
      rows.map(row => row.summary),
      { config, rerank, signal },
    )
    if (!ranked?.length) return null
    const out = []
    const used = new Set()
    for (const item of ranked) {
      if (!Number.isInteger(item.index) || item.index < 0 || item.index >= rows.length || used.has(item.index)) continue
      used.add(item.index)
      out.push({ ...rows[item.index], score: item.score })
    }
    for (let index = 0; index < rows.length; index++) if (!used.has(index)) out.push(rows[index])
    return out
  } catch (err) {
    if (signal?.aborted) throw err
    logger.warn(`记忆故事重排失败，回退融合结果: ${err.message}`)
    return null
  }
}

/**
 * 检索记忆故事；scope 始终限定当前用户。
 * query 为空按时间倒序；有 query 走向量 + 关键词融合，配置重排模型时再重排。
 */
export async function searchStories(sid, query, { database, config = cfg, signal, startMs, endMs, embed, limit = MAX_RESULTS, minSimilarity = 0, expand = false } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return []
  const take = Math.max(1, Math.min(20, Number(limit) || MAX_RESULTS))
  const q = String(query || "").trim()
  const startDay = startMs != null ? dayKey(startMs) : null
  const endDay = endMs != null ? dayKey(endMs) : null
  const candidateLimit = take * CANDIDATE_FACTOR

  const keywordRows = keywordSearch(dbh, sid, q, { startDay, endDay, limit: candidateLimit })
  const vectorRows = q ? await vectorSearch(dbh, sid, q, { config, signal, startDay, endDay, limit: candidateLimit, embed, minSimilarity }) : []
  const fused = fuse(keywordRows, vectorRows, { limit: candidateLimit, hasQuery: !!q })
  if (!q) return fused.slice(0, take)

  const reranked = await rerankStories(q, fused, { config, signal })
  const results = reranked || fused
  if (!expand || !results.length || startDay || endDay) return results.slice(0, take)
  const linked = eventLinks(dbh, sid, results[0].id)
    .slice(0, 2)
    .map(row => ({ ...rowOut(row), relation: row.relation, subsequent: row.subsequent }))
  const ids = new Set()
  const summaries = new Set()
  return [results[0], ...linked, ...results.slice(1)]
    .filter(row => {
      if (ids.has(row.id) || summaries.has(row.summary)) return false
      ids.add(row.id)
      summaries.add(row.summary)
      return true
    })
    .slice(0, take)
}

/** 某天是否还有未沉淀到便签的故事；最多重试 3 次，避免永久失败每天烧模型 */
export function needsNotesConsolidation(database, sid, day) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return false
  return !!database.prepare(`SELECT 1 FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND day = ? AND is_empty = 0 AND notes_done = 0 AND notes_attempts < 3 LIMIT 1`).get(sid.self_id, sid.user_id, day)
}

/** 记录一次便签沉淀尝试 */
export function bumpNotesAttempts(database, sid, day) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return
  database.prepare(`UPDATE ${TABLE} SET notes_attempts = notes_attempts + 1, updated_at = ? WHERE self_id = ? AND user_id = ? AND day = ?`).run(Date.now(), sid.self_id, sid.user_id, day)
}

/** 标记某天故事已完成便签沉淀 */
export function markNotesDone(database, sid, day) {
  ensureSchema(database)
  if (SCHEMA_READY.get(database) === false) return
  database.prepare(`UPDATE ${TABLE} SET notes_done = 1, updated_at = ? WHERE self_id = ? AND user_id = ? AND day = ?`).run(Date.now(), sid.self_id, sid.user_id, day)
}

/** 管理页：某用户的故事列表，不返回原文；支持分页 */
export function listStories(database, { selfId, userId, limit = 200, offset = 0 } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return []
  return dbh
    .prepare(`SELECT ${cols("d")} FROM ${TABLE} d WHERE d.self_id = ? AND d.user_id = ? AND d.is_empty = 0 ORDER BY d.day DESC, d.story_index ASC LIMIT ? OFFSET ?`)
    .all(String(selfId), String(userId), Math.max(1, Math.min(500, Number(limit) || 200)), Math.max(0, Number(offset) || 0))
    .map(rowOut)
}

/** 只统计管理页当前展示的用户。 */
export function listStoryOwners(database, users) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return []
  const stats = dbh.prepare(`SELECT COUNT(*) AS stories, COUNT(DISTINCT day) AS days, MIN(day) AS first_day, MAX(day) AS last_day FROM ${TABLE} WHERE self_id=? AND user_id=? AND is_empty=0`)
  return users.map(user => ({ ...user, ...stats.get(user.self_id, user.user_id) })).filter(row => row.stories)
}

/** 删除单条故事及其向量 */
export async function deleteStory(database, storyId) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return 0
  const id = Number(storyId)
  if (!Number.isInteger(id) || id <= 0) return 0
  const row = dbh.prepare(`SELECT id, self_id, user_id, day FROM ${TABLE} WHERE id = ?`).get(id)
  if (!row) return 0
  // 删除与整日标记放在同一事务里，向量清理失败不影响删除语义
  dbh.transaction(() => {
    const event = dbh.prepare("SELECT sources FROM aigc_memory_event WHERE story_id=?").get(id)
    if (event) removeRecentSources(dbh, row, JSON.parse(event.sources))
    dbh.prepare(`DELETE FROM ${TABLE} WHERE id = ?`).run(id)
    expireNotesByStory(dbh, id)
    const remaining = dbh.prepare(`SELECT 1 FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND day = ? AND is_empty = 0 LIMIT 1`).get(row.self_id, row.user_id, row.day)
    if (!remaining) setMeta(dbh, deletedDayKey({ self_id: row.self_id, user_id: row.user_id }, row.day), Date.now())
  })()
  try {
    await deleteStoryVectors(dbh, [id])
  } catch (err) {
    logger.warn(`记忆故事向量清理失败 (${id}): ${err.message}`)
  }
  return 1
}

/** 管理页：按 ID 读取任意故事 */
export function getStoryById(database, storyId) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return null
  const id = Number(storyId)
  if (!Number.isInteger(id) || id <= 0) return null
  const row = dbh.prepare(`SELECT * FROM ${TABLE} WHERE id = ?`).get(id)
  return row ? { ...rowOut(row), ...eventDetail(dbh, row), raw: String(row.raw || "") } : null
}

/** 按 ID 读取单条故事的原始记录；scope 始终限定当前用户 */
export function getStoryDetail(sid, storyId, { database } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return null
  const id = Number(storyId)
  if (!Number.isInteger(id) || id <= 0) return null
  const row = dbh.prepare(`SELECT * FROM ${TABLE} WHERE id = ? AND self_id = ? AND user_id = ?`).get(id, sid.self_id, sid.user_id)
  if (!row || row.is_empty) return null
  return { ...rowOut(row), raw: String(row.raw || "") }
}

/** 当前用户已有故事的时间跨度 */
export function span(sid, { database } = {}) {
  const dbh = openDb(database)
  ensureSchema(dbh)
  if (SCHEMA_READY.get(dbh) === false) return null
  const row = dbh.prepare(`SELECT MIN(day) AS first, MAX(day) AS last, COUNT(DISTINCT day) AS days FROM ${TABLE} WHERE self_id = ? AND user_id = ? AND is_empty = 0`).get(sid.self_id, sid.user_id)
  return row?.days ? row : null
}
