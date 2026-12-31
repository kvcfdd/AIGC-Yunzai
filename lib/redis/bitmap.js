import { integer, isRecord } from "./values.js"

const counts = Uint8Array.from({ length: 256 }, (_, i) => i.toString(2).replaceAll("0", "").length)
function checkedBit(value) {
  const n = Number(integer(value))
  if (n !== 0 && n !== 1) throw new Error("ERR bit is not an integer or out of range")
  return n
}

function position(value, width = 1) {
  const text = String(value)
  const n = text.startsWith("#") ? Number(integer(text.slice(1))) * width : Number(integer(value))
  if (n < 0 || n + width > 2 ** 32) throw new RangeError("ERR bit offset is not an integer or out of range")
  return n
}

function bitOffset(value) {
  if (String(value).startsWith("#")) throw new Error("ERR bit offset is not an integer or out of range")
  return position(value)
}

function range(bytes, start = 0, end = -1, mode = "BYTE") {
  mode = String(mode).toUpperCase()
  if (!["BIT", "BYTE"].includes(mode)) throw new Error("ERR syntax error")
  const step = mode === "BIT" ? 1 : 8
  const length = (bytes.length * 8) / step
  let a = Number(integer(start)),
    b = Number(integer(end))
  if (a < 0 && b < 0 && a > b) return [0, 0]
  if (a < 0) a = Math.max(0, length + a)
  if (b < 0) b = Math.max(0, length + b)
  return [a * step, Math.min(length, b + 1) * step]
}
function bitAt(bytes, offset) {
  return (bytes[offset >>> 3] >>> (7 - (offset & 7))) & 1
}

export function parseBitOperations(args) {
  const ops = []
  for (let i = 0; i < args.length;) {
    const operation = String(args[i++]).toUpperCase()
    if (operation === "OVERFLOW") ops.push({ operation, behavior: args[i++] })
    else {
      const encoding = args[i++],
        offset = args[i++]
      if (offset == null) throw new Error("ERR syntax error")
      ops.push({ operation, encoding, offset, value: operation === "GET" ? undefined : args[i++] })
    }
  }
  return ops
}

export default {
  getBit(key, offset) {
    return bitAt(Buffer.from(this.get(key) ?? ""), bitOffset(offset))
  },
  setBit(key, offset, bit) {
    const pos = bitOffset(offset)
    return this.bitField(key, [{ operation: "SET", encoding: "u1", offset: pos, value: checkedBit(bit) }])[0]
  },
  bitCount(key, start, end, mode) {
    if (isRecord(start)) ({ start, end, mode } = start)
    const bytes = Buffer.from(this.get(key) ?? "")
    let [i, stop] = range(bytes, start, end, mode)
    let result = 0
    while (i < stop && i & 7) result += bitAt(bytes, i++)
    while (i + 8 <= stop) {
      result += counts[bytes[i >>> 3]]
      i += 8
    }
    while (i < stop) result += bitAt(bytes, i++)
    return result
  },
  bitPos(key, bit, start, end, mode) {
    const wanted = checkedBit(bit)
    const value = this.get(key)
    if (value == null) return wanted ? -1 : 0
    const bytes = Buffer.from(value)
    const [from, stop] = range(bytes, start, end, mode)
    if (from >= stop) return -1
    for (let i = from; i < stop; i++) {
      if (!(i & 7) && bytes[i >>> 3] === (wanted ? 0 : 255)) {
        i += 7
        continue
      }
      if (bitAt(bytes, i) === wanted) return i
    }
    return !wanted && end == null ? stop : -1
  },
  bitOp(operation, dest, ...keys) {
    const op = String(operation).toUpperCase()
    const sources = keys.flat()
    if (!["AND", "OR", "XOR", "NOT"].includes(op) || !sources.length || (op === "NOT" && sources.length !== 1)) throw new Error("ERR syntax error")
    return this._tx(() => {
      const values = sources.map(key => Buffer.from(this.get(key) ?? ""))
      const out = Buffer.alloc(values.reduce((n, v) => Math.max(n, v.length), 0))
      for (let i = 0; i < out.length; i++) {
        let byte = values[0][i] ?? 0
        for (let j = 1; j < values.length; j++) {
          const b = values[j][i] ?? 0
          byte = op === "AND" ? byte & b : op === "OR" ? byte | b : byte ^ b
        }
        out[i] = op === "NOT" ? ~byte : byte
      }
      if (out.length) this.set(dest, out)
      else this.del(dest)
      return out.length
    })
  },

  bitFieldRo(key, operations) {
    return this._bits(key, operations, true)
  },
  bitField(key, operations) {
    return this._bits(key, operations, false)
  },

  /** 从最高位开始编号。先在字节副本中执行，所有参数校验成功后一次写回。 */
  _bits(key, operations, readonly) {
    const execute = () => {
      const original = Buffer.from(this.get(key) ?? "")
      let size = original.length
      let write = false
      const list = operations.map(item => {
        const op = String(item.operation ?? (readonly ? "GET" : "")).toUpperCase()
        if (readonly && op !== "GET") throw new Error("ERR BITFIELD_RO only supports the GET subcommand")
        if (op === "OVERFLOW") {
          const behavior = String(item.behavior).toUpperCase()
          if (!["WRAP", "SAT", "FAIL"].includes(behavior)) throw new Error("ERR syntax error")
          return { behavior }
        }
        if (!["SET", "GET", "INCRBY"].includes(op)) throw new Error("ERR syntax error")
        const match = /^([ui])([1-9]\d?)$/i.exec(item.encoding)
        const signed = match?.[1].toLowerCase() === "i"
        const width = Number(match?.[2])
        if (!match || width > (signed ? 64 : 63)) throw new Error("ERR Invalid bitfield type")
        const offset = position(item.offset, width)
        if (op !== "GET") {
          size = Math.max(size, Math.ceil((offset + width) / 8))
          write = true
        }
        return { op, signed, width, offset, amount: op === "GET" ? null : integer(item.increment ?? item.value) }
      })
      const bytes = size === original.length ? original : Buffer.alloc(size)
      if (bytes !== original) original.copy(bytes)
      let policy = "WRAP"
      const replies = []
      for (const { op, offset, width, amount, signed, behavior } of list) {
        if (behavior) {
          policy = behavior
          continue
        }
        let old = 0n
        for (let i = 0; i < width; i++) old = (old << 1n) | BigInt(bitAt(bytes, offset + i))
        if (signed) old = BigInt.asIntN(width, old)
        if (op === "GET") {
          replies.push(Number(old))
          continue
        }
        const min = signed ? -(1n << BigInt(width - 1)) : 0n
        const max = (1n << BigInt(width)) + min - 1n
        let next = op === "SET" ? amount : old + amount
        if (next < min || next > max) {
          if (policy === "FAIL") {
            replies.push(null)
            continue
          }
          if (policy === "SAT") next = next < min ? min : max
          else next = signed ? BigInt.asIntN(width, next) : BigInt.asUintN(width, next)
        }
        for (let i = 0; i < width; i++) {
          const pos = offset + i,
            mask = 128 >>> (pos & 7)
          if ((next >> BigInt(width - 1 - i)) & 1n) bytes[pos >>> 3] |= mask
          else bytes[pos >>> 3] &= ~mask
        }
        replies.push(Number(op === "SET" ? old : next))
      }
      if (write) this.set(key, bytes, { KEEPTTL: true })
      return replies
    }
    return readonly ? execute() : this._tx(execute)
  },
}
