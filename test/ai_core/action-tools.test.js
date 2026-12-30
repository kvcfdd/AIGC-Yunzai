import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { SkillStore } from "../../lib/ai_core/tools/skills/index.js"
import { docxBuffer } from "./document-fixtures.js"

globalThis.logger = new Proxy(function () {}, { get: () => () => {}, apply: () => {} })
globalThis.Bot = { gml: new Map(), pickMember: () => null, aigc: { injectMessage() {} } }
globalThis.segment = { at: () => ({}), record: () => ({}), image: () => ({}), file: () => ({}) }
globalThis.redis = { get: async () => null, set: async () => "OK", del: async () => 1, keys: async () => [] }

const registry = (await import("../../lib/ai_core/tools/index.js")).default
const { executeToolBatch } = await import("../../lib/ai_core/core/tool-batch.js")
const master = { event: { isMaster: true } }
const guest = { event: { isMaster: false } }
const shellName = process.platform === "win32" ? "pwsh" : "bash"

async function tempDir() {
  await fs.mkdir(path.join(process.cwd(), "temp"), { recursive: true })
  return fs.mkdtemp(path.join(process.cwd(), "temp", "action-tools-"))
}

const relPath = abs => path.relative(process.cwd(), abs).split(path.sep).join("/")

test("action tools: 所有工具 parameters 都是 object JSON Schema", () => {
  for (const def of registry.getDefinitions()) {
    const params = def.function.parameters
    assert.equal(params?.type, "object", `${def.function.name}.parameters.type`)
    assert.equal(typeof params?.properties, "object", `${def.function.name}.parameters.properties`)
  }
})

test("action tools: web_fetch 支持 http/playwright", () => {
  const def = registry.tools.get("web_fetch")
  assert.deepEqual(def.parameters.properties.mode.enum, ["http", "playwright"])
  assert.deepEqual(def.parameters.required, ["url"])
})

test("action tools: media_load 只加载媒体，不接受文件类型", async () => {
  const dir = await tempDir()
  const file = path.join(dir, "note.txt")
  await fs.writeFile(file, "hello", "utf8")
  try {
    const def = registry.tools.get("media_load")
    assert.deepEqual(def.parameters.properties.type.enum, ["image", "video", "audio"])
    const r = await registry.execute("media_load", { source: relPath(file), type: "file" }, master)
    assert.match(r.result, /不支持文件类型/)
    const auto = await registry.execute("media_load", { source: relPath(file) }, master)
    assert.match(auto.result, /不支持文件类型/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: 后台媒体加载与网页抓取失败作为工具错误", async () => {
  const worker = { ...master, workerState: { taskId: "t" } }
  const loaded = await registry.execute("media_load", { source: ["temp/missing.zip"] }, worker)
  assert.match(loaded.error, /不支持的格式/)
  const loadedFront = await registry.execute("media_load", { source: ["temp/missing.zip"] }, master)
  assert.match(loadedFront.result, /不支持的格式/)
  const fetched = await registry.execute("web_fetch", { url: "not-a-url" }, worker)
  assert.match(fetched.error, /URL 格式无效/)
  const fetchedFront = await registry.execute("web_fetch", { url: "not-a-url" }, master)
  assert.match(fetchedFront.result, /URL 格式无效/)
})

test("action tools: 同一批次的文件编辑按调用顺序串行执行", async () => {
  const dir = await tempDir()
  const file = path.join(dir, "parallel-edit.txt")
  const lines = Array.from({ length: 20 }, (_, i) => `line_${i}_end`)
  await fs.writeFile(file, lines.join("\n"), "utf8")
  try {
    const calls = lines.map((line, i) => ({
      id: `edit-${i}`,
      type: "function",
      function: { name: "edit", arguments: JSON.stringify({ file_path: relPath(file), old_string: line, new_string: `changed_${i}_end` }) },
    }))
    const results = await executeToolBatch(calls, registry, master)
    for (const item of results) assert.equal(item.is_error, false, item.content)
    const content = await fs.readFile(file, "utf8")
    for (let i = 0; i < lines.length; i++) assert.match(content, new RegExp(`changed_${i}_end`))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: media 需要会话环境，media_load 不需要", () => {
  assert.equal(registry.list().find(item => item.name === "media")?.requiresSession, true)
  assert.equal(registry.list().find(item => item.name === "media_load")?.requiresSession, false)
})

test("action tools: 后台屏蔽记忆、用户级与定时任务工具", async () => {
  const names = ["memory_search", "memory_read", "memory_update", "user_info", "block_user", "schedule_task"]
  const workerDefs = registry.getDefinitions(null, { worker: true }).map(def => def.function.name)
  for (const name of names) {
    assert.equal(registry.list().find(item => item.name === name)?.requiresSession, true, `${name} 需要会话环境`)
    assert.equal(workerDefs.includes(name), false, `${name} 不下发给后台`)
    assert.match((await registry.execute(name, {}, { workerState: {} })).error, /需要会话环境/, `${name} 后台执行被拒绝`)
  }
})

test("action tools: media 非管理员仅允许白名单本地路径", async () => {
  const def = registry.getDefinitions().find(d => d.function.name === "media")
  assert.deepEqual(def.function.parameters.properties.action.enum, ["load", "send"])
  assert.equal(def.function.parameters.properties.source.type, "array")
  assert.deepEqual(def.function.parameters.properties.type.enum, ["image", "video", "audio", "file"])
  assert.equal(def.function.parameters.properties.offset, undefined)
  assert.equal(def.function.parameters.properties.limit, undefined)

  const outside = path.join(process.cwd(), "package.json")
  for (const [action, args] of [
    ["load", { action: "load", source: outside }],
    ["send", { action: "send", type: "file", source: outside }],
  ]) {
    const r = await registry.execute("media", args, { event: { isMaster: false, reply: async () => {} } })
    assert.match(r.result, /权限不足/, action)
  }
})

test("action tools: media 允许 master 读取工作区外的本地文件", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aigc-media-outside-"))
  const file = path.join(dir, "note.txt")
  await fs.writeFile(file, "outside text")
  try {
    const r = await registry.execute("media", { action: "load", source: [file], type: "file" }, { event: { isMaster: true }, toolPolicy: { allows: name => name === "media" || name === "read" } })
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result.text, /outside text/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: media 读取文件只返回前 30 行与 8000 字符预览", async () => {
  const dir = await tempDir()
  try {
    const many = path.join(dir, "many.txt")
    await fs.writeFile(many, Array.from({ length: 40 }, (_, i) => `第${i + 1}行`).join("\n"), "utf8")
    let r = await registry.execute("media", { action: "load", source: [relPath(many)], type: "file" }, master)
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result.text, /第1行/)
    assert.match(r.result.text, /第30行/)
    assert.doesNotMatch(r.result.text, /第31行/)
    assert.match(r.result.text, /其余内容已省略/)

    const wide = path.join(dir, "wide.txt")
    await fs.writeFile(wide, "a" + "😀".repeat(4100), "utf8")
    r = await registry.execute("media", { action: "load", source: [relPath(wide)], type: "file" }, master)
    assert.equal(r.error, undefined, r.error)
    const body = r.result.text.split("\n\n...（其余内容已省略）")[0]
    assert.equal(body.length, 7999)
    assert.equal(body, body.toWellFormed())
    assert.match(r.result.text, /其余内容已省略/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: skill 按配置读取技能", async () => {
  const dir = await tempDir()
  const skillDir = path.join(dir, "secret")
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: secret\ndescription: secret\n---\n\nsecret body\n", "utf8")
  const skills = new SkillStore(dir)
  try {
    for (const isMaster of [false, true]) {
      const r = await registry.execute("skill", { skill_name: "secret" }, { skills, event: { isMaster }, config: { aigc: { front_skills: ["secret"] } } })
      assert.match(r.result, /secret body/)
    }
    const denied = await registry.execute("skill", { skill_name: "secret" }, { skills, event: { isMaster: true } })
    assert.match(denied.result, /未在前台技能列表中启用/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: media 发送支持绝对与相对路径", async () => {
  const dir = path.join(process.cwd(), "data", "aigc", "chat")
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `media-test-${Date.now()}.txt`)
  await fs.writeFile(file, "hello", "utf8")
  const ctx = { event: { reply: async () => {}, isMaster: false } }
  try {
    let r = await registry.execute("media", { action: "send", type: "file", source: file }, ctx)
    assert.match(r.result, /已发送文件 "media-test-/)

    r = await registry.execute("media", { action: "send", type: "file", source: relPath(file) }, ctx)
    assert.match(r.result, /已发送文件 "media-test-/)
  } finally {
    await fs.rm(file, { force: true })
  }
})

test("action tools: write/read/edit 往返", async () => {
  const dir = await tempDir()
  const file = path.join(dir, "docs", "note.txt")
  const rel = relPath(file)
  try {
    let r = await registry.execute("write", { file_path: rel, content: "hello\nworld\n" }, master)
    assert.match(r.result, /<content>\nCreated file\n<\/content>/)

    r = await registry.execute("read", { file_path: rel }, master)
    assert.match(r.result, /1: hello/)
    assert.match(r.result, /2: world/)
    assert.match(r.result, /End of file - total 2 lines/)

    r = await registry.execute("edit", { file_path: rel, old_string: "world", new_string: "yunzai" }, master)
    assert.match(r.result, /has been updated successfully/)

    r = await registry.execute("read", { file_path: rel }, master)
    assert.match(r.result, /2: yunzai/)

    r = await registry.execute("write", { file_path: rel, content: "hello\nyunzai\n" }, master)
    assert.match(r.result, /Updated file/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: read 解析文档并按行分页续读", async () => {
  const dir = await tempDir()
  const file = path.join(dir, "库存.docx")
  const rel = relPath(file)
  try {
    await fs.writeFile(file, docxBuffer())
    let r = await registry.execute("read", { file_path: rel, limit: 2 }, master)
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result, /1: # 库存日报/)
    assert.match(r.result, /Showing lines 1-2 of 7\. Use offset=3 to continue\./)
    assert.doesNotMatch(r.result, /3: 正文内容/)

    r = await registry.execute("read", { file_path: rel, offset: 3, limit: 2 }, master)
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result, /3: 正文内容/)
    assert.match(r.result, /Showing lines 3-4 of 7\. Use offset=5 to continue\./)

    const long = path.join(dir, "长文.docx")
    await fs.writeFile(long, docxBuffer("开头" + "甲".repeat(2500) + "结尾"))
    r = await registry.execute("read", { file_path: relPath(long), limit: 10 }, master)
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result, /结尾/)
    assert.doesNotMatch(r.result, /line truncated/)

    const emoji = path.join(dir, "表情.docx")
    await fs.writeFile(emoji, docxBuffer("😀".repeat(1200) + "结尾"))
    r = await registry.execute("read", { file_path: relPath(emoji), limit: 10 }, master)
    assert.equal(r.error, undefined, r.error)
    assert.match(r.result, /结尾/)
    assert.doesNotMatch(r.result, /line truncated|\uFFFD/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: read 拒绝超大文档时只嗅探文件头", async t => {
  const dir = await tempDir()
  const file = path.join(dir, "超大报告")
  try {
    await fs.writeFile(file, "%PDF-1.4\n")
    await fs.truncate(file, 20 * 1024 * 1024 + 1)
    const readFile = t.mock.method(fs, "readFile", async () => {
      throw new Error("不应整份读取")
    })
    const r = await registry.execute("read", { file_path: relPath(file) }, master)
    assert.match(r.error, /文档大小超过 20 MB 限制/)
    assert.equal(readFile.mock.callCount(), 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: glob/grep", async () => {
  const dir = await tempDir()
  const file = path.join(dir, "src", "a.js")
  const relDir = relPath(dir)
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, "const needle = 1\n", "utf8")

    let r = await registry.execute("glob", { pattern: "**/*.js", path: relDir }, master)
    assert.match(r.result, /src\/a\.js/)

    r = await registry.execute("grep", { pattern: "needle", path: relDir }, master)
    assert.match(r.result, /Found 1 match/)
    assert.match(r.result, /Line 1: const needle = 1/)

    r = await registry.execute("glob", { pattern: "**/*.js", path: relDir }, guest)
    assert.match(r.result, /src\/a\.js/)

    r = await registry.execute("grep", { pattern: "needle", path: relDir }, guest)
    assert.match(r.result, /Found 1 match/)

    r = await registry.execute("grep", { pattern: "need.*", path: relDir }, guest)
    assert.match(r.result, /Found 1 match/)

    for (const [name, args] of [
      ["glob", { pattern: "**/*.js", path: "config" }],
      ["grep", { pattern: "name", path: "config" }],
      ["glob", { pattern: "**/*.js", path: "." }],
    ]) {
      r = await registry.execute(name, args, guest)
      assert.match(r.error, /权限不足/, name)
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: 越界路径、普通用户只读与目录限制", async () => {
  let r = await registry.execute("read", { file_path: "../../Windows/win.ini" }, master)
  assert.match(r.error, /path escapes/)

  const dir = await tempDir()
  const file = path.join(dir, "guest.txt")
  const rel = relPath(file)
  try {
    r = await registry.execute("write", { file_path: rel, content: "guest" }, master)
    assert.equal(r.error, undefined)
    r = await registry.execute("read", { file_path: rel }, guest)
    assert.match(r.result, /1: guest/)

    for (const [name, args] of [
      ["write", { file_path: rel, content: "guest" }],
      ["edit", { file_path: rel, old_string: "guest", new_string: "ok" }],
    ]) {
      r = await registry.execute(name, args, guest)
      assert.match(r.error, /未经授权/, name)
    }

    r = await registry.execute("read", { file_path: "skills/skill-authoring/SKILL.md" }, guest)
    assert.match(r.result, /name: skill-authoring/)

    for (const [name, args] of [
      ["read", { file_path: "package.json" }],
      ["write", { file_path: "package.json", content: "x" }],
      ["edit", { file_path: "package.json", old_string: "a", new_string: "b" }],
    ]) {
      r = await registry.execute(name, args, guest)
      assert.match(r.error, /权限不足/, name)
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: 普通用户可读取 logs 目录", async () => {
  const dir = path.join(process.cwd(), "logs")
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `aigc-action-test-${process.pid}-${Date.now()}.log`)
  await fs.writeFile(file, "log-line\n", "utf8")
  try {
    const r = await registry.execute("read", { file_path: relPath(file) }, guest)
    assert.match(r.result, /1: log-line/)
  } finally {
    await fs.rm(file, { force: true })
  }
})

test("action tools: 符号链接不能绕过普通用户目录限制", async t => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "aigc-outside-"))
  const dir = await tempDir()
  const link = path.join(dir, "escape")
  try {
    await fs.writeFile(path.join(outside, "secret.txt"), "TOP_SECRET_PAYLOAD", "utf8")
    try {
      await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
    } catch {
      t.skip("当前环境不支持创建目录符号链接")
      return
    }

    const relLink = relPath(link)
    const relSecret = relPath(path.join(link, "secret.txt"))

    let r = await registry.execute("read", { file_path: relSecret }, guest)
    assert.match(r.error, /权限不足/)
    r = await registry.execute("grep", { pattern: "TOP_SECRET_PAYLOAD", path: relLink }, guest)
    assert.match(r.error, /权限不足/)
    r = await registry.execute("glob", { pattern: "**/*.txt", path: relLink }, guest)
    assert.match(r.error, /权限不足/)
    r = await registry.execute("media", { action: "load", source: relSecret }, guest)
    assert.match(r.result, /权限不足/)
  } finally {
    await fs.rm(link, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("action tools: shell 仅 master 且可执行", async () => {
  let r = await registry.execute(shellName, { command: "echo hi", timeoutMs: 10000 }, guest)
  assert.match(r.error, /未经授权/)

  const command = process.platform === "win32" ? "Write-Output hi" : "echo hi"
  r = await registry.execute(shellName, { command, timeoutMs: 10000 }, master)
  assert.match(r.result, /hi/)
})
