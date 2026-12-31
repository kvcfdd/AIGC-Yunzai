import { incrementFloat, incrementValue, pairs, storedValue, randomRows, randomCount, integer, jsonNames, nameTable } from "./values.js"

const insert = "INSERT INTO redis_hash (key, field, value) VALUES (?, ?, ?) ON CONFLICT(key, field) DO NOTHING"

/** 哈希类命令 —— 经 Object.assign 挂到 RedisClient 原型 */
export default {
  hExpire(key, fields, seconds, mode) {
    return this._fieldTime(key, fields, 1000, false, seconds, mode)
  },
  hpExpire(key, fields, ms, mode) {
    return this._fieldTime(key, fields, 1, false, ms, mode)
  },
  hExpireAt(key, fields, date, mode) {
    return this._fieldTime(key, fields, 1000, true, date, mode)
  },
  hpExpireAt(key, fields, date, mode) {
    return this._fieldTime(key, fields, 1, true, date, mode)
  },
  hTTL(key, fields) {
    return this._fieldTime(key, fields, 1000, false)
  },
  hpTTL(key, fields) {
    return this._fieldTime(key, fields, 1, false)
  },
  hExpireTime(key, fields) {
    return this._fieldTime(key, fields, 1000, true)
  },
  hpExpireTime(key, fields) {
    return this._fieldTime(key, fields, 1, true)
  },
  hPersist(key, fields) {
    return this._fieldTime(key, fields, 1, false, null)
  },

  /** 逐字段返回状态。普通 HSET 清除该字段期限，数值累加沿用原期限。 */
  _fieldTime(key, fields, unit, absolute, value, mode) {
    key = storedValue(key)
    const names = [fields].flat().map(storedValue)
    if (!names.length) throw new Error("ERR Mandatory argument FIELDS is missing or not at the right position")
    const now = Date.now()
    const condition = String(mode ?? "").toUpperCase()
    if (!["", "NX", "XX", "LT", "GT"].includes(condition)) throw new Error("ERR syntax error")
    let time = null
    if (value != null) {
      const n = absolute && value instanceof Date ? Math.floor(value.getTime() / unit) : Number(integer(value))
      time = n * unit + (absolute ? 0 : now)
      if (n < 0 || !Number.isSafeInteger(time)) throw new Error("ERR invalid expire time, must be >= 0")
    }
    const run = () => {
      if (!this._state(key, "hash")) return names.map(() => -2)
      const read = this._stmt("SELECT expires_at FROM redis_hash WHERE key=? AND field=?")
      const remove = this._stmt("DELETE FROM redis_hash WHERE key=? AND field=?")
      const update = this._stmt("UPDATE redis_hash SET expires_at=? WHERE key=? AND field=?")
      const result = names.map(field => {
        const row = read.get(key, field)
        if (!row) return -2
        const old = row.expires_at
        if (value === undefined) return old == null ? -1 : Math.ceil((absolute ? old : old - now) / unit)
        if (value === null && old == null) return -1
        if ((condition === "NX" && old != null) || (condition === "XX" && old == null) || (condition === "GT" && time <= (old ?? Infinity)) || (condition === "LT" && time >= (old ?? Infinity))) return 0
        if (time != null && time <= now) {
          remove.run(key, field)
          return 2
        }
        update.run(time, key, field)
        return 1
      })
      if (result.includes(2)) this._pruneIfEmpty(key, "hash")
      return result
    }
    return value === undefined ? run() : this._tx(run)
  },
  hRandField(key) {
    return this.hRandFieldCount(key, 1)[0] ?? null
  },
  hRandFieldCount(key, count) {
    key = storedValue(key)
    const n = randomCount(count)
    if (!this._state(key, "hash") || !n) return []
    if (n < 0) return randomRows(this.hKeys(key), count)
    return this._stmt("SELECT field FROM redis_hash WHERE key = ? ORDER BY random() LIMIT ?").pluck().all(key, n)
  },
  hRandFieldCountWithValues(key, count) {
    const result = Object.create(null)
    for (const [field, value] of this._randomFields(key, count)) result[field] = value
    return result
  },
  _randomFields(key, count) {
    key = storedValue(key)
    const n = randomCount(count)
    if (!this._state(key, "hash") || !n) return []
    if (n < 0) return randomRows(this._hashPairs(key), count)
    return this._stmt("SELECT field, value FROM redis_hash WHERE key = ? ORDER BY random() LIMIT ?")
      .all(key, n)
      .map(row => [row.field, row.value])
  },
  /** 返回新增字段数，同一字段出现多次时保留最后的值。 */
  hSet(key, ...args) {
    key = storedValue(key)
    const entries = pairs(args)
    return this._tx(() => {
      this._state(key, "hash")
      const add = this._stmt(insert)
      const update = this._stmt("UPDATE redis_hash SET value = ?,expires_at=NULL WHERE key = ? AND field = ?")
      let added = 0
      for (const [f, v] of entries) {
        const field = storedValue(f)
        const value = storedValue(v)
        if (add.run(key, field, value).changes) added++
        else update.run(value, key, field)
      }
      return added
    })
  },

  hmSet(key, ...args) {
    this.hSet(key, ...args)
    return "OK"
  },

  hSetNX(key, field, value) {
    key = storedValue(key)
    return this._tx(() => {
      this._state(key, "hash")
      return this._stmt(insert).run(key, storedValue(field), storedValue(value)).changes > 0
    })
  },

  hExists(key, field) {
    key = storedValue(key)
    return !!this._state(key, "hash") && !!this._stmt("SELECT 1 FROM redis_hash WHERE key = ? AND field = ?").get(key, storedValue(field))
  },

  hLen(key) {
    key = storedValue(key)
    if (!this._state(key, "hash")) return 0
    return this._stmt("SELECT count(*) FROM redis_hash WHERE key = ?").pluck().get(key)
  },

  hStrLen(key, field) {
    return Buffer.byteLength(this.hGet(key, field) ?? "")
  },

  hKeys(key) {
    key = storedValue(key)
    if (!this._state(key, "hash")) return []
    return this._stmt("SELECT field FROM redis_hash WHERE key = ? ORDER BY field").pluck().all(key)
  },

  hVals(key) {
    key = storedValue(key)
    if (!this._state(key, "hash")) return []
    return this._stmt("SELECT value FROM redis_hash WHERE key = ? ORDER BY field").pluck().all(key)
  },

  hmGet(key, ...fields) {
    key = storedValue(key)
    const list = fields.flat()
    if (!this._state(key, "hash")) return list.map(() => null)
    const read = this._stmt("SELECT value FROM redis_hash WHERE key = ? AND field = ?")
    return list.map(field => read.get(key, storedValue(field))?.value ?? null)
  },

  /** @returns {string|null} */
  hGet(key, field) {
    key = storedValue(key)
    if (!this._state(key, "hash")) return null
    const row = this._stmt("SELECT value FROM redis_hash WHERE key = ? AND field = ?").get(key, storedValue(field))
    return row ? row.value : null
  },

  /** @returns {Object} v4 返回无原型对象（Object.create(null)），不能返回数组 */
  hGetAll(key) {
    const out = Object.create(null)
    for (const [field, value] of this._hashPairs(key)) out[field] = value
    return out
  },

  _hashPairs(key) {
    key = storedValue(key)
    if (!this._state(key, "hash")) return []
    return this._stmt("SELECT field, value FROM redis_hash WHERE key = ?")
      .all(key)
      .map(row => [row.field, row.value])
  },

  /** 整批 HGETALL 共用一次查询。按输入下标分配结果，重复键各自持有独立对象。 */
  _readHashes(keys) {
    const values = new Array(keys.length)
    const read = this._stmt(`SELECT k.key AS idx, h.field, h.value FROM ${nameTable} AS k
      CROSS JOIN redis_hash AS h ON h.key = k.value
      WHERE (h.expires_at IS NULL OR h.expires_at>?) AND NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = h.key AND e.expires_at <= ?)`)
    const now = Date.now()
    for (const row of read.iterate(jsonNames(keys), now, now)) {
      const hash = (values[row.idx] ??= Object.create(null))
      hash[row.field] = row.value
    }
    // 查不到字段的键可能已过期或属于另一类型，沿用单键校验。
    return keys.map((key, index) => values[index] ?? this.hGetAll(key))
  },

  /** 只将不存在的字段视为零，非整数和溢出保留原值。 */
  hIncrBy(key, field, increment = 1) {
    return this._hIncrement(key, field, increment, incrementValue)
  },

  hIncrByFloat(key, field, increment) {
    return this._hIncrement(key, field, increment, incrementFloat)
  },

  _hIncrement(key, field, increment, add) {
    key = storedValue(key)
    field = storedValue(field)
    return this._tx(() => {
      const next = add(this.hGet(key, field), increment)
      this._stmt("INSERT INTO redis_hash (key, field, value) VALUES (?, ?, ?) ON CONFLICT(key, field) DO UPDATE SET value = excluded.value").run(key, field, String(next))
      return next
    })
  },

  hDel(key, ...fields) {
    return this._removeMembers(storedValue(key), "hash", fields)
  },
}
