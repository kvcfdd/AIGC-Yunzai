import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { Sequelize } from "sequelize"
import sqlite from "../lib/db.js"
import { createClient } from "../lib/redis/index.js"

const require = createRequire(import.meta.url)

/** 负索引与越界语义的参考实现 */
function expectedRange(all, start, stop) {
  let s = Number(start)
  let e = Number(stop)
  if (!Number.isFinite(s) || !Number.isFinite(e)) return []
  if (s < 0) s = Math.max(all.length + s, 0)
  if (e < 0) e = all.length + e
  if (s > e || s >= all.length) return []
  return all.slice(s, e + 1)
}

test("redis: zRange / lRange 区间语义与负索引一致", () => {
  const client = createClient(":memory:")
  const all = ["a", "b", "c", "d", "e", "f"]
  client.zAdd(
    "z",
    all.map((value, i) => ({ value, score: i + 1 })),
  )
  client.rPush("l", all)

  for (const [s, e] of [
    [0, 0],
    [1, 4],
    [2, 100],
    [-2, -1],
    [-4, -2],
    [-10, -3],
    [-3, -10],
    [1, -1],
    [2, -3],
    [-100, 2],
    [0, -1],
    [3, 2],
    [100, 200],
  ]) {
    assert.deepEqual(client.zRange("z", s, e), expectedRange(all, s, e), `zRange ${s},${e}`)
    assert.deepEqual(client.lRange("l", s, e), expectedRange(all, s, e), `lRange ${s},${e}`)
  }
  client.close()
})

test("redis: 批量写入返回语义不变", () => {
  const client = createClient(":memory:")
  assert.equal(client.hSet("h", { a: 1, b: 2 }), 2)
  assert.equal(client.hSet("h", { b: 3, c: 4 }), 1)
  assert.deepEqual({ ...client.hGetAll("h") }, { a: "1", b: "3", c: "4" })
  assert.equal(client.sAdd("s", ["x", "y", "x"]), 2)
  assert.equal(client.sRem("s", "x", "z"), 1)
  assert.deepEqual(client.sMembers("s"), ["y"])
  assert.equal(
    client.zAdd("z", [
      { value: "a", score: 1 },
      { value: "b", score: 2 },
    ]),
    2,
  )
  assert.equal(client.lPush("l", ["a", "b"]), 2)
  assert.deepEqual(client.lRange("l", 0, -1), ["b", "a"])
  client.close()
})

test("redis: multi 内复用写事务", async () => {
  const client = createClient(":memory:")
  const out = await client.multi().set("a", "1").hSet("h", "f", "v").sAdd("s", "m").exec()
  assert.deepEqual(out, ["OK", 1, 1])
  assert.equal(client.get("a"), "1")
  client.close()
})

test("sqlite3 垫片独立管理连接，命名参数兼容 : 与 @ 前缀", async () => {
  const sqlite3 = require("../lib/modules/sqlite3/index.js")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunzai-sqlite3-"))
  const file = path.join(dir, "shared.db")
  const first = new sqlite3.Database(file)
  const second = new sqlite3.Database(file)
  assert.notEqual(first._db, second._db)

  first.exec("create table t(a, b)")
  first.close()
  assert.equal(first._db.open, false)
  assert.equal(second._db.open, true)
  assert.throws(() => first.exec("SELECT 1"), /已关闭/)

  await new Promise((resolve, reject) => second.run("insert into t values (:a, @b)", { ":a": 1, "@b": 2 }, err => (err ? reject(err) : resolve())))
  const row = await new Promise(resolve => second.get("select a, b from t", (err, row) => resolve(err || row)))
  assert.deepEqual(row, { a: 1, b: 2 })

  second.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test("同一 SQLite 文件中 Sequelize 回滚不影响 Redis，关闭 Redis 不释放宿主连接", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunzai-transaction-"))
  const storage = path.join(dir, "main.db")
  const client = createClient(storage)
  const db = sqlite.open(storage)
  const sql = new Sequelize({ dialect: "sqlite", storage, logging: false })
  t.after(async () => {
    await sql.close()
    client.close()
    sqlite.forget(storage, db)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await sql.authenticate()
  const tx = await sql.transaction()
  try {
    await new Promise(resolve => setImmediate(resolve))
    client.set("key", "保留")
    await sql.query("CREATE TABLE plugin_test (id INTEGER)", { transaction: tx })
    assert.throws(() => client.set("key", "冲突"), { code: "SQLITE_BUSY" })
  } finally {
    await tx.rollback()
  }
  assert.equal(client.get("key"), "保留")
  const pipeline = client.multi().del("key")
  client.close()
  assert.equal(client.isReady, false)
  assert.throws(() => client.set("key", "覆盖"), /已关闭/)
  await assert.rejects(pipeline.exec(), /已关闭/)
  assert.equal(db.prepare("SELECT value FROM redis_kv WHERE key = 'key'").pluck().get(), "保留")
})
