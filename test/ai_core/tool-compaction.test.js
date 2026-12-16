import test from "node:test"
import assert from "node:assert/strict"
import { collectToolGroups, contextThreshold, CONTEXT_KEEP_TURNS, estimateContextTokens, estimateTextTokens, keepTurnCount, selectToolGroupsForCompaction } from "../../lib/ai_core/core/tool-compaction.js"

test("tool compaction: 前台默认 100k，后台默认 600k，可配置", () => {
  assert.equal(contextThreshold({}), 100_000)
  assert.equal(contextThreshold({}, "worker"), 600_000)
  assert.equal(contextThreshold({ aigc: { front_context_window_k: 50 } }), 50_000)
  assert.equal(contextThreshold({ aigc: { worker: { context_window_k: 300 } } }, "worker"), 300_000)
  assert.equal(contextThreshold({ aigc: { front_context_window_k: 0.5 } }), 500)
  assert.equal(contextThreshold({ aigc: { front_context_window_k: 0 } }), 0)
  assert.equal(contextThreshold({ aigc: { worker: { context_window_k: 0 } } }, "worker"), 0)
  assert.equal(CONTEXT_KEEP_TURNS, 10)
})

test("tool compaction: 子代理阈值独立，错误值回退 700k，仅 0 关闭", () => {
  const config = { aigc: { front_context_window_k: 0, worker: { context_window_k: 800 } } }
  for (const invalid of [undefined, null, "", " ", false, true, [], -1, "错误"]) assert.equal(contextThreshold(config, "subagent", invalid), 700_000)
  assert.equal(contextThreshold(config, "subagent", 0), 0)
  assert.equal(contextThreshold(config, "subagent", 12.5), 12_500)
})

test("tool compaction: 保留轮数为 1/10，至少 3 轮，最多 10 轮", () => {
  assert.equal(keepTurnCount(0), 3)
  assert.equal(keepTurnCount(3), 3)
  assert.equal(keepTurnCount(12), 3)
  assert.equal(keepTurnCount(30), 3)
  assert.equal(keepTurnCount(31), 4)
  assert.equal(keepTurnCount(100), 10)
  assert.equal(keepTurnCount(200), 10)
})

test("tool compaction: token 估算包含 system prompt", () => {
  assert.equal(estimateTextTokens(""), 0)
  assert.equal(estimateTextTokens("你好"), 2)
  const messages = [
    { role: "system", content: "你".repeat(1000) },
    { role: "user", content: "你好" },
    { role: "assistant", tool_calls: [{ function: { name: "x", arguments: "{}" } }] },
    { role: "tool", content: "result", images: ["x"] },
  ]
  assert.ok(estimateContextTokens(messages) > 1000 + 765)
  assert.equal(estimateContextTokens([{ role: "system", content: "你好" }]), 2)
})

test("tool compaction: 工具组收集与前 3/4 选择", () => {
  const messages = [
    { role: "user", content: "u" },
    { role: "assistant", tool_calls: [{ function: { name: "a" } }] },
    { role: "tool", content: "r1" },
    { role: "assistant", tool_calls: [{ function: { name: "b" } }] },
    { role: "tool", content: "r2" },
    { role: "assistant", content: "done" },
  ]
  const groups = collectToolGroups(messages)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups[0], [1, 2])
  assert.deepEqual(groups[1], [3, 4])
  const selected = selectToolGroupsForCompaction(groups)
  assert.equal(selected.remove.length, 1)
  assert.equal(selected.keep.length, 1)
  assert.deepEqual(selectToolGroupsForCompaction([groups[0]]).remove, [groups[0]])
})
