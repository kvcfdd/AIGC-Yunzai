import { incrementFloat, incrementValue, integer, pairs, parseOptions, storedValue, sameName, jsonNames, nameTable, nameTableNamed } from "./values.js"
import { TABLES, TABLE_LIST, KEY_UNION } from "./schema.js"

const put = "INSERT INTO redis_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"

const expiryUnits = ["EX", "PX", "EXAT", "PXAT"]

function milliseconds(value, scale) {
  let n
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("ERR value is not an integer or out of range")
    n = BigInt(value)
  } else n = integer(value)
  const ms = Number(n * BigInt(scale))
  if (!Number.isSafeInteger(ms)) throw new RangeError("Redis 兼容层：过期时间超出有效范围")
  return ms
}

function expiry(opts, command = "set") {
  const options = expiryUnits.filter(name => opts[name] != null)
  if (options.length > 1 || (options.length && (opts.KEEPTTL || opts.PERSIST)) || (opts.NX && opts.XX)) throw new TypeError("Redis 兼容层：过期或写入条件冲突")
  if (!options.length) return null
  const unit = options[0]
  const ms = milliseconds(opts[unit], unit.startsWith("EX") ? 1000 : 1)
  if (ms <= 0) throw new TypeError(`ERR invalid expire time in '${command}' command`)
  const time = (unit.endsWith("AT") ? 0 : Date.now()) + ms
  if (!Number.isSafeInteger(time)) throw new RangeError("Redis 兼容层：过期时间超出有效范围")
  return time
}

export default {
  substr(key, start, end) {
    return this.getRange(key, start, end)
  },
  lcs(key1, key2) {
    return this._lcs(key1, key2, "value")
  },
  lcsLen(key1, key2) {
    return this._lcs(key1, key2, "len")
  },
  lcsIdx(key1, key2, min = 0) {
    return this._lcs(key1, key2, "idx", min)
  },
  lcsIdxWithMatchLen(key1, key2, min = 0) {
    return this._lcs(key1, key2, "idxlen", min)
  },

  /** 最长公共子序列按字节比较。回溯从尾部开始，相同长度时先向第二个字符串的起点移动。 */
  _lcs(key1, key2, mode, min = 0) {
    const a = Buffer.from(this.get(key1) ?? ""),
      b = Buffer.from(this.get(key2) ?? "")
    const width = b.length + 1
    const cells = (a.length + 1) * width
    if (cells * 4 > 512 * 1024 * 1024) throw new RangeError("ERR Insufficient memory, transient memory for LCS exceeds proto-max-bulk-len")
    const lengths = new Uint32Array(cells)
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        const k = i * width + j
        lengths[k] = a[i - 1] === b[j - 1] ? lengths[k - width - 1] + 1 : Math.max(lengths[k - width], lengths[k - 1])
      }
    }
    const length = lengths.at(-1)
    if (mode === "len") return length
    const value = mode === "value" ? Buffer.alloc(length) : null
    const matches = []
    let i = a.length,
      j = b.length,
      pos = length
    while (i && j) {
      if (a[i - 1] !== b[j - 1]) {
        const k = i * width + j
        if (lengths[k - width] > lengths[k - 1]) i--
        else j--
        continue
      }
      const end = i
      do {
        i--
        j--
        if (value) value[--pos] = a[i]
      } while (i && j && a[i - 1] === b[j - 1])
      const size = end - i
      if (!value && size >= min) {
        const match = { key1: { start: i, end: end - 1 }, key2: { start: j, end: j + size - 1 } }
        if (mode === "idxlen") match.length = size
        matches.push(match)
      }
    }
    return value ? storedValue(value) : { matches, length }
  },

  get(key) {
    return this._state(storedValue(key), "string")?.value ?? null
  },

  getDel(key) {
    key = storedValue(key)
    return this._tx(() => {
      const state = this._state(key, "string")
      if (!state) return null
      this._purge(key)
      return state.value
    })
  },

  getSet(key, value) {
    return this.set(key, value, { GET: true })
  },

  strLen(key) {
    return Buffer.byteLength(this.get(key) ?? "")
  },

  append(key, value) {
    key = storedValue(key)
    return this._tx(() => {
      const old = this.get(key) ?? ""
      const tail = storedValue(value)
      const size = Buffer.byteLength(old) + Buffer.byteLength(tail)
      if (size > 512 * 1024 * 1024) throw new RangeError("ERR string exceeds maximum allowed size (proto-max-bulk-len)")
      const next = typeof old === "string" && typeof tail === "string" ? old + tail : storedValue(Buffer.concat([Buffer.from(old), Buffer.from(tail)]))
      this._stmt(put).run(key, next)
      return size
    })
  },

  getRange(key, start, end) {
    const first = Number(integer(start))
    const last = Number(integer(end))
    const bytes = Buffer.from(this.get(key) ?? "")
    if (first < 0 && last < 0 && first > last) return ""
    const from = first < 0 ? Math.max(0, bytes.length + first) : first
    const to = last < 0 ? Math.max(0, bytes.length + last) : last
    return storedValue(bytes.subarray(from, to + 1))
  },

  setRange(key, offset, value) {
    key = storedValue(key)
    const pos = Number(integer(offset))
    const bytes = Buffer.from(storedValue(value))
    if (pos < 0) throw new RangeError("ERR offset is out of range")
    return this._tx(() => {
      const old = this.get(key) ?? ""
      const length = Buffer.byteLength(old)
      if (!bytes.length) return length
      if (pos + bytes.length > 512 * 1024 * 1024) throw new RangeError("ERR string exceeds maximum allowed size (proto-max-bulk-len)")
      const next = Buffer.alloc(Math.max(length, pos + bytes.length))
      if (typeof old === "string") next.write(old)
      else old.copy(next)
      bytes.copy(next, pos)
      this._stmt(put).run(key, storedValue(next))
      return next.length
    })
  },

  getEx(key, ...args) {
    key = storedValue(key)
    const opts = parseOptions(args, ["PERSIST"], expiryUnits)
    if (opts.EXAT instanceof Date) opts.EXAT = Math.floor(opts.EXAT.getTime() / 1000)
    if (opts.PXAT instanceof Date) opts.PXAT = opts.PXAT.getTime()
    const time = expiry(opts, "getex")
    if (!opts.PERSIST && time == null) return this.get(key)
    return this._tx(() => {
      const state = this._state(key, "string")
      if (!state) return null
      if (opts.PERSIST) this._stmt("DELETE FROM redis_expires WHERE key = ?").run(key)
      else if (time <= Date.now()) this._purge(key)
      else this._expireAt(key, time)
      return state.value
    })
  },

  set(key, value, ...args) {
    key = storedValue(key)
    const opts = args.length === 1 && typeof args[0] === "number" ? { EX: args[0] } : parseOptions(args, ["NX", "XX", "GET", "KEEPTTL"], expiryUnits)
    const time = args.length ? expiry(opts) : null
    return this._tx(() => {
      const state = this._state(key, opts.GET ? "string" : undefined)
      const old = state?.value ?? null
      if ((opts.NX && state) || (opts.XX && !state)) return old
      // 同类型覆盖直接更新字符串，只有跨类型写入才需要清空旧数据。
      if (state && state.kind !== "string") this._purge(key, opts.KEEPTTL || time != null)
      else if (state?.expires_at != null && !opts.KEEPTTL && time == null) this._stmt("DELETE FROM redis_expires WHERE key = ?").run(key)
      this._stmt(put).run(key, storedValue(value))
      if (time != null) this._expireAt(key, time)
      return opts.GET ? old : "OK"
    })
  },

  setEx(key, seconds, value) {
    return this.set(key, value, { EX: seconds })
  },

  setNX(key, value) {
    return this.set(key, value, { NX: true }) === "OK"
  },

  pSetEx(key, ms, value) {
    return this.set(key, value, { PX: ms })
  },

  mGet(...keys) {
    const list = keys.flat().map(storedValue)
    // 按输入索引返回，缺失、过期或非字符串的键都保留空位。
    return this._stmt(
      `SELECT v.value FROM ${nameTable} AS k
      LEFT JOIN redis_kv AS v ON v.key = k.value
        AND NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = v.key AND e.expires_at <= ?)
      ORDER BY k.key`,
    )
      .pluck()
      .all(jsonNames(list), Date.now())
  },

  mSet(...args) {
    return this._setMany(args, false)
  },

  mSetNX(...args) {
    return this._setMany(args, true)
  },

  _setMany(args, nx) {
    const entries = pairs(args)
    if (!entries.length) throw new TypeError("Redis 兼容层：MSET 至少需要一个键值对")
    return this._tx(() => {
      if (nx && entries.some(([key]) => this._state(storedValue(key)))) return false
      for (const [key, value] of entries) this.set(key, value)
      return nx ? true : "OK"
    })
  },

  type(key) {
    return this._state(storedValue(key))?.kind ?? "none"
  },

  dbSize() {
    return this._stmt(`SELECT count(*) FROM (${KEY_UNION}) AS k WHERE NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = k.key AND e.expires_at <= @now)`).pluck().get({ now: Date.now() })
  },

  rename(source, target) {
    return this._rename(storedValue(source), storedValue(target), false)
  },

  renameNX(source, target) {
    return this._rename(storedValue(source), storedValue(target), true)
  },

  _rename(source, target, nx) {
    return this._tx(() => {
      const state = this._state(source)
      if (!state) throw new Error("ERR no such key")
      if (sameName(source, target)) return nx ? false : "OK"
      if (this._state(target)) {
        if (nx) return false
        this._purge(target)
      }
      this._stmt(`UPDATE ${TABLES[state.kind]} SET key = ? WHERE key = ?`).run(target, source)
      if (state.expires_at != null) this._stmt("UPDATE redis_expires SET key = ? WHERE key = ?").run(target, source)
      return nx ? true : "OK"
    })
  },

  exists(...keys) {
    let count = 0
    for (const key of keys.flat()) if (this._state(storedValue(key))) count++
    return count
  },

  unlink(...keys) {
    return this.del(...keys)
  },

  del(...keys) {
    const list = [...new Set(keys.flat().map(storedValue))]
    if (!list.length) return 0

    return this._tx(() => {
      if (list.length <= 2) {
        let n = 0
        for (const key of list) {
          if (!this._state(key)) continue
          this._purge(key)
          n++
        }
        return n
      }

      const json = jsonNames(list)
      const now = Date.now()
      const existing = new Set()
      for (const table of TABLE_LIST) {
        const live = table === TABLES.hash ? "AND (t.expires_at IS NULL OR t.expires_at>@now)" : ""
        for (const { key } of this._stmt(`SELECT DISTINCT key FROM ${table} AS t WHERE key IN (SELECT value FROM ${nameTableNamed}) ${live} AND NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key=t.key AND e.expires_at<=@now)`).all({ json, now })) existing.add(key)
      }
      for (const table of TABLE_LIST) this._stmt(`DELETE FROM ${table} WHERE key IN (SELECT value FROM ${nameTable})`).run(json)
      this._stmt(`DELETE FROM redis_expires WHERE key IN (SELECT value FROM ${nameTable})`).run(json)
      return existing.size
    })
  },

  incr(key) {
    return this.incrBy(key, 1)
  },

  decr(key) {
    return this.incrBy(key, -1)
  },

  decrBy(key, decrement) {
    return this.incrBy(key, -integer(decrement))
  },

  incrBy(key, increment) {
    return this._increment(key, increment, incrementValue)
  },

  incrByFloat(key, increment) {
    return this._increment(key, increment, incrementFloat)
  },

  _increment(key, increment, add) {
    key = storedValue(key)
    return this._tx(() => {
      const next = add(this.get(key), increment)
      this._stmt(put).run(key, String(next))
      return next
    })
  },

  expire(key, seconds, ...args) {
    return this._setExpiry(key, Date.now() + milliseconds(seconds, 1000), args)
  },

  pExpire(key, ms, ...args) {
    return this._setExpiry(key, Date.now() + milliseconds(ms, 1), args)
  },

  expireAt(key, timestamp, ...args) {
    const seconds = timestamp instanceof Date ? Math.floor(timestamp.getTime() / 1000) : timestamp
    return this._setExpiry(key, milliseconds(seconds, 1000), args)
  },

  pExpireAt(key, timestamp, ...args) {
    return this._setExpiry(key, milliseconds(timestamp instanceof Date ? timestamp.getTime() : timestamp, 1), args)
  },

  _setExpiry(key, time, args) {
    key = storedValue(key)
    if (!Number.isSafeInteger(time)) throw new RangeError("Redis 兼容层：过期时间超出有效范围")
    const { NX, XX, GT, LT } = parseOptions(args, ["NX", "XX", "GT", "LT"])
    if ((NX && (XX || GT || LT)) || (GT && LT)) throw new TypeError("Redis 兼容层：过期条件冲突")
    return this._tx(() => {
      const state = this._state(key)
      if (!state) return false
      const current = state.expires_at
      if ((NX && current != null) || (XX && current == null) || (GT && time <= (current ?? Infinity)) || (LT && time >= (current ?? Infinity))) return false
      if (time <= Date.now()) this._purge(key)
      else this._expireAt(key, time)
      return true
    })
  },

  persist(key) {
    key = storedValue(key)
    return this._tx(() => {
      if (this._state(key)?.expires_at == null) return false
      return this._stmt("DELETE FROM redis_expires WHERE key = ?").run(key).changes > 0
    })
  },

  pExpireTime(key) {
    const state = this._state(storedValue(key))
    return state ? (state.expires_at ?? -1) : -2
  },

  expireTime(key) {
    const time = this.pExpireTime(key)
    return time < 0 ? time : Math.round(time / 1000)
  },

  pTTL(key) {
    const time = this.pExpireTime(key)
    return time < 0 ? time : Math.max(0, time - Date.now())
  },

  ttl(key) {
    const ms = this.pTTL(key)
    return ms < 0 ? ms : Math.round(ms / 1000)
  },

  save() {
    const db = this._getDb()
    if (!db.inTransaction && !db.memory) db.pragma("wal_checkpoint(PASSIVE)")
    return "OK"
  },

  ping(msg) {
    return msg ?? "PONG"
  },
}
