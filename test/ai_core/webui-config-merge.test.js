import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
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
fs.writeFileSync(
  path.join(dir, "config/default_config/sample.yaml"),
  YAML.stringify({
    section: { alpha: 1, nested: { x: 1, y: 2 }, list: ["a"] },
    top: "default",
  }),
)
fs.writeFileSync(path.join(dir, "config/config/sample.yaml"), YAML.stringify({ section: { alpha: 9 } }))

process.chdir(dir)
const { getConfig, saveConfig, configHistory, getRaw, saveRaw } = await import(pathToFileURL(path.join(repo, "lib/webui/store.js")).href)

test.after(() => {
  process.chdir(originalCwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("webui config: 宿主配置展示读取用户与默认的浅合并", async () => {
  const config = await getConfig("core:sample")
  assert.equal(config.effective.section.alpha, 9)
  assert.equal(config.effective.section.nested, undefined, "用户已有的顶层对象按浅合并整体覆盖")
  assert.equal(config.effective.top, "default", "用户缺失的顶层配置展示默认值")
})

test("webui config: 修改宿主配置时更新已有项并按层级补齐默认配置", async () => {
  const saved = await saveConfig("core:sample", { section: { alpha: 10, nested: { y: 3 } } })
  assert.equal(saved.effective.section.alpha, 10)
  assert.deepEqual(saved.effective.section.nested, { x: 1, y: 3 })
  assert.deepEqual(saved.effective.section.list, ["a"])
  assert.equal(saved.effective.top, "default")

  const user = YAML.parse(fs.readFileSync(path.join(dir, "config/config/sample.yaml"), "utf8"))
  assert.deepEqual(user, { section: { alpha: 10, nested: { x: 1, y: 3 }, list: ["a"] } })
})

test("配置历史保留写入前的原文，版本冲突和语法错误不产生记录", async () => {
  const name = "core:sample"
  const before = getRaw(name)
  const first = configHistory(name)
  assert.equal(YAML.parse(first.content).section.alpha, 9)
  assert.equal(first.current.revision, before.revision)
  const result = await saveRaw(name, "top: change", before.revision)
  await assert.rejects(saveRaw(name, first.content, before.revision), { status: 409 })
  await assert.rejects(saveConfig(name, { top: "other" }, [], before.revision), { status: 409 })
  await assert.rejects(saveRaw(name, "[", result.revision), { status: 400 })
  const history = configHistory(name)
  assert.equal(history.versions.length, 2)
  assert.equal(history.content, before.content)
  assert.equal(configHistory(name, first.versions[0].id).content, first.content)
  assert.throws(() => configHistory("core:bot", first.versions[0].id), { status: 404 })
  await saveRaw(name, history.content, result.revision)
  assert.equal(getRaw(name).content, before.content)
  for (let i = 0; i < 21; i++) await saveRaw(name, "top: " + i)
  assert.equal(configHistory(name).versions.length, 20)
  assert.throws(() => configHistory(name, first.versions[0].id), { status: 404 })
})
