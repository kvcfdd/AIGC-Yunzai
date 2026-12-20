import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { fileURLToPath } from "node:url"

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { adapter: [] }

const { segment } = await import("oicq")
const { default: tools } = await import("../../lib/ai_core/tools/tool-registry.js")
const { createCommandEvent, executePluginCommand, PLUGINS_LOADER_URL } = await import("../../lib/ai_core/tools/builtin/PluginCommandTool.js")

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

test("plugin command: 复制当前用户上下文并标记跳过统计与冷却", () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    group_id: "group",
    isGroup: true,
    sender: { nickname: "昵称" },
    group: { sendMsg: async () => ({}) },
  }
  const e = createCommandEvent(event, "#测试")

  assert.equal(Object.getPrototypeOf(e), event)
  assert.equal(e.user_id, "user")
  assert.equal(e.group_id, "group")
  assert.equal(e.raw_message, "#测试")
  assert.deepEqual(e.message, [
    { type: "at", qq: "bot" },
    { type: "text", text: "#测试" },
  ])
  assert.equal(e._skipCD, true)
  assert.equal(e._skipCount, true)
  assert.equal(e._agent_tool, true)
  assert.notEqual(e.sender, event.sender)
})

test("plugin command: 文本拦截，图片发送并返回给模型", async () => {
  const sent = []
  const reports = []
  const event = {
    self_id: "bot",
    user_id: "user",
    group_id: "group",
    isGroup: true,
    isMaster: false,
    sender: { nickname: "昵称" },
    group: {
      sendMsg: async msg => {
        sent.push(msg)
        return { message_id: 1 }
      },
    },
    reply: async () => {
      throw new Error("插件文本不应通过原 reply 发送")
    },
  }
  const bot = { adapter: [{ id: "GSUIDClient", onMessage: async e => reports.push(e) }] }
  let queued = 0
  const res = await executePluginCommand({
    event,
    command: "#测试",
    bot,
    logger: globalThis.logger,
    enqueueSend: task => {
      queued++
      return task()
    },
    dispatch: async e => {
      await e.reply("插件返回的文本")
      await e.reply([segment.image(PNG), "附加说明"])
      e._plugin_matched = true
    },
  })

  assert.equal(res.text, "插件返回的文本\n附加说明")
  assert.equal(res.images.length, 1)
  assert.match(res.images[0], /^data:image\//)
  assert.equal(queued, 1, "插件非文本发送经过当前轮次发送队列")
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0].type, "image")
  assert.equal(sent[0][0].file, PNG)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].raw_message, "#测试")
})

test("plugin command: 识别早柚核心回包文本与图片", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  let reportedId = ""
  const bot = {
    adapter: [
      {
        id: "GSUIDClient",
        status: 1,
        onMessage: async e => {
          reportedId = e._gsuid_msg_id
        },
        waitForResponse: async () => ({ texts: ["早柚返回文本"], images: [PNG], responded: true }),
      },
    ],
  }
  const res = await executePluginCommand({
    event,
    command: "#签到",
    dispatch: async () => {},
    bot,
    logger: globalThis.logger,
  })

  assert.ok(reportedId)
  assert.equal(res.text, "早柚返回文本")
  assert.equal(res.images.length, 1)
  assert.match(res.images[0], /^data:image\//)
})

test("plugin command: 本地命中后不再等待早柚回包", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  let finishCalls = 0
  let resolveResponse
  const bot = {
    adapter: [
      {
        id: "GSUIDClient",
        status: 1,
        onMessage: async () => {},
        waitForResponse: () => new Promise(resolve => (resolveResponse = resolve)),
        finishResponse: () => {
          finishCalls++
          resolveResponse({ texts: ["已到达的核心文本"], images: [], responded: true })
        },
      },
    ],
  }
  const res = await executePluginCommand({
    event,
    command: "#本地",
    bot,
    logger: globalThis.logger,
    dispatch: async e => {
      e._plugin_matched = true
      await e.reply("本地文本")
    },
  })

  assert.equal(finishCalls, 1, "本地命中后主动结束等待")
  assert.equal(res.text, "本地文本\n已到达的核心文本")
  assert.doesNotMatch(res.text, /还没有返回内容/)
})

test("plugin command: 本地执行超时立即返回已产生的内容", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  let resolveResponse
  let release
  const hang = new Promise(resolve => (release = resolve))
  const bot = {
    adapter: [
      {
        id: "GSUIDClient",
        status: 1,
        onMessage: async () => {},
        waitForResponse: () => new Promise(resolve => (resolveResponse = resolve)),
        finishResponse: () => resolveResponse({ texts: [], images: [], responded: false }),
      },
    ],
  }
  const res = await executePluginCommand({
    event,
    command: "#慢命令",
    bot,
    logger: globalThis.logger,
    timeoutMs: 30,
    dispatch: async e => {
      e._plugin_matched = true
      await e.reply("已产生的文本")
      await hang
    },
  })

  assert.equal(res.text, "已产生的文本")
  release()
})

test("plugin command: 本地执行超时且无内容时提示仍在执行", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  let release
  const hang = new Promise(resolve => (release = resolve))
  const res = await executePluginCommand({
    event,
    command: "#慢命令",
    bot: globalThis.Bot,
    logger: globalThis.logger,
    timeoutMs: 20,
    dispatch: async e => {
      e._plugin_matched = true
      await hang
    },
  })

  assert.match(res, /仍在执行/)
  release()
})

test("plugin command: 本地未命中且早柚无返回时提示可能正则错误", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  const bot = {
    adapter: [
      {
        id: "GSUIDClient",
        status: 1,
        onMessage: async () => {},
        waitForResponse: async () => ({ texts: [], images: [], responded: false }),
      },
    ],
  }
  const res = await executePluginCommand({
    event,
    command: "#不存在",
    dispatch: async () => {},
    bot,
    logger: globalThis.logger,
  })

  assert.equal(res, "没有返回信息，可能是正则错误或功能还在执行中。")
})

test("plugin command: 没有插件匹配且早柚未连接时返回提示", async () => {
  const event = {
    self_id: "bot",
    user_id: "user",
    isPrivate: true,
    friend: { sendMsg: async () => ({}) },
  }
  const res = await executePluginCommand({
    event,
    command: "#不存在",
    dispatch: async () => {},
    bot: globalThis.Bot,
    logger: globalThis.logger,
  })

  assert.equal(res, "没有返回信息，可能是正则错误或功能还在执行中。")
})

test("plugin command: 注册为常驻工具", () => {
  assert.ok(tools.tools.has("plugin_command"))
  assert.ok(tools.getDefinitions().some(item => item.function.name === "plugin_command"))
})

test("plugin command: 插件调度器导入路径有效", async () => {
  assert.equal(PLUGINS_LOADER_URL.protocol, "file:")
  assert.equal((await fs.stat(fileURLToPath(PLUGINS_LOADER_URL))).isFile(), true)
})
