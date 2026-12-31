import { integer, isRecord, pairs, parseOptions, popCount, rangeParams, storedValue, jsonNames, nameTable } from "./values.js"

function parseScore(value) {
  if (typeof value === "number" && !Number.isNaN(value)) return value
  const text = String(value)
  if (/^[+-]?inf(?:inity)?$/i.test(text)) return text.startsWith("-") ? -Infinity : Infinity
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text))) throw new TypeError("Redis 兼容层：有序集合分数无效")
  return Number(text)
}

/** 查询、计数、删除共用边界规则，只有固定的比较运算符进入 SQL。 */
function scoreRange(min, max) {
  if (typeof min !== "number") min = String(min)
  if (typeof max !== "number") max = String(max)
  const left = typeof min === "string" && min.startsWith("(")
  const right = typeof max === "string" && max.startsWith("(")
  return {
    where: `score ${left ? ">" : ">="} ? AND score ${right ? "<" : "<="} ?`,
    bounds: [parseScore(left ? min.slice(1) : min), parseScore(right ? max.slice(1) : max)],
  }
}

/** 字典范围只绑定成员值，左右边界分别支持开区间和闭区间。 */
function lexRange(min, max) {
  const clauses = []
  const bounds = []
  for (const [value, lower] of [
    [Buffer.from(storedValue(min)), true],
    [Buffer.from(storedValue(max)), false],
  ]) {
    const prefix = String.fromCharCode(value[0])
    if (value.length === 1 && (prefix === "-" || prefix === "+")) {
      if (lower !== (prefix === "-")) clauses.push("0")
      continue
    }
    if (prefix !== "(" && prefix !== "[") throw new TypeError("ERR min or max not valid string range item for lex")
    clauses.push(`CAST(member AS BLOB) ${lower ? ">" : "<"}${prefix === "[" ? "=" : ""} ?`)
    bounds.push(value.slice(1))
  }
  return { where: clauses.join(" AND ") || "1", bounds }
}

function byScore(options, reverse = false) {
  const opts = parseOptions([options], ["REV"], ["LIMIT"])
  return { ...opts, BY: "SCORE", REV: reverse || opts.REV }
}

export default {
  /** 默认统计新增成员，CH 也统计改分，INCR 返回新分数或 null。 */
  zAdd(key, members, ...args) {
    key = storedValue(key)
    let list
    if (Array.isArray(members) || isRecord(members)) {
      list = Array.isArray(members) ? members : [members]
    } else {
      list = pairs([members, ...args]).map(([score, value]) => ({ score, value }))
      args = []
    }
    const { NX, XX, GT, LT, INCR, CH } = parseOptions(args, ["NX", "XX", "GT", "LT", "INCR", "CH"])
    if ((NX && (XX || GT || LT)) || (GT && LT)) throw new TypeError("Redis 兼容层：ZADD 条件冲突")
    if (INCR && list.length !== 1) throw new TypeError("Redis 兼容层：INCR 只能指定一个成员")

    return this._tx(() => {
      this._state(key, "zset")
      const read = this._stmt("SELECT score FROM redis_zset WHERE key = ? AND member = ?")
      const write = this._stmt("INSERT INTO redis_zset (key, member, score) VALUES (?, ?, ?) ON CONFLICT(key, member) DO UPDATE SET score = excluded.score")
      let count = 0
      for (const m of list) {
        if (m?.value == null) throw new TypeError("Redis 兼容层：缺少有序集合成员")
        const member = storedValue(m.value)
        const input = parseScore(m.score)
        const previous = read.get(key, member)?.score
        if (previous == null ? XX : NX) continue
        const score = INCR ? (previous ?? 0) + input : input
        if (Number.isNaN(score)) throw new TypeError("Redis 兼容层：分数累加结果无效")
        if (previous != null && ((GT && score <= previous) || (LT && score >= previous))) continue
        if (score !== previous) {
          write.run(key, member, score)
          if (previous == null || CH) count++
        }
        if (INCR) return score
      }
      return INCR ? null : count
    })
  },

  zIncrBy(key, increment, member) {
    return this.zAdd(key, { score: increment, value: member }, { INCR: true })
  },

  zCard(key) {
    key = storedValue(key)
    if (!this._state(key, "zset")) return 0
    return this._stmt("SELECT count(*) FROM redis_zset WHERE key = ?").pluck().get(key)
  },

  zRange(key, start, stop, options) {
    return this._zRangeRows(key, start, stop, options).map(r => r.member)
  },

  zRangeWithScores(key, start, stop, options) {
    return this._zRangeRows(key, start, stop, options, true).map(r => ({ value: r.member, score: r.score }))
  },

  zRangeByLex(key, min, max, options) {
    return this.zRange(key, min, max, { ...parseOptions([options], [], ["LIMIT"]), BY: "LEX" })
  },

  zRevRangeByLex(key, max, min, options) {
    return this.zRange(key, max, min, { ...parseOptions([options], [], ["LIMIT"]), BY: "LEX", REV: true })
  },

  zRevRange(key, start, stop) {
    return this.zRange(key, start, stop, { REV: true })
  },

  zRevRangeWithScores(key, start, stop) {
    return this.zRangeWithScores(key, start, stop, { REV: true })
  },

  zRangeByScore(key, min, max, options) {
    return this.zRange(key, min, max, byScore(options))
  },

  zRangeByScoreWithScores(key, min, max, options) {
    return this.zRangeWithScores(key, min, max, byScore(options))
  },

  zRevRangeByScore(key, max, min, options) {
    return this.zRange(key, max, min, byScore(options, true))
  },

  zRevRangeByScoreWithScores(key, max, min, options) {
    return this.zRangeWithScores(key, max, min, byScore(options, true))
  },

  /** @returns {number|null} 必须是数字，调用方用它做真值判断与算术 */
  zScore(key, member) {
    key = storedValue(key)
    if (!this._state(key, "zset")) return null
    const row = this._stmt("SELECT score FROM redis_zset WHERE key = ? AND member = ?").get(key, storedValue(member))
    return row ? row.score : null
  },

  zmScore(key, ...members) {
    key = storedValue(key)
    const list = members.flat().map(storedValue)
    if (!this._state(key, "zset")) return list.map(() => null)
    return this._stmt(`SELECT z.score FROM ${nameTable} AS m LEFT JOIN redis_zset AS z ON z.key = ? AND z.member = m.value ORDER BY m.key`).pluck().all(jsonNames(list), key)
  },

  zRank(key, member) {
    return this._rank(key, member, false)
  },
  zRankWithScore(key, member) {
    return this._rankWithScore(key, member, false)
  },
  zRevRankWithScore(key, member) {
    return this._rankWithScore(key, member, true)
  },
  _rankWithScore(key, member, reverse) {
    const rank = this._rank(key, member, reverse)
    return rank == null ? null : { rank, score: this.zScore(key, member) }
  },

  zRevRank(key, member) {
    return this._rank(key, member, true)
  },

  /** 同分时将 TEXT 和 BLOB 都按原始字节比较，排名与范围查询使用相同顺序。 */
  _rank(key, member, reverse) {
    key = storedValue(key)
    member = storedValue(member)
    const score = this.zScore(key, member)
    if (score == null) return null
    return this._stmt(`SELECT count(*) FROM redis_zset WHERE key = ? AND (score, CAST(member AS BLOB)) ${reverse ? ">" : "<"} (?, CAST(? AS BLOB))`)
      .pluck()
      .get(key, score, member)
  },

  zRem(key, ...members) {
    return this._removeMembers(storedValue(key), "zset", members)
  },

  zPopMin(key, count) {
    return this._zPop(key, false, count)
  },

  zPopMax(key, count) {
    return this._zPop(key, true, count)
  },

  zPopMinCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定弹出数量")
    return this._zPop(key, false, count)
  },

  zPopMaxCount(key, count) {
    if (count == null) throw new TypeError("Redis 兼容层：需要指定弹出数量")
    return this._zPop(key, true, count)
  },

  _zPop(key, max, count) {
    key = storedValue(key)
    const limit = count === undefined ? 1 : popCount(count)
    return this._tx(() => {
      const state = this._state(key, "zset")
      if (!state || !limit) return count === undefined ? null : []
      const order = max ? "score DESC, CAST(member AS BLOB) DESC" : "score, CAST(member AS BLOB)"
      const rows = this._stmt(`SELECT member AS value, score FROM redis_zset WHERE key = ? ORDER BY ${order} LIMIT ?`).all(key, limit)
      const last = rows.at(-1)
      this._stmt(`DELETE FROM redis_zset WHERE key = ? AND (score, CAST(member AS BLOB)) ${max ? ">=" : "<="} (?, CAST(? AS BLOB))`).run(key, last.score, last.value)
      if (state.expires_at != null) this._pruneIfEmpty(key, "zset")
      return count === undefined ? rows[0] : rows
    })
  },

  zRemRangeByRank(key, start, stop) {
    key = storedValue(key)
    return this._tx(() => {
      const { reverse, limit, offset } = rangeParams(start, stop, () => this.zCard(key))
      const state = this._state(key, "zset")
      if (!state) return 0
      const order = reverse ? "score DESC, CAST(member AS BLOB) DESC" : "score, CAST(member AS BLOB)"
      const range = `SELECT member FROM redis_zset WHERE key = ? ORDER BY ${order} LIMIT ? OFFSET ?`
      const removed = this._stmt(`DELETE FROM redis_zset WHERE key = ? AND member IN (${range})`).run(key, key, limit, offset).changes
      if (removed && state.expires_at != null) this._pruneIfEmpty(key, "zset")
      return removed
    })
  },

  zRemRangeByScore(key, min, max) {
    return this._removeZRange(key, scoreRange(min, max))
  },

  zRemRangeByLex(key, min, max) {
    return this._removeZRange(key, lexRange(min, max))
  },

  _removeZRange(key, { where, bounds }) {
    key = storedValue(key)
    return this._tx(() => {
      const state = this._state(key, "zset")
      if (!state) return 0
      const removed = this._stmt(`DELETE FROM redis_zset WHERE key = ? AND ${where}`).run(key, ...bounds).changes
      if (removed && state.expires_at != null) this._pruneIfEmpty(key, "zset")
      return removed
    })
  },

  zCount(key, min, max) {
    return this._countZRange(key, scoreRange(min, max))
  },

  zLexCount(key, min, max) {
    return this._countZRange(key, lexRange(min, max))
  },

  _countZRange(key, { where, bounds }) {
    key = storedValue(key)
    if (!this._state(key, "zset")) return 0
    return this._stmt(`SELECT count(*) FROM redis_zset WHERE key = ? AND ${where}`)
      .pluck()
      .get(key, ...bounds)
  },

  /** 排名倒序时从另一端取负索引。分数区间直接交给 SQLite 索引过滤和分页。 */
  _zRangeRows(key, start, stop, options, withScores = false) {
    key = storedValue(key)
    const { BY, REV, LIMIT } = parseOptions([options], ["REV"], ["BY", "LIMIT"])
    const mode = String(BY ?? "").toUpperCase()
    if (BY != null && mode !== "SCORE" && mode !== "LEX") throw new TypeError("Redis 兼容层：ZRANGE 只支持按排名、分数或字典顺序查询")
    if (mode === "LEX" && withScores) throw new TypeError("ERR syntax error, WITHSCORES not supported in combination with BYLEX")
    if (LIMIT != null && !BY) throw new TypeError("Redis 兼容层：按排名查询不能使用 LIMIT")
    if (BY) {
      const range = mode === "LEX" ? lexRange : scoreRange
      const { where, bounds } = REV ? range(stop, start) : range(start, stop)
      const page = parseOptions([LIMIT], [], ["OFFSET", "COUNT"])
      const offset = Number(integer(page.OFFSET ?? 0))
      const count = Number(integer(page.COUNT ?? -1))
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(count)) throw new RangeError("Redis 兼容层：分页参数超出有效范围")
      if (!this._state(key, "zset") || offset < 0) return []
      const order = mode === "LEX" ? (REV ? "CAST(member AS BLOB) DESC" : "CAST(member AS BLOB)") : REV ? "score DESC, CAST(member AS BLOB) DESC" : "score, CAST(member AS BLOB)"
      return this._stmt(`SELECT member, score FROM redis_zset WHERE key = ? AND ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(key, ...bounds, count, offset)
    }
    const { reverse, limit, offset } = rangeParams(start, stop, () => this._stmt("SELECT count(*) AS c FROM redis_zset WHERE key = ?").get(key).c)
    if (!this._state(key, "zset")) return []
    const order = reverse !== Boolean(REV) ? "score DESC, CAST(member AS BLOB) DESC" : "score, CAST(member AS BLOB)"
    const rows = this._stmt(`SELECT member, score FROM redis_zset WHERE key = ? ORDER BY ${order} LIMIT ? OFFSET ?`).all(key, limit, offset)
    return reverse ? rows.reverse() : rows
  },
}
