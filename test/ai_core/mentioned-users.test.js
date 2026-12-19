import test from "node:test"
import assert from "node:assert/strict"
import Database from "better-sqlite3"

globalThis.logger = new Proxy(function () {}, { get: () => () => {}, apply: () => {} })
globalThis.Bot = { gml: new Map(), pickMember: () => null, aigc: { injectMessage() {} } }

const { SystemPromptBuilder } = await import("../../lib/ai_core/perception/system-prompt.js")
const { addNote, updateNote } = await import("../../lib/ai_core/memory/note-store.js")

function setup(t) {
  const database = new Database(":memory:")
  t.after(() => database.close())
  return database
}

function makeEvent({ members = {}, at = ["222"] } = {}) {
  const message = [
    { type: "at", qq: "9" },
    { type: "text", text: " 你们觉得 " },
  ]
  for (const qq of at) message.push({ type: "at", qq }, { type: "text", text: " " })
  message.push({ type: "text", text: "咋样" })

  return {
    isGroup: true,
    isMaster: false,
    self_id: "9",
    user_id: "111",
    group_id: "100",
    group_name: "测试群",
    sender: { card: "Alice", nickname: "Alice" },
    message,
    group: {
      pickMember: qq => members[String(qq)] || null,
    },
  }
}

function makeBuilder(event, master = { 9: ["222"] }, database = null, aigc = {}) {
  return new SystemPromptBuilder({
    event,
    skills: { list: async () => [] },
    tools: { catalog: () => [] },
    config: { aigc: { system_prompt: "persona", ...aigc }, master },
    database,
  })
}

test("mentioned users: 当前发言人后注入被 @ 用户信息与画像", async t => {
  const database = setup(t)
  updateNote(database, addNote(database, { selfId: "9", scope: "user", ownerId: "222", content: "喜欢猫", category: "preference" }).id, { visibility: "public" })
  updateNote(database, addNote(database, { selfId: "9", scope: "user", ownerId: "222", content: "讨厌香菜", category: "preference" }).id, { visibility: "public" })

  addNote(database, { selfId: "9", scope: "user", ownerId: "222", content: "私聊秘密" })
  const event = makeEvent({ members: { 222: { card: "小明", nickname: "Bob", role: "admin", title: "头衔" } } })
  const runtime = await makeBuilder(event, { 9: ["222"] }, database).buildRuntimeContext(false, {})

  assert.match(runtime, /<mentioned name="小明" qq="222" role="group_admin,bot_owner">喜欢猫；讨厌香菜<\/mentioned>/)
  assert.doesNotMatch(runtime, /私聊秘密/)
  assert.ok(runtime.indexOf("当前发言人:") < runtime.indexOf("<mentioned "))
  assert.doesNotMatch(runtime, /<mentioned_users>/)
  assert.doesNotMatch(runtime, /qq="9"/)
  assert.doesNotMatch(runtime, /qq="111"/)
})

test("mentioned users: 主人标识读取 aigc.owner_label", async t => {
  const database = setup(t)
  const event = makeEvent({ members: { 222: { card: "小明", role: "member" } } })
  const runtime = await makeBuilder(event, { 9: ["222"] }, database, { owner_label: "master" }).buildRuntimeContext(false, {})

  assert.match(runtime, /<mentioned name="小明" qq="222" role="group_member,master"\/>/)
  assert.doesNotMatch(runtime, /bot_owner/)
})

test("mentioned users: 无画像时只展示用户信息", async t => {
  const database = setup(t)
  const event = makeEvent({ members: { 222: { card: "小明", role: "member" } } })
  const runtime = await makeBuilder(event, { 9: [] }, database).buildRuntimeContext(false, {})
  assert.match(runtime, /<mentioned name="小明" qq="222" role="group_member"\/>/)
})

test("mentioned users: 不限制被 @ 人数", async t => {
  const database = setup(t)
  const qqs = ["201", "202", "203", "204", "205"]
  const members = {}
  for (const qq of qqs) members[qq] = { card: `用户${qq}`, role: "member" }

  const runtime = await makeBuilder(makeEvent({ members, at: qqs }), { 9: [] }, database).buildRuntimeContext(false, {})
  for (const qq of qqs) assert.match(runtime, new RegExp(`<mentioned name="用户${qq}" qq="${qq}" role="group_member"/>`))
})

test("mentioned users: 旁听模式与私聊不注入", async t => {
  const database = setup(t)
  const event = makeEvent({ members: { 222: { card: "小明", role: "member" } } })

  assert.doesNotMatch(await makeBuilder(event, { 9: ["222"] }, database).buildRuntimeContext(true, {}), /<mentioned /)

  delete event.isGroup
  event.isPrivate = true
  assert.doesNotMatch(await makeBuilder(event, { 9: ["222"] }, database).buildRuntimeContext(false, {}), /<mentioned /)
})
