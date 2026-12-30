import { rangeParams } from "./values.js"

function parseScore(value) {
  const text = String(value)
  if (/^[+-]?inf(?:inity)?$/i.test(text)) return text.startsWith("-") ? -Infinity : Infinity
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text))) throw new TypeError("Redis 兼容层：有序集合分数无效")
  return Number(text)
}

/** 查询、计数、删除共用边界规则，只有固定的比较运算符进入 SQL。 */
function scoreRange(min, max) {
  const lo = String(min)
  const hi = String(max)
  const left = lo.startsWith("(")
  const right = hi.startsWith("(")
  return {
    where: `score ${left ? ">" : ">="} ? AND score ${right ? "<" : "<="} ?`,
    bounds: [parseScore(left ? lo.slice(1) : lo), parseScore(right ? hi.slice(1) : hi)],
  }
}

export default {
  /** v4 形态：zAdd(key, {score, value}) 或 zAdd(key, [{score, value}, ...])
   *  score 可 string 可 number
   *  @returns {number} 新增成员数 */
  zAdd(key, members) {
    key = String(key)
    const list = Array.isArray(members) ? members : [members]

    return this._tx(() => {
      this._state(key, "zset")
      let added = 0
      for (const m of list) {
        const member = String(m.value)
        const score = parseScore(m.score)

        const exists = this._stmt("SELECT 1 FROM redis_zset WHERE key = ? AND member = ?").get(key, member)
        this._stmt("INSERT INTO redis_zset (key, member, score) VALUES (?, ?, ?) ON CONFLICT(key, member) DO UPDATE SET score = excluded.score").run(key, member, score)
        if (!exists) added++
      }
      return added
    })
  },

  /** 按排名取成员，支持负索引
   *  @returns {string[]} */
  zRange(key, start, stop) {
    return this._zRangeRows(key, start, stop).map(r => r.member)
  },

  /** @returns {{value: string, score: number}[]} */
  zRangeWithScores(key, start, stop) {
    return this._zRangeRows(key, start, stop).map(r => ({ value: r.member, score: r.score }))
  },

  /** 默认闭区间，数值前加左括号表示排除端点。
   *  @returns {string[]} */
  zRangeByScore(key, min, max) {
    return this._zScoreRows(key, min, max).map(r => r.member)
  },

  /** @returns {{value: string, score: number}[]} */
  zRangeByScoreWithScores(key, min, max) {
    return this._zScoreRows(key, min, max).map(r => ({ value: r.member, score: r.score }))
  },

  /** @returns {number|null} 必须是数字，调用方用它做真值判断与算术 */
  zScore(key, member) {
    key = String(key)
    if (!this._state(key, "zset")) return null
    const row = this._stmt("SELECT score FROM redis_zset WHERE key = ? AND member = ?").get(key, String(member))
    return row ? row.score : null
  },

  /** 从高到低的名次，0 起算
   *  @returns {number|null} 必须是 number|null —— 调用方用 lodash.isNumber 判断，
   *  返回字符串会让后续 rank + 1 变成字符串拼接 */
  zRevRank(key, member) {
    key = String(key)
    member = String(member)
    if (!this._state(key, "zset")) return null

    const row = this._stmt("SELECT score FROM redis_zset WHERE key = ? AND member = ?").get(key, member)
    if (!row) return null
    return this._stmt("SELECT count(*) AS c FROM redis_zset WHERE key = ? AND (score > ? OR (score = ? AND member > ?))").get(key, row.score, row.score, member).c
  },

  zRem(key, ...members) {
    return this._removeMembers(String(key), "zset", members)
  },

  zRemRangeByScore(key, min, max) {
    key = String(key)
    const { where, bounds } = scoreRange(min, max)
    return this._tx(() => {
      const state = this._state(key, "zset")
      if (!state) return 0
      const removed = this._stmt(`DELETE FROM redis_zset WHERE key = ? AND ${where}`).run(key, ...bounds).changes
      if (removed && state.expires_at != null) this._pruneIfEmpty(key, "zset")
      return removed
    })
  },

  zCount(key, min, max) {
    key = String(key)
    const { where, bounds } = scoreRange(min, max)
    if (!this._state(key, "zset")) return 0
    return this._stmt(`SELECT count(*) AS c FROM redis_zset WHERE key = ? AND ${where}`).get(key, ...bounds).c
  },

  _zRangeRows(key, start, stop) {
    key = String(key)
    if (!this._state(key, "zset")) return []
    const { reverse, limit, offset } = rangeParams(start, stop, () => this._stmt("SELECT count(*) AS c FROM redis_zset WHERE key = ?").get(key).c)
    const order = reverse ? "score DESC, member DESC" : "score, member"
    const rows = this._stmt(`SELECT member, score FROM redis_zset WHERE key = ? ORDER BY ${order} LIMIT ? OFFSET ?`).all(key, limit, offset)
    return reverse ? rows.reverse() : rows
  },

  _zScoreRows(key, min, max) {
    key = String(key)
    const { where, bounds } = scoreRange(min, max)
    if (!this._state(key, "zset")) return []
    return this._stmt(`SELECT member, score FROM redis_zset WHERE key = ? AND ${where} ORDER BY score, member`).all(key, ...bounds)
  },
}
