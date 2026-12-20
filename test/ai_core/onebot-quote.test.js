import test from "node:test"
import assert from "node:assert/strict"
import { getUserMessageText, buildTurn } from "../../lib/ai_core/perception/turn-input.js"
import { groupQuote, prepareGroupQuote, groupHistory } from "../../lib/ai_core/perception/group-topic.js"
import { evaluateTrigger } from "../../lib/ai_core/perception/trigger.js"

globalThis.logger = new Proxy({}, { get: () => v => v })
globalThis.Bot = { adapter: [], makeLog() {}, String }
await import("../../plugins/adapter/OneBotv11.js")
const { default: loader } = await import("../../lib/plugins/loader.js")
const adapter = Bot.adapter[0]
const image = "https://example.invalid/image.png"
async function incoming(group_id, history = []) {
  const calls = []
  const bot = {
    sendApi: async (name, params) => {
      calls.push(name)
      if (name === "get_msg") return { data: { message_id: "7", group_id, sender: { user_id: 1 }, message: [{ type: "image", data: { file_url: image } }] } }
      assert.equal(params.group_id, "g")
      return { data: { messages: history } }
    },
  }
  const event = {
    message_type: "group",
    self_id: "1",
    user_id: "2",
    group_id: "g",
    bot,
    message: [
      { type: "reply", id: "7" },
      { type: "text", text: "看看" },
    ],
  }
  event.group = { getMsg: id => adapter.getMsg(event, id), getChatHistory: (...args) => adapter.getGroupMsgHistory(event, ...args) }
  await adapter.enrichMessage(event)
  loader.dealEvent(event)
  return { event, calls }
}
test("OneBot 引用只读一次，插件保留引用图，旁听和当前消息不夹带引用原件", async () => {
  const { event, calls } = await incoming("g")
  assert.deepEqual(event.img, [image])
  const text = getUserMessageText(event)
  assert.doesNotMatch(text, /图片/)
  const turn = { ...buildTurn(event, text), event }
  assert.deepEqual(turn.imgs, [])
  await prepareGroupQuote(turn)
  assert.deepEqual(turn.imgs, [image])
  assert.match(turn.quote, /图末尾1项/)
  const decision = await evaluateTrigger({ event, scheduler: {}, aigc: { proactive_group_chat: { reply_to_bot: true } } })
  assert.equal(decision.isAmbient, true)
  const ambient = { ...buildTurn(event, decision.userMsg), event }
  await prepareGroupQuote(ambient)
  assert.deepEqual(ambient.imgs, [])
  assert.deepEqual(calls, ["get_msg"])
})
test("缺少群号时仅采用当前群历史核对到的消息，明确跨群时不回退", async () => {
  const source = { message_id: 7, sender: { user_id: "1" }, message: [{ type: "text", data: { text: "群内原文" } }] }
  const { event, calls } = await incoming(undefined, [source])
  const quote = await groupQuote(event)
  assert.equal(quote.message[0].text, "群内原文")
  await groupHistory(event)
  assert.deepEqual(calls, ["get_msg", "get_group_msg_history"])
  const foreign = await incoming("other", [source])
  assert.equal(await groupQuote(foreign.event), null)
  assert.deepEqual(foreign.calls, ["get_msg"])
  for (const history of [[], [{ ...source, message_id: 8 }], [{ ...source, sender: { user_id: "3" } }], [{ ...source, group_id: "other" }]]) {
    const uncertain = await incoming(undefined, history)
    assert.equal(await groupQuote(uncertain.event), null)
  }
})
