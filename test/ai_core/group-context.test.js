import test from "node:test"
import assert from "node:assert/strict"
import cfg from "../../lib/config/config.js"
import { createDialogue } from "../../lib/ai_core/core/dialogue.js"
import { RequestScheduler } from "../../lib/ai_core/core/request-scheduler.js"
import { evaluateTrigger } from "../../lib/ai_core/perception/trigger.js"
import { convertMessages } from "../../lib/ai_core/llm/openai/adapter.js"
import { convertToInteractions } from "../../lib/ai_core/llm/gemini/interactions.js"
import { convertMessages as convertResponses } from "../../lib/ai_core/llm/responses/adapter.js"
import { HISTORY_SUMMARY, RUNTIME_CONTEXT } from "../../lib/ai_core/llm/message-builders.js"
import memory from "../../lib/ai_core/memory/index.js"
import store from "../../lib/ai_core/memory/sqlite-store.js"
import { groupMessagesByTurn } from "../../lib/ai_core/memory/persist.js"

cfg.db = { storage: ":memory:" }
globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
globalThis.Bot = { gml: new Map(), pickMember: () => null }
test.afterEach(() => store._getDb().close())

const group = { self_id: "9", group_id: "100", group_name: "测试群", user_id: "1", isGroup: true, atBot: true }
const toolResult = "工具结果".repeat(2400)
const toolCall = { id: "c1", function: { name: "查询", arguments: '{"页":1}' }, signature: "签名" }

function fixture() {
  const requests = []
  const sent = []
  const responses = []
  const scheduler = new RequestScheduler()
  const aigc = { models: [{ name: "test", model: "test" }], adapter: "openai", proactive_group_chat: { probability: 100 }, qq_blacklist: null, front_context_window_k: 0 }
  const dialogue = createDialogue({
    provider: {
      async chat(messages, { channel }) {
        requests.push({ messages, channel })
        return responses.shift() || { content: "已收到" }
      },
    },
    tools: { getDefinitions: () => [], execute: async () => ({ result: toolResult }) },
    skills: { list: async () => [] },
    memory,
    scheduler,
    config: { aigc },
    database: store._getDb(),
  })

  async function run(text, fields = {}) {
    const event = { ...group, sender: { nickname: "小明", user_id: fields.user_id || group.user_id }, message: [{ type: "text", text }], group: { getChatHistory: async () => [event] }, ...fields }
    scheduler.groupFinishedAt.clear()
    const trigger = await evaluateTrigger({ event, scheduler, aigc })
    assert.equal(trigger.accepted, true)
    return dialogue.run({ event, ...trigger, reply: async msg => sent.push(msg) })
  }
  return { run, requests, responses, sent, aigc }
}

test("群内 @ 双写完整工具过程，旁听只继承本群窗口，静默轮也进入下一次回放", async () => {
  const { run, requests, responses, sent, aigc } = fixture()
  await run("个人话题", { isGroup: false, isPrivate: true, group_id: null, atBot: false })
  await run("定时通知", { _injected: true, _inject_source: "schedule" })
  assert.deepEqual(memory.getGroupMessages("9", "100"), [])

  responses.push({ tool_calls: [toolCall], reasoning_content: "步骤一", reasoning_parts: [{ text: "摘要" }] }, { content: "查询完成", response_items: [{ type: "reasoning", encrypted_content: "回放数据" }] })
  await run("帮忙查询")
  const personal = await memory.getMessages("9", "1")
  assert.deepEqual(
    personal.messages.filter(m => m.role === "user").map(m => m.content),
    ["个人话题", "定时通知", "帮忙查询"],
  )
  assert.equal(personal.messages.at(-4).group_name, "测试群")
  assert.deepEqual(memory.getGroupMessages("9", "100", [1]), [])

  const before = sent.length
  responses.push({ content: "[NO_REPLY]" })
  await run("群友随口一说", { atBot: false, user_id: "2" })
  assert.equal(sent.length, before)
  const first = requests.at(-1)
  const history = first.messages.slice(1, -1)
  assert.deepEqual(
    history.map(m => m.role),
    ["user", "assistant", "tool", "assistant"],
  )
  assert.equal(history[0].content, "帮忙查询")
  assert.deepEqual(history[1].tool_calls, [toolCall])
  assert.deepEqual(history[1].reasoning_parts, [{ text: "摘要" }])
  assert.equal(history[2].tool_call_id, "c1")
  assert.equal(history[2].signature, toolCall.signature)
  assert.equal(history[2].content, toolResult)
  assert.equal(history[3].response_items[0].encrypted_content, "回放数据")
  assert.ok(history.every(m => !("replay_model" in m)))
  assert.equal(first.channel, "ambient")
  assert.equal(first.messages[0][HISTORY_SUMMARY], undefined)
  assert.match(first.messages.at(-1)[RUNTIME_CONTEXT], /群友随口一说/)
  assert.match(first.messages.at(-1).content, /^<ambient_notice>/)
  const wire = convertMessages(first.messages)
  assert.match(wire[1].content[0].text, /^\[\d{4}-\d\d-\d\d \d\d:\d\d\]\[小明 QQ:1\] 帮忙查询$/)
  assert.equal(wire[2].reasoning_content, "步骤一")
  assert.equal(wire[3].content[0].text, toolResult)
  assert.doesNotMatch(JSON.stringify(wire.slice(1, -1)), /个人话题|定时通知|测试群|history_messages|状态栏/)

  const saved = store.groupRounds("9", "100").at(-1)
  assert.equal(saved.user_id, null)
  assert.equal(JSON.parse(saved.messages)[0].content, "[系统•旁听]")
  assert.doesNotMatch(saved.messages, /群友随口一说|ambient_notice|测试群|chat_type/)
  assert.deepEqual((await memory.getMessages("9", "2")).messages, [])
  aigc.front_context_window_k = 0.001
  const count = requests.length
  await run("群里又有人说话", { atBot: false, user_id: "3" })
  assert.equal(requests.length, count + 1)
  const next = convertMessages(requests.at(-1).messages)
  assert.deepEqual(next.slice(0, wire.length - 1), wire.slice(0, -1))
  assert.match(next.at(-3).content[0].text, /^\[\d{4}-\d\d-\d\d \d\d:\d\d\]\[系统•旁听\]$/)
  assert.equal(next.at(-2).content, "[NO_REPLY]")

  aigc.front_context_window_k = 0
  await run("另一人提问", { user_id: "2" })
  assert.deepEqual(
    requests
      .at(-1)
      .messages.slice(1)
      .map(m => m.content),
    ["另一人提问"],
  )
  assert.equal(store.groupRounds("9", "100").length, 4)
})

test("旁听跨适配器保留工具链，过程和签名仅在回到原配置时恢复", async () => {
  const { run, requests, responses, aigc } = fixture()
  aigc.adapter = "anthropic"
  responses.push({ tool_calls: [toolCall], reasoning_content: "过程甲", reasoning_parts: [{ text: "摘要", signature: "思考签名" }] }, { content: "查询完成" })
  await run("查询")
  aigc.proactive_group_chat.adapter = "gemini"
  responses.push({ content: "已知晓", reasoning_content: "过程乙", reasoning_parts: [{ signature: "另一签名" }] })
  await run("旁听一", { atBot: false })
  const first = requests.at(-1).messages
  const { input } = convertToInteractions(first, [])
  assert.equal(
    input.some(item => item.type === "thought" || item.signature),
    false,
  )
  assert.equal(input.find(item => item.type === "function_call").id, "c1")
  assert.equal(input.find(item => item.type === "function_result").call_id, "c1")
  assert.equal(first[3].content, toolResult)
  assert.equal(first[4].content, "查询完成")

  aigc.proactive_group_chat.adapter = "openai"
  await run("旁听二", { atBot: false })
  assert.equal(
    convertMessages(requests.at(-1).messages).some(m => m.reasoning_content),
    false,
  )
  aigc.proactive_group_chat.adapter = "gemini"
  await run("旁听三", { atBot: false })
  const replay = convertToInteractions(requests.at(-1).messages, []).input
  assert.deepEqual(
    replay.filter(item => item.type === "thought").map(item => item.signature),
    ["另一签名"],
  )
})

test("Responses 切换模型或服务地址时跳过原始回放项，切回后保留原记录", async () => {
  const { run, requests, responses, aigc } = fixture()
  aigc.adapter = "responses"
  const model = aigc.models[0]
  model.base_url = "https://one.invalid/v1"
  model.api_key = "不写入群窗口"
  const items = [
    { type: "reasoning", encrypted_content: "密文" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "原回复" }] },
  ]
  responses.push({ content: "原回复", response_items: items })
  await run("请回答")
  const saved = store.groupRounds("9", "100")[0].messages
  assert.doesNotMatch(saved, /不写入群窗口|one\.invalid/)
  for (const [name, url, compatible] of [
    ["其他模型", "https://one.invalid/v1", false],
    ["test", "https://two.invalid/v1", false],
    ["test", "https://one.invalid/v1", true],
  ]) {
    model.model = name
    model.base_url = url
    await run("旁听", { atBot: false })
    const { input } = convertResponses(requests.at(-1).messages)
    assert.equal(
      input.some(item => item.encrypted_content === "密文"),
      compatible,
    )
    assert.match(JSON.stringify(input), /原回复/)
  }
  assert.equal(store.groupRounds("9", "100")[0].messages, saved)
})

test("缺少来源记录的旧群窗口只回放通用消息和工具数据", async () => {
  const { run, requests } = fixture()
  store.appendGroupRound(
    "9",
    "100",
    "1",
    JSON.stringify([
      { role: "user", content: "旧提问" },
      { role: "assistant", content: "旧回复", reasoning_content: "旧过程", tool_calls: [toolCall] },
      { role: "tool", tool_call_id: "c1", content: "旧结果", signature: "签名" },
    ]),
  )
  await run("旁听", { atBot: false })
  const history = requests.at(-1).messages.slice(1, -1)
  assert.deepEqual(
    history.map(m => m.content),
    ["旧提问", "旧回复", "旧结果"],
  )
  assert.doesNotMatch(JSON.stringify(history), /旧过程|签名/)
})

test("群消息拉取异常、为空或过滤后不可用时，已有群上下文也不能触发旁听，@ 仍可对话", async () => {
  const { run, requests, aigc } = fixture()
  const failed = {
    getChatHistory: async () => {
      throw new Error("读取失败")
    },
  }
  await run("普通提问", { group: failed })
  assert.equal(requests.length, 1)
  aigc.qq_blacklist = [66]
  for (const source of [undefined, failed, { getChatHistory: async () => [] }, { getChatHistory: async () => [{ group_id: "200", raw_message: "别的群" }] }, { getChatHistory: async () => [{ sender: { user_id: 66 }, raw_message: "已屏蔽" }] }]) {
    assert.equal(await run("闲聊", { atBot: false, group: source }), false)
  }
  aigc.group_history_enable = false
  assert.equal(await run("关闭了群记录", { atBot: false }), false)
  assert.equal(requests.length, 1)
  assert.equal(store.groupRounds("9", "100").length, 1)
})

test("群窗口按 Bot 和群隔离，连续两次满 40 轮时只保留最近 10 个完整轮次", () => {
  function append(event, n) {
    memory.appendGroupRound(
      event,
      [
        { role: "user", content: "问题" + n, time: Date.now() },
        { role: "assistant", tool_calls: [toolCall] },
        { role: "tool", tool_call_id: toolCall.id, content: "结果" + n },
        { role: "assistant", content: "回复" + n },
      ],
      n % 2 === 0,
    )
  }
  append({ ...group, self_id: "8" }, 0)
  append({ ...group, group_id: "200" }, 0)
  for (let n = 1; n <= 71; n++) {
    append(group, n)
    if (![39, 40, 41, 69, 70, 71].includes(n)) continue
    const rounds = groupMessagesByTurn(memory.getGroupMessages("9", "100"))
    const start = n < 40 ? 1 : n < 70 ? 31 : 61
    assert.equal(rounds.length, n - start + 1)
    for (const [i, { messages }] of rounds.entries()) {
      assert.deepEqual(
        messages.map(m => m.role),
        ["user", "assistant", "tool", "assistant"],
      )
      assert.equal(messages[2].content, "结果" + (i + start))
      assert.equal(messages[3].content, "回复" + (i + start))
    }
  }
  assert.equal(memory.getGroupMessages("8", "100").at(-1).content, "回复0")
  assert.equal(memory.getGroupMessages("9", "200").at(-1).content, "回复0")
})

test("旁听本轮工具超出前台阈值时继续原样请求，保留工具记录且不写个人会话", async () => {
  const { run, requests, responses, aigc } = fixture()
  aigc.front_context_window_k = 1
  responses.push({ tool_calls: [toolCall], usage: { total_tokens: 5000 } }, { content: "查到了" })
  await run("聊到查询", { atBot: false })
  assert.deepEqual(
    requests.map(r => r.channel),
    ["ambient", "ambient"],
  )
  assert.equal(requests.at(-1).messages.at(-1).content, toolResult)
  assert.equal(memory.getGroupMessages("9", "100").at(-2).content, toolResult)
  assert.deepEqual((await memory.getMessages("9", "1")).messages, [])
})

test("个人结束对话保留群窗口，保留期和结束全部对话清理群窗口", async () => {
  const { run } = fixture()
  await run("旧轮次")
  store._getDb().prepare("UPDATE aigc_group_context SET created_at = 1").run()
  await run("新轮次", { atBot: false })
  await memory.clearSession("9", "1")
  assert.equal(store.groupRounds("9", "100").length, 2)
  await memory.pruneOld(7)
  assert.deepEqual(
    memory.getGroupMessages("9", "100").map(m => m.content),
    ["[系统•旁听]", "已收到"],
  )
  await memory.clearAll()
  assert.deepEqual(memory.getGroupMessages("9", "100"), [])
})
