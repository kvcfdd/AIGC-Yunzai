import { isRecord, isScalar, storedValue, integer } from "./values.js"
import { parseBitOperations } from "./bitmap.js"

/** 这些英文标识和错误文本是插件可识别的 Redis 协议回复。 */
export class ErrorReply extends Error {}

// 原始命令只允许访问公开的数据操作。参数个数在执行前检查，避免误写缺参命令。
const arity = new Map()
const variantArity = new Map()
function register(names, min, max = min) {
  for (const name of names.split(" ")) arity.set(name, [min, max])
}
function registerVariant(names, min, max = min) {
  for (const name of names.split(" ")) variantArity.set(name, [min, max])
}
register("dbSize save time unwatch", 0)
register("move", 2)
register("substr", 3)
register("lcs", 2, Infinity)
register("lmPop zmPop blPop brPop bzPopMin bzPopMax", 2, Infinity)
register("blmPop bzmPop", 3, Infinity)
register("blMove", 5)
register("brPopLPush", 3)
register("publish", 2)
register("subscribe pSubscribe", 1, Infinity)
register("unsubscribe pUnsubscribe", 0, Infinity)
register("pubsub", 1, Infinity)
register("zUnion zInter zDiff zInterCard zRandMember sort sortRo", 1, Infinity)
register("zUnionStore zInterStore zDiffStore", 2, Infinity)
register("zRangeStore", 4, Infinity)
register("bitOp", 3, Infinity)
register("bitCount", 1, 4)
register("bitPos", 2, 5)
register("setBit", 3)
register("getBit bitField bitFieldRo", 2)
register("hExpire hpExpire hExpireAt hpExpireAt", 3, 6)
register("hTTL hpTTL hExpireTime hpExpireTime hPersist", 2, Infinity)
register("echo select", 1)
register("flushDb flushAll bgSave info", 0, 1)
register("touch", 1, Infinity)
register("randomKey", 0)
register("copy", 2, 5)
register("client config", 1, Infinity)
register("ping", 0, 1)
register("get getDel strLen type incr decr persist pExpireTime expireTime pTTL ttl hLen hKeys hVals hGetAll zCard sMembers sCard lLen keys", 1)
register("getSet append setNX rename renameNX incrBy decrBy incrByFloat hExists hStrLen hGet zScore sIsMember lIndex rPopLPush", 2)
register("zRank zRevRank", 2, 3)
register("lPushX rPushX lPos sInterStore sUnionStore sDiffStore", 2, Infinity)
register("lInsert", 4)
register("sInterCard", 1, Infinity)
register("hRandField", 1, 3)
register("getRange setRange setEx pSetEx hSetNX hIncrBy hIncrByFloat zIncrBy zRemRangeByRank zRemRangeByScore zCount sMove lSet lTrim lRem lRange", 3)
register("lMove", 4)
register("lPop rPop sPop sRandMember zPopMin zPopMax", 1, 2)
register("expire pExpire expireAt pExpireAt", 2, 4)
register("getEx", 1, 3)
register("mGet exists unlink del sInter sUnion sDiff scan", 1, Infinity)
register("set mSet mSetNX hmGet hDel zmScore zRem sAdd sRem smIsMember lPush rPush hScan sScan zScan", 2, Infinity)
register("zLexCount zRemRangeByLex", 3)
register("hSet hmSet zAdd zRange zRevRange zRangeByScore zRevRangeByScore zRangeByLex zRevRangeByLex", 3, Infinity)
registerVariant("lcsLen", 2, 3)
registerVariant("lcsIdx lcsIdxWithMatchLen", 2, 3)
registerVariant("hRandFieldCount hRandFieldCountWithValues zRankWithScore zRevRankWithScore zPopMinCount zPopMaxCount sRandMemberCount sPopCount lPopCount rPopCount zRandMemberCount zRandMemberCountWithScores", 2)
registerVariant("lPosCount", 3, 4)
registerVariant("hScanNoValues", 2, Infinity)
registerVariant("zRangeWithScores zRevRangeWithScores zRangeByScoreWithScores zRevRangeByScoreWithScores", 3, Infinity)
registerVariant("zUnionWithScores zInterWithScores zDiffWithScores", 1, Infinity)
registerVariant("sortStore", 2, 3)
const rawNames = new Map([...arity.keys()].map(name => [name.toLowerCase(), name]))
rawNames.set("bitfield_ro", "bitFieldRo")
rawNames.set("sort_ro", "sortRo")

function wrongCount(name) {
  throw new ErrorReply(`ERR wrong number of arguments for '${name.toLowerCase()}' command`)
}

function syntax() {
  throw new ErrorReply("ERR syntax error")
}

function checkCount(name, count) {
  const limits = arity.get(name) ?? variantArity.get(name)
  if (limits && (count < limits[0] || count > limits[1])) wrongCount(name)
}

const grouped = new Set(["mGet", "exists", "del", "unlink", "sInter", "sUnion", "sDiff", "hmGet", "hDel", "zmScore", "zRem", "sAdd", "sRem", "smIsMember", "lPush", "rPush"])
const expirations = new Set(["expire", "pExpire", "expireAt", "pExpireAt", "setEx", "pSetEx"])

/** Redis 在执行命令时检查过期时间，错误只影响该命令。 */
export function validateExpiration(name, args) {
  if (expirations.has(name)) {
    if (typeof args[1] === "number" && !Number.isSafeInteger(args[1])) throw new ErrorReply("ERR value is not an integer or out of range")
    if ((name === "setEx" || name === "pSetEx") && Number(args[1]) <= 0) throw new ErrorReply(`ERR invalid expire time in '${name.toLowerCase()}' command`)
  } else if (name === "set" || name === "getEx") {
    const index = name === "set" ? 2 : 1
    const opts = args[index]
    if (isRecord(opts)) {
      for (const key of Object.keys(opts)) if (/^(EX|PX)(AT)?$/i.test(key) && typeof opts[key] === "number" && !Number.isSafeInteger(opts[key])) throw new ErrorReply("ERR value is not an integer or out of range")
    }
  }
}

function checkValue(value) {
  if (!isScalar(value)) throw new TypeError("Invalid argument type")
}

export function checkRaw(input) {
  if (!Array.isArray(input) || !input.length) throw new TypeError("需要非空 Redis 命令数组")
  for (const value of input) checkValue(value)
}

export function checkArguments(name, args) {
  if (name === "keys" || name === "scan") return
  if (name === "set" && args.length >= 2) checkValue(args[1])
  let count = args.length
  const isMultiSet = name === "mSet" || name === "mSetNX"
  const isHashSet = name === "hSet" || name === "hmSet"
  if (isMultiSet || isHashSet || name === "zAdd") {
    const offset = isMultiSet ? 0 : 1
    const value = args[offset]
    if (Array.isArray(value) || value instanceof Map || isRecord(value)) {
      if (!(Array.isArray(value) ? value.length : value instanceof Map ? value.size : Object.keys(value).length)) wrongCount(name)
      return
    }
    if ((isHashSet || isMultiSet) && (count - offset) % 2) wrongCount(name)
  }
  if (grouped.has(name) && args.some(Array.isArray)) count = args.flat().length
  checkCount(name, count)
  const variant = variantArity.get(name)
  if (variant && args.slice(0, variant[0]).some(value => value == null)) wrongCount(name)
}

const rangeNames = new Set(["zRange", "zRevRange", "zRangeByScore", "zRevRangeByScore", "zRangeByLex", "zRevRangeByLex"])
function rangeCommand(name, args) {
  const options = {}
  let scores = false
  for (let i = 3; i < args.length; i++) {
    const token = String(args[i]).toUpperCase()
    if (token === "WITHSCORES" && !name.endsWith("ByLex")) scores = true
    else if (token === "LIMIT" && i + 2 < args.length) options.LIMIT = { offset: args[++i], count: args[++i] }
    else if (name === "zRange" && token === "REV") options.REV = true
    else if (name === "zRange" && (token === "BYSCORE" || token === "BYLEX") && !options.BY) options.BY = token.slice(2)
    else syntax()
  }
  return { name: scores ? name + "WithScores" : name, args: [...args.slice(0, 3), options] }
}

/** 将 RESP 参数数组交给同一套命令实现，保留原生命令与高级方法各自的回复格式。 */
export function rawCommand(input) {
  const name = rawNames.get(String(input[0]).toLowerCase())
  if (!name) throw new ErrorReply(`ERR unknown command '${String(input[0])}'`)
  const args = input.slice(1).map(storedValue)
  if (name === "bitField" || name === "bitFieldRo") {
    if (!args.length) wrongCount(name)
    return { name, args: [args[0], parseBitOperations(args.slice(1))] }
  }
  if (/^hp?(expire(at|time)?|ttl|persist)$/i.test(name)) {
    const key = args.shift()
    const write = /expire(at)?$/i.test(name)
    const value = write ? args.shift() : undefined
    const mode = write && args[0]?.toUpperCase() !== "FIELDS" ? args.shift() : undefined
    if (args.shift()?.toUpperCase() !== "FIELDS") syntax()
    const fields = takeKeys(args)
    if (args.length) syntax()
    return { name, args: write ? [key, fields, value, mode] : [key, fields] }
  }
  checkCount(name, args.length)
  if (name === "bitCount" && args.length === 2) syntax()
  if ((name === "getBit" || name === "setBit") && String(args[1]).startsWith("#")) throw new ErrorReply("ERR bit offset is not an integer or out of range")
  if (name === "lcs") {
    let idx = false,
      len = false,
      withLength = false,
      min = 0
    for (let i = 2; i < args.length; i++) {
      const opt = String(args[i]).toUpperCase()
      if (opt === "LEN") len = true
      else if (opt === "IDX") idx = true
      else if (opt === "WITHMATCHLEN") withLength = true
      else if (opt === "MINMATCHLEN" && i + 1 < args.length) min = Number(integer(args[++i]))
      else syntax()
    }
    if (idx && len) throw new ErrorReply("ERR If you want both the length and indexes, please just use IDX.")
    return { name: idx ? (withLength ? "lcsIdxWithMatchLen" : "lcsIdx") : len ? "lcsLen" : "lcs", args: [args[0], args[1], min] }
  }
  if (["blPop", "brPop", "bzPopMin", "bzPopMax"].includes(name)) return { name, args: [args.slice(0, -1), args.at(-1)] }
  if (["lmPop", "zmPop", "blmPop", "bzmPop"].includes(name)) {
    const before = name.startsWith("b") ? [args.shift()] : []
    const keys = takeKeys(args),
      side = args.shift()
    if (args.length && (args.length !== 2 || args[0].toUpperCase() !== "COUNT")) syntax()
    return { name, args: [...before, keys, side, { COUNT: args[1] }] }
  }
  if (name === "pubsub") {
    const sub = args.shift().toUpperCase()
    const method = new Map([
      ["CHANNELS", "pubSubChannels"],
      ["NUMPAT", "pubSubNumPat"],
      ["NUMSUB", "pubSubNumSub"],
    ]).get(sub)
    if (!method) syntax()
    if ((sub === "NUMPAT" && args.length) || (sub === "CHANNELS" && args.length > 1)) wrongCount("pubsub|" + sub)
    return { name: method, args }
  }
  if (name === "hScan") {
    for (let i = 2; i < args.length; i += 2)
      if (/^NOVALUES$/i.test(args[i])) {
        args.splice(i, 1)
        return { name: "hScanNoValues", args }
      }
  }
  if (name === "hRandField" && args.length > 1) {
    if (args.length === 3 && String(args[2]).toUpperCase() !== "WITHVALUES") syntax()
    return { name: args.length === 3 ? "hRandFieldCountWithValues" : "hRandFieldCount", args: args.slice(0, 2) }
  }
  if ((name === "zRank" || name === "zRevRank") && args.length === 3) {
    if (String(args[2]).toUpperCase() !== "WITHSCORE") syntax()
    return { name: name + "WithScore", args: args.slice(0, 2) }
  }
  if (name === "lPos") {
    const options = {}
    for (let i = 2; i < args.length; i += 2) {
      const k = String(args[i]).toUpperCase()
      if (!["RANK", "MAXLEN", "COUNT"].includes(k) || i + 1 === args.length) syntax()
      options[k] = args[i + 1]
    }
    const { COUNT, ...opts } = options
    return COUNT == null ? { name, args: [args[0], args[1], opts] } : { name: "lPosCount", args: [args[0], args[1], COUNT, opts] }
  }
  if (name === "sInterCard" || name === "zInterCard") {
    const keys = takeKeys(args)
    if (args.length && (args.length !== 2 || args[0].toUpperCase() !== "LIMIT")) syntax()
    return { name, args: [keys, args[1]] }
  }
  if (name === "zRangeStore") {
    const range = rangeCommand("zRange", args.slice(1))
    if (range.name !== "zRange") syntax()
    return { name, args: [args[0], ...range.args] }
  }
  if (name === "zRandMember" && args.length > 1) {
    if (args.length > 3 || (args.length === 3 && args[2].toUpperCase() !== "WITHSCORES")) syntax()
    return { name: args.length === 3 ? "zRandMemberCountWithScores" : "zRandMemberCount", args: args.slice(0, 2) }
  }
  if (/^z(Union|Inter|Diff)(Store)?$/.test(name)) {
    const store = name.endsWith("Store")
    const dest = store ? args.shift() : null
    const keys = takeKeys(args)
    const opts = {}
    let scores = false
    while (args.length) {
      const opt = args.shift().toUpperCase()
      if (opt === "WITHSCORES" && !store) scores = true
      else if (opt === "AGGREGATE" && args.length && !name.startsWith("zDiff")) opts.AGGREGATE = args.shift()
      else if (opt === "WEIGHTS" && args.length >= keys.length && !name.startsWith("zDiff")) opts.WEIGHTS = args.splice(0, keys.length)
      else syntax()
    }
    return { name: scores ? name + "WithScores" : name, args: store ? [dest, keys, opts] : [keys, opts] }
  }
  if (name === "sort" || name === "sortRo") {
    const key = args.shift(),
      opts = {}
    let dest
    while (args.length) {
      const token = args.shift().toUpperCase()
      if (token === "STORE" && name === "sort" && args.length) dest = args.shift()
      else if (token === "LIMIT" && args.length >= 2) opts.LIMIT = { offset: args.shift(), count: args.shift() }
      else if (token === "ALPHA") opts.ALPHA = true
      else if (token === "BY" && args.length) opts.BY = args.shift()
      else if (token === "GET" && args.length) (opts.GET ??= []).push(args.shift())
      else if (token === "ASC" || token === "DESC") opts.DIRECTION = token
      else syntax()
    }
    return dest == null ? { name, args: [key, opts] } : { name: "sortStore", args: [key, dest, opts] }
  }
  if (name === "client" || name === "config") {
    const sub = String(args.shift()).toUpperCase()
    const method = new Map([
      ["clientID", "clientId"],
      ["clientGETNAME", "clientGetName"],
      ["clientSETNAME", "clientSetName"],
      ["configGET", "configGet"],
      ["configSET", "configSet"],
    ]).get(name + sub)
    if (!method) syntax()
    if ((name === "client" && args.length !== (sub === "SETNAME" ? 1 : 0)) || (name === "config" && (!args.length || (sub === "SET" && args.length % 2)))) wrongCount(name + "|" + sub)
    return { name: method, args }
  }
  if (rangeNames.has(name)) return rangeCommand(name, args)
  if (name === "zAdd") {
    const options = {}
    let i = 1
    while (i < args.length && /^(NX|XX|GT|LT|CH|INCR)$/i.test(args[i])) options[String(args[i++]).toUpperCase()] = true
    if (i === args.length || (args.length - i) % 2) syntax()
    const members = []
    for (; i < args.length; i += 2) members.push({ score: args[i], value: args[i + 1] })
    return { name, args: [args[0], members, options] }
  }
  if (name === "zPopMin" || name === "zPopMax") args[1] ??= "1"
  return { name, args }
}

const scoreString = score => (score == null ? null : score === Infinity ? "inf" : score === -Infinity ? "-inf" : String(score))
const scorePairs = values => values.flatMap(({ value, score }) => [value, scoreString(score)])

export function rawReply(name, args, value) {
  if (value == null) return null
  if (name === "lcsIdx" || name === "lcsIdxWithMatchLen") {
    const rows = value.matches.map(({ key1, key2, length }) => [[key1.start, key1.end], [key2.start, key2.end], ...(length == null ? [] : [length])])
    return ["matches", rows, "len", value.length]
  }
  if (name === "blPop" || name === "brPop") return [value.key, value.element]
  if (name === "bzPopMin" || name === "bzPopMax") return [value.key, value.value, scoreString(value.score)]
  if (name === "zmPop" || name === "bzmPop") return [value.key, value.elements.map(e => [e.value, scoreString(e.score)])]
  if (name === "pubSubNumSub") return Object.entries(value).flat()
  if (name === "hScanNoValues") return [String(value.cursor), value.keys]
  if (name === "zRankWithScore" || name === "zRevRankWithScore") return value == null ? null : [value.rank, scoreString(value.score)]
  if (name === "time") return [String(Math.floor(value.getTime() / 1000)), String(value.microseconds)]
  if (name === "configGet") return Object.entries(value).flat()
  if (typeof value === "boolean") return Number(value)
  if (name === "smIsMember") return value.map(Number)
  if (name === "hGetAll") return Object.entries(value).flat()
  if (name === "zScore" || name === "zIncrBy" || (name === "zAdd" && args[2]?.INCR)) return scoreString(value)
  if (name === "zmScore") return value.map(scoreString)
  if (name.endsWith("WithScores") || name === "zPopMin" || name === "zPopMax") return scorePairs(value)
  if (name === "scan") return [String(value.cursor), value.keys]
  if (name === "sScan") return [String(value.cursor), value.members]
  if (name === "hScan") return [String(value.cursor), value.tuples.flatMap(({ field, value }) => [field, value])]
  if (name === "zScan") return [String(value.cursor), scorePairs(value.members)]
  return value
}

function takeKeys(args) {
  const count = Number(args.shift())
  if (!Number.isSafeInteger(count) || count < 1 || count > args.length) syntax()
  return args.splice(0, count)
}
