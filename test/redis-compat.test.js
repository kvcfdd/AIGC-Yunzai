import test from "node:test"
import assert from "node:assert/strict"
import { createClient } from "../lib/redis/index.js"

function setup(t) {
  const client = createClient(":memory:")
  t.after(() => client.close())
  return client
}

test("旧式 SETNX 和 HMSET 可用于事务，不会覆盖已存在的键", async t => {
  const r = setup(t)
  assert.deepEqual(await r.multi().setnx("k", "a").setNX("k", "b").hmSet("h", "a", 1, "b", 2).exec(), [true, false, "OK"])
  assert.equal(r.get("k"), "a")
  assert.deepEqual(r.hmGet("h", ["b", "a"]), ["2", "1"])
  assert.throws(() => r.mSet({}))
  assert.throws(() => r.mSet(new Map()))
})

test("集合和哈希游标按名称分页，删除上一页不跳过后续成员", t => {
  const r = setup(t)
  r.hSet("h", { "": 0, a: 1, b: 2, c: 3 })
  const first = r.hScan("h", 0, { COUNT: 2 })
  assert.deepEqual(first.tuples, [
    { field: "", value: "0" },
    { field: "a", value: "1" },
  ])
  r.hDel("h", ["", "a"])
  assert.deepEqual(r.hScan("h", first.cursor, { count: 2 }), {
    cursor: 0,
    tuples: [
      { field: "b", value: "2" },
      { field: "c", value: "3" },
    ],
  })
  r.sAdd("s", ["a", "b", "c"])
  assert.deepEqual(r.sScan("s", 0, { match: "[ab]" }), { cursor: 0, members: ["a", "b"] })
  r.zAdd("z", 2, "k:a", 1, "k:b", 0, "other")
  assert.deepEqual(r.zScan("z", 0, { MATCH: "k:*" }), {
    cursor: 0,
    members: [
      { value: "k:a", score: 2 },
      { value: "k:b", score: 1 },
    ],
  })
  assert.throws(() => r.zScan("s", 0), /WRONGTYPE/)
  r.expire("h", 0)
  assert.deepEqual(r.hScan("h", 0), { cursor: 0, tuples: [] })
})

test("SCAN 按类型筛选并跨页去重，支持大小写混合的选项", t => {
  const r = setup(t)
  r.hSet("p:a", { a: 1, b: 2 })
  r.set("p:b", "string")
  r.hSet("p:c", { c: 3, d: 4 })
  r.hSet("q:d", "f", "v")
  r.hSet("p:e", "f", "v")
  r.pExpireAt("p:e", 1)
  const opts = { match: "p:*", type: "Hash", count: 1 }
  const page = r.scan(0, opts)
  assert.deepEqual(page.keys, ["p:a"])
  assert.notEqual(page.cursor, 0)
  assert.deepEqual(r.scan(page.cursor, opts), { cursor: 0, keys: ["p:c"] })
  assert.deepEqual(r.scan(0, { TYPE: "string" }), { cursor: 0, keys: ["p:b"] })
  assert.deepEqual(r.scan(0, { TYPE: "constructor" }), { cursor: 0, keys: [] })
  assert.deepEqual(r.keys(), ["p:a", "p:b", "p:c", "q:d"])
  assert.throws(() => r.scan(0, { COUNT: 1.5 }))
})

test("列表与有序集合按指定数量从两端弹出，移除最后一项清除 TTL", t => {
  const r = setup(t)
  r.rPush("l", ["a", "b", "c", "d", "e"])
  r.expire("l", 60)
  assert.deepEqual(r.lPop("l", 2), ["a", "b"])
  assert.deepEqual(r.rPop("l", 0), [])
  assert.throws(() => r.lPop("l", -1))
  assert.throws(() => r.rPop("l", 1.25))
  assert.deepEqual(r.rPopCount("l", "2"), ["e", "d"])
  assert.ok(r.ttl("l") > 0)
  assert.deepEqual(r.lPopCount("l", 5), ["c"])
  assert.equal(r.ttl("l"), -2)
  assert.equal(r.lPop("l", 1), null)
  r.zAdd("z", 1, "a", 2, "b", 2, "c", 3, "d")
  r.expire("z", 60)
  assert.deepEqual(r.zPopMax("z"), { value: "d", score: 3 })
  assert.deepEqual(r.zPopMinCount("z", 2), [
    { value: "a", score: 1 },
    { value: "b", score: 2 },
  ])
  assert.ok(r.ttl("z") > 0)
  assert.deepEqual(r.zPopMaxCount("z", 10), [{ value: "c", score: 2 }])
  assert.equal(r.ttl("z"), -2)
  assert.deepEqual(r.zPopMin("z", 2), [])
  assert.equal(r.zPopMin("z"), null)
})

test("有序集合倒序按分数和成员名排序，分页与开区间可组合", t => {
  const r = setup(t)
  r.zAdd("z", 1, "a", 2, "b", 2, "c", 3, "d", 4, "e")
  assert.deepEqual(r.zRange("z", 0, -1, { REV: true }), ["e", "d", "c", "b", "a"])
  assert.deepEqual(r.zRevRange("z", -3, -1), ["c", "b", "a"])
  assert.deepEqual(r.zRange("z", 3, "(1", { BY: "SCORE", REV: true, LIMIT: { offset: 1, count: 2 } }), ["c", "b"])
  assert.deepEqual(r.zRangeByScore("z", "(1", 4, { limit: { offset: 1, count: 2 } }), ["c", "d"])
  assert.deepEqual(r.zRevRangeByScore("z", 4, 2, { LIMIT: { offset: 1, count: -1 } }), ["d", "c", "b"])
  assert.deepEqual(r.zRangeWithScores("z", "-inf", "(2", { by: "score" }), [{ value: "a", score: 1 }])
  assert.deepEqual(r.zRevRangeWithScores("z", 1, 1), [{ value: "d", score: 3 }])
  assert.deepEqual(r.zRevRangeByScoreWithScores("z", "(4", 2, { LIMIT: { offset: 2, count: 1 } }), [{ value: "b", score: 2 }])
  assert.throws(() => r.zRange("z", 0, 2, { BY: "错" }))
  assert.throws(() => r.zRange("z", 0, 2, { LIMIT: { offset: 0, count: 1 } }))
  assert.throws(() => r.zRangeByScore("z", 1, 3, { LIMIT: { offset: 1, count: 1.1 } }))
})

test("ZADD 兼容条件写入、分数增量和变动计数，非法分数不破坏原排名", t => {
  const r = setup(t)
  assert.equal(r.zAdd("z", { score: 3, value: "a" }, { XX: true }), 0)
  assert.equal(r.type("z"), "none")
  assert.equal(r.zAdd("z", 1, "a", 2, "b"), 2)
  r.expire("z", 60)
  assert.equal(r.zAdd("z", { score: 9, value: "a" }, { nx: true }), 0)
  assert.equal(r.zScore("z", "a"), 1)
  assert.equal(
    r.zAdd(
      "z",
      [
        { score: 3, value: "a" },
        { score: 2, value: "b" },
        { score: 4, value: "c" },
      ],
      { XX: true, CH: true, GT: true },
    ),
    1,
  )
  assert.equal(r.zAdd("z", { score: 4, value: "b" }, { LT: true, CH: true }), 0)
  assert.equal(r.zIncrBy("z", 1, "b"), 3)
  assert.equal(r.zCard("z"), 2)
  assert.equal(r.zRank("z", "a"), 0)
  assert.equal(r.zRevRank("z", "a"), 1)
  assert.equal(r.zRank("z", "missing"), null)
  assert.equal(r.zAdd("z", { value: "a", score: -1 }, { GT: true, INCR: true }), null)
  assert.equal(r.zAdd("z", { value: "a", score: 2 }, { GT: true, INCR: true }), 5)
  assert.throws(() => r.zAdd("z", { score: 3, value: "a" }, { NX: true, LT: true }))
  assert.throws(() => r.zAdd("z", { score: 3, value: "a" }, { bad: true }))
  assert.throws(() =>
    r.zAdd(
      "z",
      [
        { score: 1, value: "a" },
        { score: 2, value: "b" },
      ],
      { INCR: true },
    ),
  )
  assert.throws(() => r.zAdd("z", [{ score: 1, value: "a" }, { score: 2 }]))
  assert.equal(r.zScore("z", "a"), 5)
  assert.ok(r.ttl("z") > 0)
})

test("哈希多字段写入和批量读取保留顺序，错误参数不留下部分字段", t => {
  const r = setup(t)
  assert.equal(r.hSet("h", "a", "v", "b", 2, "a", 3), 2)
  r.expire("h", 60)
  assert.equal(
    r.hSet(
      "h",
      new Map([
        ["a", "改"],
        ["c", 4],
      ]),
    ),
    1,
  )
  assert.equal(r.hSet("h", ["d", 5, "e", 6]), 2)
  assert.equal(
    r.hSet("h", [
      ["__proto__", 7],
      ["b", ""],
    ]),
    1,
  )
  assert.equal(r.hSetNX("h", "b", 1), false)
  assert.equal(r.hSetNX("h", "f", 8), true)
  assert.equal(r.hExists("h", "b"), true)
  assert.equal(r.hExists("h", "none"), false)
  assert.deepEqual(r.hmGet("h", ["b", "none", "__proto__", "b"]), ["", null, "7", ""])
  assert.deepEqual(r.hmGet("none", "a", "b"), [null, null])
  assert.equal(r.hLen("h"), 7)
  assert.deepEqual(r.hKeys("h"), ["__proto__", "a", "b", "c", "d", "e", "f"])
  assert.deepEqual(r.hVals("h"), ["7", "改", "", "4", "5", "6", "8"])
  assert.throws(() => r.hSet("h", "a", "x", "b"))
  assert.throws(() => r.hSet("h", [["a", 0], ["b"]]))
  assert.equal(r.hGet("h", "a"), "改")
  assert.ok(r.ttl("h") > 0)
  r.set("s", "s")
  assert.throws(() => r.hLen("s"), /WRONGTYPE/)
})

test("INCRBY 和 DECRBY 保留 TTL 和 64 位精度，整批计数失败时回滚", async t => {
  const r = setup(t)
  r.set("count", "9007199254740992", { EX: 60 })
  assert.equal(r.incrBy("count", "1"), 9007199254740993n)
  assert.equal(r.decr("count"), 9007199254740992n)
  assert.equal(r.decrBy("count", 2), 9007199254740990)
  assert.ok(r.ttl("count") > 0)
  assert.equal(r.decrBy("x", -3), 3)
  assert.throws(() => r.decrBy("x", 1.5))
  assert.throws(() => r.decrBy("x", "-9223372036854775808"))
  assert.deepEqual(await r.multi().incrBy("x", 2).INCRBY("x", 3).decr("x").exec(), [5, 8, 7])
  await assert.rejects(r.multi().incrBy("x", 1).incrBy("count", "9223372036854775807").exec(), RangeError)
  assert.equal(r.get("x"), "7")
})

test("批量读写支持数组、对象、Map 和多参数，保持顺序并正确覆盖类型和 TTL", async t => {
  const r = setup(t)
  r.set("a", "before", { EX: 60 })
  r.hSet("b", "x", 1)
  r.set("expired", "x", { PXAT: 1 })
  assert.equal(r.exists("a", "b", "a", "expired", "missing"), 3)
  assert.deepEqual(r.mGet(["a", "b", "a", "expired"]), ["before", null, "before", null])
  assert.equal(r.mSet({ a: 1, b: 2 }), "OK")
  assert.equal(r.ttl("a"), -1)
  assert.equal(r.type("b"), "string")
  r.mSet(new Map([["c", 3]]))
  r.mSet(["d", 4, "e", 5])
  r.mSet([
    ["f", 6],
    ["g", 7],
  ])
  r.mSet("h", 8, "h", 9)
  assert.deepEqual(r.mGet("a", "b", "c", "d", "e", "f", "g", "h"), ["1", "2", "3", "4", "5", "6", "7", "9"])
  assert.throws(() => r.mSet("a", 0, "b"))
  assert.throws(() => r.mSet([["a", 0], ["b"]]))
  assert.equal(r.get("a"), "1")
  assert.deepEqual(await r.multi().EXISTS(["a", "b"]).unLink(["a", "a", "b"]).mget("a", "b").exec(), [2, 2, [null, null]])
  await assert.rejects(r.multi().mSet("new", 1, "c", 4).hSet("c", "x", 1).exec(), /WRONGTYPE/)
  assert.deepEqual(r.mGet(["new", "c"]), [null, "3"])
})

test("相对和绝对过期支持条件、毫秒及持久化，过期后不能恢复旧键", t => {
  const r = setup(t)
  let now = 1700000000000
  t.mock.method(Date, "now", () => now)
  r.set("k", "v", { EX: 60 })
  assert.equal(r.expire("k", 120, "NX"), false)
  assert.equal(r.expire("k", 60, "gt"), false)
  assert.equal(r.expire("k", 60, { lt: true }), false)
  assert.equal(r.pExpire("k", 60500, "XX", "GT"), true)
  assert.equal(r.pTTL("k"), 60500)
  assert.equal(r.pExpireTime("k"), now + 60500)
  assert.equal(r.expireTime("k"), now / 1000 + 61)
  assert.equal(r.persist("k"), true)
  assert.equal(r.persist("k"), false)
  assert.equal(r.pTTL("k"), -1)
  assert.equal(r.expire("k", 1, "GT"), false)
  assert.equal(r.expire("k", 1, "XX"), false)
  assert.equal(r.expireAt("k", now / 1000 + 2, "LT"), true)
  assert.throws(() => r.expire("k", 1, "GT", "LT"))
  assert.throws(() => r.expire("k", 1, "NX", "XX"))
  assert.throws(() => r.expire("k", 1, "typo"))
  assert.equal(r.pTTL("k"), 2000)
  assert.equal(r.pExpireAt("k", new Date(now + 123), "XX"), true)
  now += 123
  assert.equal(r.persist("k"), false)
  assert.equal(r.expireTime("k"), -2)
  r.pSetEx("k", 333, "x")
  assert.equal(r.pTTL("k"), 333)
  assert.equal(r.pExpire("k", 0, "LT"), true)
  assert.equal(r.get("k"), null)
})

test("SET 解析数字秒数、散写参数和大小写混合的选项，覆盖字符串正确处理 TTL", t => {
  const r = setup(t)
  t.mock.method(Date, "now", () => 1700000000000)
  for (const args of [[60], ["ex", "60"], [{ ex: 60 }], ["PX", 60000], ["ExAt", 1700000060], [{ pxAt: 1700000060000 }]]) {
    assert.equal(r.set("k", "v", ...args), "OK")
    assert.equal(r.ttl("k"), 60)
    assert.equal(r.set("k", "x", "nx", "get"), "v")
    assert.equal(r.set("k", "y", "xx", "keepTTL", "GET"), "v")
    assert.equal(r.ttl("k"), 60)
    assert.equal(r.set("k", "z"), "OK")
    assert.equal(r.ttl("k"), -1)
  }
  r.set("k", "v")
  for (const args of [[{ EX: 1.5 }], ["EX", 1.5], [1.5], [{ PX: 2.5 }], ["px", 2.5], ["EX"], ["NX", "xx"], ["ex", 1, "ex", 2], ["EX", 1, "px", 200], [{ EX: 5, Keepttl: true }], [{ typo: 7 }], [{ EX: null }], ["BAD"], [0]]) {
    assert.throws(() => r.set("k", "bad", ...args))
    assert.equal(r.get("k"), "v")
  }
  assert.throws(() => r.getEx("k", "EX", 1.5))
  assert.throws(() => r.getEx("k", { PX: 2.5 }))
  assert.equal(r.get("k"), "v")
})

test("客户端和事务中的命令忽略大小写，插件可安全探测可选能力", async t => {
  const r = setup(t)
  assert.equal(typeof r.notImplemented, "undefined")
  assert.equal("notImplemented" in r, false)
  assert.equal("hgeT" in r, true)
  assert.equal(typeof r.exec, "undefined")
  assert.equal(r.notImplemented?.("k"), undefined)
  assert.throws(() => r.notImplemented(), TypeError)
  r.HseT("h", "f", "1")
  assert.equal(r.hget("h", "f"), "1")
  assert.deepEqual(await r.MuLti().hINCRby("h", "f", 3).hget("h", "f").EXEC(), [4, "4"])
  assert.equal(r.multi().unknown, undefined)
  r.close()
  assert.throws(() => r.hGET("h", "f"), /已关闭/)
})

test("SET 按键类型和存在条件覆盖，过期后可更换类型", t => {
  const r = setup(t)
  r.hSet("k", "字段", "原值")
  r.expire("k", 60)
  assert.equal(r.set("k", "新值", { NX: true }), null)
  assert.throws(() => r.set("k", "新值", { GET: true }), /WRONGTYPE/)
  assert.throws(() => r.sAdd("k", "成员"), /WRONGTYPE/)
  assert.equal(r.hGet("k", "字段"), "原值")
  assert.equal(r.set("k", "新值", { XX: true, KEEPTTL: true }), "OK")
  assert.ok(r.ttl("k") > 0)
  assert.throws(() => r.hGet("k", "字段"), /WRONGTYPE/)
  assert.equal(r._db.prepare("SELECT count(*) FROM redis_hash").pluck().get(), 0)
  assert.equal(r.set("k", "保留", { GET: true }), "新值")
  assert.equal(r.ttl("k"), -1)
  for (const options of [{ NX: true, XX: true }, { EX: 0 }, { EX: -1 }, { PX: 1, KEEPTTL: true }]) assert.throws(() => r.set("k", "无效", options))
  assert.equal(r.get("k"), "保留")
  r.set("k", "过期", { PXAT: 1 })
  assert.equal(r.type("k"), "none")
  assert.equal(r.lPush("k", "列表"), 1)
  for (const seconds of [null, "", false, "  "]) assert.throws(() => r.expire("k", seconds), TypeError)
  assert.equal(r.lLen("k"), 1)
  assert.equal(r.expire("k", 0), true)
  assert.equal(r.ttl("k"), -2)
})

test("绝对到期时间按秒换算，NX 不覆盖已有到期时间", t => {
  const r = setup(t)
  const end = 1875000000
  t.mock.method(Date, "now", () => end * 1000 - 1)
  assert.equal(r.set("day", "1", { EXAT: end, NX: true }), "OK")
  assert.equal(r.set("day", "2", { EXAT: end + 1, NX: true }), null)
  assert.equal(r.get("day"), "1")
  Date.now.mock.mockImplementation(() => end * 1000)
  assert.equal(r.get("day"), null)
})

test("有序集合查询、计数、删除支持开区间，非法分数不改变数据", t => {
  const r = setup(t)
  r.zAdd(
    "z",
    [1, 2, 3, 4].map(score => ({ score, value: String(score) })),
  )
  assert.deepEqual(r.zRangeByScore("z", "(1", "(3"), ["2"])
  assert.equal(r.zCount("z", Buffer.from("(1"), Buffer.from("(3")), 1)
  assert.equal(r.zCount("z", "-inf", "(3"), 2)
  assert.throws(() => r.zRemRangeByScore("z", "无效", "+inf"))
  assert.throws(() =>
    r.zAdd("z", [
      { score: 10, value: "3" },
      { score: NaN, value: "5" },
    ]),
  )
  assert.equal(r.zRemRangeByScore("z", "(1", "(3"), 1)
  assert.deepEqual(r.zRange("z", 0, -1), ["1", "3", "4"])
  assert.equal(r.zScore("z", "3"), 3)
})

test("数组和多个参数独立删除，重复成员只计一次，删除最后一个成员清理 TTL", t => {
  const r = setup(t)
  const names = ["a", "b", "a,b"]
  r.zAdd(
    "zRem",
    names.map(value => ({ value, score: 1 })),
  )
  r.hSet("hDel", Object.fromEntries(names.map(n => [n, "1"])))
  r.sAdd("sRem", names)
  for (const command of ["zRem", "hDel", "sRem"]) {
    r.expire(command, 60)
    assert.equal(r[command](command, ["a", "b", "a"]), 2)
    assert.equal(r[command](command, "a,b", "a"), 1)
    assert.equal(r.ttl(command), -2)
  }
  assert.equal(r._db.prepare("SELECT count(*) FROM redis_expires").pluck().get(), 0)
})

test("多个管道的命令队列相互隔离，执行后可复用且不重放已提交命令", async t => {
  const r = setup(t)
  const a = r.multi().INCR("k")
  const b = r.MULTI().incr("k")
  assert.deepEqual(await a.exec(), [1])
  assert.deepEqual(await a.exec(), [])
  assert.deepEqual(await b.exec(), [2])
  assert.deepEqual(await a.incr("k").exec(), [3])
})

test("整数累加保留 64 位精度，溢出和非整数不覆盖旧值", async t => {
  const r = setup(t)
  r.set("k", "9007199254740992", { EX: 60 })
  assert.equal(r.incr("k"), 9007199254740993n)
  assert.equal(r.get("k"), "9007199254740993")
  assert.ok(r.ttl("k") > 0)
  r.hSet("h", { bad: "abc", min: "-9223372036854775808" })
  assert.throws(() => r.hIncrBy("h", "min", -1), RangeError)
  assert.throws(() => r.hIncrBy("h", "input", 1.5), TypeError)
  await assert.rejects(r.multi().incr("k").hIncrBy("h", "bad", 3).exec(), TypeError)
  assert.equal(r.get("k"), "9007199254740993")
  assert.deepEqual({ ...r.hGetAll("h") }, { bad: "abc", min: "-9223372036854775808" })
})

test("SCAN 使用数据库排序跨表分页，空键、0、特殊字符和多字节键均可继续", t => {
  const r = setup(t)
  r.set("", "空")
  r.hSet("0", { a: 1, b: 2 })
  r.hSet("1", "字段", 1)
  r.rPush("😀", ["a", "b"])
  r.sAdd("\ue000", "成员")
  r.set("*\n", "换行")
  r.set("过期", "忽略", { PXAT: 1 })
  const seen = []
  let cursor = 0
  do {
    const page = r.scan(cursor, { COUNT: 1 })
    seen.push(...page.keys)
    cursor = page.cursor
    assert.ok(seen.length <= 6)
  } while (cursor !== 0 && cursor !== "0")
  assert.deepEqual(seen, ["", "*\n", "0", "1", "\ue000", "😀"])
  assert.deepEqual(r.keys("\\**"), ["*\n"])
})
