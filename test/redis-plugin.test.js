import test from "node:test"
import assert from "node:assert/strict"
import { recordTokenUsage, tokenUsageKey } from "../lib/ai_core/llm/token-usage.js"
import init, { hostRedis } from "../lib/config/redis.js"
import { dailyTokenUsage } from "../lib/common/usage-stats.js"

async function setup(t) {
  globalThis.Bot = { makeLog() {} }
  globalThis.logger = { cyan: s => s }
  const client = await init(":memory:")
  const store = hostRedis()
  assert.equal(globalThis.redis, client)
  t.after(() => {
    client.close()
    store.close()
    delete globalThis.redis
    delete globalThis.Bot
    delete globalThis.logger
  })
  return client
}

test("宿主写 Token 使用独立的整批回滚约定", async t => {
  const r = await setup(t)
  const date = new Date(2026, 11, 27)
  const key = tokenUsageKey({ date, channel: "main" })
  await r.hSet(key, { input: "2", output: "无效" })
  const warnings = []
  logger.warn = message => warnings.push(message)
  recordTokenUsage({ prompt_tokens: 4, completion_tokens: 1 }, "main", { date, event: null })
  await Promise.resolve()
  assert.equal(warnings.length, 1)
  assert.deepEqual(await r.hmGet(key, ["input", "output"]), ["2", "无效"])
})

test("插件事务与选库不影响宿主统计，流水线读取保留 WATCH", async t => {
  const r = await setup(t)
  const day = "2026-12-27"
  const key = "aigc:token:" + day + ":1:main:2:-"
  await r.select(1)
  await r.sendCommand(["MULTI"])
  recordTokenUsage({ prompt_tokens: 5 }, "main", { date: new Date(2026, 11, 27), event: { self_id: 1, user_id: 2 } })
  assert.deepEqual(await r.sendCommand(["EXEC"]), [])
  assert.equal(await r.dbSize(), 0)
  await r.select(0)
  assert.equal(await r.hGet(key, "input"), "5")
  await r.watch("watched")
  await r.executeIsolated(other => other.set("watched", "fresh"))
  assert.equal((await Array.fromAsync(dailyTokenUsage(r, day)))[0].input, 5)
  assert.deepEqual(await r.pipeline().get("watched").exec(), ["fresh"])
  await assert.rejects(r.multi().set("watched", "stale").exec(), /watched/)
  assert.equal(await r.get("watched"), "fresh")
  r.close()
  assert.equal(hostRedis().hGet(key, "input"), "5")
  await r.connect()
  assert.equal(await r.hGet(key, "input"), "5")
})

test("原始参数在转换为文本之前校验，入队错误阻止整批提交", async t => {
  const r = await setup(t)
  await r.set("value", "before")
  for (const invalid of [undefined, null, false, {}]) {
    await assert.rejects(r.sendCommand(["SET", "value", invalid]), TypeError)
    await assert.rejects(r.multi().set("other", "new").addCommand(["SET", "value", invalid]).exec(), /EXECABORT/)
  }
  await r.sendCommand(["MULTI"])
  await r.sendCommand(["SET", "other", "new"])
  await assert.rejects(r.sendCommand(["SET", "value", null]))
  await assert.rejects(r.sendCommand(["EXEC"]), /EXECABORT/)
  assert.deepEqual(await r.mGet(["value", "other"]), ["before", null])
})

test("高级方法拒绝未定义、空值和普通对象参数", async t => {
  const r = await setup(t)
  for (const call of [() => r.mSet({ a: "1", b: undefined }), () => r.hSet("h", { x: "1", y: null }), () => r.lPush("l", ["ok", undefined]), () => r.sAdd("s", [null]), () => r.get(undefined), () => r.set(undefined, "v"), () => r.publish("topic", {})]) await assert.rejects(call(), /Invalid argument type/)
  assert.equal(await r.exists("a", "h", "l", "s", "undefined"), 0)
})

test("插件写入前校验参数，错误不会污染键，大整数仍能用 GET 取回精确原文", async t => {
  const r = await setup(t)
  for (const bad of [null, undefined, false, {}]) await assert.rejects(r.set("invalid", bad), TypeError)
  await assert.rejects(r.set("invalid", "v", { EX: 1.5 }), /integer/)
  await assert.rejects(r.set("invalid", "v", { EX: 0 }), /invalid expire time/)
  assert.equal(await r.exists("invalid"), 0)
  await assert.rejects(r.lSet("l", 0, "v"), /no such key/)
  await r.lPush("l", "x")
  await assert.rejects(r.lSet("l", 2, "v"), /index out of range/)
  await r.set("big", "9007199254740992")
  assert.equal(await r.incr("big"), Number("9007199254740993"))
  assert.equal(await r.get("big"), "9007199254740993")
})

test("队列保留入队时的对象、数组与选项，原始命令可以自定义回复转换", async t => {
  const r = await setup(t)
  const fields = { a: "1" }
  const members = ["a"]
  const opt = { NX: true }
  const batch = r
    .multi()
    .hSet("h", fields)
    .sAdd("s", members)
    .set("k", "text", opt)
    .addCommand(["GET", "k"], value => value.toUpperCase())
  fields.a = "2"
  members.push("b")
  opt.XX = true
  assert.deepEqual(await batch.exec(), [1, 1, "OK", "TEXT"])
  assert.equal(await r.sendCommand(["GET", "k"], value => String(value).toUpperCase()), "TEXT")
  assert.equal(await r.hGet("h", "a"), "1")
  assert.deepEqual(await r.sMembers("s"), ["a"])
})

test("二进制字符串、哈希和列表值可按默认文本或 returnBuffers 读取", async t => {
  const r = await setup(t)
  const data = Buffer.from([0, 255, 128, 65])
  const options = r.commandOptions({ returnBuffers: true })
  await r.set("s", data, { EX: 60 })
  assert.deepEqual(await r.get(options, "s"), data)
  assert.equal(await r.get("s"), data.toString())
  assert.deepEqual(await r.sendCommand(["GET", "s"], { returnBuffers: true }), data)
  assert.deepEqual(await r.mGet(options, ["s", "missing"]), [data, null])
  assert.equal(await r.append("s", Buffer.from([0, 254])), 6)
  assert.equal(await r.strLen("s"), 6)
  assert.ok((await r.ttl("s")) > 0)
  assert.deepEqual(await r.getSet(options, "s", "abc"), Buffer.concat([data, Buffer.from([0, 254])]))
  assert.deepEqual(await r.getDel(options, "s"), Buffer.from("abc"))
  await r.hSet("h", "f", data)
  await r.hSetNX("h", "g", data)
  assert.deepEqual((await r.hGetAll(options, "h")).f, data)
  assert.equal((await r.hGetAll("h")).g, data.toString())
  assert.deepEqual(await r.hmGet(options, "h", ["f", "missing"]), [data, null])
  assert.equal(await r.hStrLen("h", "f"), 4)
  const hashes = await r.multi().hGetAll("h").hGetAll("h").exec()
  assert.equal(hashes[0].f, data.toString())
  assert.deepEqual((await Array.fromAsync(r.hScanIterator("h")))[0], { field: "f", value: data.toString() })
  await r.rPush("l", [data, "b"])
  assert.deepEqual(await r.lRange(options, "l", 0, -1), [data, Buffer.from("b")])
  assert.equal(await r.lRem("l", 1, data), 1)
  assert.equal(await r.lIndex("l", 0), "b")
})

test("GETRANGE 和 SETRANGE 按字节取闭区间、补零并保留有效期", async t => {
  const r = await setup(t)
  const options = r.commandOptions({ returnBuffers: true })
  assert.equal(await r.setRange("empty", 5, ""), 0)
  assert.equal(await r.exists("empty"), 0)
  await r.set("s", "甲乙", { EX: 30 })
  assert.equal(await r.getRange("s", -3, -1), "乙")
  assert.deepEqual(await r.getRange(options, "s", 0, 0), Buffer.from("甲").subarray(0, 1))
  assert.equal(await r.sendCommand(["SETRANGE", "s", "7", "a"]), 8)
  assert.equal(await r.get("s"), "甲乙\0a")
  assert.ok((await r.ttl("s")) > 0)
  assert.equal(await r.setRange("s", 3, Buffer.from([255])), 8)
  assert.deepEqual(await r.getRange(options, "s", 3, 3), Buffer.from([255]))
  await assert.rejects(r.setRange("s", -1, "x"))
  await assert.rejects(r.setRange("s", 2 ** 31, "x"))
  assert.equal(await r.strLen("s"), 8)
})

test("空源键移动、按秒取整和日期续期与 Redis 7 一致", async t => {
  const r = await setup(t)
  await r.set("s", "v")
  assert.equal(await r.lMove("missing", "s", "LEFT", "RIGHT"), null)
  assert.equal(await r.sMove("missing", "s", "x"), false)
  const date = new Date(2300000000700)
  assert.equal(await r.getEx("s", { PXAT: date }), "v")
  assert.equal(await r.expireTime("s"), 2300000001)
  assert.equal(await r.pExpireTime("s"), date.getTime())
  assert.equal(await r.getEx("s", { EXAT: date }), "v")
  assert.equal(await r.pExpireTime("s"), 2300000000000)
  await assert.rejects(r.expire("s", 1.5), /integer/)
  await assert.rejects(r.incr("s"), /integer/)
  assert.equal(await r.get("s"), "v")
})

test("同分有序集合按字典范围查询、倒序分页、计数和删除", async t => {
  const r = await setup(t)
  await r.zAdd(
    "z",
    ["d", "a", "c", "b", "汉"].map(value => ({ score: 0, value })),
  )
  await r.expire("z", 90)
  assert.deepEqual(await r.zRange("z", "(a", "[d", { BY: "LEX" }), ["b", "c", "d"])
  assert.deepEqual(await r.zRange("z", "+", "[a", { BY: "LEX", REV: true, LIMIT: { offset: 1, count: 2 } }), ["d", "c"])
  assert.deepEqual(await r.zRangeByLex("z", "-", "(d"), ["a", "b", "c"])
  assert.deepEqual(await r.sendCommand(["ZREVRANGEBYLEX", "z", "[c", "-", "LIMIT", "0", "2"]), ["c", "b"])
  assert.equal(await r.zLexCount("z", "[b", "+"), 4)
  await assert.rejects(r.zRangeWithScores("z", "-", "+", { BY: "LEX" }), /WITHSCORES/)
  await assert.rejects(r.zRemRangeByLex("z", "b", "+"), /lex/)
  assert.equal(await r.zRemRangeByLex("z", "(a", "[c"), 2)
  assert.ok((await r.ttl("z")) > 0)
  assert.equal(await r.zRemRangeByLex("z", "-", "+"), 3)
  assert.equal(await r.ttl("z"), -2)
})

test("浮点累加值和随后读取的字符串一致，并按 Windows Redis 的小数位数输出", async t => {
  const r = await setup(t)
  assert.equal(await r.incrByFloat("n", 0.1), "0.10000000000000001")
  assert.equal(await r.get("n"), "0.10000000000000001")
  assert.equal(await r.hIncrByFloat("h", "f", 1.2), "1.19999999999999996")
  assert.equal(await r.hGet("h", "f"), "1.19999999999999996")
  assert.equal(await r.incrByFloat("n", -0.1), "0")
})

test("插件按数字保存扫描游标，原始命令按 Redis 返回字符串游标和扁平数据", async t => {
  const r = await setup(t)
  await r.hSet("h", { f: "1", g: "2", i: "3" })
  const first = await r.hScan("h", 0, { COUNT: 1 })
  assert.equal(typeof first.cursor, "number")
  await r.hDel("h", first.tuples[0].field)
  const page = await r.sendCommand(["HSCAN", "h", String(first.cursor), "COUNT", "1"])
  assert.match(page[0], /^[1-9]\d*$/)
  assert.deepEqual(page[1], ["g", "2"])
  assert.deepEqual(await r.hScan("h", Number(page[0])), { cursor: 0, tuples: [{ field: "i", value: "3" }] })
  assert.deepEqual(await r.sendCommand(["HGETALL", "h"]), ["g", "2", "i", "3"])
  await assert.rejects(r.scan("NaN"), /cursor/)
})

test("sendCommand 与 addCommand 支持原始参数、整数标记、分数和嵌套回复", async t => {
  const r = await setup(t)
  const raw = (...args) => r.sendCommand(args)
  assert.equal(await raw("set", "s", "v", "NX", "EX", "20"), "OK")
  assert.equal(await raw("setnx", "s", "x"), 0)
  assert.equal(await raw("expire", "s", "30", "XX"), 1)
  assert.equal(await raw("zadd", "z", "NX", "1", "a", "2", "b"), 2)
  assert.equal(await raw("ZADD", "z", "INCR", "2", "a"), "3")
  assert.deepEqual(await raw("ZRANGE", "z", "+inf", "-inf", "BYSCORE", "REV", "LIMIT", "0", "1", "WITHSCORES"), ["a", "3"])
  assert.deepEqual(await raw("ZREVRANGEBYSCORE", "z", "+inf", "0", "WITHSCORES"), ["a", "3", "b", "2"])
  assert.deepEqual(await raw("ZMSCORE", "z", "a", "c"), ["3", null])
  assert.deepEqual(await raw("ZPOPMIN", "z"), ["b", "2"])
  await r.sAdd("set", ["x", "y"])
  assert.deepEqual(await r.multi().addCommand(["SMISMEMBER", "set", "y", "z"]).sIsMember("set", "x").addCommand(["ZSCORE", "z", "a"]).exec(), [[1, 0], true, "3"])
  for (const command of ["_purge", "constructor", "close", "getDb", "not-a-command"]) await assert.rejects(raw(command, "s"), /unknown command/)
  assert.equal(await r.get("s"), "v")
})

test("参数个数错误在事务入队时阻止整批写入，流水线则返回各项结果", async t => {
  const r = await setup(t)
  for (const call of [() => r.set("bad"), () => r.del([]), () => r.sAdd("s", []), () => r.hSet("h", {}), () => r.hmGet("h", []), () => r.zAdd("z", []), () => r.sendCommand(["GET", "x", "y"])]) await assert.rejects(call(), /wrong number of arguments/)
  for (const call of [() => r.lPopCount("s"), () => r.rPopCount("s"), () => r.sPopCount("s"), () => r.sRandMemberCount("s"), () => r.zPopMinCount("z"), () => r.zPopMaxCount("z"), () => r.lPosCount("s", "x"), () => r.sortStore("s"), () => r.lPopCount("s", null), () => r.sendCommand(["GET"])]) await assert.rejects(call(), /wrong number of arguments/)
  assert.equal(await r.exists("bad", "h", "s", "z"), 0)
  await assert.rejects(r.getBit("n", "#0"), /bit offset/)
  await assert.rejects(r.setBit("n", "#0", 1), /bit offset/)
  await assert.rejects(r.multi().set("x", "1").addCommand(["badcommand"]).get("x").exec(), /^Error: EXECABORT/)
  assert.equal(await r.get("x"), null)
  await assert.rejects(r.multi().set("x", "1").addCommand(["badcommand"]).get("x").execAsPipeline(), err => err.replies[2] === "1" && err.errorIndexes[0] === 1)
  assert.equal(await r.get("x"), "1")
})

test("全局普通命令返回 Promise，错误可通过 catch 处理，事务和迭代器可直接使用", async t => {
  await setup(t)
  assert.equal(await redis.SET("s", "1").then(reply => reply), "OK")
  assert.equal(await redis.get("s").then(Number), 1)
  const err = await redis.hGet("s", "f").catch(e => e)
  assert.equal(err.constructor.name, "ErrorReply")
  assert.match(err.message, /^WRONGTYPE /)
  assert.equal(redis.unknownCommand, undefined)
  assert.deepEqual(await Array.fromAsync(redis.scanIterator()), ["s"])
  assert.deepEqual(await redis.MuLtI().get("s").INCR("s").exec(), ["1", 2])
  assert.equal(await redis.quit(), "OK")
  assert.equal(redis.isReady, false)
  await assert.rejects(redis.get("s"), /已关闭|closed/)
})

test("全局事务保留成功命令和错误下标，单条失败命令不残留半成品", async t => {
  const r = await setup(t)
  for (const exec of ["exec", "execAsPipeline"]) {
    const batch = r
      .multi()
      .set("k", "s")
      .lPush("k", "v")
      .incr("n")
      .zAdd("z", [
        { score: 1, value: "ok" },
        { score: "bad", value: "err" },
      ])
      .get("k")
    await assert.rejects(batch[exec](), err => {
      assert.equal(err.constructor.name, "MultiErrorReply")
      assert.deepEqual(err.errorIndexes, [1, 3])
      assert.match(err.replies[1].message, /WRONGTYPE/)
      assert.deepEqual([err.replies[0], err.replies[2], err.replies[4]], ["OK", exec === "exec" ? 1 : 2, "s"])
      return true
    })
    assert.equal(await r.get("k"), "s")
    assert.equal(await r.zCard("z"), 0)
  }
  assert.equal(await r.get("n"), "2")
  await assert.rejects(hostRedis().multi().incr("n").hSet("k", "x", "1").exec(), /WRONGTYPE/)
  assert.equal(await r.get("n"), "2")
})

test("全局批量哈希读取遇到异类键时仍能取得其他位置的值", async t => {
  const r = await setup(t)
  await r.hSet("h", "a", "1")
  await r.set("k", "v")
  await assert.rejects(r.multi().hGetAll("h").hGetAll("k").hGetAll("missing").exec(), e => {
    assert.deepEqual(e.errorIndexes, [1])
    assert.equal(e.replies[0].a, "1")
    assert.deepEqual(Object.keys(e.replies[2]), [])
    return true
  })
})
