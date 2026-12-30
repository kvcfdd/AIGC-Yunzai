import { globToRe, globPrefix, prefixEnd } from "./glob.js"
import { TABLES } from "./schema.js"
import { incrementValue, integer } from "./values.js"

const tables = Object.values(TABLES)
const put = "INSERT INTO redis_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"

function expiry(opts) {
  const options = ["EX", "PX", "EXAT", "PXAT"].filter(name => opts[name] != null)
  if (options.length > 1 || (options.length && opts.KEEPTTL) || (opts.NX && opts.XX)) throw new TypeError("Redis 兼容层：SET 选项冲突")
  if (!options.length) return null
  const unit = options[0]
  const n = Number(integer(opts[unit]))
  if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError("Redis 兼容层：SET 过期时间必须为正整数")
  const time = (unit.endsWith("AT") ? 0 : Date.now()) + (unit.startsWith("EX") ? n * 1000 : n)
  if (!Number.isSafeInteger(time)) throw new RangeError("Redis 兼容层：过期时间超出有效范围")
  return time
}

/** SQLite 按相同的二进制顺序合并五张索引，避免 JS 字符串比较与数据库排序不一致。 */
function keyPage(client, pattern, after, count) {
  const prefix = globPrefix(pattern)
  const end = prefixEnd(prefix)
  const params = { start: after ?? prefix, now: Date.now(), count }
  if (end != null) params.end = end
  const range = `key ${after == null ? ">=" : ">"} @start${end == null ? "" : " AND key < @end"}`
  const query = tables.map(table => `SELECT key FROM ${table} AS t WHERE ${range} AND NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = t.key AND e.expires_at <= @now)`).join(" UNION ")
  return client._stmt(`${query} ORDER BY key LIMIT @count`).all(params)
}

export default {
  get(key) {
    key = String(key)
    if (!this._state(key, "string")) return null
    return this._stmt("SELECT value FROM redis_kv WHERE key = ?").get(key).value
  },

  set(key, value, opts = {}) {
    key = String(key)
    opts ??= {}
    const time = expiry(opts)
    return this._tx(() => {
      const state = this._state(key, opts.GET ? "string" : undefined)
      const old = state && opts.GET ? this._stmt("SELECT value FROM redis_kv WHERE key = ?").get(key).value : null
      if ((opts.NX && state) || (opts.XX && !state)) return old
      if (state) this._purge(key, opts.KEEPTTL || time != null)
      this._stmt(put).run(key, String(value))
      if (time != null) this._expireAt(key, time)
      return opts.GET ? old : "OK"
    })
  },

  setEx(key, seconds, value) {
    return this.set(key, value, { EX: seconds })
  },

  type(key) {
    return this._state(String(key))?.kind ?? "none"
  },

  del(...keys) {
    const list = [...new Set(keys.flat().map(String))]
    if (!list.length) return 0

    return this._tx(() => {
      if (list.length <= 16) {
        let n = 0
        for (const key of list) {
          if (!this._state(key)) continue
          this._purge(key)
          n++
        }
        return n
      }

      const json = JSON.stringify(list)
      const now = Date.now()
      const existing = new Set()
      for (const table of tables) {
        for (const { key } of this._stmt(`SELECT DISTINCT key FROM ${table} AS t WHERE key IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = t.key AND e.expires_at <= ?)`).all(json, now)) existing.add(key)
      }
      for (const table of tables) this._stmt(`DELETE FROM ${table} WHERE key IN (SELECT value FROM json_each(?))`).run(json)
      this._stmt("DELETE FROM redis_expires WHERE key IN (SELECT value FROM json_each(?))").run(json)
      return existing.size
    })
  },

  incr(key) {
    key = String(key)
    return this._tx(() => {
      const next = incrementValue(this.get(key), 1)
      this._stmt(put).run(key, String(next))
      return next
    })
  },

  keys(pattern) {
    pattern = String(pattern)
    const re = globToRe(pattern)
    return keyPage(this, pattern, null, -1)
      .map(row => row.key)
      .filter(key => re.test(key))
  },

  expire(key, seconds) {
    key = String(key)
    const sec = Number(integer(seconds))
    if (!Number.isSafeInteger(sec)) throw new TypeError("Redis 兼容层：过期秒数必须为整数")
    if (!this._state(key)) return false
    if (sec <= 0) this._purge(key)
    else this._expireAt(key, Date.now() + sec * 1000)
    return true
  },

  ttl(key) {
    const state = this._state(String(key))
    if (!state) return -2
    if (state.expires_at == null) return -1
    return Math.max(0, Math.round((state.expires_at - Date.now()) / 1000))
  },

  /** 游标加前缀，键名为空或为字符串 0 时也能继续。 */
  scan(cursor, opts) {
    const pattern = String(opts?.MATCH ?? "*")
    const re = globToRe(pattern)
    const count = Math.min(Math.max(Math.trunc(Number(opts?.COUNT) || 10), 1), 10000)
    const after = cursor == null || cursor === 0 || cursor === "0" ? null : String(cursor).slice(1)
    const rows = keyPage(this, pattern, after, count + 1)
    const more = rows.length > count
    if (more) rows.pop()
    return { cursor: more ? ":" + rows.at(-1).key : 0, keys: rows.map(row => row.key).filter(key => re.test(key)) }
  },

  save() {
    return "OK"
  },

  ping(msg) {
    return msg ?? "PONG"
  },
}
