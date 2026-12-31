import { storedValue, jsonNames, nameTable } from "./values.js"
import db from "../db.js"
import { databaseSql, initSchema, TABLES, TABLE_LIST } from "./schema.js"
import keyspace from "./keyspace.js"
import bitmap from "./bitmap.js"
import aggregate from "./aggregate.js"
import queue from "./queue.js"
import strings from "./strings.js"
import hash from "./hash.js"
import zset from "./zset.js"
import set from "./set.js"
import list from "./list.js"
import scan from "./scan.js"
import createPipeline from "./pipeline.js"

const METHOD_GROUPS = [strings, hash, zset, set, list, scan, keyspace, bitmap, aggregate, queue]
const methods = METHOD_GROUPS.flatMap(group => Object.keys(group)).filter(name => !name.startsWith("_"))
const COMMANDS = [...methods, "multi", "pipeline"]
const Pipeline = createPipeline(methods.filter(name => !name.endsWith("Iterator")))

/** 仅命令忽略大小写。未知属性保持 undefined，供插件探测可选能力。 */
const aliases = new Map([...COMMANDS, "exec", "discard", "execAsPipeline", "sendCommand", "addCommand", "quit"].map(name => [name.toLowerCase(), name]))
export function registerAliases(names) {
  for (const name of names) aliases.set(name.toLowerCase(), name)
}
export const commandProxy = {
  get(target, prop) {
    if (prop in target || typeof prop !== "string") return target[prop]
    const command = aliases.get(prop.toLowerCase())
    return command ? target[command] : undefined
  },
  has(target, prop) {
    if (prop in target) return true
    const command = typeof prop === "string" && aliases.get(prop.toLowerCase())
    return !!command && command in target
  },
}

/** 只在需要字符串内容时读取 value，未命中时在同一条语句内检查其他类型。期望类型优先检查，减少常见命中的索引探测。 */
function stateQuery(readValue, expected) {
  const kinds = Object.keys(TABLES).filter(kind => kind !== "string")
  if (expected && expected !== "string") {
    const index = kinds.indexOf(expected)
    if (index > 0) {
      kinds.splice(index, 1)
      kinds.unshift(expected)
    }
  }
  const otherTypes = kinds.map(kind => `WHEN EXISTS(SELECT 1 FROM ${TABLES[kind]} WHERE key = k.key) THEN '${kind}'`)
  return `SELECT e.expires_at, ${readValue ? "v.value," : ""}
    CASE WHEN v.key IS NOT NULL THEN 'string' ${otherTypes.join(" ")} END AS kind
    FROM (SELECT ? AS key) AS k
    LEFT JOIN redis_kv AS v ON v.key = k.key
    LEFT JOIN redis_expires AS e ON e.key = k.key`
}

const STATE_SQL = new Map([null, ...Object.keys(TABLES)].map(expected => [expected, stateQuery(expected === "string", expected)]))

/** sweep 的批大小，以及取样语句 */
const SWEEP_BATCH = 500
const SWEEP_SELECT = "SELECT key FROM redis_expires WHERE expires_at <= ? LIMIT ?"

/** 每次 sweeper 最多回收的页数 —— 给 incremental_vacuum 一个时间上限，避免大库长时间阻塞 */
const VACUUM_PAGES_PER_TICK = 256

/**
 * Redis 兼容层 —— 用 SQLite 顶替真实 Redis，接口面按 node-redis v4
 */
class RedisClient {
  constructor(file, index = 0, root = null) {
    this._file = file
    this._index = index
    this._root = root ?? this
    this._db = root ? root._getDb() : db.open(file)
    initSchema(this._db, index)
    if (!root) this._databases = new Map([[0, this]])
    this._stmts = new Map()
    this._sweepers = null
    this._closed = false
    for (const name of COMMANDS) {
      const method = this[name]
      this[name] = (...args) => {
        if (this._closed) throw new Error("存储客户端已关闭")
        return method.apply(this, args)
      }
    }
  }

  multi() {
    return new Proxy(new Pipeline(this), commandProxy)
  }

  pipeline() {
    return this.multi()
  }

  _database(index) {
    const root = this._root
    if (!root._databases.has(index)) root._databases.set(index, new RedisClient(this._file, index, root))
    return root._databases.get(index)
  }

  _allDatabases() {
    const indexes = [0]
    for (const { name } of this._getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'redis_[0-9]*_kv'").all()) {
      const match = /^redis_([1-9]|1[0-5])_kv$/.exec(name)
      if (match) indexes.push(Number(match[1]))
    }
    return indexes.map(i => this._database(i))
  }

  /** 共享连接被释放后按需重新打开。 */
  _getDb() {
    if (this._closed) throw new Error("存储客户端已关闭")
    if (this._db?.open) return this._db
    this._transaction = null
    this._stmts.clear()
    this._db = this._root === this ? db.open(this._file) : this._root._getDb()
    initSchema(this._db, this._index)
    return this._db
  }

  /** 预处理语句缓存 */
  _stmt(sql) {
    const db = this._getDb()
    let st = this._stmts.get(sql)
    if (!st) {
      st = db.prepare(databaseSql(this._index, sql))
      this._stmts.set(sql, st)
    }
    return st
  }

  /** 写事务 —— 已在事务中时直接执行，避免嵌套 savepoint 开销 */
  _tx(fn, savepoint = false) {
    const db = this._getDb()
    if (db.inTransaction && !savepoint) return fn()
    this._transaction ??= db.transaction(run => run())
    const databases = this._root._databases
    const before = databases.size
    try {
      return this._transaction(fn)
    } catch (error) {
      // SQLite 会连同首次建库的表一起回滚，丢弃本次事务新建的逻辑库缓存。
      if (databases.size > before) for (const index of [...databases.keys()].slice(before)) databases.delete(index)
      throw error
    }
  }

  /** 读取键和到期时间。过期键即使仍在表内也允许重新指定类型。 */
  _state(key, expected) {
    const sql = STATE_SQL.get(expected ?? null) ?? STATE_SQL.get(null)
    const state = this._stmt(sql).get(key)
    if (state.expires_at != null && state.expires_at <= Date.now()) {
      this._purge(key)
      return null
    }
    if (state.kind === "hash" && this._stmt("SELECT 1 FROM redis_hash WHERE key=? AND expires_at<=? LIMIT 1").get(key, Date.now())) {
      this._stmt("DELETE FROM redis_hash WHERE key=? AND expires_at<=?").run(key, Date.now())
      if (!this._stmt("SELECT 1 FROM redis_hash WHERE key=? LIMIT 1").get(key)) state.kind = null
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
      for (const table of TABLE_LIST) this._stmt(`DELETE FROM ${table} WHERE key = ?`).run(key)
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
      const values = args.flat()
      if (!values.length) return 0
      const column = kind === "hash" ? "field" : "member"
      const names = jsonNames(values.map(storedValue))
      const removed = this._stmt(`DELETE FROM ${TABLES[kind]} WHERE key = ? AND ${column} IN (SELECT value FROM ${nameTable})`).run(key, names).changes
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
      const rows = this._stmt("SELECT rowid,key FROM redis_hash WHERE expires_at<=? LIMIT ?").all(Date.now(), SWEEP_BATCH)
      if (!rows.length) break
      this._tx(() => {
        this._stmt(`DELETE FROM redis_hash WHERE rowid IN (SELECT value FROM json_each(?)) AND expires_at<=?`).run(JSON.stringify(rows.map(row => row.rowid)), Date.now())
        for (const key of new Set(rows.map(row => row.key))) this._pruneIfEmpty(key, "hash")
      })
      if (rows.length < SWEEP_BATCH) break
    }
    while (Date.now() < deadline) {
      const keys = this._stmt(SWEEP_SELECT)
        .all(Date.now(), SWEEP_BATCH)
        .map(r => r.key)
      if (!keys.length) break

      // 一批键只扫一次 expires，再把键表交给 json_each；整批删除放进一个事务
      const list = jsonNames(keys)
      const info = this._tx(() => {
        for (const table of TABLE_LIST) this._stmt(`DELETE FROM ${table} WHERE key IN (SELECT value FROM ${nameTable})`).run(list)
        return this._stmt(`DELETE FROM redis_expires WHERE key IN (SELECT value FROM ${nameTable})`).run(list)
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
        for (const client of this._allDatabases()) client.sweep()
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
  return new Proxy(new RedisClient(file), commandProxy)
}

export { COMMANDS }
