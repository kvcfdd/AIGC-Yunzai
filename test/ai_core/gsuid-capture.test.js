import test from "node:test"
import assert from "node:assert/strict"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { adapter: [] }

await import("../../plugins/adapter/GSUIDClient.js")
const adapter = globalThis.Bot.adapter[0]
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

test("gsuid capture: 等待回包并拦截文本", async () => {
  const pending = adapter.waitForResponse("m1", { timeoutMs: 2000, idleMs: 30 })
  const data = {
    msg_id: "m1",
    content: [
      { type: "text", data: "核心文本" },
      { type: "image", data: PNG },
    ],
  }
  adapter.captureResponse(data)
  const result = await pending

  assert.deepEqual(result.texts, ["核心文本"])
  assert.deepEqual(result.images, [PNG])
  assert.equal(result.responded, true)
  assert.deepEqual(data.content, [{ type: "image", data: PNG }])
})

test("gsuid capture: 只捕获指定 msg_id", async () => {
  const pending = adapter.waitForResponse("m2", { timeoutMs: 2000, idleMs: 30 })
  const other = { msg_id: "other", content: [{ type: "text", data: "不应捕获" }] }
  adapter.captureResponse(other)
  adapter.captureResponse({ msg_id: "m2", content: [{ type: "text", data: "应捕获" }] })
  const result = await pending

  assert.deepEqual(other.content, [{ type: "text", data: "不应捕获" }])
  assert.deepEqual(result.texts, ["应捕获"])
})

test("gsuid capture: 超时返回空结果", async () => {
  const result = await adapter.waitForResponse("m3", { timeoutMs: 20, idleMs: 10 })
  assert.deepEqual(result, { texts: [], images: [], responded: false })
})

test("gsuid capture: 主动结束等待立即返回已捕获内容，之后不再拦截", async () => {
  const pending = adapter.waitForResponse("m4", { timeoutMs: 2000, idleMs: 1000 })
  adapter.captureResponse({ msg_id: "m4", content: [{ type: "text", data: "已到" }] })
  adapter.finishResponse("m4")
  const result = await pending

  assert.deepEqual(result.texts, ["已到"])
  assert.equal(result.responded, true)

  const late = { msg_id: "m4", content: [{ type: "text", data: "迟到" }] }
  adapter.captureResponse(late)
  assert.deepEqual(late.content, [{ type: "text", data: "迟到" }])
})
