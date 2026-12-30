import db from "../db.js"
import { initSchema, TABLES } from "./schema.js"
import strings from "./strings.js"
import hash from "./hash.js"
import zset from "./zset.js"
import set from "./set.js"
import list from "./list.js"
import createPipeline from "./pipeline.js"

const METHOD_GROUPS = [strings, hash, zset, set, list]
const COMMANDS = [...METHOD_GROUPS.flatMap(g => Object.keys(g)).filter(n => !n.startsWith("_")), "multi"]
const Pipeline = createPipeline(COMMANDS)

const INFRA = new Set(["process", "class", "opts", "err", "lock", "options", "isOpen", "isReady", "then", "toJSON", "constructor", "inspect", "ready", "sweep", "close", "connect", "disconnect", "on", "once"])

const tables = Object.values(TABLES)
const KEY_STATE = `SELECT (SELECT expires_at FROM redis_expires WHERE key = @key) AS expires_at,
  CASE ${Object.entries(TABLES)
    .map(([kind, table]) => `WHEN EXISTS(SELECT 1 FROM ${table} WHERE key = @key) THEN '${kind}'`)
    .join(" ")} END AS kind`

/** sweep 的批大小，以及取样语句 */
const SWEEP_BATCH = 500
const SWEEP_SELECT = "SELECT key FROM redis_expires WHERE expires_at <= ? LIMIT ?"

/** 每次 sweeper 最多回收的页数 —— 给 incremental_vacuum 一个时间上限，避免大库长时间阻塞 */
const VACUUM_PAGES_PER_TICK = 256

/**
 * Redis 兼容层 —— 用 SQLite 顶替真实 Redis，接口面按 node-redis v4
 */
class RedisClient {
  constructor(file) {
    this._file = file
    this._db = db.open(file)
    initSchema(this._db)
    this._stmts = new Map()
    this._sweepers = null
    this._closed = false
    for (const name of COMMANDS) {
      const method = this[name]
      const bound = (...args) => {
        if (this._closed) throw new Error("存储客户端已关闭")
        return method.apply(this, args)
      }
      this[name] = bound
      const upper = name.toUpperCase()
      if (upper !== name) this[upper] = bound
    }
  }

  multi() {
    return new Pipeline(this)
  }

  /** 共享连接被释放后按需重新打开。 */
  _getDb() {
    if (this._closed) throw new Error("存储客户端已关闭")
    if (this._db?.open) return this._db
    this._transaction = null
    this._stmts.clear()
    this._db = db.open(this._file)
    initSchema(this._db)
    return this._db
  }

  /** 预处理语句缓存 */
  _stmt(sql) {
    const db = this._getDb()
    let st = this._stmts.get(sql)
    if (!st) {
      st = db.prepare(sql)
      this._stmts.set(sql, st)
    }
    return st
  }

  /** 写事务 —— 已在事务中时直接执行，避免嵌套 savepoint 开销 */
  _tx(fn, savepoint = false) {
    const db = this._getDb()
    if (db.inTransaction && !savepoint) return fn()
    this._transaction ??= db.transaction(run => run())
    return this._transaction(fn)
  }

  /** 读取键和到期时间。过期键即使仍在表内也允许重新指定类型。 */
  _state(key, expected) {
    const state = this._stmt(KEY_STATE).get({ key })
    if (state.expires_at != null && state.expires_at <= Date.now()) {
      this._purge(key)
      return null
    }
    if (!state.kind) {
      if (state.expires_at != null) this._stmt("DELETE FROM redis_expires WHERE key = ?").run(key)
      return null
    }
    if (expected && expected !== state.kind) throw new TypeError(`WRONGTYPE 键类型为 ${state.kind}，需要 ${expected}`)
    return state
  }

  /** 清空所有类型，覆盖旧版本写入的同名键时一并清理残留。 */
  _purge(key, keepTTL = false) {
    this._tx(() => {
      for (const table of tables) this._stmt(`DELETE FROM ${table} WHERE key = ?`).run(key)
      if (!keepTTL) this._stmt("DELETE FROM redis_expires WHERE key = ?").run(key)
    })
  }

  /** 删除最后一个成员后按原类型检查空键，避免再查所有类型。 */
  _pruneIfEmpty(key, kind) {
    this._stmt(`DELETE FROM redis_expires WHERE key = ? AND NOT EXISTS (SELECT 1 FROM ${TABLES[kind]} WHERE key = ?)`).run(key, key)
  }

  /** 数组和多个散列参数均按独立名称删除，重复名称只计一次。 */
  _removeMembers(key, kind, args) {
    return this._tx(() => {
      const state = this._state(key, kind)
      if (!state) return 0
      const column = kind === "hash" ? "field" : "member"
      const del = this._stmt(`DELETE FROM ${TABLES[kind]} WHERE key = ? AND ${column} = ?`)
      let removed = 0
      for (const value of args.flat()) removed += del.run(key, String(value)).changes
      if (removed && state.expires_at != null) this._pruneIfEmpty(key, kind)
      return removed
    })
  }

  _expireAt(key, time) {
    if (!Number.isSafeInteger(time)) throw new RangeError("Redis 兼容层：过期时间超出有效范围")
    this._stmt("INSERT INTO redis_expires (key, expires_at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at").run(key, time)
  }

  /** 清扫已过期的键 —— 分批 + 单次时间预算，避免大批量过期时长时间卡住事件循环
   *  @param {number} [budgetMs] 单次调用最多占用的毫秒数
   *  @returns {number} 本次清除的键数 */
  sweep(budgetMs = 25) {
    const deadline = Date.now() + budgetMs
    let total = 0
    while (Date.now() < deadline) {
      const keys = this._stmt(SWEEP_SELECT)
        .all(Date.now(), SWEEP_BATCH)
        .map(r => r.key)
      if (!keys.length) break

      // 一批键只扫一次 expires，再把键表交给 json_each；整批删除放进一个事务
      const list = JSON.stringify(keys)
      const info = this._tx(() => {
        for (const table of tables) this._stmt(`DELETE FROM ${table} WHERE key IN (SELECT value FROM json_each(?))`).run(list)
        return this._stmt("DELETE FROM redis_expires WHERE key IN (SELECT value FROM json_each(?))").run(list)
      })
      total += keys.length

      if (!info.changes) break
    }
    return total
  }

  // 生命周期 —— 进程内 SQLite 无需建连，保留这些方法只为接口完整

  get isOpen() {
    return !this._closed
  }

  get isReady() {
    return !this._closed
  }

  connect() {
    this._getDb()
    return this
  }

  /** 启动后台清扫。unref 以免吊住进程退出
   *  间隔非法就退回默认值，避免变成忙循环 */
  startSweeper(intervalMs) {
    if (this._closed || this._sweepers) return
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) intervalMs = 60000
    this._sweepers = setInterval(() => {
      try {
        this.sweep()
        db.incrementalVacuum(this._file, VACUUM_PAGES_PER_TICK)
      } catch {}
    }, intervalMs)
    this._sweepers.unref?.()
  }

  /** 事件接口 */
  once() {
    return this
  }

  on() {
    return this
  }

  disconnect() {
    this.close()
    return this
  }

  close() {
    if (this._sweepers) {
      clearInterval(this._sweepers)
      this._sweepers = null
    }
    if (this._closed) return
    this._closed = true
    this._transaction = null
    try {
      this._stmts.clear()
      const f = this._file
      if (f === ":memory:" || String(f).startsWith("file:")) {
        this._db.close()
        this._db = null
      }
    } catch {}
  }
}

Object.assign(RedisClient.prototype, ...METHOD_GROUPS)

/** 创建客户端
 *  @param {string} file 库文件路径 */
export function createClient(file) {
  const client = new RedisClient(file)
  return new Proxy(client, {
    get(target, prop) {
      if (typeof prop === "symbol") return target[prop]
      if (prop in target || INFRA.has(prop)) return target[prop]
      throw new Error(`Redis 兼容层未实现命令: ${prop}（如需使用请在 lib/redis/ 下补充实现）`)
    },
  })
}

export { COMMANDS }
