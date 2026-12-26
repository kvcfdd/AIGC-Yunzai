import cfg from "../../config/config.js"
import db, { DEFAULT_FILE } from "../../db.js"
import { initSchema, dropLegacyMessageFtsTriggers } from "./schema.js"

/** 查询列 —— 与 conversation-history.js 的行→消息还原一一对应 */
const COLS = "id, turn, role, content, created_at, payload"
const CONTEXT_ROWS = "SELECT turn, seq, role, content, payload, created_at FROM aigc_context WHERE self_id = ? AND user_id = ? ORDER BY turn, seq"

/** 维护任务分页 —— 保证单条查询/删除有上界 */
const SESSION_PAGE = 200
const TURN_PAGE = 200
/** 单次删除行数上限 */
const CLEAR_BATCH = 200
/** 同步扫描的时间预算，超出后让出事件循环 */
const YIELD_BUDGET_MS = 10
/** 清理临时表序号 —— 避免并发清理互相覆盖同名临时表 */
let tempTableSeq = 0

async function yieldIfNeeded(state) {
  if (Date.now() - state.last < YIELD_BUDGET_MS) return
  await new Promise(resolve => setImmediate(resolve))
  state.last = Date.now()
}

/** 对话上下文存取 —— 只负责 db 句柄、语句缓存与 SQL。
 *  消息语义(轮次分配、payload 打包)在 conversation-history.js。
 *  常规读写同步: better-sqlite3 是同步的, Node 单线程, 所以一批消息的
 *  「读上一轮 → 插入」不会交错。大表维护用 async *Chunked 分批让出事件循环 */
export class ConversationStore {
  constructor() {
    this._db = null
    this._stmts = new Map()
    this._tx = null
  }

  _getDb() {
    if (this._db?.open) return this._db
    this._stmts.clear()
    this._tx = null
    const d = db.open(cfg.db?.storage || DEFAULT_FILE)
    initSchema(d)
    dropLegacyMessageFtsTriggers(d)
    this._db = d
    return d
  }

  /** 预处理语句缓存 */
  _stmt(sql) {
    this._getDb()
    let st = this._stmts.get(sql)
    if (!st) {
      st = this._db.prepare(sql)
      this._stmts.set(sql, st)
    }
    return st
  }

  /** 事务包装: 一批消息的「读上一轮 → 插入」必须在同一事务内 */
  transaction(fn) {
    this._getDb()
    this._tx ??= this._db.transaction(f => f())
    return this._tx(fn)
  }

  /** 该用户最后一条消息的轮次与角色 —— 写入时据此续接轮次 */
  lastMessage(sid) {
    return this._stmt("SELECT turn, role FROM aigc_message WHERE self_id = ? AND user_id = ? ORDER BY turn DESC, id DESC LIMIT 1").get(sid.self_id, sid.user_id) || null
  }

  insertMany(records) {
    const st = this._stmt("INSERT INTO aigc_message (self_id, user_id, turn, role, content, created_at, payload, response_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    let lastUserRow = null
    for (const r of records) {
      const result = st.run(r.self_id, r.user_id, r.turn, r.role, r.content, r.created_at, r.payload, r.response_tokens ?? null)
      if (r.role === "user") lastUserRow = Number(result.lastInsertRowid)
    }
    return lastUserRow
  }

  /** 有用户发言的用户 —— 记忆故事整理的任务来源 */
  usersWithMessages() {
    return this._stmt("SELECT DISTINCT self_id, user_id FROM aigc_message WHERE role = 'user'").all()
  }

  /** 有用户发言的用户分页 —— 记忆故事整理按游标遍历，避免一次取出全部会话 */
  usersWithMessagesPage(after, limit = SESSION_PAGE) {
    const size = Math.max(1, Math.floor(Number(limit) || SESSION_PAGE))
    if (!after) return this._stmt("SELECT DISTINCT self_id, user_id FROM aigc_message WHERE role = 'user' ORDER BY self_id, user_id LIMIT ?").all(size)
    return this._stmt("SELECT DISTINCT self_id, user_id FROM aigc_message WHERE role = 'user' AND (self_id, user_id) > (?, ?) ORDER BY self_id, user_id LIMIT ?").all(after.self_id, after.user_id, size)
  }

  /** 某用户需要总结的日期 —— 按本地自然日归日 */
  userMessageDays(sid) {
    return this._stmt(
      `SELECT DISTINCT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime') AS day
         FROM aigc_message WHERE self_id = ? AND user_id = ? AND role = 'user'
        ORDER BY day`,
    ).all(sid.self_id, sid.user_id)
  }

  /** 某天开始的整轮 user/assistant/tool 消息；跨午夜的轮次归入开始日并整轮取回
   *  工具结果只保留调用轨迹由上层组装，这里仍整行取出 */
  messagesForDay(sid, startMs, endMs) {
    return this._stmt(
      `SELECT ${COLS} FROM aigc_message
        WHERE self_id = ? AND user_id = ?
          AND turn IN (
            SELECT turn FROM aigc_message
             WHERE self_id = ? AND user_id = ?
             GROUP BY turn
            HAVING MIN(created_at) >= ? AND MIN(created_at) < ?
          )
          AND role IN ('user','assistant','tool')
        ORDER BY turn, id`,
    ).all(sid.self_id, sid.user_id, sid.self_id, sid.user_id, startMs, endMs)
  }

  /** 从索引末端取最近 N 个实际轮号，再按正序读整轮；清理后轮号可能不连续 */
  recentMessages(sid, rounds) {
    return this._stmt(
      `SELECT ${COLS} FROM aigc_message
        WHERE self_id = ? AND user_id = ?
          AND turn IN (
            SELECT DISTINCT turn FROM aigc_message
             WHERE self_id = ? AND user_id = ?
             ORDER BY turn DESC LIMIT ?
          )
        ORDER BY turn, id`,
    ).all(sid.self_id, sid.user_id, sid.self_id, sid.user_id, rounds)
  }

  /** 实际上下文：摘要行(turn=0) + 最近若干轮，按 (轮次, 序号) 正序 */
  contextRows(sid) {
    return this._stmt(CONTEXT_ROWS).all(sid.self_id, sid.user_id)
  }

  iterateContext(sid) {
    return this._stmt(CONTEXT_ROWS).iterate(sid.self_id, sid.user_id)
  }

  /** 只读当前窗口末行。末行缺少计数时，早先轮次的用量不能代表现在的窗口。 */
  contextTokens(sid) {
    return this._stmt("SELECT context_tokens FROM aigc_context WHERE self_id = ? AND user_id = ? ORDER BY turn DESC, seq DESC LIMIT 1").get(sid.self_id, sid.user_id)?.context_tokens || 0
  }

  hasContext(sid) {
    return !!this._stmt("SELECT 1 FROM aigc_context WHERE self_id = ? AND user_id = ? LIMIT 1").get(sid.self_id, sid.user_id)
  }

  groupRounds(selfId, groupId) {
    return this._stmt("SELECT id, user_id, messages FROM aigc_group_context WHERE self_id = ? AND group_id = ? ORDER BY id").all(selfId, groupId)
  }

  /** 一行保存一整轮，满 40 轮才裁到最近 10 轮，保证工具调用和结果一起进出。 */
  appendGroupRound(selfId, groupId, userId, messages) {
    this.transaction(() => {
      this._stmt("INSERT INTO aigc_group_context (self_id, group_id, user_id, messages, created_at) VALUES (?, ?, ?, ?, ?)").run(selfId, groupId, userId, messages, Date.now())
      const { count } = this._stmt("SELECT COUNT(*) AS count FROM aigc_group_context WHERE self_id = ? AND group_id = ?").get(selfId, groupId)
      if (count >= 40) this._stmt("DELETE FROM aigc_group_context WHERE id IN (SELECT id FROM aigc_group_context WHERE self_id = ? AND group_id = ? ORDER BY id DESC LIMIT -1 OFFSET 10)").run(selfId, groupId)
    })
  }

  /** 整体替换实际上下文 —— 摘要 + 若干轮消息，一次事务写入 */
  replaceContext(sid, summary, records, tokens = 0) {
    this._getDb()
    this._db.transaction(() => {
      this._stmt("DELETE FROM aigc_context WHERE self_id = ? AND user_id = ?").run(sid.self_id, sid.user_id)
      if (summary) this._stmt("INSERT INTO aigc_context (self_id, user_id, turn, seq, role, content, payload, created_at, context_tokens) VALUES (?, ?, 0, 0, 'summary', ?, '{}', 0, ?)").run(sid.self_id, sid.user_id, summary, records.length ? null : tokens || null)
      this._insertContext(sid, records, tokens)
    })()
  }

  /** 追加一轮实际上下文 —— 轮次在上下文表内自增，与 aigc_message 的轮次解耦 */
  appendContextMessages(sid, records, tokens = 0) {
    if (!records?.length) return
    this._getDb()
    this._db.transaction(() => {
      const next = (this._stmt("SELECT MAX(turn) AS turn FROM aigc_context WHERE self_id = ? AND user_id = ?").get(sid.self_id, sid.user_id)?.turn || 0) + 1
      this._insertContext(sid, records, tokens, next)
    })()
  }

  _insertContext(sid, records, tokens, turn) {
    const st = this._stmt("INSERT INTO aigc_context (self_id, user_id, turn, seq, role, content, payload, created_at, context_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    records.forEach((r, i) => st.run(sid.self_id, sid.user_id, turn ?? r.turn, turn == null ? r.seq : i, r.role, r.content, r.payload, r.created_at, i === records.length - 1 ? tokens || null : null))
  }

  /** 分批删除单个会话的行，页间让出事件循环 */
  async _deleteSessionRowsChunked(table, key, sid, where = "", batch = CLEAR_BATCH) {
    const db = this._getDb()
    const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
    const filter = where ? ` AND ${where}` : ""
    // 行删掉后自然从索引头部前移，不需要 rowid 水位与排序，避免每批都做一次 TEMP B-TREE 排序
    const del = db.prepare(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE self_id = ? AND user_id = ?${filter} LIMIT ?)`)
    let removed = 0
    for (;;) {
      const n = del.run(sid.self_id, sid.user_id, size).changes
      removed += n
      if (!n) break
      await new Promise(resolve => setImmediate(resolve))
    }
    return removed
  }

  async clearContext(sid, batch = CLEAR_BATCH) {
    return await this._deleteSessionRowsChunked("aigc_context", "rowid", sid, "", batch)
  }

  async clearContextMessages(sid, batch = CLEAR_BATCH) {
    return await this._deleteSessionRowsChunked("aigc_context", "rowid", sid, "role != 'summary'", batch)
  }

  /** 分批版 clearOrphanContext —— 按会话分页，逐会话整段删除，页间让出事件循环 */
  async clearOrphanContextChunked() {
    const db = this._getDb()
    const first = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_context ORDER BY self_id, user_id LIMIT ?")
    const next = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_context WHERE (self_id, user_id) > (?, ?) ORDER BY self_id, user_id LIMIT ?")
    const hasMessages = db.prepare("SELECT 1 FROM aigc_message WHERE self_id = ? AND user_id = ? LIMIT 1")
    const remove = db.prepare("DELETE FROM aigc_context WHERE rowid IN (SELECT rowid FROM aigc_context WHERE self_id = ? AND user_id = ? LIMIT ?)")
    let total = 0
    let cursor = null
    for (;;) {
      const sessions = cursor ? next.all(cursor.self_id, cursor.user_id, SESSION_PAGE) : first.all(SESSION_PAGE)
      if (!sessions.length) break
      for (const { self_id, user_id } of sessions) {
        if (hasMessages.get(self_id, user_id)) continue
        for (;;) {
          const n = remove.run(self_id, user_id, CLEAR_BATCH).changes
          total += n
          if (!n) break
          await new Promise(resolve => setImmediate(resolve))
        }
      }
      cursor = sessions[sessions.length - 1]
      await new Promise(resolve => setImmediate(resolve))
    }
    return total
  }

  /** 分批版 clearExpiredContext —— 逐会话清理过期摘要与非摘要轮次，页间让出事件循环。
   *  删除轮次时再按 created_at 过滤：清理期间若压缩任务重排了轮次，
   *  编号相同但时间新的行不会被误删。返回删除的非摘要行数 */
  async clearExpiredContextChunked(cutoffMs) {
    const db = this._getDb()
    await this._deleteBatched("aigc_group_context", "id", CLEAR_BATCH, cutoffMs)
    const first = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_context ORDER BY self_id, user_id LIMIT ?")
    const next = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_context WHERE (self_id, user_id) > (?, ?) ORDER BY self_id, user_id LIMIT ?")
    const hasExpired = db.prepare("SELECT 1 FROM aigc_context WHERE self_id = ? AND user_id = ? AND role != 'summary' AND created_at < ? LIMIT 1")
    const resetTokens = db.prepare("UPDATE aigc_context SET context_tokens = NULL WHERE self_id = ? AND user_id = ? AND context_tokens IS NOT NULL")
    const removeSummary = db.prepare("DELETE FROM aigc_context WHERE rowid IN (SELECT rowid FROM aigc_context WHERE self_id = ? AND user_id = ? AND role = 'summary' LIMIT ?)")
    const pick = db.prepare("SELECT turn FROM aigc_context WHERE self_id = ? AND user_id = ? AND role != 'summary' AND turn > ? GROUP BY turn HAVING MAX(created_at) < ? ORDER BY turn LIMIT ?")
    const removeTurn = db.prepare("DELETE FROM aigc_context WHERE rowid IN (SELECT rowid FROM aigc_context WHERE self_id = ? AND user_id = ? AND turn = ? AND role != 'summary' AND created_at < ? LIMIT ?)")
    let total = 0
    let cursor = null
    const timer = { last: Date.now() }
    for (;;) {
      const sessions = cursor ? next.all(cursor.self_id, cursor.user_id, SESSION_PAGE) : first.all(SESSION_PAGE)
      if (!sessions.length) break
      for (const { self_id, user_id } of sessions) {
        if (hasExpired.get(self_id, user_id, cutoffMs)) {
          resetTokens.run(self_id, user_id)
          for (;;) {
            const n = removeSummary.run(self_id, user_id, CLEAR_BATCH).changes
            if (!n) break
            await new Promise(resolve => setImmediate(resolve))
          }
        }
        let lastTurn = -1
        for (;;) {
          const turns = pick.all(self_id, user_id, lastTurn, cutoffMs, TURN_PAGE)
          if (!turns.length) break
          for (const { turn } of turns) {
            for (;;) {
              const n = removeTurn.run(self_id, user_id, turn, cutoffMs, CLEAR_BATCH).changes
              total += n
              if (!n) break
              await new Promise(resolve => setImmediate(resolve))
            }
          }
          lastTurn = turns[turns.length - 1].turn
          await yieldIfNeeded(timer)
          if (turns.length < TURN_PAGE) break
        }
        await yieldIfNeeded(timer)
      }
      cursor = sessions[sessions.length - 1]
      await new Promise(resolve => setImmediate(resolve))
    }
    return total
  }

  async clearUser(sid, batch = CLEAR_BATCH) {
    return await this._deleteSessionRowsChunked("aigc_message", "id", sid, "", batch)
  }

  /** 分批清空历史表 —— 每批之间让出事件循环，避免大表删除阻塞 WS 心跳 */
  async clearAllChunked(batch = CLEAR_BATCH) {
    return this._deleteBatched("aigc_message", "id", batch)
  }

  /** 分批清空实际上下文表 */
  async clearAllContextChunked(batch = CLEAR_BATCH) {
    await this._deleteBatched("aigc_group_context", "id", batch)
    return this._deleteBatched("aigc_context", "rowid", batch)
  }

  async _deleteBatched(table, key, batch, cutoffMs = null) {
    const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
    const where = cutoffMs == null ? "" : " WHERE created_at < ?"
    const args = cutoffMs == null ? [size] : [cutoffMs, size]
    const st = this._stmt(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table}${where} LIMIT ?)`)
    let total = 0
    for (;;) {
      const n = st.run(...args).changes
      total += n
      if (!n) break
      await new Promise(resolve => setImmediate(resolve))
    }
    return total
  }

  /** 分批版 deleteTurnsBefore —— 先收集过期轮次，再从过期轮次表驱动删除，页间让出事件循环。
   *  水位上限取调用开始时的 MAX(rowid)：清理期间新写入的消息不在快照内，不会被误删；
   *  删除只命中过期轮次的索引区间，不会扫到快照尾部的大量未过期记录 */
  async deleteTurnsBeforeChunked(cutoffMs, batch = CLEAR_BATCH) {
    const db = this._getDb()
    const size = Math.min(CLEAR_BATCH, Math.max(1, Math.floor(Number(batch) || CLEAR_BATCH)))
    const temp = `_yz_expired_turns_${++tempTableSeq}`
    const maxRowid = db.prepare("SELECT MAX(rowid) AS rid FROM aigc_message").get()?.rid || 0
    db.exec(`DROP TABLE IF EXISTS ${temp}`)
    db.exec(`CREATE TEMP TABLE ${temp} (self_id TEXT NOT NULL, user_id TEXT NOT NULL, turn INTEGER NOT NULL, PRIMARY KEY (self_id, user_id, turn)) WITHOUT ROWID`)
    try {
      const first = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_message ORDER BY self_id, user_id LIMIT ?")
      const next = db.prepare("SELECT DISTINCT self_id, user_id FROM aigc_message WHERE (self_id, user_id) > (?, ?) ORDER BY self_id, user_id LIMIT ?")
      const pick = db.prepare("SELECT turn FROM aigc_message WHERE self_id = ? AND user_id = ? AND turn > ? GROUP BY turn HAVING MAX(created_at) < ? ORDER BY turn LIMIT ?")
      const insert = db.prepare(`INSERT OR IGNORE INTO ${temp} (self_id, user_id, turn) VALUES (?, ?, ?)`)
      const insertTurns = db.transaction(rows => {
        for (const [self_id, user_id, turn] of rows) insert.run(self_id, user_id, turn)
      })
      let pending = []
      let inserted = 0
      const flush = () => {
        if (!pending.length) return
        insertTurns(pending)
        inserted += pending.length
        pending = []
      }
      let cursor = null
      const timer = { last: Date.now() }
      for (;;) {
        const sessions = cursor ? next.all(cursor.self_id, cursor.user_id, SESSION_PAGE) : first.all(SESSION_PAGE)
        if (!sessions.length) break
        for (const { self_id, user_id } of sessions) {
          let lastTurn = -1
          for (;;) {
            const turns = pick.all(self_id, user_id, lastTurn, cutoffMs, TURN_PAGE)
            if (!turns.length) break
            for (const { turn } of turns) pending.push([self_id, user_id, turn])
            lastTurn = turns[turns.length - 1].turn
            if (pending.length >= CLEAR_BATCH) flush()
            await yieldIfNeeded(timer)
            if (turns.length < TURN_PAGE) break
          }
          await yieldIfNeeded(timer)
        }
        flush()
        cursor = sessions[sessions.length - 1]
        await new Promise(resolve => setImmediate(resolve))
      }
      flush()
      if (!inserted) return 0

      // 从过期轮次表驱动删除，避免按 aigc_message.rowid 扫到快照尾部的大量未过期记录
      const pickExpired = db.prepare(`SELECT self_id, user_id, turn FROM ${temp} LIMIT 1`)
      const removeTurnRows = db.prepare("DELETE FROM aigc_message WHERE rowid IN (SELECT rowid FROM aigc_message WHERE self_id = ? AND user_id = ? AND turn = ? AND rowid <= ? LIMIT ?)")
      const removeTempTurn = db.prepare(`DELETE FROM ${temp} WHERE self_id = ? AND user_id = ? AND turn = ?`)
      let removed = 0
      const deleteTimer = { last: Date.now() }
      for (;;) {
        const row = pickExpired.get()
        if (!row) break
        const n = removeTurnRows.run(row.self_id, row.user_id, row.turn, maxRowid, size).changes
        removed += n
        // 该轮已删到不足一批，说明剩余行都写于清理开始之后，不能再删
        if (n < size) removeTempTurn.run(row.self_id, row.user_id, row.turn)
        await yieldIfNeeded(deleteTimer)
      }
      return removed
    } finally {
      try {
        db.exec(`DROP TABLE IF EXISTS ${temp}`)
      } catch {}
    }
  }
}

export default new ConversationStore()
