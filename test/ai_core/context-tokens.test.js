import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import cfg from "../../lib/config/config.js"
import database from "../../lib/db.js"
import { createDialogue } from "../../lib/ai_core/core/dialogue.js"
import { createContextWindow } from "../../lib/ai_core/core/context-window.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import memory from "../../lib/ai_core/memory/conversation-history.js"
import store from "../../lib/ai_core/memory/sqlite-store.js"
import { initSchema } from "../../lib/ai_core/memory/schema.js"
import { getAgents } from "../../lib/webui/agents.js"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { gml: new Map(), pickMember: () => null }
const sid = { self_id: "s", user_id: "u" }
const config = { aigc: { models: [{ name: "m", model: "m" }], model_config: "m", adapter: "gemini" } }

function open(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yunzai-tokens-"))
  const storage = path.join(dir, "dialogue.db")
  cfg.db = { storage }
  t.after(() => {
    database.forget(storage, store._db)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return store._getDb()
}

function dialogue(chat, session = memory, settings = config) {
  const tools = { getDefinitions: () => [], execute: async () => ({ result: "结果" }) }
  const runner = createDialogue({ provider: { chat }, memory: session, tools, skills: { list: async () => [] }, scheduler: new RequestScheduler(), config: settings })
  return async userMsg => {
    await runner.run({ event: { ...sid, isPrivate: true, message: [] }, userMsg, reply: async () => true })
    await session.awaitCompaction("s", "u")
  }
}

test("每次模型用量随助手消息保存，重开数据库后会话页和下一轮复用末次窗口值", async t => {
  const db = open(t)
  const replies = [
    { tool_calls: [{ id: "call1", type: "function", function: { name: "lookup", arguments: "{}" } }], usage: { total_tokens: 120 } },
    { content: "答复", usage: { prompt_tokens: 200, completion_tokens: 25 } },
  ]
  await dialogue(async () => replies.shift())("查询")
  assert.deepEqual(db.prepare("SELECT response_tokens FROM aigc_message WHERE role='assistant' ORDER BY id").pluck().all(), [120, 225])
  assert.equal(store.contextTokens(sid), 225)
  database.forget(cfg.db.storage, db)
  const { default: fresh } = await import("../../lib/ai_core/memory/conversation-history.js?restart")
  assert.equal(fresh.getSessionTokens("s", "u"), 225)
  assert.equal(fresh.getSessionTokens("other", "u"), 0)
  assert.equal(fresh.getSessionTokens("s", "other"), 0)
  const view = getAgents({ memory: fresh, config }, null, "sessions", {})
  assert.equal(view.tasks[0].tokens, 225)
  assert.equal(view.tasks[0].limit, 100000)
  const { messages } = await fresh.getMessages("s", "u")
  assert.doesNotMatch(JSON.stringify(messages), /response_tokens|context_tokens/)
  const window = createContextWindow({ event: sid, history: messages, toolServices: { memory: fresh, config }, contextCompaction: { trackSession: true } }, [{ role: "user", content: "新增" }])
  assert.equal(window.snapshot().contextTokens, 227)
  const next = dialogue(async () => ({ content: "没有用量" }), fresh)
  await next("追问")
  assert.ok(store.contextTokens(sid) > 0)
  assert.equal(store._getDb().prepare("SELECT response_tokens FROM aigc_message ORDER BY id DESC LIMIT 1").pluck().get(), null)
  await fresh.clearSession("s", "u")
  assert.equal(fresh.getSessionTokens("s", "u"), 0)
  assert.equal(store.contextTokens(sid), 0)
})

test("轮末压缩重写窗口估算，历史保留模型原始用量，关闭压缩仍记录响应", async t => {
  const db = open(t)
  const run = dialogue(async (_, opts) => (opts.channel === "memory" ? { content: "压缩摘要" } : { content: "完成", usage: { total_tokens: 150000 } }))
  await memory.appendRound(sid, [{ role: "user", content: "旧消息" }], { contextTokens: 10 })
  await run("压缩")
  assert.equal(store.contextRows(sid)[0].role, "summary")
  assert.equal(db.prepare("SELECT response_tokens FROM aigc_message ORDER BY id DESC LIMIT 1").pluck().get(), 150000)
  const count = store.contextTokens(sid)
  assert.ok(count > 0 && count < 100000)
  const { default: fresh } = await import("../../lib/ai_core/memory/conversation-history.js?compressed")
  assert.equal(fresh.getSessionTokens("s", "u"), count)
  const disabled = dialogue(async () => ({ content: "未压缩", usage: { total_tokens: 321 } }), fresh, { aigc: { ...config.aigc, front_context_window_k: 0 } })
  await disabled("继续")
  assert.equal(store.contextTokens(sid), 321)
  assert.equal(db.prepare("SELECT response_tokens FROM aigc_message ORDER BY id DESC LIMIT 1").pluck().get(), 321)
})

test("旧库升级可重复执行，缺少原始用量时只在 WebUI 估算已有窗口", async t => {
  const db = open(t)
  db.exec("ALTER TABLE aigc_context DROP COLUMN context_tokens; ALTER TABLE aigc_message DROP COLUMN response_tokens")
  db.exec("INSERT INTO aigc_context(self_id,user_id,turn,seq,role,content) VALUES ('s','old',0,0,'summary','旧摘要'),('s','old',1,0,'user','旧消息')")
  initSchema(db)
  initSchema(db)
  const task = getAgents({ memory, config }, db, "sessions", {}).tasks[0]
  assert.equal(task.estimated, true)
  assert.equal(task.tokens, 6)
  assert.equal(memory.getSessionTokens("s", "old"), 0)
})
