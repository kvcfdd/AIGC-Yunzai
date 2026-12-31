import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import sqlite from "../lib/db.js"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createPluginClient } from "../lib/redis/plugin.js"
import { createClient } from "../lib/redis/index.js"

function setup(t) {
  const client = createPluginClient(":memory:")
  t.after(() => client.close())
  return client
}

test("原始事务中的 UNWATCH 参与排队，EXEC 和 DISCARD 参数错误时不提交", async t => {
  const r = setup(t)
  const raw = (...args) => r.sendCommand(args)
  await r.watch("k")
  await raw("MULTI")
  assert.equal(await raw("UNWATCH"), "QUEUED")
  await raw("SET", "k", "v")
  await r.executeIsolated(c => c.set("k", "other"))
  assert.equal(await raw("EXEC"), null)
  await raw("MULTI")
  assert.equal(await raw("UNWATCH"), "QUEUED")
  assert.deepEqual(await raw("EXEC"), ["OK"])
  for (const command of ["EXEC", "DISCARD"]) {
    await raw("MULTI")
    await raw("SET", "k", "bad")
    await assert.rejects(raw(command, "extra"), /wrong number/)
    if (command === "DISCARD") await assert.rejects(raw("EXEC"), /EXECABORT/)
    assert.equal(await r.get("k"), "other")
  }
})

test("同分成员按原始字节比较，排名、字典区间和弹出顺序一致", async t => {
  const r = setup(t),
    opts = r.commandOptions({ returnBuffers: true })
  const first = Buffer.from([65, 255]),
    second = Buffer.from("B"),
    last = Buffer.from("猫")
  await r.zAdd(
    "z",
    [last, second, first].map(value => ({ value, score: 1 })),
  )
  assert.deepEqual(await r.zRange(opts, "z", 0, -1), [first, second, last])
  assert.equal(await r.zRank("z", first), 0)
  assert.equal(await r.zRevRank("z", second), 1)
  assert.deepEqual(await r.zRangeByLex(opts, "z", Buffer.concat([Buffer.from("["), first]), "[B"), [first, second])
  assert.deepEqual(await r.zPopMin(opts, "z"), { value: first, score: 1 })
  assert.deepEqual(await r.zRange(opts, "z", 0, -1), [second, last])
})

test("显式重连后恢复初始库和客户端状态，旧观察和订阅已清空", async t => {
  const r = setup(t),
    other = r.duplicate()
  await other.connect()
  const id = await other.clientId()
  await other.select(4)
  await other.watch("k")
  await other.subscribe("foo", () => {})
  await other.disconnect()
  await other.connect()
  t.after(() => other.close())
  assert.notEqual(await other.clientId(), id)
  assert.equal(other.isPubSubActive, false)
  await r.set("k", "v")
  assert.deepEqual(await other.multi().get("k").exec(), ["v"])
  other.close()
  r.close()
  await r.connect()
  assert.equal(await r.ping(), "PONG")
})

test("阻塞后写入其他类型不误唤醒，正确类型出现后立即消费，取消等待会释放队列", async t => {
  const r = setup(t)
  const blocked = r.blPop(["a", "b"], 0.5)
  await r.set("a", "str")
  await r.rPush("unrelated", "item")
  await r.lPush("b", "value")
  assert.deepEqual(await blocked, { key: "b", element: "value" })
  await assert.rejects(r.blPop("a", 1), /WRONGTYPE/)
  const controller = new AbortController()
  const other = r.blPop(r.commandOptions({ signal: controller.signal }), "waiting", 0)
  controller.abort()
  await assert.rejects(other, { name: "AbortError" })
  for (const bad of [[0], [1], new Number(1), { toString: () => "1" }, "", null, true, {}]) await assert.rejects(r.blPop("waiting", bad), /timeout/)
  await r.rPush("waiting", "v")
  assert.equal(await r.lLen("waiting"), 1)
})

test("跨库复制所在的事务回滚后，首次创建的逻辑库仍可用", async t => {
  const store = createClient(":memory:")
  const r = createPluginClient(store)
  t.after(() => {
    r.close()
    store.close()
  })
  await r.set("k", "v")
  await assert.rejects(store.multi().copy("k", "k", { DB: 8 }).lPush("k", "wrong").exec())
  await r.select(8)
  assert.equal(await r.get("k"), null)
  await r.set("k", "new")
  const other = r.duplicate()
  t.after(() => other.close())
  await other.connect()
  assert.equal(await other.get("k"), "v")
})

test("订阅频道按字节区分，支持二进制回调和订阅信息", async t => {
  const r = setup(t),
    sub = r.duplicate()
  await sub.connect()
  t.after(() => sub.close())
  const a = Buffer.from([255]),
    b = Buffer.from([254]),
    seen = []
  await sub.subscribe(a, (message, channel) => seen.push([message, channel]), true)
  assert.equal(await r.publish(b, "x"), 0)
  assert.equal(await r.publish(a, b), 1)
  assert.deepEqual(seen, [[b, a]])
  assert.deepEqual(await r.pubSubChannels(r.commandOptions({ returnBuffers: true })), [a])
})

test("原始命令的参数校验不会误改状态，MATCH 可用 NOVALUES 作字面值", async t => {
  const r = setup(t)
  for (const cmd of ["CLIENT GETNAME x", "CLIENT SETNAME", "CONFIG GET", "PUBSUB NUMPAT x", "BITCOUNT k 1", "GETBIT k #1", "MULTI x"]) await assert.rejects(r.sendCommand(cmd.split(" ")), /ERR/)
  await r.hSet("h", "NOVALUES", "v")
  assert.deepEqual(await r.sendCommand(["HSCAN", "h", "0", "MATCH", "NOVALUES"]), ["0", ["NOVALUES", "v"]])
})

test("MOVE 对已占用的目标不覆盖，跨库迁移保留类型和过期时间", async t => {
  const r = setup(t)
  await r.hSet("k", "field", "value")
  await r.pExpireAt("k", 2300000000000)
  await assert.rejects(r.move("k", 0), /same/)
  assert.equal(await r.move("k", 1), true)
  assert.equal(await r.exists("k"), 0)
  await r.set("k", "new")
  assert.equal(await r.sendCommand(["MOVE", "k", "1"]), 0)
  await r.select(1)
  assert.equal(await r.hGet("k", "field"), "value")
  assert.equal(await r.pExpireTime("k"), 2300000000000)
})

test("最长公共子序列按字节返回内容、长度与匹配区间", async t => {
  const r = setup(t)
  await r.mSet({ a: "ohmytext", b: "mynewtext" })
  assert.equal(await r.lcs("a", "b"), "mytext")
  assert.equal(await r.lcsLen("a", "b"), 6)
  assert.deepEqual((await r.lcsIdxWithMatchLen("a", "b")).matches[0], { key1: { start: 4, end: 7 }, key2: { start: 5, end: 8 }, length: 4 })
  assert.deepEqual(await r.sendCommand(["LCS", "a", "b", "IDX", "MINMATCHLEN", "3", "WITHMATCHLEN"]), ["matches", [[[4, 7], [5, 8], 4]], "len", 6])
  assert.deepEqual(await r.lcsIdx("missing", "b"), { matches: [], length: 0 })
  assert.equal(await r.sendCommand(["SUBSTR", "a", "2", "3"]), "my")
  await assert.rejects(r.sendCommand(["LCS", "a", "b", "IDX", "LEN"]))
})

test("旧库升级哈希字段和排名索引，重开能读到副本，清库只影响 Redis 表", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunzai-redis-"))
  const file = path.join(dir, "test.db")
  let db = sqlite.open(file),
    r
  t.after(() => {
    r?.close()
    sqlite.forget(file, db)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  db.exec(`CREATE TABLE redis_hash(key TEXT NOT NULL,field TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(key,field));
 INSERT INTO redis_hash VALUES('old','field','original');
 CREATE TABLE redis_zset(key TEXT NOT NULL,member TEXT NOT NULL,score REAL NOT NULL,PRIMARY KEY(key,member));
 CREATE INDEX redis_zset_rank ON redis_zset(key,score,member);
 INSERT INTO redis_zset VALUES('z','old',1);
 CREATE TABLE plugin_demo(value TEXT); INSERT INTO plugin_demo VALUES('plugin');
 CREATE TABLE aigc_message(value TEXT); INSERT INTO aigc_message VALUES('ai');`)
  r = createPluginClient(file)
  assert.equal(db.pragma("index_info(redis_zset_rank)")[2].cid, -2)
  assert.deepEqual(await r.zRange("z", 0, -1), ["old"])
  assert.equal(await r.hGet("old", "field"), "original")
  assert.deepEqual(await r.hpExpireAt("old", "field", 2300000000123), [1])
  assert.equal(await r.copy("old", "copy", { destinationDb: 2 }), true)
  await r.flushDb()
  assert.equal(await r.dbSize(), 0)
  r.close()
  sqlite.forget(file, db)
  db = sqlite.open(file)
  r = createPluginClient(file)
  await r.select(2)
  assert.equal(await r.hGet("copy", "field"), "original")
  assert.deepEqual(await r.hpExpireTime("copy", "field"), [2300000000123])
  await r.select(0)
  await r.flushAll()
  await r.select(2)
  assert.equal(await r.dbSize(), 0)
  assert.equal(db.prepare("SELECT value FROM plugin_demo").pluck().get(), "plugin")
  assert.equal(db.prepare("SELECT value FROM aigc_message").pluck().get(), "ai")
})

test("二进制键与成员按字节匹配和分页，运算按内容比较", async t => {
  const r = setup(t),
    opts = r.commandOptions({ returnBuffers: true })
  const a = Buffer.from([65, 254]),
    b = Buffer.from([65, 255]),
    c = Buffer.from(a)
  await r.sAdd(a, [a, b])
  await r.sAdd(b, [c])
  await r.set("A猫", "cat")
  assert.deepEqual(await r.keys(opts, "A?"), [a, b])
  assert.deepEqual(await r.keys(opts, "A???"), [Buffer.from("A猫")])
  const page = await r.scan(opts, 0, { MATCH: "A*", COUNT: 2 })
  assert.deepEqual(page.keys, [Buffer.from("A猫"), a])
  const last = await r.scan(opts, page.cursor, { MATCH: "A*", COUNT: 2 })
  assert.deepEqual(last, { cursor: 0, keys: [b] })
  assert.deepEqual(await r.sInter(opts, [a, b, c]), [a])
  assert.deepEqual(await r.zUnionWithScores(opts, [a, b]), [
    { value: b, score: 1 },
    { value: a, score: 2 },
  ])
  assert.equal(await r.rename(a, c), "OK")
  assert.equal(await r.sCard(c), 2)
})

test("多字节前缀跨文本与二进制边界续读，首个二进制值也可独占下一页", async t => {
  const r = setup(t)
  const opts = r.commandOptions({ returnBuffers: true })
  const values = [Buffer.from("ÿ甲"), Buffer.from("ÿ乙"), Buffer.from([0xc3, 0xbf, 0xfe]), Buffer.from([0xc3, 0xbf, 0xff])]
  const extra = Buffer.from([0xc3, 0xc0, 0xff])
  for (const key of [...values, extra]) await r.hSet(key, "key", "val")
  await r.hSet("hash", new Map([...values, extra].map(k => [k, "x"])))
  const expected = [values[1], values[0], values[2], values[3]]
  assert.deepEqual(await r.keys(opts, "ÿ*"), expected)
  for (const COUNT of [1, 2, 3, 4]) {
    const options = { MATCH: "ÿ*", COUNT }
    assert.deepEqual(await Array.fromAsync(r.scanIterator(opts, options)), expected)
    assert.deepEqual(await Array.fromAsync(r.scanIterator(opts, { ...options, TYPE: "hash" })), expected)
    assert.deepEqual(await Array.fromAsync(r.hScanNoValuesIterator(opts, "hash", options)), expected)
  }
})

test("无效 UTF-8 字节的键、字段和成员互不冲突，支持批量查询和删除", async t => {
  const r = setup(t)
  const a = Buffer.from([255, 0]),
    b = Buffer.from([254, 0]),
    opts = r.commandOptions({ returnBuffers: true })
  await r.set(a, "one")
  await r.set(b, "two")
  assert.deepEqual(await r.mGet([a, b]), ["one", "two"])
  assert.deepEqual(await r.keys(opts, "*"), [b, a])
  await r.hSet("hash", a, "a", b, "b")
  assert.deepEqual(await r.hmGet("hash", [b, a]), ["b", "a"])
  assert.deepEqual(await r.hKeys(opts, "hash"), [b, a])
  assert.deepEqual(await r.sendCommand(["HGETALL", "hash"], { returnBuffers: true }), [b, Buffer.from("b"), a, Buffer.from("a")])
  await r.sAdd("set", [a, b])
  assert.equal(await r.sCard("set"), 2)
  assert.deepEqual(await r.smIsMember("set", [a, Buffer.from([250])]), [true, false])
  assert.deepEqual(await r.sMembers(opts, "set"), [b, a])
  await r.zAdd("z", [
    { score: 1, value: a },
    { score: 2, value: b },
  ])
  assert.deepEqual(await r.zmScore("z", [b, a]), [2, 1])
  assert.deepEqual(await r.zRange(opts, "z", 0, -1), [a, b])
  assert.equal(await r.zRem("z", a), 1)
  assert.equal(await r.hDel("hash", a), 1)
  assert.equal(await r.sRem("set", a), 1)
  assert.equal(await r.del([a, b, a]), 2)
})

test("哈希字段秒数取上整，SELECT 的高级方法和原始方法返回值不同", async t => {
  const r = setup(t)
  assert.equal(await r.select(0), undefined)
  assert.equal(await r.sendCommand(["SELECT", "0"]), "OK")
  await r.hSet("h", "a", "v")
  await r.hpExpireAt("h", "a", 2300000000001)
  assert.deepEqual(await r.hExpireTime("h", "a"), [2300000001])
})

test("列表阻塞队列按等待顺序唤醒，支持跨键移动、超时、断线与事务内立即返回", async t => {
  const r = setup(t),
    reader = r.duplicate()
  await reader.connect()
  t.after(() => reader.close())
  const a = reader.blPop(["absent", "l"], 1)
  const b = reader.brPop("l", 1)
  await r.multi().rPush("l", ["a", "b", "c"]).rPush("l", "d").exec()
  assert.deepEqual(await a, { key: "l", element: "a" })
  assert.deepEqual(await b, { key: "l", element: "d" })
  assert.deepEqual(await r.lmPop(["missing", "l"], "LEFT", { COUNT: 5 }), ["l", ["b", "c"]])
  const waiting = reader.blMove("src", "dst", "LEFT", "RIGHT", 1)
  await r.lPush("src", "v")
  assert.equal(await waiting, "v")
  assert.deepEqual(await reader.blmPop(1, ["dst"], "RIGHT"), ["dst", ["v"]])
  assert.equal(await reader.blPop("empty", 0.01), null)
  assert.deepEqual(await reader.multi().blPop("empty", 0).set("k", "v").exec(), [null, "OK"])
  const blocked = reader.brPopLPush("a", "b", 0)
  const rejection = assert.rejects(blocked, /closed/i)
  reader.close()
  await rejection
  await r.rPush("a", "x")
  assert.equal(await r.lLen("a"), 1)
})

test("事务及流水线在消费前校验阻塞超时，合法阻塞命令只尝试一次", async t => {
  const r = setup(t)
  await r.rPush("jobs", "job")
  await r.zAdd("z", { value: "top", score: 2 })
  const batch = r.multi().blPop("jobs", -1).addCommand(["BLMOVE", "jobs", "done", "LEFT", "RIGHT", "bad"]).bzmPop(-1, ["z"], "MIN").set("ok", "1")
  await assert.rejects(batch.exec(), e => {
    assert.deepEqual(e.errorIndexes, [0, 1, 2])
    assert.equal(e.replies[3], "OK")
    return true
  })
  await assert.rejects(r.pipeline().addCommand(["BLPOP", "jobs", "bad"]).exec(), e => e.errorIndexes[0] === 0)
  assert.deepEqual(await r.lRange("jobs", 0, -1), ["job"])
  assert.equal(await r.exists("done"), 0)
  assert.equal(await r.zCard("z"), 1)
})

test("事务、管线与迭代器在读取前检查取消信号", async t => {
  const r = setup(t)
  await r.mSet({ a: "1", b: "2" })
  const aborted = new AbortController()
  aborted.abort()
  const options = r.commandOptions({ signal: aborted.signal })
  await assert.rejects(r.multi().set("x", "1").get(options, "a").exec(), { name: "AbortError" })
  await assert.rejects(r.pipeline().set("x", "1").get(options, "a").exec(), { name: "AbortError" })
  assert.equal(await r.exists("x"), 0)
  await assert.rejects(r.scanIterator(options).next(), { name: "AbortError" })
  await assert.rejects(r.hScanIterator(options, "none").next(), { name: "AbortError" })
  const live = new AbortController()
  const iterator = r.scanIterator(r.commandOptions({ signal: live.signal }), { COUNT: 1 })
  assert.equal((await iterator.next()).done, false)
  live.abort()
  await assert.rejects(iterator.next(), { name: "AbortError" })
})

test("定时器尚未执行时，已过期的等待不会消费新数据", async t => {
  const r = setup(t)
  let now = 1900000000000
  t.mock.method(Date, "now", () => now)
  const missed = r.blPop("jobs", 0.01)
  const active = r.blPop("jobs", 0)
  now += 15
  await r.rPush("jobs", "late")
  assert.equal(await missed, null)
  assert.deepEqual(await active, { key: "jobs", element: "late" })
})

test("阻塞移动产生新数据时优先唤醒目标列表的首个等待者", async t => {
  const r = setup(t)
  const first = r.blPop("dst", 1)
  const move = r.blMove("src", "dst", "LEFT", "RIGHT", 1)
  const last = r.blPop("dst", 1)
  await r.rPush("src", "a")
  await r.rPush("dst", "b")
  assert.equal(await move, "a")
  assert.equal((await first).element, "a")
  assert.equal((await last).element, "b")
})

test("有序队列和原始批量弹出使用各自的回复格式，等待时不阻塞事件循环", async t => {
  const r = setup(t)
  const other = r.duplicate()
  await other.connect()
  t.after(() => other.close())
  const first = other.bzPopMax("zs", 1)
  await new Promise(resolve => setImmediate(resolve))
  await r.zAdd("zs", [
    { score: 3, value: "a" },
    { score: 4, value: "b" },
    { score: 5, value: "c" },
  ])
  assert.deepEqual(await first, { key: "zs", value: "c", score: 5 })
  assert.deepEqual(await r.zmPop(["none", "zs"], "MIN"), { key: "zs", elements: [{ value: "a", score: 3 }] })
  assert.deepEqual(await r.sendCommand(["BZMPOP", "1", "1", "zs", "MAX", "COUNT", "3"]), ["zs", [["b", "4"]]])
  const later = other.sendCommand(["BLPOP", "q", "1"])
  await r.rPush("q", ["a", "b", "c"])
  assert.deepEqual(await later, ["q", "a"])
  assert.deepEqual(await r.sendCommand(["LMPOP", "1", "q", "LEFT", "COUNT", "2"]), ["q", ["b", "c"]])
  await assert.rejects(other.blPop("empty", -1))
})

test("WATCH 检测改回原值、过期和创建后删除，隔离不同库，执行后自动解除", async t => {
  const r = setup(t),
    writer = r.duplicate()
  await writer.connect()
  t.after(() => writer.close())
  await r.set("s", "original")
  assert.equal(await r.watch(["s", "other"]), "OK")
  await writer.set("s", "tmp")
  await writer.set("s", "original")
  await assert.rejects(r.multi().set("after", "x").get("s").exec(), err => err.constructor.name === "WatchError")
  assert.equal(await writer.get("after"), null)
  await writer.set("s", "abc")
  assert.deepEqual(await r.multi().get("s").exec(), ["abc"])
  await r.watch("empty")
  await writer.multi().rPush("empty", "v").del("empty").exec()
  await assert.rejects(r.multi().get("s").exec(), /watched/)
  await r.watch("s")
  await writer.select(1)
  await writer.set("s", "other")
  assert.deepEqual(await r.multi().get("s").exec(), ["abc"])
  await writer.select(0)
  let now = 1900000000000
  t.mock.method(Date, "now", () => now)
  await writer.pExpire("s", 100)
  await r.watch("s")
  now += 100
  await assert.rejects(r.multi().incr("n").exec(), /watched/)
  await r.watch("s")
  await r.unwatch()
  await writer.set("s", "new")
  assert.deepEqual(await r.multi().get("s").exec(), ["new"])
})

test("FLUSHDB 和 FLUSHALL 让不存在的被观察键失效", async t => {
  const r = setup(t)
  const writer = await r.duplicate().connect()
  t.after(() => writer.close())
  await r.watch("missing")
  await writer.flushDb()
  await assert.rejects(r.multi().get("missing").exec(), /watched/)
  await r.watch("also-missing")
  await writer.flushAll()
  await assert.rejects(r.multi().get("also-missing").exec(), /watched/)
})

test("原始 MULTI 按顺序排队，DISCARD、错误中止和 WATCH 均可用", async t => {
  const r = setup(t)
  const raw = (...args) => r.sendCommand(args)
  assert.equal(await raw("MULTI"), "OK")
  assert.equal(await raw("SET", "k", "v"), "QUEUED")
  assert.equal(await raw("GET", "k"), "QUEUED")
  assert.deepEqual(await raw("EXEC"), ["OK", "v"])
  await raw("MULTI")
  await raw("DEL", "k")
  assert.equal(await raw("DISCARD"), "OK")
  assert.equal(await r.get("k"), "v")
  await raw("MULTI")
  await raw("DEL", "k")
  await assert.rejects(raw("badcommand"))
  await assert.rejects(raw("EXEC"), /EXECABORT/)
  assert.equal(await r.get("k"), "v")
  await raw("WATCH", "k")
  await r.executeIsolated(other => other.set("k", "changed"))
  await raw("MULTI")
  await raw("GET", "k")
  assert.equal(await raw("EXEC"), null)
})

test("订阅随原始事务提交或丢弃，批次执行与扫描续页检查连接状态", async t => {
  const r = setup(t)
  const sub = await r.duplicate().connect()
  t.after(() => sub.close())
  const raw = (...args) => sub.sendCommand(args)
  await r.mSet({ a: 1, b: 2, c: 3 })
  const batch = sub.multi().set("key", "value")
  const iterator = sub.scanIterator({ COUNT: 1 })
  await iterator.next()
  await raw("MULTI")
  assert.equal(await raw("SUBSCRIBE", "topic"), "QUEUED")
  assert.equal(sub.isPubSubActive, false)
  assert.equal(await raw("DISCARD"), "OK")
  assert.equal(await r.publish("topic", "no"), 0)
  await raw("MULTI")
  await raw("SUBSCRIBE", "topic")
  assert.deepEqual(await raw("EXEC"), [["subscribe", "topic", 1]])
  assert.equal(sub.isPubSubActive, true)
  await assert.rejects(batch.exec(), /subscriber/)
  await assert.rejects(iterator.next(), /subscriber/)
  await assert.rejects(sub.scanIterator().next(), /subscriber/)
  await sub.unsubscribe()
  const more = sub.scanIterator({ COUNT: 1 })
  await more.next()
  const pending = sub.multi().set("key", "value")
  sub.close()
  await assert.rejects(more.next(), /closed/)
  await assert.rejects(pending.exec(), /closed/)
  assert.equal(await r.get("key"), null)
})

test("普通订阅与模式订阅跨逻辑库，监听器独立注销，断开后清理", async t => {
  const r = setup(t),
    sub = r.duplicate({ database: 1 })
  await sub.connect()
  t.after(() => sub.close())
  const seen = []
  const f = (msg, ch) => seen.push([msg, ch])
  const g = (msg, ch) => seen.push(["p", msg, ch])
  await sub.subscribe(["foo", "bar"], f)
  await sub.pSubscribe("fo*", g)
  assert.ok(sub.isPubSubActive)
  await assert.rejects(sub.get("x"), /SUBSCRIBE|subscriber/i)
  assert.equal(await r.publish("foo", "hello"), 2)
  assert.deepEqual(seen, [
    ["hello", "foo"],
    ["p", "hello", "foo"],
  ])
  await sub.unsubscribe("foo", f)
  assert.equal(await r.publish("foo", "again"), 1)
  await sub.pUnsubscribe()
  await sub.subscribe("binary", f, true)
  assert.equal(await r.publish("binary", Buffer.from([1, 255])), 1)
  assert.deepEqual(seen.at(-1), [Buffer.from([1, 255]), Buffer.from("binary")])
  await sub.disconnect()
  assert.equal(await r.publish("bar", "x"), 0)
})

test("排行榜运算支持混合集合、负权重、重复来源、范围存储及错误回滚", async t => {
  const r = setup(t)
  await r.zAdd("a", [
    { score: 2, value: "x" },
    { score: 3, value: "y" },
    { score: 9, value: "w" },
  ])
  await r.sAdd("b", ["x", "y", "z"])
  assert.deepEqual(await r.zInterWithScores(["a", "b"], { WEIGHTS: [-1, 1] }), [
    { value: "y", score: -2 },
    { value: "x", score: -1 },
  ])
  assert.equal(await r.zInterCard(["a", "b"], 1), 1)
  assert.deepEqual(await r.zDiff(["a", "b"]), ["w"])
  assert.deepEqual(await r.zUnion(["a", "b"]), ["z", "x", "y", "w"])
  assert.deepEqual(await r.sendCommand(["ZINTER", "2", "a", "a", "WEIGHTS", "2", "3", "AGGREGATE", "MAX", "WITHSCORES"]), ["x", "6", "y", "9", "w", "27"])
  await r.expire("a", 12)
  assert.equal(await r.zUnionStore("a", ["a", "b"], { AGGREGATE: "MIN" }), 4)
  assert.equal(await r.ttl("a"), -1)
  assert.equal(await r.zRangeStore("tmp", "a", 9, 1, { BY: "SCORE", REV: true, LIMIT: { offset: 0, count: 1 } }), 1)
  assert.deepEqual(await r.zRandMemberCountWithScores("tmp", -2), [
    { value: "w", score: 9 },
    { value: "w", score: 9 },
  ])
  assert.deepEqual(await r.sendCommand(["ZRANDMEMBER", "tmp", "2", "WITHSCORES"]), ["w", "9"])
  assert.equal(await r.zDiffStore("tmp", ["a", "tmp"]), 3)
  await r.set("bad", "not set")
  await assert.rejects(r.zInterStore("tmp", ["bad", "b"]), /WRONGTYPE/)
  assert.equal(await r.zCard("tmp"), 3)
  assert.equal(await r.zInterStore("tmp", ["missing", "a"]), 0)
  assert.equal(await r.type("tmp"), "none")
})

test("SORT 按外部权重和哈希字段排序、分页和写回列表", async t => {
  const r = setup(t)
  await r.rPush("l", ["3", "2", "10"])
  await r.mSet({ "w:2": 7, "w:10": 4, "w:3": 5 })
  await r.hSet("name:10", "v", "ten")
  assert.deepEqual(await r.sort("l"), ["2", "3", "10"])
  assert.deepEqual(await r.sortRo("l", { ALPHA: true, DIRECTION: "DESC" }), ["3", "2", "10"])
  assert.deepEqual(await r.sort("l", { BY: "w:*", GET: ["#", "name:*->v"], LIMIT: { offset: 0, count: 2 } }), ["10", "ten", "3", null])
  assert.equal(await r.sendCommand(["SORT", "l", "DESC", "STORE", "l"]), 3)
  assert.deepEqual(await r.lRange("l", 0, -1), ["10", "3", "2"])
})

test("SORT 将二进制成员和含箭头的成员完整插入外部键名", async t => {
  const r = setup(t)
  const a = Buffer.from([255]),
    b = Buffer.from([254])
  const opts = r.commandOptions({ returnBuffers: true })
  await r.rPush("ids", [a, b, "a->b"])
  for (const [id, score] of [
    [a, 3],
    [b, 1],
    ["a->b", 2],
  ]) {
    await r.set(Buffer.concat([Buffer.from("score:"), Buffer.from(id)]), score)
    await r.hSet(Buffer.concat([Buffer.from("name:"), Buffer.from(id)]), "x", id)
  }
  assert.deepEqual(await r.sort(opts, "ids", { BY: "score:*", GET: "name:*->x" }), [b, Buffer.from("a->b"), a])
  assert.equal(await r.sendCommand(["SORT", "ids", "BY", "score:*", "GET", "name:*->x", "STORE", "out"]), 3)
  assert.deepEqual(await r.lRange(opts, "out", 0, -1), [b, Buffer.from("a->b"), a])
})

test("位图按高位优先，支持零填充、负区间、位模式、原地运算和过期", async t => {
  const r = setup(t)
  assert.equal(await r.getBit("n", 55), 0)
  assert.equal(await r.setBit("n", 0, 1), 0)
  assert.equal(await r.setBit("n", 0, 1), 1)
  await r.expire("n", 30)
  await r.setBit("n", 10, 1)
  assert.equal(await r.bitCount("n"), 2)
  assert.equal(await r.bitCount("n", { start: -1, end: -1 }), 1)
  assert.equal(await r.bitCount("n", { start: 1, end: 9, mode: "BIT" }), 0)
  assert.equal(await r.bitPos("n", 1, 1), 10)
  assert.equal(await r.bitPos("n", 0, 0, 0, "BIT"), -1)
  assert.equal(await r.getBit("n", 10), 1)
  assert.ok((await r.ttl("n")) > 0)
  assert.deepEqual(await r.get(r.commandOptions({ returnBuffers: true }), "n"), Buffer.from([128, 32]))
  assert.equal(await r.bitOp("NOT", "n", "n"), 2)
  assert.equal(await r.ttl("n"), -1)
  assert.equal(await r.bitCount("n"), 14)
  assert.equal(await r.sendCommand(["BITOP", "XOR", "n", "n", "n"]), 2)
  assert.equal(await r.bitCount("n"), 0)
  await assert.rejects(r.setBit("n", -1, 0))
  await assert.rejects(r.setBit("n", 0, 2))
})

test("BITFIELD 支持跨字节、有符号、乘位宽偏移、溢出策略和只读命令", async t => {
  const r = setup(t)
  assert.deepEqual(
    await r.bitField("bits", [
      { operation: "SET", encoding: "i5", offset: "#1", value: -3 },
      { operation: "GET", encoding: "i5", offset: 5 },
      { operation: "INCRBY", encoding: "i5", offset: 5, increment: 19 },
    ]),
    [0, -3, -16],
  )
  assert.deepEqual(await r.sendCommand(["BITFIELD", "bits", "OVERFLOW", "SAT", "INCRBY", "i5", "5", "-1", "OVERFLOW", "FAIL", "INCRBY", "i5", "5", "-1"]), [-16, null])
  assert.deepEqual(await r.bitFieldRo("bits", [{ encoding: "u5", offset: 5 }]), [16])
  await assert.rejects(r.sendCommand(["BITFIELD_RO", "bits", "SET", "i5", "5", "1"]))
  await assert.rejects(r.sendCommand(["BITFIELD", "bits", "SET", "i5", "5", "3", "GET", "u64", "0"]))
  assert.deepEqual(await r.sendCommand(["BITFIELD_RO", "bits", "GET", "i5", "5"]), [-16])
})

test("哈希字段过期覆盖条件、读写、复制、续期、清扫和最后一项过期", async t => {
  const r = setup(t)
  let now = 1900000000000
  t.mock.method(Date, "now", () => now)
  await r.hSet("h", { a: "1", b: "2", c: "3", d: "4" })
  await r.expire("h", 60)
  assert.deepEqual(await r.hpExpire("h", ["a", "missing", "b"], 1800, "NX"), [1, -2, 1])
  assert.deepEqual(await r.hExpire("h", ["a", "c"], 2, "GT"), [1, 0])
  assert.deepEqual(await r.hExpireAt("h", "c", new Date(now + 2000), "LT"), [1])
  assert.deepEqual(await r.hTTL("h", ["a", "b", "c", "d", "x"]), [2, 2, 2, -1, -2])
  await r.hIncrBy("h", "a", 1)
  await r.hSet("h", "b", "2")
  assert.deepEqual(await r.hpExpireTime("h", ["a", "b"]), [now + 2000, -1])
  assert.deepEqual(await r.hPersist("h", ["c", "d", "x"]), [1, -1, -2])
  assert.deepEqual(await r.sendCommand(["HEXPIRE", "h", "0", "FIELDS", "2", "c", "x"]), [2, -2])
  assert.deepEqual(await r.sendCommand(["HPEXPIREAT", "h", String(now + 2000), "FIELDS", "2", "b", "d"]), [1, 1])
  assert.deepEqual(await r.sendCommand(["HPTTL", "h", "FIELDS", "2", "a", "b"]), [2000, 2000])
  await r.copy("h", "copy")
  await r.rename("h", "renamed")
  await r.hSet("renamed", "x", "ok")
  now += 2000
  assert.equal(await r.dbSize(), 1)
  assert.deepEqual(await r.keys("*"), ["renamed"])
  assert.deepEqual(
    (await r.multi().hGetAll("renamed").hGetAll("copy").exec()).map(x => ({ ...x })),
    [{ x: "ok" }, {}],
  )
  assert.equal(await r.ttl("copy"), -2)
  assert.equal(await r.hLen("renamed"), 1)
  assert.equal(await r.ttl("renamed"), 58)
  assert.deepEqual(await r.hExpire("renamed", "x", 0), [2])
  assert.equal(await r.ttl("renamed"), -2)
  await r.hSet("sweep", "a", "1")
  await r.hpExpire("sweep", "a", 1)
  now++
  r.sweep()
  assert.equal(await r.exists("sweep"), 0)
  await r.rPush("sweep", "same")
  assert.equal(await r.type("sweep"), "list")
})

test("列表按实际位置插入、查找、限制搜索方向和有条件追加", async t => {
  const r = setup(t)
  assert.equal(await r.lPushX("l", "a"), 0)
  assert.equal(await r.lInsert("l", "before", "x", "b"), 0)
  await r.rPush("l", ["a", "x", "b", "x"])
  await r.expire("l", 60)
  await r.lRem("l", 1, "b")
  assert.equal(await r.rPushX("l", ["c", "x"]), 5)
  assert.equal(await r.lInsert("l", "AFTER", "x", "b"), 6)
  assert.equal(await r.lInsert("l", "BEFORE", "d", "e"), -1)
  assert.deepEqual(await r.lRange("l", 0, -1), ["a", "x", "b", "x", "c", "x"])
  assert.equal(await r.lPos("l", "x", { RANK: 2 }), 3)
  assert.deepEqual(await r.lPosCount("l", "x", 0, { RANK: -1, MAXLEN: 3 }), [5, 3])
  assert.deepEqual(await r.sendCommand(["LPOS", "l", "x", "RANK", "-2", "COUNT", "1"]), [3])
  assert.equal(await r.lPos("l", "z"), null)
  assert.ok((await r.ttl("l")) > 0)
})

test("集合写回支持重叠目标、清理旧 TTL 和交集计数上限", async t => {
  const r = setup(t)
  await r.sAdd("a", ["b", "c", "d"])
  await r.sAdd("b", ["a", "b", "c"])
  await r.expire("b", 80)
  assert.equal(await r.sInterCard(["a", "b"], 1), 1)
  assert.equal(await r.sendCommand(["SINTERCARD", "2", "a", "b"]), 2)
  assert.equal(await r.sUnionStore("b", ["a", "b"]), 4)
  assert.equal(await r.ttl("b"), -1)
  assert.equal(await r.sDiffStore("b", ["b", "a"]), 1)
  assert.deepEqual(await r.sMembers("b"), ["a"])
  assert.equal(await r.sInterStore("a", ["a", "b"]), 0)
  assert.equal(await r.exists("a"), 0)
})

test("哈希随机字段和无值扫描、排名带分数兼容两种接口", async t => {
  const r = setup(t)
  await r.hSet("h", "x", "123")
  assert.equal(await r.hRandField("h"), "x")
  assert.deepEqual(await r.hRandFieldCount("h", -2), ["x", "x"])
  assert.deepEqual({ ...(await r.hRandFieldCountWithValues("h", 3)) }, { x: "123" })
  assert.deepEqual(await r.sendCommand(["HRANDFIELD", "h", "-2", "WITHVALUES"]), ["x", "123", "x", "123"])
  assert.deepEqual(await r.hScanNoValues("h", 0), { cursor: 0, keys: ["x"] })
  assert.deepEqual(await Array.fromAsync(r.hScanNoValuesIterator("h")), ["x"])
  assert.deepEqual(await r.sendCommand(["HSCAN", "h", "0", "NOVALUES"]), ["0", ["x"]])
  await r.zAdd("z", { score: 3, value: "a" })
  assert.deepEqual(await r.sendCommand(["ZRANK", "z", "a", "WITHSCORE"]), [0, "3"])
  assert.deepEqual(await r.zRevRankWithScore("z", "a"), { rank: 0, score: 3 })
  assert.equal(await r.sendCommand(["ZREVRANK", "z", "no", "WITHSCORE"]), null)
})

test("独立连接共享数据库，切库、名称、连接事件和关闭互相隔离", async t => {
  const r = setup(t)
  const other = r.duplicate()
  t.after(() => other.close())
  assert.equal(other.isOpen, false)
  const events = []
  for (const e of ["connect", "ready", "end"]) other.once(e, () => events.push(e))
  await other.connect()
  assert.deepEqual(events, ["connect", "ready"])
  assert.notEqual(await r.clientId(), await other.clientId())
  assert.equal(await other.clientGetName(), null)
  assert.equal(await other.clientSetName("test"), "OK")
  assert.equal(await other.sendCommand(["CLIENT", "GETNAME"]), "test")
  assert.equal(await r.clientGetName(), null)
  await r.set("k", "a", { EX: 60 })
  assert.equal(await other.get("k"), "a")
  await other.select(1)
  assert.equal(await other.get("k"), null)
  await other.hSet("k", "f", "b")
  assert.equal(await r.copy("k", "k", { destinationDb: 1 }), false)
  assert.equal(await r.copy("k", "k", { destinationDb: 1, replace: true }), true)
  assert.equal(await other.get("k"), "a")
  assert.equal(await other.pExpireTime("k"), await r.pExpireTime("k"))
  assert.equal(await other.touch(["k", "k", "no"]), 2)
  assert.equal(await other.randomKey(), "k")
  await assert.rejects(other.select(-1))
  await other.flushDb()
  assert.equal(await other.dbSize(), 0)
  assert.equal(await r.get("k"), "a")
  await other.set("m", "b")
  await r.flushAll()
  assert.equal(await other.get("m"), null)
  assert.equal(await r.randomKey(), null)
  await other.quit()
  assert.deepEqual(events, ["connect", "ready", "end"])
  await assert.rejects(other.get("k"))
  assert.equal(await r.ping(), "PONG")
})

test("键复制支持所有类型和跨库目标，覆盖时不继承目标 TTL", async t => {
  const r = setup(t)
  await r.multi().rPush("l", ["x", "y"]).sAdd("s", "x").hSet("h", "k", "v").zAdd("z", { score: 1, value: "x" }).exec()
  for (const k of ["l", "s", "h", "z"]) {
    await r.set("dest", "old", { EX: 30 })
    assert.equal(await r.sendCommand(["COPY", k, "dest", "REPLACE"]), 1)
    assert.equal(await r.type("dest"), await r.type(k))
    assert.equal(await r.ttl("dest"), -1)
    assert.equal(await r.copy(k, k + "1", { DB: 2 }), true)
  }
  await r.select(2)
  assert.equal(await r.dbSize(), 4)
  assert.deepEqual(await r.lRange("l1", 0, -1), ["x", "y"])
  assert.equal(await r.hGet("h1", "k"), "v")
  assert.equal(await r.zScore("z1", "x"), 1)
  assert.deepEqual(await r.sMembers("s1"), ["x"])
  await assert.rejects(r.copy("s1", "s1"))
  assert.equal(await r.copy("missing", "s1"), false)
})

test("服务查询、时间格式与可写运行配置", async t => {
  const r = setup(t)
  assert.equal(await r.echo("你好"), "你好")
  assert.ok((await r.time()) instanceof Date)
  assert.equal((await r.sendCommand(["TIME"])).length, 2)
  assert.match(await r.info("server"), /redis_version:/)
  assert.equal((await r.configGet("databases")).databases, "16")
  assert.equal(await r.configSet("timeout", "45"), "OK")
  assert.equal((await r.configGet("timeout")).timeout, "45")
  await assert.rejects(r.configSet("unknown", "42"))
  assert.equal(await r.save(), "OK")
  assert.match(await r.bgSave(), /Background saving started/)
})
