import { isUtf8 } from "node:buffer"

/** 命令参数只允许文本、数字、大整数和 Buffer，其余类型直接拒绝。 */
export function isScalar(value) {
  return typeof value === "string" || typeof value === "number" || typeof value === "bigint" || Buffer.isBuffer(value)
}

/** UTF-8 文本统一存为 TEXT。其余字节使用同一列的 BLOB 存储类型，避免解码时替换原始字节。 */
export function storedValue(value) {
  if (!isScalar(value)) throw new TypeError("Invalid argument type")
  return Buffer.isBuffer(value) && !isUtf8(value) ? value : String(value)
}

export function sameName(a, b) {
  return a === b || (Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b))
}

/** 按字节匹配通配符，JS 集合也使用这个表示按内容比较名称。 */
export function nameId(value) {
  return Buffer.from(value).toString("latin1")
}

/** 批量查询通过 json_each 绑定一个参数。仅二进制名称需要十六进制编码。 */
export function jsonNames(names) {
  return JSON.stringify(names.some(Buffer.isBuffer) ? names.map(value => (Buffer.isBuffer(value) ? { hex: value.toString("hex") } : value)) : names)
}

const nameTableSql = param => `(SELECT key,CASE WHEN type='object' THEN unhex(json_extract(value,'$.hex')) ELSE value END AS value FROM json_each(${param}))`
export const nameTable = nameTableSql("?")
export const nameTableNamed = nameTableSql("@json")

/** 兼容对象选项和命令行式参数，拒绝未知、重复或缺值的选项。 */
export function parseOptions(args, flags, fields = []) {
  const out = Object.create(null)
  const add = (name, value) => {
    const key = String(name).toUpperCase()
    if (key in out || (!flags.includes(key) && !fields.includes(key)) || (fields.includes(key) && value == null)) throw new TypeError(`Redis 兼容层：选项 ${key} 无效`)
    out[key] = value
  }
  if (args.length === 1 && args[0] == null) return out
  if (args.length === 1 && isRecord(args[0])) {
    for (const [name, value] of Object.entries(args[0])) add(name, value)
  } else {
    for (let i = 0; i < args.length; i++) {
      const key = String(args[i]).toUpperCase()
      add(key, fields.includes(key) ? args[++i] : true)
    }
  }
  return out
}

export function isRecord(value) {
  return value != null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

/** MSET 和 HSET 共用键值对解析，先校验整组参数再写入。 */
export function pairs(args) {
  const first = args[0]
  if (args.length === 1) {
    if (first instanceof Map) return [...first]
    if (isRecord(first)) return Object.entries(first)
    if (Array.isArray(first)) args = first
  }
  if (args.length && args.every(pair => Array.isArray(pair) && pair.length === 2)) return args
  if (!args.length || args.length % 2 || args.some(Array.isArray)) throw new TypeError("Redis 兼容层：需要完整的键值对")
  const entries = []
  for (let i = 0; i < args.length; i += 2) entries.push([args[i], args[i + 1]])
  return entries
}

/** Redis 计数器按有符号 64 位整数保存，避免大整数经过浮点数。 */
export function integer(value) {
  if (Number.isSafeInteger(value)) return BigInt(value)
  if (typeof value !== "string" && typeof value !== "bigint") throw new TypeError("ERR value is not an integer or out of range")
  const text = String(value)
  if (text.length > 20 || !/^(?:0|-?[1-9]\d*)$/.test(text)) throw new TypeError("ERR value is not an integer or out of range")
  const n = BigInt(text)
  if (BigInt.asIntN(64, n) !== n) throw new RangeError("ERR value is not an integer or out of range")
  return n
}

export function incrementValue(current, delta) {
  const next = integer(current ?? 0) + integer(delta)
  if (BigInt.asIntN(64, next) !== next) throw new RangeError("ERR increment or decrement would overflow")
  return Number.isSafeInteger(Number(next)) ? Number(next) : next
}

function finiteFloat(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  const text = String(value)
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text))) throw new TypeError("Redis 兼容层：需要有限的浮点数")
  return Number(text)
}

/** 与本机 Redis 7 的双精度实现一致，小数保留至多 17 位并去除尾零。 */
export function incrementFloat(current, delta) {
  const next = finiteFloat(current ?? 0) + finiteFloat(delta)
  if (!Number.isFinite(next)) throw new RangeError("Redis 兼容层：浮点累加溢出")
  if (Number.isInteger(next)) return String(BigInt(next))
  const text = next.toFixed(17).replace(/0+$/, "").replace(/\.$/, "")
  return text === "-0" ? "0" : text
}

export function popCount(value) {
  const count = Number(integer(value))
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("ERR value is out of range, must be positive")
  return count
}

/** 随机抽取数量：正数无放回，负数允许重复。 */
export function randomCount(value) {
  const n = Number(integer(value))
  if (!Number.isSafeInteger(n) || n < -0xffffffff) throw new RangeError("ERR value is out of range")
  return n
}

/** 正数无放回，负数允许反复抽取同一行。 */
export function randomRows(rows, count) {
  const n = randomCount(count)
  if (!rows.length) return []
  if (n < 0) return Array.from({ length: -n }, () => rows[Math.floor(Math.random() * rows.length)])
  for (let i = 0; i < Math.min(n, rows.length); i++) {
    const j = i + Math.floor(Math.random() * (rows.length - i))
    const temp = rows[i]
    rows[i] = rows[j]
    rows[j] = temp
  }
  return rows.slice(0, n)
}

/** 两端都从尾部计数时倒序走索引，只有跨首尾的范围需要先查长度。 */
export function rangeParams(start, stop, length) {
  let first = Number(integer(start))
  let last = Number(integer(stop))
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) throw new TypeError("Redis 兼容层：排名区间必须为整数")
  if (first < 0 && last < 0) return { reverse: true, limit: Math.max(0, last - first + 1), offset: -last - 1 }
  if (last === -1) return { reverse: false, limit: -1, offset: first }
  if (first < 0 || last < 0) {
    const n = length()
    if (first < 0) first = Math.max(0, n + first)
    if (last < 0) last += n
  }
  return { reverse: false, limit: Math.max(0, last - first + 1), offset: first }
}
