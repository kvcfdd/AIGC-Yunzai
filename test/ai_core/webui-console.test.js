import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs/promises"
import Database from "better-sqlite3"
import sharp from "sharp"
import { getTasks, controlTask, getSchedules, changeSchedule } from "../../lib/webui/tasks.js"
import { getAgents, manageAgent } from "../../lib/webui/agents.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import { openSubagent } from "../../lib/ai_core/core/background-subagents.js"
import { createWorkerManager } from "../../lib/ai_core/worker/manager.js"
import { ScheduleStore } from "../../lib/ai_core/schedule/index.js"
import { initSchema } from "../../lib/ai_core/memory/schema.js"
import { SkillStore } from "../../lib/ai_core/tools/skills/index.js"
import { McpManager } from "../../lib/ai_core/tools/mcp/manager.js"
import { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"

globalThis.logger = { info() {}, debug() {}, warn() {}, error() {}, mark() {} }
const owner = { self_id: "9", user_id: "1", group_id: "20", isGroup: true }
const config = { aigc: { adapter: "openai", models: [{ name: "示例", model: "test", api_key: "secret" }], worker: { enable: true } } }
function open(t) {
  const db = new Database(":memory:")
  t.after(() => db.close())
  return db
}

test("任务中心只取消选中任务，拒绝过期操作，不下发原始上下文", async t => {
  const database = open(t)
  const worker = createWorkerManager({ config })
  worker.init({ database })
  const requestScheduler = new RequestScheduler()
  const ai = { worker, requestScheduler }
  const request = { event: { ...owner, msg: "测试前台" }, controller: new AbortController(), phase: "tools", rounds: 5, maxRounds: 8, fullPending: [{ role: "tool", name: "read", content: "secret" }] }
  requestScheduler.set(owner, request)
  const agent = openSubagent({ name: "助手" }, "阅读文档", { event: owner })
  t.after(agent.close)
  worker.store.create({ ...owner, task_id: "w_1", prompt: "任务", status: "paused" })
  worker.store.update("w_1", { messages_json: '[{"content":"secret"}]', result_detail: "详情" })
  const result = await getTasks(ai, "w_1")
  assert.doesNotMatch(JSON.stringify(result), /secret|messages_json/)
  const [front, child, task] = result.tasks
  assert.equal(front.checks[0].tool, "read")
  assert.equal(child.user_id, owner.user_id)
  assert.equal(child.id, agent.id)
  assert.equal(task.result_detail, "详情")
  assert.deepEqual(task.actions, ["resume", "cancel"])
  await controlTask(ai, child.id, { action: "cancel" })
  assert.equal(agent.controller.signal.aborted, true)
  assert.equal(request.controller.signal.aborted, false)
  await assert.rejects(controlTask(ai, child.id, { action: "cancel" }), { status: 409 })
  assert.equal((await getTasks(ai)).tasks.length, 2)
  request.phase = "persisting"
  await assert.rejects(controlTask(ai, front.id, { action: "cancel" }), { status: 409 })
  request.phase = "model"
  await controlTask(ai, front.id, { action: "cancel" })
  assert.equal(request.controller.signal.aborted, true)
  await assert.rejects(controlTask(ai, "w_1", { ...task, turns: 9, action: "cancel" }), { status: 409 })
  await controlTask(ai, "w_1", { ...task, user_id: "other", action: "cancel" })
  assert.equal(worker.store.get("w_1").status, "cancelled")
  assert.equal(worker.store.get("w_1").user_id, owner.user_id)
})

test("定时任务修改保留会话和编号，防止过期修改或重复投递", async t => {
  const database = open(t)
  const schedule = new ScheduleStore()
  const response = Promise.withResolvers()
  globalThis.Bot = { bots: { 9: {} } }
  await schedule.init({ database, inject: () => response.promise })
  t.after(() => schedule.shutdown())
  const row = schedule.create({ ...owner, prompt: "提醒", at: "2099-01-02 03:04:05" })
  const first = () => getSchedules(schedule).tasks[0]
  assert.equal(first().localAt, "2099-01-02T03:04:05")
  const edit = { revision: first().revision, action: "edit", prompt: "变更", at: "2099-02-03T01:02", user_id: "other" }
  const job = schedule._jobs.get(row.id)
  assert.throws(() => changeSchedule(schedule, row.id, { ...edit, at: "过去" }), { status: 400 })
  assert.equal(schedule._jobs.get(row.id), job)
  changeSchedule(schedule, row.id, edit)
  assert.equal(first().user_id, owner.user_id)
  assert.equal(first().id, row.id)
  assert.equal(first().localAt, "2099-02-03T01:02:00")
  assert.throws(() => changeSchedule(schedule, row.id, edit), { status: 409 })
  changeSchedule(schedule, row.id, { ...edit, at: null, cron: "0 8 * * 1", revision: first().revision })
  const firing = schedule._fire(row.id)
  assert.ok(first().running)
  assert.throws(() => changeSchedule(schedule, row.id, { action: "delete", revision: first().revision }), { status: 409 })
  response.resolve({ accepted: false, reason: "投递异常" })
  await firing
  assert.equal(first().last_error, "投递异常")
  schedule._inject = async () => ({ delivered: true })
  await schedule._fire(row.id)
  assert.equal(first().last_error, null)
  changeSchedule(schedule, row.id, { ...edit, revision: first().revision })
  database.prepare("UPDATE aigc_schedule SET reply_json = ?,failures = 1").run('{"parts":["secret"]}')
  assert.equal(first().pending, true)
  assert.doesNotMatch(JSON.stringify(first()), /secret|reply_json/)
  assert.throws(() => changeSchedule(schedule, row.id, { ...edit, revision: first().revision }), { status: 400 })
  changeSchedule(schedule, row.id, { action: "delete", revision: first().revision })
  assert.equal(first(), undefined)
})

test("个人会话只投影窗口、摘要和分页历史，运行中或有新消息时禁止清理", async t => {
  const db = open(t)
  initSchema(db)
  const insert = db.prepare("INSERT INTO aigc_message(self_id,user_id,turn,role,content,created_at) VALUES ('9','1',?,'user','内容',?)")
  for (let n = 1; n <= 31; n++) insert.run(n, n)
  db.prepare("INSERT INTO aigc_context(self_id,user_id,turn,seq,role,content,payload,created_at) VALUES ('9','1',1,0,'summary','摘要','{}',1),('9','1',31,0,'tool','工具结果',?,31)").run('{"name":"read","data":"secret"}')
  let cleared
  const ai = {
    config,
    requestScheduler: new RequestScheduler(),
    memory: {
      getSessionTokens: () => 125,
      awaitCompaction: async () => {},
      beginCompaction() {},
      clearSession: async (...args) => {
        cleared = args
      },
    },
  }
  const first = query => getAgents(ai, db, "sessions", query).tasks[0]
  const selected = first({})
  assert.equal(selected.messages[0].tool, "read")
  assert.equal(selected.summary, "摘要")
  assert.equal(selected.tokens, 125)
  assert.doesNotMatch(JSON.stringify(selected), /secret/)
  assert.equal(first({ history: "1" }).messages.length, 30)
  assert.equal(first({ history: "1", offset: 30 }).messages[0].turn, 1)
  const clear = data => manageAgent(ai, db, "sessions", { ...data, action: "clear" })
  insert.run(32, 32)
  await assert.rejects(clear(selected), { status: 409 })
  ai.requestScheduler.set(owner, {})
  await assert.rejects(clear(first({})), { status: 409 })
  assert.equal(cleared, undefined)
  ai.requestScheduler.requests.clear()
  await clear(first({}))
  assert.deepEqual(cleared, ["9", "1"])
})

test("个人会话目录覆盖全部账号，切换时只返回选中会话的详情", t => {
  const db = open(t)
  initSchema(db)
  const insert = db.prepare("INSERT INTO aigc_message(self_id,user_id,turn,role,content,created_at) VALUES ('9',?,1,'user','内容',?)")
  for (let n = 0; n < 1005; n++) insert.run("u" + n, n + 1)
  db.exec("INSERT INTO aigc_context(self_id,user_id,turn,seq,role,content,payload,created_at) VALUES ('9','u2',1,0,'user','窗口','{}',2000), ('8','u2',1,0,'user','另一个机器人','{}',2000)")
  const ai = { config, memory: { getSessionTokens: () => 0 } }
  const first = getAgents(ai, db, "sessions", {})
  assert.equal(first.tasks.length, 1006)
  assert.equal(first.hasMore, false)
  assert.equal(first.tasks[0].messages[0].content, "另一个机器人")
  assert.equal(first.tasks[1].user_id, "u2")
  assert.equal(first.tasks[2].user_id, "u1004")
  assert.equal(first.tasks.at(-1).user_id, "u0")
  assert.equal(first.tasks.filter(t => t.messages).length, 1)
  const selected = first.tasks.at(-1).id
  const detail = getAgents(ai, db, "sessions", { selected, detail: "1", history: "1" })
  assert.equal(detail.tasks.length, 1)
  assert.equal(detail.selected, selected)
  assert.equal(detail.tasks[0].messages[0].content, "内容")
  assert.throws(() => getAgents(ai, db, "sessions", { selected: "无效", detail: "1" }), /会话无效/)
  db.exec("DELETE FROM aigc_message WHERE user_id='u0'")
  assert.deepEqual(getAgents(ai, db, "sessions", { selected, detail: "1" }).tasks, [])
})

test("窗口和历史按需提取助手的思考文本，排除签名和加密回放内容", t => {
  const db = open(t)
  initSchema(db)
  const ai = { config, memory: { getSessionTokens: () => 0 } }
  const records = [
    ["user", { reasoning_content: "secret" }],
    ["assistant", { reasoning_content: "核对日期", reasoning_parts: [{ text: "重复", signature: "secret" }], response_items: [{ encrypted_content: "secret" }] }],
    ["assistant", { reasoning_parts: [{ text: "查询", signature: "secret" }, { redacted: "secret", text: "secret" }, null, "不可用", { text: "结果" }] }],
    ["assistant", { reasoning_content: "长".repeat(8200) }],
    ["assistant", { reasoning_parts: [{ signature: "secret" }] }],
    ["assistant", "非 JSON"],
  ]
  for (const [seq, [role, payload]] of records.entries()) {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload)
    db.prepare("INSERT INTO aigc_context(self_id,user_id,turn,seq,role,content,payload,created_at) VALUES ('9','1',1,?,?,?,?,?)").run(seq, role, "正文", raw, seq)
    db.prepare("INSERT INTO aigc_message(self_id,user_id,turn,role,content,payload,created_at) VALUES ('9','1',1,?,?,?,?)").run(role, "正文", raw, seq)
  }
  for (const history of ["0", "1"]) {
    const messages = getAgents(ai, db, "sessions", { history, thinking: "1" }).tasks[0].messages
    assert.deepEqual(
      messages.map(m => m.thinking),
      [undefined, "核对日期", "查询结果", "长".repeat(8192) + "…", undefined, undefined],
    )
    assert.doesNotMatch(JSON.stringify(messages), /secret|signature|reasoning_|response_items|payload/)
  }
})

test("窗口和历史返回每次工具输入，跨批补查同轮调用，排除模型回放字段", t => {
  const db = open(t)
  initSchema(db)
  const ai = { config, memory: { getSessionTokens: () => 0 } }
  const calls = [
    { id: "a", signature: "secret", function: { name: "read", arguments: '{"file":"一.txt"}' } },
    { id: "b", function: { name: "read", arguments: '{"file":"二.txt"}' } },
    { id: "c", function: { name: "test", arguments: '{"broken"' } },
  ]
  const append = (seq, role, content, payload) => {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload)
    db.prepare("INSERT INTO aigc_context(self_id,user_id,turn,seq,role,content,payload,created_at) VALUES ('9','1',2,?,?,?,?,?)").run(seq, role, content, raw, seq)
    db.prepare("INSERT INTO aigc_message(self_id,user_id,turn,role,content,payload,created_at) VALUES ('9','1',2,?,?,?,?)").run(role, content, raw, seq)
  }
  append(0, "assistant", "旧记录", "不是 JSON")
  append(1, "assistant", "并行读取", { tool_calls: calls, reasoning_content: "secret" })
  append(2, "tool", "二", { name: "read", tool_call_id: "b", signature: "secret" })
  append(3, "tool", "一", { name: "read", tool_call_id: "a" })
  append(4, "tool", "格式错误", { name: "test", tool_call_id: "c", is_error: true })
  const read = (history, offset = 0) => getAgents(ai, db, "sessions", { history, offset }).tasks[0].messages
  for (const history of ["0", "1"]) {
    const messages = read(history)
    assert.equal(messages[0].content, "旧记录")
    assert.equal(messages[1].content, "并行读取")
    assert.deepEqual(
      messages[1].calls,
      calls.map(c => ({ id: c.id, ...c.function })),
    )
    assert.equal(messages[2].callId, "b")
    assert.equal(messages[4].failed, true)
    assert.doesNotMatch(JSON.stringify(messages), /secret|signature|reasoning_content|payload/)
  }
  for (let i = 5; i < 32; i++) append(i, "assistant", "后续", {})
  const cursors = []
  for (const history of ["0", "1"]) {
    const page = read(history)
    assert.equal(page.length, 30)
    assert.deepEqual(
      page.slice(0, 3).map(m => m.input),
      [calls[1].function.arguments, calls[0].function.arguments, calls[2].function.arguments],
    )
    assert.equal(read(history, 30).at(-1).calls.length, 3)
    const { selected, tasks } = getAgents(ai, db, "sessions", { history })
    cursors.push({ history, selected, before: tasks[0].nextCursor })
  }
  append(32, "assistant", "查看期间新增", {})
  for (const query of cursors) {
    const older = getAgents(ai, db, "sessions", query).tasks[0]
    assert.deepEqual(
      older.messages.map(m => m.content),
      ["旧记录", "并行读取"],
    )
    assert.equal(older.nextCursor, null)
    assert.equal(older.lastId, undefined)
    assert.throws(() => getAgents(ai, db, "sessions", { ...query, before: "2:abc" }), /消息位置无效/)
  }
})

test("模型检查只调用所选配置，检查文本、空工具和图片返回，隐藏密钥", async () => {
  const ai = {
    config,
    provider: {
      async chat([message], options) {
        assert.equal(options.modelConfig.api_key, "secret")
        assert.equal(options.modelConfig.retry_count, 0)
        assert.equal(options.skipMediaFallback, true)
        if (options.tools) return { tool_calls: [options.tools[0]] }
        if (message.images) {
          const pixel = await sharp(Buffer.from(message.images[0].split(",")[1], "base64"))
            .raw()
            .toBuffer()
          return { content: ["红", "绿", "蓝"][pixel.indexOf(255)] }
        }
        return { content: "OK" }
      },
    },
  }
  const task = getAgents(ai, null, "models", {}).tasks[0]
  assert.doesNotMatch(JSON.stringify(task), /secret|api_key/)
  for (const mode of ["text", "tools", "image"]) {
    const result = await manageAgent(ai, null, "models", { ...task, action: "probe", mode })
    assert.equal(result.passed, true)
  }
  await assert.rejects(manageAgent(ai, null, "models", { ...task, action: "probe", mode: "text", revision: "invalid" }), { status: 400 })
})

test("技能只能写回已有用户文件，拒绝名称变化、旧草稿和内置技能", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunzai-webui-skills-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const roots = []
  for (const source of ["builtin", "user"]) {
    const root = path.join(dir, source)
    roots.push({ dir: root, source })
    await fs.mkdir(path.join(root, source), { recursive: true })
    await fs.writeFile(path.join(root, source, "SKILL.md"), "技能内容")
  }
  const ai = { skills: new SkillStore(roots) }
  const list = async () => (await getAgents(ai, null, "skills", { selected: "user" })).tasks
  const [builtin, user] = await list()
  const save = (skill, content) => manageAgent(ai, null, "skills", { ...skill, action: "save", content })
  await assert.rejects(save(builtin, "test"), { status: 403 })
  await assert.rejects(save(user, "---\nname: other\n---\n正文"), { status: 400 })
  await save(user, "已更新")
  await assert.rejects(save(user, "旧版本"), { status: 409 })
  assert.equal((await list())[1].content, "已更新")
})

test("MCP 工具详情按需读取完整注册定义，校验服务版本、工具归属和当前来源", () => {
  const registry = new ToolRegistry()
  const servers = [{ name: "demo", url: "https://example.invalid", headers: { authorization: "secret" } }, { name: "demo_web" }]
  const mcp = new McpManager({ registry, getServers: () => servers })
  const description = "详细说明".repeat(300) + "\n检查\u200b末尾"
  const inputSchema = { type: "object", properties: { q: { type: "string", description: "参数中的 <指令>", examples: ["示例"] } }, required: ["q"] }
  mcp._applyTools({}, "demo", [{ name: "web_search", description, inputSchema }], 100)
  const read = query => getAgents({ mcp }, null, "mcp", query)
  const [first, second] = read({}).tasks
  assert.doesNotMatch(JSON.stringify(first), /secret|详细说明|inputSchema/)
  const query = { selected: first.id, revision: first.revision, tool: first.tools[0] }
  assert.deepEqual(read(query), { tool: { name: "mcp_demo_web_search", description, inputSchema } })
  assert.throws(() => read({ ...query, revision: "stale" }), { status: 409 })
  assert.throws(() => read({ ...query, selected: second.id, revision: second.revision }), { status: 404 })
  mcp._applyTools({}, "demo_web", [{ name: "search" }], 100)
  assert.throws(() => read(query), { status: 404 })
  const other = { ...query, selected: second.id, revision: second.revision }
  assert.deepEqual(read(other).tool, { name: query.tool, description: "", inputSchema: { type: "object", properties: {} } })
  mcp._applyTools({}, "demo_web", [], 100)
  assert.throws(() => read(other), { status: 404 })
})

test("MCP 重连仅清理所选连接的旧工具，忽略旧连接迟到的刷新", async () => {
  const registry = new ToolRegistry()
  const servers = [{ name: "demo", url: "https://example.invalid", headers: { authorization: "secret" } }]
  const mcp = new McpManager({ registry, getServers: () => servers })
  const client = {
    async close() {},
    async listTools() {
      return { tools: [{ name: "old" }] }
    },
  }
  mcp.clients.push({ serverName: "demo", client })
  await mcp._refreshTools(client, "demo", 100)
  const task = getAgents({ mcp }, null, "mcp", {}).tasks[0]
  assert.doesNotMatch(JSON.stringify(task), /secret/)
  assert.equal(task.status, "connected")
  assert.deepEqual(task.tools, ["mcp_demo_old"])
  mcp._connectOne = async () => {
    mcp.clients.push({ serverName: "demo", client: {} })
  }
  await assert.rejects(manageAgent({ mcp }, null, "mcp", { ...task, action: "reconnect", revision: "stale" }), { status: 409 })
  await manageAgent({ mcp }, null, "mcp", { ...task, action: "reconnect" })
  await mcp._refreshTools(client, "demo", 100)
  assert.equal(registry.tools.size, 0)
  assert.equal(mcp.overview()[0].status, "connected")
  const invalid = new McpManager({ registry, getServers: () => [{ name: "无地址", type: "http" }] })
  await invalid.init()
  assert.match(invalid.overview()[0].error, /缺少/)
  assert.equal(invalid.overview()[0].status, "offline")
})
