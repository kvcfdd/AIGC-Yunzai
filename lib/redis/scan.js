import { integer, parseOptions, storedValue, nameId } from "./values.js"
import { setImmediate } from "node:timers/promises"
import { globToRe, globPrefix, prefixEnd } from "./glob.js"
import { TABLES, TABLE_LIST } from "./schema.js"

/** 键与成员共用按名称向后查找的游标。前缀区分空名称、字符串 0 和结束标记。 */
function page(client, cursor, args, { kind, key, all = false } = {}) {
  const opts = parseOptions(args, [], kind ? ["MATCH", "COUNT"] : ["MATCH", "COUNT", "TYPE"])
  const pattern = storedValue(opts.MATCH ?? "*")
  const count = Math.min(Number(integer(opts.COUNT ?? 10)), 10000)
  if (count < 1) throw new RangeError("Redis 兼容层：SCAN 数量应为正整数")
  const after = cursor == null || cursor === 0 || cursor === "0" ? null : String(cursor).startsWith("b") ? Buffer.from(String(cursor).slice(1), "base64") : String(cursor).slice(1)
  const prefix = Buffer.isBuffer(pattern) ? "" : globPrefix(pattern)
  const end = prefixEnd(prefix)
  const column = kind === "hash" ? "field" : kind ? "member" : "key"
  const params = { count: all ? -1 : count + 1 }
  const type = String(opts.TYPE ?? "").toLowerCase()
  if (kind) {
    params.key = storedValue(key)
    if (!client._state(params.key, kind)) return { cursor: 0, rows: [] }
  } else {
    if (type && !Object.hasOwn(TABLES, type)) return { cursor: 0, rows: [] }
    params.now = Date.now()
  }

  const scalar = !kind || kind === "set"
  function read(start, exclusive, upper) {
    params.start = start
    if (upper != null) params.end = upper
    const range = `${column} ${exclusive ? ">" : ">="} @start${upper == null ? "" : ` AND ${column} < @end`}`
    let query
    if (kind) {
      const fields = kind === "hash" ? "field, value" : kind === "zset" ? "member, score" : "member"
      query = `SELECT ${fields} FROM ${TABLES[kind]} WHERE key = @key AND ${range}`
    } else {
      const live = "NOT EXISTS (SELECT 1 FROM redis_expires AS e WHERE e.key = t.key AND e.expires_at <= @now)"
      const select = table => `SELECT key FROM ${table} AS t WHERE ${range}${table === TABLES.hash ? " AND (t.expires_at IS NULL OR t.expires_at>@now)" : ""}`
      query = type ? `${select(TABLES[type])} GROUP BY key HAVING ${live}` : TABLE_LIST.map(table => `${select(table)} AND ${live}`).join(" UNION ")
    }
    const statement = client._stmt(`${query} ORDER BY ${column} LIMIT @count`)
    return scalar ? statement.pluck().all(params) : statement.all(params)
  }

  // SQLite 先排 TEXT，再排 BLOB。分段按索引取满一页，避免 OR 让每页都重排剩余行。
  const binary = Buffer.isBuffer(after)
  let rows = binary && end != null ? [] : read(after ?? prefix, after != null, end)
  if (end != null && (all || rows.length <= count)) {
    if (!all) params.count -= rows.length
    const upper = Buffer.from(prefix)
    upper[upper.length - 1]++
    rows = rows.concat(read(binary ? after : Buffer.from(prefix), binary, upper))
  }
  const more = !all && rows.length > count
  if (more) rows.pop()
  // 游标以实际扫描的最后一行推进，即使本页没有匹配项也能继续。
  const name = row => (scalar ? row : row[column])
  const last = more ? name(rows.at(-1)) : null
  const next = last == null ? 0 : Buffer.isBuffer(last) ? "b" + last.toString("base64") : ":" + last
  if (pattern === "*" || (end != null && pattern === prefix + "*" && (after == null || (binary ? after.indexOf(prefix) === 0 : after.startsWith(prefix))))) return { cursor: next, rows }
  const re = globToRe(nameId(pattern))
  return { cursor: next, rows: rows.filter(row => re.test(nameId(name(row)))) }
}

export const scanFields = { scan: "keys", hScan: "tuples", hScanNoValues: "keys", sScan: "members", zScan: "members" }

/** 每次只持有一页结果，按游标判断结束，页间允许其他消息继续处理。 */
export async function* iterate(client, method, args, check, convert) {
  let cursor = 0
  do {
    check?.()
    const result = method === "scan" ? client.scan(cursor, args[0]) : client[method](args[0], cursor, args[1])
    for (const item of result[scanFields[method]]) yield convert ? convert(item) : item
    cursor = result.cursor
    if (cursor !== 0) await setImmediate()
  } while (cursor !== 0)
}

const iterators = {}
for (const method of Object.keys(scanFields)) {
  iterators[method + "Iterator"] = function (...args) {
    return iterate(this, method, args)
  }
}

export default {
  ...iterators,
  hScanNoValues(key, cursor, ...args) {
    const result = page(this, cursor, args, { kind: "hash", key })
    return { cursor: result.cursor, keys: result.rows.map(row => row.field) }
  },

  keys(pattern = "*") {
    return page(this, 0, [{ MATCH: pattern }], { all: true }).rows
  },

  scan(cursor, ...args) {
    const result = page(this, cursor, args)
    return { cursor: result.cursor, keys: result.rows }
  },

  hScan(key, cursor, ...args) {
    const result = page(this, cursor, args, { kind: "hash", key })
    return { cursor: result.cursor, tuples: result.rows }
  },

  sScan(key, cursor, ...args) {
    const result = page(this, cursor, args, { kind: "set", key })
    return { cursor: result.cursor, members: result.rows }
  },

  zScan(key, cursor, ...args) {
    const result = page(this, cursor, args, { kind: "zset", key })
    return { cursor: result.cursor, members: result.rows.map(row => ({ value: row.member, score: row.score })) }
  },
}
