import { parseOptions, popCount, randomRows, randomCount, integer, storedValue, nameId, jsonNames, nameTable } from "./values.js"

function compare(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

/** 普通集合参与有序集合运算时，所有成员的分数都按 1 处理。 */
function members(client, key) {
  const type = client.type(key)
  if (type === "set") return client.sMembers(key).map(value => ({ value, score: 1 }))
  return client.zRangeWithScores(key, 0, -1)
}

function aggregate(client, op, keys, options) {
  const sources = [keys].flat().map(storedValue)
  if (!sources.length) throw new Error("ERR at least 1 input key is needed")
  const { WEIGHTS, AGGREGATE = "SUM" } = parseOptions([options], [], ["WEIGHTS", "AGGREGATE"])
  const mode = String(AGGREGATE).toUpperCase()
  if (!["SUM", "MIN", "MAX"].includes(mode) || (WEIGHTS && WEIGHTS.length !== sources.length)) throw new Error("ERR syntax error")
  const result = new Map()
  for (const [i, key] of sources.entries()) {
    const weight = Number(WEIGHTS?.[i] ?? 1)
    if (Number.isNaN(weight)) throw new Error("ERR weight value is not a float")
    const rows = members(client, key)
    if (op === "diff" && i) {
      for (const row of rows) result.delete(nameId(row.value))
      continue
    }
    for (const { value, score } of rows) {
      const prior = result.get(nameId(value))
      const weighted = score * weight || 0
      if (prior) {
        prior.score = mode === "MIN" ? Math.min(prior.score, weighted) : mode === "MAX" ? Math.max(prior.score, weighted) : prior.score + weighted || 0
        prior.hits++
      } else if (op !== "inter" || !i) result.set(nameId(value), { value, score: weighted, hits: 1 })
    }
  }
  return [...result.values()]
    .filter(r => op !== "inter" || r.hits === sources.length)
    .map(({ value, score }) => ({ value, score }))
    .sort((a, b) => a.score - b.score || compare(a.value, b.value))
}

function store(client, dest, read) {
  return client._tx(() => {
    const rows = read()
    client._purge(storedValue(dest))
    return rows.length ? client.zAdd(dest, rows) : 0
  })
}

function randomZMembers(client, key, count, withScores) {
  key = storedValue(key)
  const n = randomCount(count)
  if (!client._state(key, "zset") || !n) return []
  if (n < 0) {
    const rows = randomRows(client.zRangeWithScores(key, 0, -1), count)
    return withScores ? rows : rows.map(row => row.value)
  }
  const rows = client._stmt("SELECT member AS value, score FROM redis_zset WHERE key = ? ORDER BY random() LIMIT ?").all(key, n)
  return withScores ? rows : rows.map(row => row.value)
}

/** 先拆解模板，再按字节插入成员。成员中的箭头也是键名的一部分。 */
function lookup(client, pattern) {
  pattern = storedValue(pattern)
  if (pattern === "#") return value => value
  const star = pattern.indexOf("*")
  if (star < 0) return () => null
  const arrow = pattern.indexOf("->", star + 1)
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1, arrow < 0 ? undefined : arrow)
  const field = arrow < 0 ? null : pattern.slice(arrow + 2)
  return value => {
    const key = typeof pattern === "string" && typeof value === "string" ? prefix + value + suffix : Buffer.concat([Buffer.from(prefix), Buffer.from(value), Buffer.from(suffix)])
    const kind = client.type(key)
    if (field != null) return kind === "hash" ? client.hGet(key, field) : null
    return kind === "string" ? client.get(key) : null
  }
}

export default {
  zUnion(keys, options) {
    return this.zUnionWithScores(keys, options).map(r => r.value)
  },
  zUnionWithScores(keys, options) {
    return aggregate(this, "union", keys, options)
  },
  zInter(keys, options) {
    return this.zInterWithScores(keys, options).map(r => r.value)
  },
  zInterWithScores(keys, options) {
    return aggregate(this, "inter", keys, options)
  },
  zDiff(keys) {
    return this.zDiffWithScores(keys).map(r => r.value)
  },
  zDiffWithScores(keys) {
    return aggregate(this, "diff", keys)
  },
  zInterCard(keys, limit = 0) {
    const cap = popCount(limit?.LIMIT ?? limit?.limit ?? limit)
    const sources = [keys].flat().map(storedValue)
    if (!sources.length) throw new Error("ERR at least 1 input key is needed")
    const unique = new Map(sources.map(key => [nameId(key), key]))
    const setKeys = []
    const zsetKeys = []
    for (const key of unique.values()) {
      const kind = this.type(key)
      if (kind === "none") return 0
      if (kind === "set") setKeys.push(key)
      else if (kind === "zset") zsetKeys.push(key)
      else throw new TypeError(`WRONGTYPE 键类型为 ${kind}，需要 zset`)
    }
    const parts = []
    const params = []
    if (setKeys.length) {
      parts.push(`SELECT member FROM redis_set WHERE key IN (SELECT value FROM ${nameTable})`)
      params.push(jsonNames(setKeys))
    }
    if (zsetKeys.length) {
      parts.push(`SELECT member FROM redis_zset WHERE key IN (SELECT value FROM ${nameTable})`)
      params.push(jsonNames(zsetKeys))
    }
    const count = this._stmt(`SELECT count(*) FROM (SELECT member FROM (${parts.join(" UNION ALL ")}) GROUP BY member HAVING count(*) >= ${unique.size} LIMIT ${cap || -1})`)
      .pluck()
      .get(...params)
    return count
  },
  zUnionStore(dest, keys, opts) {
    return store(this, dest, () => this.zUnionWithScores(keys, opts))
  },
  zInterStore(dest, keys, opts) {
    return store(this, dest, () => this.zInterWithScores(keys, opts))
  },
  zDiffStore(dest, keys) {
    return store(this, dest, () => this.zDiffWithScores(keys))
  },
  zRangeStore(dest, source, min, max, opts) {
    return store(this, dest, () => this._zRangeRows(source, min, max, opts).map(({ member, score }) => ({ value: member, score })))
  },
  zRandMember(key) {
    return this.zRandMemberCount(key, 1)[0] ?? null
  },
  zRandMemberCount(key, count) {
    return randomZMembers(this, key, count, false)
  },
  zRandMemberCountWithScores(key, count) {
    return randomZMembers(this, key, count, true)
  },

  sort(key, options) {
    const { BY, GET, LIMIT, ALPHA, DIRECTION = "ASC" } = parseOptions([options], ["ALPHA"], ["BY", "GET", "LIMIT", "DIRECTION"])
    const direction = String(DIRECTION).toUpperCase()
    if (!["ASC", "DESC"].includes(direction)) throw new Error("ERR syntax error")
    const kind = this.type(key)
    let values = kind === "set" ? this.sMembers(key) : kind === "zset" ? this.zRange(key, 0, -1) : this.lRange(key, 0, -1)
    if (!BY || BY.includes("*")) {
      const read = BY && lookup(this, BY)
      const rows = values.map(value => {
        const weight = read ? read(value) : value
        const score = ALPHA ? (weight ?? "") : Number(weight ?? 0)
        if (Number.isNaN(score)) throw new Error("ERR One or more scores can't be converted into double")
        return { value, score }
      })
      rows.sort((a, b) => (ALPHA ? compare(a.score, b.score) : a.score - b.score) || compare(a.value, b.value))
      values = rows.map(r => r.value)
    }
    if (direction === "DESC") values.reverse()
    if (LIMIT) {
      const offset = Math.max(0, Number(integer(LIMIT.offset)))
      const count = Number(integer(LIMIT.count))
      values = values.slice(offset, count < 0 ? undefined : offset + count)
    }
    if (!GET) return values
    const readers = [GET].flat().map(pattern => lookup(this, pattern))
    return values.flatMap(value => readers.map(read => read(value)))
  },
  sortRo(key, options) {
    return this.sort(key, options)
  },
  sortStore(key, dest, options) {
    return this._tx(() => {
      const list = this.sort(key, options)
      this._purge(storedValue(dest))
      if (list.length)
        this.rPush(
          dest,
          list.map(v => v ?? ""),
        )
      return list.length
    })
  },
}
