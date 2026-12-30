import { rangeParams } from "./values.js"

/** 收集元素参数：兼容 v4 的标量/数组形态，以及旧式多参数散写 */
function elementList(args) {
  return args.flat().map(String)
}

export default {
  /** v4 形态：lPush(key, element) 或 lPush(key, [e1, e2])；多元素按 Redis 语义依次头插
   *  @returns {number} push 后的列表长度 */
  lPush(key, ...elements) {
    return this._push(key, elementList(elements), true)
  },

  /** @returns {number} push 后的列表长度 */
  rPush(key, ...elements) {
    return this._push(key, elementList(elements), false)
  },

  /** @returns {string|null} */
  lPop(key) {
    return this._pop(key, true)
  },

  /** @returns {string|null} */
  rPop(key) {
    return this._pop(key, false)
  },

  /** 闭区间，支持负索引，与 zRange 的索引规则一致
   *  @returns {string[]} */
  lRange(key, start, stop) {
    key = String(key)
    if (!this._state(key, "list")) return []

    const { reverse, limit, offset } = rangeParams(start, stop, () => this._len(key))
    const rows = this._stmt(`SELECT value FROM redis_list WHERE key = ? ORDER BY pos ${reverse ? "DESC" : "ASC"} LIMIT ? OFFSET ?`).all(key, limit, offset)
    if (reverse) rows.reverse()
    return rows.map(r => r.value)
  },

  /** @returns {number} */
  lLen(key) {
    key = String(key)
    if (!this._state(key, "list")) return 0
    return this._len(key)
  },

  /** 头插或尾插一批元素，返回新长度 */
  _push(key, list, head) {
    key = String(key)
    return this._tx(() => {
      this._state(key, "list")
      if (!list.length) return this._len(key)

      const edge = head ? this._stmt("SELECT min(pos) AS p FROM redis_list WHERE key = ?").get(key).p : this._stmt("SELECT max(pos) AS p FROM redis_list WHERE key = ?").get(key).p
      let pos = edge ?? 0
      const st = this._stmt("INSERT INTO redis_list (key, pos, value) VALUES (?, ?, ?)")
      for (const value of list) {
        pos += head ? -1 : 1
        st.run(key, pos, value)
      }
      return this._len(key)
    })
  },

  /** 弹出头部或尾部元素，空列表返回 null */
  _pop(key, head) {
    key = String(key)
    return this._tx(() => {
      const state = this._state(key, "list")
      if (!state) return null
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
