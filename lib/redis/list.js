import { integer, popCount, rangeParams, storedValue, parseOptions, sameName } from "./values.js"

/** 收集元素参数：兼容 v4 的标量/数组形态，以及旧式多参数散写 */
function elementList(args) {
  return args.flat().map(storedValue)
}

export default {
  lPushX(key, ...elements) {
    return this._push(key, elementList(elements), true, true)
  },
  rPushX(key, ...elements) {
    return this._push(key, elementList(elements), false, true)
  },

  lInsert(key, where, pivot, value) {
    key = storedValue(key)
    where = String(where).toUpperCase()
    if (where !== "BEFORE" && where !== "AFTER") throw new Error("ERR syntax error")
    return this._tx(() => {
      if (!this._state(key, "list")) return 0
      const row = this._stmt("SELECT pos FROM redis_list WHERE key=? AND value=? ORDER BY pos LIMIT 1").get(key, storedValue(pivot))
      if (!row) return -1
      const element = storedValue(value)
      const start = row.pos + (where === "AFTER" ? 1 : 0)
      // 两阶段平移尾部位置，避免逐行更新和复合主键冲突。
      const bounds = this._stmt("SELECT min(pos) AS min, max(pos) AS max FROM redis_list WHERE key=?").get(key)
      const offset = bounds.max - bounds.min + 2
      this._stmt("UPDATE redis_list SET pos=pos+? WHERE key=? AND pos>=?").run(offset, key, start)
      this._stmt("UPDATE redis_list SET pos=pos-?+1 WHERE key=? AND pos>?").run(offset, key, bounds.max)
      this._stmt("INSERT INTO redis_list (key,pos,value) VALUES (?,?,?)").run(key, start, element)
      return this._len(key)
    })
  },

  lPos(key, value, options) {
    return this._positions(key, value, undefined, options)
  },
  lPosCount(key, value, count, options) {
    return this._positions(key, value, popCount(count), options)
  },
  _positions(key, value, count, options) {
    key = storedValue(key)
    const opts = parseOptions([options], [], ["RANK", "MAXLEN"])
    const rank = Number(integer(opts.RANK ?? 1))
    if (!rank) throw new Error("ERR RANK can't be zero")
    const limit = popCount(opts.MAXLEN ?? 0)
    const found = []
    if (this._state(key, "list")) {
      const size = rank < 0 ? this._len(key) : 0
      const rows = this._stmt(`SELECT value=? AS hit FROM redis_list WHERE key=? ORDER BY pos ${rank < 0 ? "DESC" : "ASC"} LIMIT ?`).iterate(storedValue(value), key, limit || -1)
      let i = 0,
        skip = Math.abs(rank) - 1
      for (const row of rows) {
        if (row.hit && skip-- <= 0) {
          found.push(rank < 0 ? size - 1 - i : i)
          if (count == null || found.length === count) break
        }
        i++
      }
    }
    return count == null ? (found[0] ?? null) : found
  },

  /** v4 形态：lPush(key, element) 或 lPush(key, [e1, e2])；多元素按 Redis 语义依次头插
   *  @returns {number} push 后的列表长度 */
  lPush(key, ...elements) {
    return this._push(key, elementList(elements), true)
  },

  /** @returns {number} push 后的列表长度 */
  rPush(key, ...elements) {
    return this._push(key, elementList(elements), false)
  },

  lPop(key, count) {
    return this._pop(key, true, count)
  },

  rPop(key, count) {
    return this._pop(key, false, count)
  },

  lPopCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定弹出数量")
    return this._pop(key, true, count)
  },

  rPopCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定弹出数量")
    return this._pop(key, false, count)
  },

  /** 删除过的列表位置可能有空洞，非负索引从头数，负索引从尾数。 */
  _listAt(key, index) {
    const n = Number(integer(index))
    if (!this._state(key, "list") || !Number.isSafeInteger(n)) return null
    return this._stmt(`SELECT pos, value FROM redis_list WHERE key = ? ORDER BY pos ${n < 0 ? "DESC" : "ASC"} LIMIT 1 OFFSET ?`).get(key, n < 0 ? -n - 1 : n)
  },

  lIndex(key, index) {
    return this._listAt(storedValue(key), index)?.value ?? null
  },

  lSet(key, index, element) {
    key = storedValue(key)
    return this._tx(() => {
      const row = this._listAt(key, index)
      if (!row) throw new RangeError(this._state(key, "list") ? "ERR index out of range" : "ERR no such key")
      this._stmt("UPDATE redis_list SET value = ? WHERE key = ? AND pos = ?").run(storedValue(element), key, row.pos)
      return "OK"
    })
  },

  lTrim(key, start, stop) {
    key = storedValue(key)
    return this._tx(() => {
      const { reverse, limit, offset } = rangeParams(start, stop, () => this._len(key))
      const state = this._state(key, "list")
      if (!state) return "OK"
      if (limit === -1 && offset === 0) return "OK"
      const keep = `SELECT pos FROM redis_list WHERE key = ? ORDER BY pos ${reverse ? "DESC" : "ASC"} LIMIT ? OFFSET ?`
      this._stmt(`DELETE FROM redis_list WHERE key = ? AND pos NOT IN (${keep})`).run(key, key, limit, offset)
      if (state.expires_at != null) this._pruneIfEmpty(key, "list")
      return "OK"
    })
  },

  lRem(key, count, element) {
    key = storedValue(key)
    const n = Number(integer(count))
    return this._tx(() => {
      const state = this._state(key, "list")
      if (!state) return 0
      const limit = n && Number.isSafeInteger(n) ? Math.abs(n) : -1
      const matches = `SELECT pos FROM redis_list WHERE key = ? AND value = ? ORDER BY pos ${n < 0 ? "DESC" : "ASC"} LIMIT ?`
      const removed = this._stmt(`DELETE FROM redis_list WHERE key = ? AND pos IN (${matches})`).run(key, key, storedValue(element), limit).changes
      if (removed && state.expires_at != null) this._pruneIfEmpty(key, "list")
      return removed
    })
  },

  lMove(source, target, from, to) {
    source = storedValue(source)
    target = storedValue(target)
    from = String(from).toUpperCase()
    to = String(to).toUpperCase()
    if (!["LEFT", "RIGHT"].includes(from) || !["LEFT", "RIGHT"].includes(to)) throw new TypeError("Redis 兼容层：列表方向应为 LEFT 或 RIGHT")
    return this._tx(() => {
      if (!this._state(source, "list")) return null
      const dest = this._state(target, "list")
      if (sameName(source, target) && from === to) return this.lIndex(source, from === "LEFT" ? 0 : -1)
      const value = this._pop(source, from === "LEFT")
      if (value == null) return null
      this._insertList(target, [value], to === "LEFT")
      // 原地旋转单元素列表会暂时删空该键，需保留原到期时间。
      if (sameName(source, target) && dest?.expires_at != null) this._expireAt(target, dest.expires_at)
      return value
    })
  },

  rPopLPush(source, target) {
    return this.lMove(source, target, "RIGHT", "LEFT")
  },

  /** 闭区间，支持负索引，与 zRange 的索引规则一致
   *  @returns {string[]} */
  lRange(key, start, stop) {
    key = storedValue(key)
    const { reverse, limit, offset } = rangeParams(start, stop, () => this._len(key))
    if (!this._state(key, "list")) return []
    const rows = this._stmt(`SELECT value FROM redis_list WHERE key = ? ORDER BY pos ${reverse ? "DESC" : "ASC"} LIMIT ? OFFSET ?`).all(key, limit, offset)
    if (reverse) rows.reverse()
    return rows.map(r => r.value)
  },

  /** @returns {number} */
  lLen(key) {
    key = storedValue(key)
    if (!this._state(key, "list")) return 0
    return this._len(key)
  },

  /** 头插或尾插一批元素，返回新长度 */
  _push(key, list, head, existing = false) {
    key = storedValue(key)
    return this._tx(() => {
      if (!this._state(key, "list") && existing) return 0
      if (list.length) this._insertList(key, list, head)
      return this._len(key)
    })
  },

  /** 调用者在事务中完成类型检查。移动元素时只定位端点，避免统计整个目标列表。 */
  _insertList(key, list, head) {
    let pos =
      this._stmt(`SELECT ${head ? "min" : "max"}(pos) FROM redis_list WHERE key = ?`)
        .pluck()
        .get(key) ?? 0
    const insert = this._stmt("INSERT INTO redis_list (key, pos, value) VALUES (?, ?, ?)")
    for (const value of list) {
      pos += head ? -1 : 1
      insert.run(key, pos, value)
    }
  },

  /** 弹出头部或尾部元素，空列表返回 null */
  _pop(key, head, count) {
    key = storedValue(key)
    const limit = count === undefined ? 1 : popCount(count)
    return this._tx(() => {
      const state = this._state(key, "list")
      if (!state) return null
      if (limit === 0) return []
      if (count !== undefined) {
        const rows = this._stmt(`SELECT pos, value FROM redis_list WHERE key = ? ORDER BY pos ${head ? "ASC" : "DESC"} LIMIT ?`).all(key, limit)
        this._stmt(`DELETE FROM redis_list WHERE key = ? AND pos ${head ? "<=" : ">="} ?`).run(key, rows.at(-1).pos)
        if (state.expires_at != null) this._pruneIfEmpty(key, "list")
        return rows.map(row => row.value)
      }
      const row = this._stmt(`DELETE FROM redis_list WHERE key = ? AND pos = (SELECT ${head ? "min" : "max"}(pos) FROM redis_list WHERE key = ?) RETURNING value`).get(key, key)
      if (state.expires_at != null) this._pruneIfEmpty(key, "list")
      return row?.value ?? null
    })
  },

  /** 当前长度 */
  _len(key) {
    return this._stmt("SELECT count(*) AS c FROM redis_list WHERE key = ?").get(key).c
  },
}
