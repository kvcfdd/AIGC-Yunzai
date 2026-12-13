import test from "node:test"
import assert from "node:assert/strict"
import registry from "../../lib/ai_core/tools/tool-registry.js"
import "../../lib/ai_core/tools/builtin/InteractUserTool.js"

function makeCtx({ userId = "111", isGroup = false, groupId = null, friend = null, member = null } = {}) {
  return {
    ctx: {
      event: {
        self_id: "9",
        user_id: userId,
        isGroup,
        group_id: groupId,
        ...(isGroup ? { group: { pickMember: () => member } } : {}),
      },
      bot: { pickFriend: () => friend },
    },
  }
}

test("interact_user: 点赞", async () => {
  const calls = []
  const { ctx } = makeCtx({ friend: { thumbUp: async n => calls.push(n), poke: async () => calls.push("poke") } })
  const result = await registry.execute("interact_user", { action: "like" }, ctx)
  assert.match(result.result, /已给用户 111 点赞/)
  assert.deepEqual(calls, [1])
})

test("interact_user: 群内戳一戳", async () => {
  const calls = []
  const { ctx } = makeCtx({ isGroup: true, groupId: "100", member: { poke: async () => calls.push("poke") } })
  const result = await registry.execute("interact_user", { action: "poke", target_qq: "222" }, ctx)
  assert.match(result.result, /已戳一戳用户 222/)
  assert.deepEqual(calls, ["poke"])
})

test("interact_user: 冷却", async () => {
  const calls = []
  const { ctx } = makeCtx({ userId: "333", friend: { thumbUp: async n => calls.push(n) } })
  assert.match((await registry.execute("interact_user", { action: "like" }, ctx)).result, /已给用户 333 点赞/)
  assert.match((await registry.execute("interact_user", { action: "like" }, ctx)).error, /太频繁/)
  assert.deepEqual(calls, [1])
})

test("interact_user: 不再支持发表情包", async () => {
  const { ctx } = makeCtx({ userId: "444" })
  assert.match((await registry.execute("interact_user", { action: "sticker" }, ctx)).error, /未知的互动/)
})

test("interact_user: 未知动作与渐进式注册", async () => {
  const { ctx } = makeCtx()
  assert.match((await registry.execute("interact_user", { action: "nope" }, ctx)).error, /未知的互动/)
  assert.equal(registry.tools.has("interact_user"), true)
  assert.ok(registry.getDefinitions().some(item => item.function.name === "interact_user"))
})
