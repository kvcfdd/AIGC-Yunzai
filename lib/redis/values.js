/** Redis 计数器按有符号 64 位整数保存，避免大整数经过浮点数。 */
export function integer(value) {
  if (!["string", "number", "bigint"].includes(typeof value)) throw new TypeError("Redis 兼容层：需要有效的整数")
  const text = String(value)
  if ((typeof value === "number" && !Number.isSafeInteger(value)) || text.length > 20 || !/^(?:0|-?[1-9]\d*)$/.test(text)) throw new TypeError("Redis 兼容层：需要有效的整数")
  const n = BigInt(text)
  if (BigInt.asIntN(64, n) !== n) throw new RangeError("Redis 兼容层：整数超出 64 位范围")
  return n
}

export function incrementValue(current, delta) {
  const next = integer(current ?? 0) + integer(delta)
  if (BigInt.asIntN(64, next) !== next) throw new RangeError("Redis 兼容层：整数累加溢出")
  return Number.isSafeInteger(Number(next)) ? Number(next) : next
}

/** 两端都从尾部计数时倒序走索引，只有跨首尾的范围需要先查长度。 */
export function rangeParams(start, stop, length) {
  let first = Number(start)
  let last = Number(stop)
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
