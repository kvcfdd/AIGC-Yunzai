import { integer, popCount, storedValue, sameName, nameId, jsonNames, nameTable } from "./values.js"

/** 收集成员参数：兼容 v4 的标量/数组形态，以及旧式多参数散写 */
function memberList(args) {
  return args.flat().map(storedValue)
}

export default {
  /** v4 形态：sAdd(key, member) 或 sAdd(key, [m1, m2])
   *  @returns {number} 新增成员数 */
  sAdd(key, ...members) {
    key = storedValue(key)
    return this._tx(() => {
      this._state(key, "set")
      const st = this._stmt("INSERT INTO redis_set (key, member) VALUES (?, ?) ON CONFLICT(key, member) DO NOTHING")
      let added = 0
      for (const member of memberList(members)) added += st.run(key, member).changes
      return added
    })
  },

  /** @returns {number} 删除的成员数 */
  sRem(key, ...members) {
    return this._removeMembers(storedValue(key), "set", members)
  },

  /** 成员顺序在 Redis 中不保证，这里按字典序稳定返回
   *  @returns {string[]} */
  sMembers(key) {
    key = storedValue(key)
    if (!this._state(key, "set")) return []
    return this._stmt("SELECT member FROM redis_set WHERE key = ? ORDER BY member ASC")
      .all(key)
      .map(r => r.member)
  },

  /** @returns {boolean} v4 语义是布尔值 */
  sIsMember(key, member) {
    key = storedValue(key)
    if (!this._state(key, "set")) return false
    return !!this._stmt("SELECT 1 FROM redis_set WHERE key = ? AND member = ?").get(key, storedValue(member))
  },

  smIsMember(key, ...args) {
    key = storedValue(key)
    const members = memberList(args)
    if (!this._state(key, "set")) return members.map(() => false)
    return this._stmt(`SELECT EXISTS (SELECT 1 FROM redis_set WHERE key = ? AND member = m.value) FROM ${nameTable} AS m ORDER BY m.key`).pluck().all(key, jsonNames(members)).map(Boolean)
  },

  sMove(source, target, member) {
    source = storedValue(source)
    target = storedValue(target)
    member = storedValue(member)
    return this._tx(() => {
      if (sameName(source, target)) return this.sIsMember(source, member)
      if (!this._state(source, "set")) return false
      this._state(target, "set")
      if (!this.sRem(source, member)) return false
      this.sAdd(target, member)
      return true
    })
  },

  sRandMember(key, count) {
    key = storedValue(key)
    const n = count === undefined ? 1 : Number(integer(count))
    if (!Number.isSafeInteger(n) || n < -0xffffffff) throw new RangeError("Redis 兼容层：抽取数量超出范围")
    if (n < 0) {
      const members = this.sMembers(key)
      if (!members.length) return []
      return Array.from({ length: -n }, () => members[Math.floor(Math.random() * members.length)])
    }
    if (!this._state(key, "set") || !n) return count === undefined ? null : []
    const picked = this._stmt("SELECT member FROM redis_set WHERE key = ? ORDER BY random() LIMIT ?").pluck().all(key, n)
    return count === undefined ? picked[0] : picked
  },

  sRandMemberCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定抽取数量")
    return this.sRandMember(key, count)
  },

  sPop(key, count) {
    if (count !== undefined) popCount(count)
    return this._tx(() => {
      const picked = this.sRandMember(key, count)
      if (picked != null) this.sRem(key, picked)
      return picked
    })
  },

  sPopCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定弹出数量")
    return this.sPop(key, count)
  },

  sInter(...keys) {
    return this._setOperation("inter", keys)
  },

  sInterCard(keys, limit = 0) {
    const cap = popCount(limit?.LIMIT ?? limit?.limit ?? limit)
    const { unique } = this._prepareKeys([keys])
    const count = this._stmt(`SELECT count(*) FROM (SELECT member FROM redis_set WHERE key IN (SELECT value FROM ${nameTable}) GROUP BY member HAVING count(*) >= ? LIMIT ?)`)
      .pluck()
      .get(jsonNames([...unique.values()]), unique.size, cap || -1)
    return count
  },
  sInterStore(dest, ...keys) {
    return this._storeSet(dest, "inter", keys)
  },
  sUnionStore(dest, ...keys) {
    return this._storeSet(dest, "union", keys)
  },
  sDiffStore(dest, ...keys) {
    return this._storeSet(dest, "diff", keys)
  },
  _storeSet(dest, op, keys) {
    return this._tx(() => {
      const members = this._setOperation(op, keys)
      this._purge(storedValue(dest))
      return members.length ? this.sAdd(dest, members) : 0
    })
  },

  sUnion(...keys) {
    return this._setOperation("union", keys)
  },

  sDiff(...keys) {
    return this._setOperation("diff", keys)
  },

  _prepareKeys(args) {
    const keys = memberList(args)
    if (!keys.length) throw new TypeError("Redis 兼容层：至少需要一个集合键")
    const unique = new Map(keys.map(k => [nameId(k), k]))
    for (const key of unique.values()) this._state(key, "set")
    return { keys, unique }
  },

  _setOperation(op, args) {
    const { keys, unique } = this._prepareKeys(args)
    // 差集保留后续参数中的同名源键，交集按不同键的数量判断。
    if (op === "diff") {
      return this._stmt(`SELECT member FROM redis_set WHERE key = ? EXCEPT SELECT member FROM redis_set WHERE key IN (SELECT value FROM ${nameTable}) ORDER BY member`)
        .pluck()
        .all(keys[0], jsonNames(keys.slice(1)))
    }
    const sql = `SELECT member FROM redis_set WHERE key IN (SELECT value FROM ${nameTable}) GROUP BY member HAVING count(*) >= ? ORDER BY member`
    return this._stmt(sql)
      .pluck()
      .all(jsonNames([...unique.values()]), op === "inter" ? unique.size : 1)
  },

  /** @returns {number} */
  sCard(key) {
    key = storedValue(key)
    if (!this._state(key, "set")) return 0
    return this._stmt("SELECT count(*) AS c FROM redis_set WHERE key = ?").get(key).c
  },
}
