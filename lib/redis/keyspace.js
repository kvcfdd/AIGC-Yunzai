import { integer, parseOptions, storedValue, sameName } from "./values.js"
import { TABLES, TABLE_LIST, KEY_UNION, databaseSql, assertDatabaseIndex } from "./schema.js"
import { invalidateWatches } from "./watch.js"

const columns = { string: "value", hash: "field, value, expires_at", set: "member", list: "pos, value", zset: "member, score" }
const copyStatements = new WeakMap()

function copyStatement(client, sql) {
  const db = client._getDb()
  let statements = copyStatements.get(db)
  if (!statements) copyStatements.set(db, (statements = new Map()))
  let statement = statements.get(sql)
  if (!statement) statements.set(sql, (statement = db.prepare(sql)))
  return statement
}

export function databaseIndex(value) {
  const index = Number(integer(value))
  assertDatabaseIndex(index)
  return index
}

function validateFlushMode(mode) {
  if (mode != null && !["ASYNC", "SYNC"].includes(String(mode).toUpperCase())) throw new Error("ERR syntax error")
}

export default {
  touch(...keys) {
    return this.exists(...keys)
  },

  move(key, index) {
    return this._tx(() => {
      if (!this.copy(key, key, { DB: index })) return false
      this._purge(storedValue(key))
      return true
    })
  },

  randomKey() {
    const row = this._stmt(
      `SELECT key FROM (${KEY_UNION}) AS k
      WHERE NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = k.key AND e.expires_at <= @now)
      ORDER BY random() LIMIT 1`,
    )
      .pluck()
      .get({ now: Date.now() })
    return row ?? null
  },

  copy(source, target, ...options) {
    source = storedValue(source)
    target = storedValue(target)
    const opts = parseOptions(options, ["REPLACE"], ["DB", "DESTINATIONDB"])
    const index = databaseIndex(opts.DB ?? opts.DESTINATIONDB ?? this._index)
    if (index === this._index && sameName(source, target)) throw new Error("ERR source and destination objects are the same")
    const dest = this._database(index)
    return this._tx(() => {
      const state = this._state(source)
      if (!state) return false
      if (dest._state(target)) {
        if (!opts.REPLACE) return false
        dest._purge(target)
      }
      const table = TABLES[state.kind],
        fields = columns[state.kind]
      const from = databaseSql(this._index, table)
      const to = databaseSql(index, table)
      copyStatement(this, `INSERT INTO ${to} (key,${fields}) SELECT ?,${fields} FROM ${from} WHERE key=?`).run(target, source)
      if (state.expires_at != null) dest._expireAt(target, state.expires_at)
      return true
    })
  },

  flushDb(mode, invalidate = true) {
    validateFlushMode(mode)
    return this._tx(() => {
      if (invalidate) invalidateWatches(this)
      for (const table of [...TABLE_LIST, "redis_expires"]) this._stmt(`DELETE FROM ${table}`).run()
      return "OK"
    })
  },

  flushAll(mode) {
    validateFlushMode(mode)
    const clients = this._allDatabases()
    return this._tx(() => {
      invalidateWatches(this, true)
      for (const client of clients) client.flushDb(mode, false)
      return "OK"
    })
  },

  echo(message) {
    return message
  },
  time() {
    const date = new Date()
    date.microseconds = date.getMilliseconds() * 1000
    return date
  },
  bgSave() {
    setImmediate(() => {
      if (!this.isOpen || !this._root.isOpen) return
      try {
        this.save()
      } catch (err) {
        globalThis.logger?.warn?.("Redis 存储检查点写入失败，" + err.message)
      }
    })
    return "Background saving started"
  },
}
