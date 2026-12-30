import { HISTORY_SUMMARY, RUNTIME_CONTEXT } from "../../lib/ai_core/llm/message-builders.js"
import assert from "node:assert/strict"
import test from "node:test"
import { readFile, rm, writeFile, mkdir, truncate } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import Database from "better-sqlite3"
import db from "../../lib/db.js"
import cfg from "../../lib/config/config.js"
import { attachmentIds, summaryAttachments, withAttachmentIndex } from "../../lib/ai_core/media/attachment-refs.js"
import { normalizeCallToolResult } from "../../lib/ai_core/tools/mcp/result.js"
import { docxBuffer, pdfBuffer } from "./document-fixtures.js"

// 隔离宿主服务，只替换模型和实际聊天出口。图片经过真实转码、工具循环和 SQLite。
const database = new Database(":memory:")
db.open = () => database
cfg.db = { storage: ":memory:" }
cfg.aigc = {
  enable: true,
  model_config: "local",
  adapter: "gemini",
  models: [{ name: "local", model: "local" }],
  worker: { enable: true, skills: [], tools: ["media_load", "test_image"] },
  front_tools: ["media"],
  front_skills: [],
  memory: { enable: false },
  subagents: [{ name: "review", prompt: "看图", tools: ["test_image"] }],
}
const sent = []
let sendResult = true
globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {}, cyan: s => s, red: s => s }
globalThis.segment = { image: file => ({ type: "image", file }) }
globalThis.Bot = {
  bots: { local: {} },
  makeForwardMsg: nodes => ({ type: "forward", nodes }),
  prepareEvent(e) {
    e.sender = { nickname: "local" }
    e.reply = async msg => {
      sent.push(msg)
      return sendResult
    }
  },
}
const ai = await import("../../lib/ai_core/index.js")
const { convertMessages } = await import("../../lib/ai_core/llm/openai/adapter.js")
const { executeToolBatch } = await import("../../lib/ai_core/core/tool-batch.js")
const { createContextWindow } = await import("../../lib/ai_core/core/context-window.js")
Bot.aigc = ai
ai.worker.init({ database })
const { attachments } = ai.worker
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const data = "data:image/png;base64," + PNG
const event = { self_id: "local", user_id: "owner", isMaster: true, isPrivate: true }
const fixtureFiles = new Set()
const directory = path.resolve("data/aigc/chat")
await mkdir(directory, { recursive: true })
async function fixture(ext = "png") {
  const file = path.join(directory, "attachment-test-" + randomUUID() + "." + ext)
  fixtureFiles.add(file)
  await writeFile(file, Buffer.from(PNG, "base64"))
  return file
}

test.after(async () => {
  for (const { path: file } of database.prepare("SELECT path FROM aigc_attachment").all()) {
    if (path.dirname(file) === directory && path.basename(file).startsWith("aigc_")) fixtureFiles.add(file)
  }
  database.close()
  for (const file of fixtureFiles) await rm(file, { force: true })
})

ai.tools.register({ name: "test_image", execute: async () => normalizeCallToolResult({ content: [{ type: "image", mimeType: "image/png", data: PNG }] }) })

function call(name, args) {
  return { tool_calls: [{ id: "call_" + name, type: "function", function: { name, arguments: JSON.stringify(args) } }] }
}

async function waitForDelivery(taskId, owner = event) {
  for (let i = 0; i < 300; i++) {
    const row = await ai.worker.status({ event: owner, taskId })
    if (row.delivery_status !== "pending") return row
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail("等待任务投递超时")
}

test("异步子代理：前台跨轮追加图片，中止旧模型请求，群聊仅回传新结果并自动 @ 发起人", { timeout: 5000 }, async t => {
  segment.at = qq => ({ type: "at", qq })
  const previous = cfg.aigc
  cfg.aigc = { ...previous, group_history_enable: false, subagents: [{ name: "review", prompt: "看图", tools: [], background: true }] }
  const e = { self_id: "local", user_id: "123", group_id: "456", isGroup: true, sender: { nickname: "测试" } }
  t.after(() => {
    ai.requestScheduler.abort(e)
    cfg.aigc = previous
    delete segment.at
  })
  sent.length = 0
  const old = Promise.withResolvers()
  const started = Promise.withResolvers()
  const delivered = Promise.withResolvers()
  const original = await fixture()
  const subRequests = []
  let task_id, runtime, payload, oldSignal
  ai.provider.chat = async (messages, { channel, signal }) => {
    const last = messages.at(-1)
    if (channel === "subagent") {
      subRequests.push(messages)
      if (subRequests.length === 1) {
        oldSignal = signal
        started.resolve()
        return old.promise
      }
      return { content: "新图结果" }
    }
    if (last.role === "tool") {
      task_id ||= last.content.match(/s_[a-f0-9]{20}/)?.[0]
      return { content: "收到" }
    }
    if (last.content.includes("<agent_task")) {
      payload = last.content
      return { content: "新图结果" }
    }
    if (last.attachments?.length) {
      runtime = last[RUNTIME_CONTEXT]
      return call("subagent", { name: "review", task_id, task: "再看这张图", attachments: last.attachments })
    }
    return call("subagent", { name: "review", task: "看图<task>" })
  }
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", event => {
    prepare(event)
    const send = event.reply
    event.reply = async msg => {
      await send(msg)
      delivered.resolve()
      return true
    }
  })
  await ai.dialogue.run({ event: e, userMsg: "看图", reply: async () => true })
  assert.ok(task_id)
  await started.promise
  await ai.dialogue.run({ event: { ...e, message: [{ type: "image", file: original }] }, userMsg: "补充[图片]", reply: async () => true })
  assert.ok(runtime.includes(`task_id="${task_id}"`))
  assert.match(runtime, /看图&lt;task&gt;/)
  assert.equal(oldSignal.aborted, true)
  await delivered.promise
  old.resolve({ content: "旧结果" })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(subRequests.length, 2)
  assert.equal(subRequests[1][1].content, "看图<task>")
  assert.match(subRequests[1].at(-1).content, /再看这张图/)
  assert.equal(subRequests[1].at(-1).images.length, 1)
  assert.match(payload, /系统会自动 @123/)
  assert.match(payload, /新图结果/)
  assert.deepEqual(sent, [[{ type: "at", qq: "123" }, " ", "新图结果"]])
})

test("附件：前台选择原图 → 后台按指定顺序看图 → MCP 返回新图 → 前台按 ID 发送，静默回复也能确认投递", async () => {
  sent.length = 0
  const originals = await Promise.all([fixture(), fixture(), fixture()])
  const e = { ...event, message: originals.map(file => ({ type: "image", file })) }
  Bot.prepareEvent(e)
  let inputs, taskId, output
  const requests = []
  ai.provider.chat = async (messages, { channel }) => {
    const last = messages.at(-1)
    requests.push({ channel, last })
    if (channel === "worker") {
      if (last.role === "user") return call("test_image", {})
      output = last.attachments?.[0]
      return call("worker_finish", { status: "done", user_summary: "已完成", attachments: [output] })
    }
    if (last.name === "worker_task") {
      taskId = JSON.parse(last.content).task_id
      return { content: "正在处理" }
    }
    if (last.name === "media") return { content: "[NO_REPLY]" }
    if (last.content.includes("<agent_task")) return call("media", { action: "send", source: [output] })
    inputs = last.attachments
    return call("worker_task", { action: "start", prompt: "第一张做底图，第二张做参考", attachments: [inputs[2], inputs[0]] })
  }
  await ai.dialogue.run({ event: e, userMsg: "编辑[图片][图片][图片]", reply: e.reply })
  assert.ok(taskId, JSON.stringify(requests.map(r => r.last.content)))
  const result = await waitForDelivery(taskId)
  assert.equal(result.status, "done", result.error)
  assert.equal(result.delivery_status, "delivered", result.delivery_error)
  assert.deepEqual(result.attachments, [output])
  assert.match(output, /^img_[a-f0-9]{24}$/)
  assert.ok(!inputs.includes(output))
  const first = requests[0].last
  assert.equal(first.attachments.length, 3)
  assert.ok(first.content.includes("图片3=" + inputs[2]))
  const worker = requests.find(r => r.channel === "worker").last
  assert.deepEqual(worker.attachments, [inputs[2], inputs[0]])
  assert.deepEqual(
    worker.image_paths.map(p => path.resolve(p)),
    [originals[2], originals[0]],
  )
  assert.equal(worker.images.length, 2)
  assert.match(worker.images[0][0], /^data:image\//)
  const parts = convertMessages([worker])[0].content
  assert.deepEqual(
    parts.filter(p => p.type === "image_url").map(p => p.image_url.url),
    worker.images.flat(),
  )
  assert.ok(worker.content.includes(originals[2]))
  assert.ok(!worker.content.includes(inputs[1]))
  const injected = requests.find(r => r.last.content.includes("<agent_task")).last
  assert.ok(injected.content.includes("<attachments>" + output + "</attachments>"))
  assert.equal(injected.images, undefined)
  const images = sent.filter(item => item.type === "image")
  assert.equal(images.length, 1)
  assert.deepEqual(await readFile(images[0].file), Buffer.from(PNG, "base64"))
  const row = ai.worker.store.get(taskId)
  assert.doesNotMatch(row.messages_json, /data:image|;base64/)
  const history = await ai.memory.getMessages(event.self_id, event.user_id)
  assert.doesNotMatch(JSON.stringify(history), /data:image|;base64/)
  assert.deepEqual(history.messages[0].attachments, inputs)
  await assert.rejects(attachments.resolve([inputs[1]], event, taskId), /无权/)
  assert.match((await ai.tools.execute("media_load", { source: [originals[1]] }, { event, workerState: { taskId }, attachments })).error, /无权/)

  // 恢复后旧结果仍能查询，续聊只加载本轮补充的图，旧结果不能误投。
  const { createWorkerManager } = await import("../../lib/ai_core/worker/manager.js")
  let continuation, notice
  const restarted = createWorkerManager({
    provider: {
      chat: async messages => {
        continuation = messages.at(-1)
        return call("worker_finish", { status: "done", user_summary: "无需再修改" })
      },
    },
    tools: ai.tools,
    config: cfg,
    skills: ai.skills,
    inject: async params => {
      notice = params
    },
  })
  restarted.init({ database })
  assert.deepEqual((await restarted.status({ event, taskId })).attachments, [output])
  const resumed = await ai.tools.execute("worker_task", { action: "resume", task_id: taskId, prompt: "再补一张", attachments: [inputs[1]] }, { event, worker: restarted, config: cfg })
  assert.ok(resumed.result, resumed.error)
  assert.equal((await waitForDelivery(taskId)).status, "done")
  assert.deepEqual(continuation.attachments, [inputs[1]])
  assert.equal(path.resolve(continuation.image_paths[0]), originals[1])
  assert.equal(notice.agent_task.attachments, undefined)
  assert.deepEqual(attachments.results(taskId), [])
})

test("附件：ID、缓存路径和成品回传均校验会话和任务，拒绝失效、伪造和越权引用", async () => {
  const file = await fixture()
  const group = { ...event, user_id: "guest", isGroup: true, group_id: 11, isPrivate: false }
  const { id } = await attachments.register("image", file, null, { event: group })
  for (const other of [
    { ...group, self_id: "other" },
    { ...group, user_id: "other" },
    { ...group, group_id: 12 },
    { ...group, isGroup: false },
  ]) {
    await assert.rejects(ai.worker.start({ event: other, prompt: "改图", attachments: [id] }), /无权/)
    for (const source of [id, file]) {
      const res = await ai.tools.execute("media", { action: "send", source: [source], type: "image" }, { event: other, attachments })
      assert.match(res.error, /无权/)
    }
  }
  const workerState = { taskId: "unrelated" }
  const failed = await ai.tools.execute("worker_finish", { status: "done", user_summary: "x", attachments: [id] }, { event: group, workerState, attachments })
  assert.match(failed.error, /无权/)
  assert.equal(workerState.outcome, undefined)
  for (const input of [id, [file], [data], ["https://example.invalid"], [id, id], Array(11).fill(id)]) {
    await assert.rejects(ai.worker.start({ event: group, prompt: "x", attachments: input }), /附件/)
  }
  await rm(file)
  await assert.rejects(ai.worker.start({ event: group, prompt: "x", attachments: [id] }), /失效/)
  assert.equal(ai.worker.listForSession({ event: group }).length, 0)
})

test("附件：前台 media 返回授权文档正文预览，后台 read 校验任务授权并支持续读", async () => {
  const file = path.join(directory, "attachment-test-" + randomUUID() + ".docx")
  fixtureFiles.add(file)
  await writeFile(file, docxBuffer())
  const { id } = await attachments.register("file", file, null, { event })

  const front = { event, attachments }
  const preview = await ai.tools.execute("media", { action: "load", source: [id] }, front)
  assert.equal(preview.error, undefined, preview.error)
  assert.match(preview.result.text, /# 库存日报/)
  assert.match(preview.result.text, /正文内容/)
  assert.doesNotMatch(preview.result.text, /Showing lines|其余内容已省略/)
  assert.equal(preview.result.file_paths.length, 1)

  const outsider = { ...event, user_id: "outsider" }
  const blocked = await ai.tools.execute("media", { action: "load", source: [id] }, { event: outsider, attachments })
  assert.match(blocked.error, /无权/)

  const taskId = "t_doc_" + randomUUID()
  const workerCtx = { event, attachments, workerState: { taskId } }
  assert.match((await ai.tools.execute("read", { file_path: id }, workerCtx)).error, /无权/)
  assert.match((await ai.tools.execute("read", { file_path: file }, workerCtx)).error, /无权/)
  attachments.grant(taskId, [id], event)
  const byId = await ai.tools.execute("read", { file_path: id, offset: 3, limit: 2 }, workerCtx)
  assert.equal(byId.error, undefined, byId.error)
  assert.match(byId.result, /3: 正文内容/)
  const byPath = await ai.tools.execute("read", { file_path: file }, workerCtx)
  assert.equal(byPath.error, undefined, byPath.error)
  assert.match(byPath.result, /1: # 库存日报/)
})

test("附件：前台 media 正文解析失败仍返回原件并登记附件 ID", async () => {
  const file = path.join(directory, "attachment-test-" + randomUUID() + ".pdf")
  fixtureFiles.add(file)
  await writeFile(file, pdfBuffer(""))
  const e = { ...event, user_id: "doc_fail" }
  const calls = [{ id: "call_media_doc", type: "function", function: { name: "media", arguments: JSON.stringify({ action: "load", source: [file], type: "file" }) } }]
  const [result] = await executeToolBatch(calls, ai.tools, { event: e, attachments, toolState: {} })
  assert.equal(result.is_error, false, result.content)
  assert.match(result.content, /原件正文读取失败：PDF 未提取到文字/)
  assert.equal(result.file_paths.length, 1)
  const [id] = result.attachments || []
  assert.match(id, /^file_[a-f0-9]{24}$/)
  assert.match(result.content, new RegExp(`文件1=${id}`))
  const row = database.prepare("SELECT kind, self_id, user_id FROM aigc_attachment WHERE id = ?").get(id)
  assert.deepEqual({ ...row }, { kind: "file", self_id: e.self_id, user_id: e.user_id })
})

test("附件：首轮快照前发生重启，追加指令后旧附件仍可按 ID 读取", async () => {
  const e = { ...event, user_id: "interrupted" }
  const taskId = "t_interrupted"
  const { id } = await attachments.register("image", await fixture(), null, { event: e })
  const store = ai.worker.store
  store.create({ task_id: taskId, ...e, group_id: null, prompt: "改图" })
  attachments.grant(taskId, [id], e)
  store.appendUserMessage(taskId, "改图", [id])
  store.recover()
  assert.equal(store.get(taskId).status, "interrupted")
  const next = store.appendUserMessage(taskId, "继续")
  const { messages } = store.loadMessages(next)
  assert.ok(messages[0].content.includes(id))
  assert.equal(messages[1].attachments, undefined)
  const result = await ai.tools.execute("media_load", { source: [id] }, { event: e, workerState: { taskId }, attachments })
  assert.match(result.result.images[0][0], /^data:image\//)
})

test("附件：多张成品按交付顺序发送，类型错误或重复 ID 时整批拒绝", async () => {
  sent.length = 0
  const files = [await fixture(), await fixture()]
  const ids = []
  for (const file of files) ids.push((await attachments.register("image", file, null, { event })).id)
  const e = { ...event }
  Bot.prepareEvent(e)
  let queued = 0
  const ctx = { event: e, attachments, enqueueSend: task => (queued++, task()) }
  for (const bad of [{ source: ids, type: "audio" }, { source: [ids[0], ids[0]] }]) {
    const rejected = await ai.tools.execute("media", { action: "send", ...bad }, ctx)
    assert.match(rejected.error, /类型|重复/)
  }
  assert.equal(sent.length, 0)
  const response = await ai.tools.execute("media", { action: "send", source: [ids[1], ids[0]] }, ctx)
  assert.equal(queued, 1, "媒体发送经过当前轮次发送队列")
  assert.match(response.result, /已发送 2 张图片/)
  assert.deepEqual(
    sent[0].nodes.map(n => path.resolve(n.message.file)),
    files.reverse(),
  )
})

test("附件：子代理收到原图预览，工具产出的 ID 可以回到前台", async () => {
  const { id } = await attachments.register("image", await fixture(), null, { event })
  let input, output
  const llm = {
    chat: async messages => {
      const last = messages.at(-1)
      if (last.role === "user") {
        input = last
        return call("test_image", {})
      }
      output = last.attachments[0]
      return { content: "成品已生成" }
    },
  }
  const res = await ai.tools.execute("subagent", { name: "review", task: "生成成品", attachments: [id] }, { event, config: cfg, tools: ai.tools, attachments, llm })
  assert.ok(res.result, res.error)
  assert.match(input.images[0][0], /^data:image\//)
  assert.deepEqual(input.attachments, [id])
  assert.ok(res.result.includes(output))
  assert.notEqual(output, id)
  assert.equal((await attachments.resolve([output], event))[0].kind, "image")
})

test("附件：后台子代理只读取任务授权的原图，子代理和父任务压缩后仍可交付成品", async () => {
  const e = { ...event, user_id: "delegated" }
  const taskId = "t_delegated"
  ai.worker.store.create({ task_id: taskId, ...e, group_id: null, status: "running", prompt: "生成成品" })
  const { id } = await attachments.register("image", await fixture(), null, { event: e })
  const config = { aigc: { ...cfg.aigc, subagents: [{ ...cfg.aigc.subagents[0], scope: "worker", context_window_k: 0.5 }], worker: { ...cfg.aigc.worker, context_window_k: 0.5 } } }
  let input, summary
  const llm = {
    chat: async (messages, { channel }) => {
      if (channel === "memory") return { content: "处理完毕" }
      if (!input) {
        input = messages.at(-1)
        return call("test_image", {})
      }
      summary = messages.at(-1)
      return { content: "成品已生成" }
    },
  }
  const ctx = { event: e, config, tools: ai.tools, workerState: { taskId }, attachments, llm }
  const request = call("subagent", { name: "review", task: "生成成品", attachments: [id] })
  const [denied] = await executeToolBatch(request.tool_calls, ai.tools, ctx)
  assert.match(denied.content, /无权/)
  assert.equal(input, undefined)
  attachments.grant(taskId, [id], e)
  const [result] = await executeToolBatch(request.tool_calls, ai.tools, ctx)
  assert.equal(result.is_error, false, result.content)
  assert.match(input.content, /原件=/)
  assert.match(summary.content, /<tool_call_summary>/)
  const [output] = summary.attachments
  assert.notEqual(output, id)
  assert.ok(result.content.includes(output))
  assert.deepEqual(result.attachments, [output])
  const parent = createContextWindow({ event: e, provider: llm, toolServices: ctx, history: [], contextCompaction: { profile: "worker" } }, [{ role: "user", content: "处理".repeat(1000) }, { role: "assistant", ...request }, result])
  await parent.beforeRequest([], () => {})
  const compacted = parent.requestMessages().at(-1)
  assert.match(compacted.content, /<tool_call_summary>/)
  assert.deepEqual(compacted.attachments, [output])
  const finish = await ai.tools.execute("worker_finish", { status: "done", user_summary: "成功", attachments: [output] }, ctx)
  assert.equal(finish.error, undefined)
  assert.deepEqual(ctx.workerState.outcome.attachments, [output])
})

test("附件：发送失败、漏发、纯文本回复均不能确认成品投递", async () => {
  const rows = await Promise.all([fixture(), fixture()])
  const ids = []
  for (const file of rows) ids.push((await attachments.register("image", file, null, { event })).id)
  const params = { ...event, text: "结果", source: "agent", agent_task: { task_id: "t_example", status: "done", attachments: ids } }
  for (const result of [false, { error: "平台异常" }, true]) {
    sendResult = result
    ai.provider.chat = async messages => (messages.at(-1).role === "user" ? call("media", { action: "send", source: [ids[0]] }) : { content: "只有文字" })
    const delivery = await ai.injectMessage(result === true ? params : { ...params, agent_task: { ...params.agent_task, attachments: [ids[0]] } })
    assert.equal(delivery.delivered, false)
    assert.equal(delivery.deliveryError, "attachments_not_sent")
  }
  sendResult = true
  ai.provider.chat = async () => ({ content: "只有文字" })
  assert.equal((await ai.injectMessage(params)).delivered, false)
  const wrong = await ai.injectMessage({ ...params, user_id: "outsider" })
  assert.deepEqual(wrong, { accepted: false, reason: "attachments_unavailable" })
})

test("附件：两个任务并发完成时逐个确认，单轮重复调用不会重复发图", async () => {
  sent.length = 0
  const ids = []
  for (const file of [await fixture(), await fixture()]) ids.push((await attachments.register("image", file, null, { event })).id)
  const order = []
  ai.provider.chat = async messages => {
    const last = messages.at(-1)
    if (last.role === "tool") {
      order.push("finish")
      return { content: "[NO_REPLY]" }
    }
    order.push("start")
    await new Promise(resolve => setTimeout(resolve, 25))
    const [one] = call("media", { action: "send", source: last.attachments }).tool_calls
    return { tool_calls: [one, { ...one, id: "duplicate" }] }
  }
  const deliveries = await Promise.all(ids.map((id, i) => ai.injectMessage({ ...event, text: "结果", source: "agent", agent_task: { task_id: "t" + i, status: "done", attachments: [id] } })))
  assert.deepEqual(
    deliveries.map(d => d.delivered),
    [true, true],
  )
  assert.deepEqual(order, ["start", "finish", "start", "finish"])
  assert.equal(sent.length, 2)
  assert.notEqual(sent[0].file, sent[1].file)
})

test("附件：后台加载本地成品，临时输出删除后仍可交付，任务引用保护原件直到清理", async t => {
  const output = path.resolve("temp", "attachment-output-" + randomUUID() + ".png")
  await mkdir(path.dirname(output), { recursive: true })
  t.after(() => rm(output, { force: true }))
  await writeFile(output, Buffer.from(PNG, "base64"))
  const e = { ...event, user_id: "producer" }
  const taskId = "t_producer"
  ai.worker.store.create({ task_id: taskId, ...e, group_id: null, status: "running", prompt: "改图" })
  const ctx = { event: e, workerState: { taskId }, attachments }
  const [message] = await executeToolBatch(call("media_load", { source: [output], type: "image" }).tool_calls, ai.tools, ctx)
  assert.equal(message.is_error, false, message.content)
  const [id] = message.attachments
  const [cached] = await attachments.resolve([id], e, taskId)
  fixtureFiles.add(cached.path)
  await rm(output)
  const loaded = await ai.tools.execute("media_load", { source: [id] }, ctx)
  assert.match(loaded.result.images[0][0], /^data:image\//)
  const orphan = await attachments.register("image", await fixture(), null, { event: e })
  database.prepare("UPDATE aigc_attachment SET updated_at=0 WHERE user_id=?").run(e.user_id)
  await ai.worker.store.pruneAttachments(1)
  await assert.rejects(attachments.resolve([orphan.id], e), /失效/)
  assert.deepEqual(await readFile(cached.path), Buffer.from(PNG, "base64"))
  assert.equal((await attachments.resolve([id], e, taskId)).length, 1)
  assert.equal(await ai.worker.clearByUser({ event: e }), 1)
  await assert.rejects(attachments.resolve([id], e), /失效/)
  assert.equal(database.prepare("SELECT count(*) AS n FROM aigc_worker_attachment WHERE task_id=?").get(taskId).n, 0)
})

test("后台生成的普通文件按任务登记快照，前台按 ID 交付并确认回执", async t => {
  const e = { ...event, user_id: "report" }
  const name = "核对结果-" + randomUUID() + ".csv"
  const file = path.resolve("temp", name)
  const content = "项目,结果\n附件,已核对"
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
  t.after(() => rm(file, { force: true }))
  const uploaded = []
  const prepare = Bot.prepareEvent
  t.mock.method(Bot, "prepareEvent", event => {
    prepare(event)
    event.friend = { sendFile: async (file, name) => uploaded.push({ name, text: await readFile(file, "utf8") }) }
  })
  let fileId
  const channels = []
  ai.provider.chat = async (messages, { channel, tools }) => {
    const last = messages.at(-1)
    channels.push(channel)
    if (channel === "worker") {
      if (last.role === "user") {
        const definition = tools.find(t => t.function.name === "media_load").function
        assert.ok(definition.parameters.properties.type.enum.includes("file"))
        return call("media_load", { type: "file", source: [file] })
      }
      if (last.is_error) throw new Error(last.content)
      fileId = last.attachments[0]
      await rm(file)
      return { ...call("worker_finish", { status: "done", user_summary: "已整理表格", attachments: [fileId] }), usage: { total_tokens: 800000 } }
    }
    if (channel === "memory") throw new Error("交付时不应压缩")
    if (last.role === "tool") return { content: "[NO_REPLY]" }
    return call("media", { action: "send", source: last.attachments })
  }
  const { task_id: taskId } = await ai.worker.start({ event: e, prompt: "整理表格" })
  const result = await waitForDelivery(taskId, e)
  assert.equal(result.status, "done", result.error)
  assert.equal(result.delivery_status, "delivered", result.delivery_error)
  assert.match(fileId, /^file_/)
  assert.deepEqual(result.attachments, [fileId])
  assert.deepEqual(uploaded, [{ name, text: content }])
  assert.deepEqual(channels, ["worker", "worker", "main", "main"])
  await assert.rejects(attachments.resolve([fileId], event), /无权/)
  await assert.rejects(attachments.resolve([fileId], e, "another"), /无权/)
})

test("后台登记普通文件时拒绝远程地址、空文件和超限文件，失败计入工具回执", async t => {
  const file = path.resolve("temp", "empty-" + randomUUID() + ".txt")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, "")
  t.after(() => rm(file, { force: true }))
  const ctx = { event, workerState: { taskId: "t_empty" }, attachments }
  const expectFailure = async source => {
    const [result] = await executeToolBatch(call("media_load", { type: "file", source: [source] }).tool_calls, ai.tools, ctx)
    assert.equal(result.is_error, true)
    assert.equal(result.attachments, undefined)
    assert.equal(result.file_paths, undefined)
  }
  await expectFailure("https://example.invalid/file.csv")
  await expectFailure("data:text/plain;base64,YQ==")
  await expectFailure(file)
  await truncate(file, 20 * 1024 * 1024 + 1)
  await expectFailure(file)
})

test("附件：一个原件仅签发一个 ID，长图切片和普通文件保持原件对应关系", async () => {
  const image = await fixture()
  const doc = await fixture("txt")
  const m = { role: "user", content: "整理", images: [[data, data]], image_paths: [image], file_paths: [doc] }
  await attachments.annotate(m, { event })
  assert.equal(m.attachments.length, 2)
  assert.match(m.attachments[0], /^img_/)
  assert.match(m.attachments[1], /^file_/)
  const hydrated = await attachments.hydrate({ role: "user", content: "处理", attachments: [...m.attachments].reverse() }, { event })
  assert.deepEqual(hydrated.image_paths, [image])
  assert.deepEqual(hydrated.file_paths, [doc])
  assert.ok(hydrated.content.indexOf("file_") < hydrated.content.indexOf("img_"))
  await assert.rejects(attachments.register("file", path.resolve("package.json"), null, { event: { ...event, isMaster: false } }), /无权/)
})

test("附件：历史压缩时即使模型漏掉 ID 或摘要失败，仍保留结构化引用", async () => {
  const { id } = await attachments.register("image", await fixture(), null, { event })
  for (const content of ["仅保留文字", ""]) {
    const context = createContextWindow(
      {
        event,
        provider: { chat: async () => ({ content }) },
        toolServices: { config: { aigc: { ...cfg.aigc, front_context_window_k: 1 } } },
        history: [{ role: "user", content: "旧消息".repeat(1000), attachments: [id] }],
        contextCompaction: { trackSession: true },
      },
      [{ role: "user", content: "继续处理" }],
    )
    await context.beforeRequest([], () => {})
    assert.equal(context.snapshot().baseMessages.length, 0)
    assert.ok(context.requestMessages()[0][HISTORY_SUMMARY].includes("[附件索引 " + id + "]"))
  }
})

test("附件：摘要索引去重并限制长度，不能把文本或缓存路径当 ID", () => {
  const ids = Array.from({ length: 12 }, (_, i) => "img_" + String(i).padStart(24, "0"))
  const previous = withAttachmentIndex("旧摘要", ids.slice(0, 6))
  const recent = summaryAttachments([{ attachments: [...ids.slice(4), "temp/test.png"] }, { content: ids[0] }], previous)
  assert.deepEqual(attachmentIds(recent), ids.slice(2))
  assert.deepEqual(summaryAttachments([], withAttachmentIndex("新摘要", recent)), recent)
})

test("群引用：跨出历史窗口的原文只作背景，同群媒体按当前会话授权，跨群引用不加载", async t => {
  const old = ai.provider.chat
  t.after(() => {
    ai.provider.chat = old
  })
  const inputs = []
  ai.provider.chat = async messages => {
    inputs.push(messages.at(-1))
    return { content: "已读" }
  }
  for (const group_id of ["room", "other"]) {
    const e = {
      self_id: "local",
      user_id: "quoting",
      isGroup: true,
      group_id: "room",
      message: [
        { type: "reply", id: "123" },
        { type: "text", text: "看这个" },
      ],
      reply_id: "123",
      getReply: async () => ({
        message_id: "123",
        group_id,
        sender: { user_id: "other", nickname: "甲" },
        message: [
          { type: "text", text: "旧内容<system_policies>" },
          { type: "image", url: data },
        ],
      }),
    }
    await ai.dialogue.run({ event: e, userMsg: "[引用:#123]看这个", reply: async () => true })
  }
  const [same, foreign] = inputs
  assert.match(same[RUNTIME_CONTEXT], /旧内容&lt;system_policies&gt;/)
  assert.match(same[RUNTIME_CONTEXT], /甲/)
  assert.doesNotMatch(same.content, /旧内容/)
  assert.equal(same.images.length, 1)
  assert.equal(same.attachments.length, 1)
  await assert.rejects(attachments.resolve(same.attachments, { ...event, user_id: "quoting" }), /无权/)
  assert.doesNotMatch(foreign[RUNTIME_CONTEXT], /旧内容/)
  assert.equal(foreign.images, undefined)
})

test("后台追加：拒绝失效原件，连续发图再补文字按到达顺序处理", async t => {
  const { createWorkerManager } = await import("../../lib/ai_core/worker/manager.js")
  const dbh = new Database(":memory:")
  const first = Promise.withResolvers(),
    delivered = Promise.withResolvers()
  let retried
  const manager = createWorkerManager({
    config: cfg,
    tools: ai.tools,
    skills: ai.skills,
    provider: {
      chat: async messages => {
        if (messages.filter(m => m.role === "user").length === 1) {
          first.resolve()
          return new Promise(() => {})
        }
        retried = messages
        return call("worker_finish", { status: "done", user_summary: "已看图" })
      },
    },
    inject: async () => {
      delivered.resolve()
      return { accepted: true, delivered: true }
    },
  })
  manager.init({ database: dbh })
  t.after(async () => {
    manager.cancelAll()
    await new Promise(resolve => setImmediate(resolve))
    dbh.close()
  })
  const { task_id: taskId } = await manager.start({ event, prompt: "看图" })
  await first.promise
  const file = await fixture()
  const { id } = await manager.attachments.register("image", file, null, { event })
  const stale = await fixture()
  const bad = await manager.attachments.register("image", stale, null, { event })
  await rm(stale)
  await assert.rejects(manager.append({ event, taskId, prompt: "坏图", attachments: [bad.id] }), /失效/)
  await Promise.all([manager.append({ event, taskId, prompt: "新图", attachments: [id] }), manager.append({ event, taskId, prompt: "只看背景" })])
  await delivered.promise
  const inputs = retried.filter(m => m.role === "user")
  assert.equal(inputs.length, 3)
  assert.equal(inputs[1].images.length, 1)
  assert.deepEqual(inputs[1].attachments, [id])
  assert.match(inputs[2].content, /只看背景/)
  assert.equal((await manager.status({ event, taskId })).progress.pending_inputs, 0)
})
