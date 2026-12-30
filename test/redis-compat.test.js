import test from "node:test"
import assert from "node:assert/strict"
import { createClient } from "../lib/redis/index.js"

function setup(t) {
  const client = createClient(":memory:")
  t.after(() => client.close())
  return client
}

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
