import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import YAML from "yaml"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { makeLog() {} }

const repo = process.cwd()
const originalCwd = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webui-config-merge-"))
fs.mkdirSync(path.join(dir, "config/default_config"), { recursive: true })
fs.mkdirSync(path.join(dir, "config/config"), { recursive: true })
fs.writeFileSync(path.join(dir, "config/default_config/bot.yaml"), "file_watch: false\n")
fs.writeFileSync(path.join(dir, "config/default_config/aigc.yaml"), "{}\n")
fs.writeFileSync(path.join(dir, "config/default_config/db.yaml"), "storage: main.db\ndialect: sqlite\nlogging: false\n")
fs.writeFileSync(path.join(dir, "config/default_config/renderer.yaml"), "browser:\n  concurrency: 5\n  idleTime: 30\nserver:\n  enable: false\n")
fs.writeFileSync(
  path.join(dir, "config/default_config/sample.yaml"),
  YAML.stringify({
    section: { alpha: 1, nested: { x: 1, y: 2 }, list: ["a"] },
    top: "default",
  }),
)
fs.writeFileSync(path.join(dir, "config/config/sample.yaml"), YAML.stringify({ section: { alpha: 9, retired: true }, legacy: 42 }))
fs.writeFileSync(path.join(dir, "config/default_config/group.yaml"), YAML.stringify({ default: { groupCD: 500, botAlias: ["云崽"] } }))
fs.writeFileSync(path.join(dir, "config/config/group.yaml"), YAML.stringify({ default: { groupCD: 0 }, 123: { botAlias: ["测试"], retired: true }, "9:default": { groupCD: 50 } }))
fs.writeFileSync(path.join(dir, "config/config/custom.yaml"), "extra: 1\n")

process.chdir(dir)
const { getConfig, saveConfig, configHistory, getRaw, saveRaw } = await import(pathToFileURL(path.join(repo, "lib/webui/store.js")).href)

test.after(() => {
  process.chdir(originalCwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("WebUI 表单和原文均保护主库路径与类型，热重载仅更新其他设置", async () => {
  const { default: cfg } = await import("../../lib/config/config.js")
  const name = "core:db"
  const original = getRaw(name)
  assert.equal(cfg.db.storage, "main.db")
  await assert.rejects(saveConfig(name, { storage: "other.db" }), { status: 400 })
  await assert.rejects(saveRaw(name, "dialect: mysql"), { status: 400 })
  assert.deepEqual(getRaw(name), original)
  await saveConfig(name, { logging: true })
  assert.equal(cfg.db.logging, true)
  fs.writeFileSync("config/config/db.yaml", "storage: other.db\ndialect: mysql\nlogging: false\n")
  cfg.reloadConfig("db")
  assert.deepEqual(cfg.db, { storage: "main.db", dialect: "sqlite", logging: false })
})

test("原子替换失败保留原配置并清除临时文件", async t => {
  const name = "core:custom"
  const before = getRaw(name)
  const files = fs.readdirSync("config/config")
  t.mock.method(fsp, "rename", async () => {
    throw new Error("模拟替换失败")
  })
  await assert.rejects(saveRaw(name, "extra: 2"), /模拟替换失败/)
  assert.deepEqual(getRaw(name), before)
  assert.deepEqual(fs.readdirSync("config/config"), files)
})

test("webui config: 表单逐层展示默认字段，隐藏用户文件里的旧字段", async () => {
  const config = await getConfig("core:sample")
  assert.deepEqual(config.effective, { section: { alpha: 9, nested: { x: 1, y: 2 }, list: ["a"] }, top: "default" })
  assert.equal(config.types["section.retired"], undefined)
  assert.equal(config.types.legacy, undefined)
})

test("webui config: 表单拒绝写入已从默认配置删除的字段", async () => {
  const before = getRaw("core:sample")
  await assert.rejects(saveConfig("core:sample", { section: { retired: false } }), { status: 400 })
  await assert.rejects(saveConfig("core:sample", { legacy: 1 }), { status: 400 })
  assert.deepEqual(getRaw("core:sample"), before)
})

test("webui config: 修改宿主配置时更新已有项并按层级补齐默认配置", async () => {
  const saved = await saveConfig("core:sample", { section: { alpha: 10, nested: { y: 3 } } })
  assert.equal(saved.effective.section.alpha, 10)
  assert.deepEqual(saved.effective.section.nested, { x: 1, y: 3 })
  assert.deepEqual(saved.effective.section.list, ["a"])
  assert.equal(saved.effective.top, "default")

  const user = YAML.parse(fs.readFileSync(path.join(dir, "config/config/sample.yaml"), "utf8"))
  assert.deepEqual(user, { section: { alpha: 10, nested: { x: 1, y: 3 }, list: ["a"], retired: true }, legacy: 42 })
})

test("配置历史保留写入前的原文，版本冲突和语法错误不产生记录", async () => {
  const name = "core:sample"
  const original = getRaw(name)
  await saveConfig(name, { top: "updated" })
  const before = getRaw(name)
  const first = configHistory(name)
  assert.equal(first.content, original.content)
  assert.equal(first.current.revision, before.revision)
  const result = await saveRaw(name, "top: change", before.revision)
  await assert.rejects(saveRaw(name, first.content, before.revision), { status: 409 })
  await assert.rejects(saveConfig(name, { top: "other" }, [], before.revision), { status: 409 })
  await assert.rejects(saveRaw(name, "[", result.revision), { status: 400 })
  const history = configHistory(name)
  assert.equal(history.versions.length, first.versions.length + 1)
  assert.equal(history.content, before.content)
  assert.equal(configHistory(name, first.versions[0].id).content, first.content)
  assert.throws(() => configHistory("core:bot", first.versions[0].id), { status: 404 })
  await saveRaw(name, history.content, result.revision)
  assert.equal(getRaw(name).content, before.content)
  for (let i = 0; i < 21; i++) await saveRaw(name, "top: " + i)
  assert.equal(configHistory(name).versions.length, 20)
  assert.throws(() => configHistory(name, first.versions[0].id), { status: 404 })
})

test("webui config: 默认 YAML 增删字段后，下次读取和保存校验使用新结构", async () => {
  const name = "core:aigc"
  const file = path.join(dir, "config/default_config/aigc.yaml")
  const user = { knowledge: { enable: false, rerank: { top_n: 0, retired: true } }, worker: { tools: [], adapter: "", model_config: null }, models: [{ name: "自定义", extra_body: { foo: true } }] }
  const defaults = { knowledge: { enable: true, rerank: { top_n: 5, retired: false } }, worker: { tools: ["read"], adapter: "openai", model_config: "default" }, models: [{ name: "default", proxy: false }] }
  fs.writeFileSync(file, YAML.stringify(defaults))
  fs.writeFileSync(path.join(dir, "config/config/aigc.yaml"), YAML.stringify(user))
  const before = await getConfig(name)
  assert.deepEqual(before.effective, user)
  defaults.knowledge.rerank = { top_n: 5, new_field: 10 }
  defaults.worker.timeout_ms = 1000
  fs.writeFileSync(file, YAML.stringify(defaults))
  const after = await getConfig(name)
  assert.deepEqual(after.effective.knowledge.rerank, { top_n: 0, new_field: 10 })
  assert.deepEqual(after.effective.worker, { ...user.worker, timeout_ms: 1000 })
  assert.equal(after.types["knowledge.rerank.new_field"].type, "number")
  assert.deepEqual(YAML.parse(getRaw(name).content), user)
  await assert.rejects(saveConfig(name, { knowledge: { rerank: { retired: false } } }, [], before.revision), { status: 400 })
  const saved = await saveConfig(name, { knowledge: { rerank: { new_field: 20 } } }, [], after.revision)
  assert.deepEqual(saved.effective.knowledge.rerank, { top_n: 0, new_field: 20 })
  assert.deepEqual(YAML.parse(getRaw(name).content), { ...user, knowledge: { enable: false, rerank: { ...user.knowledge.rerank, new_field: 20 } } })
})

test("webui config: 保留按群和机器人设置的覆盖范围，支持增删", async () => {
  const name = "core:group"
  const config = await getConfig(name)
  assert.deepEqual(config.effective, { default: { groupCD: 0, botAlias: ["云崽"] }, 123: { botAlias: ["测试"] }, "9:default": { groupCD: 50 } })
  await assert.rejects(saveConfig(name, { 123: { retired: true } }), { status: 400 })
  const saved = await saveConfig(name, { 123: { botAlias: [] }, "9:123": { groupCD: 100 } }, ["9:default"])
  assert.deepEqual(saved.effective[123], { botAlias: [] })
  assert.deepEqual(saved.effective["9:123"], { groupCD: 100 })
  assert.equal(saved.effective["9:default"], undefined)
  assert.deepEqual(YAML.parse(getRaw(name).content)[123], { botAlias: [], retired: true })
})

test("webui config: 没有默认文件的自定义配置仍可读写", async () => {
  assert.deepEqual((await getConfig("core:custom")).effective, { extra: 1 })
  assert.deepEqual((await saveConfig("core:custom", { extra: 2 })).effective, { extra: 2 })
})

test("webui config: 用户文件缺失或配置段为空时只补齐编辑的段落", async () => {
  const name = "core:renderer"
  const file = path.join(dir, "config/config/renderer.yaml")
  fs.unlinkSync(file)
  for (const content of ["", "browser:\n"]) {
    if (content) fs.writeFileSync(file, content)
    const config = await getConfig(name)
    assert.deepEqual(config.effective.browser, { concurrency: 5, idleTime: 30 })
    assert.equal(getRaw(name).content, content)
    const saved = await saveConfig(name, { browser: { concurrency: 3 } }, [], config.revision)
    assert.deepEqual(saved.effective.server, { enable: false })
    assert.deepEqual(YAML.parse(getRaw(name).content), { browser: { concurrency: 3, idleTime: 30 } })
  }
})
