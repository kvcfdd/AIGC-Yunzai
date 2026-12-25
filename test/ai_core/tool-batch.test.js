import test from "node:test"
import assert from "node:assert/strict"
import { ToolRegistry } from "../../lib/ai_core/tools/tool-registry.js"
import { executeToolBatch } from "../../lib/ai_core/core/tool-batch.js"

function deferred() {
  let resolve
  const promise = new Promise(done => (resolve = done))
  return { promise, resolve }
}

function call(name, args) {
  return { id: `${name}-${args.id}`, type: "function", function: { name, arguments: JSON.stringify(args) } }
}

test("tool batch: 写入工作区的工具串行，其余工具并行", async () => {
  const registry = new ToolRegistry()
  const events = []
  const writeGate = deferred()
  const readGate = deferred()
  let activeWrites = 0
  let maxWrites = 0
  let activeReads = 0
  let maxReads = 0

  for (const name of ["write", "edit", "pwsh"]) {
    registry.register({
      name,
      capabilities: ["workspace", "workspace_write"],
      execute: async args => {
        activeWrites++
        maxWrites = Math.max(maxWrites, activeWrites)
        events.push(`write-start:${args.id}`)
        if (args.id === "w1") await writeGate.promise
        events.push(`write-end:${args.id}`)
        activeWrites--
        return `ok:${args.id}`
      },
    })
  }
  registry.register({
    name: "read",
    capabilities: ["workspace"],
    execute: async args => {
      activeReads++
      maxReads = Math.max(maxReads, activeReads)
      events.push(`read-start:${args.id}`)
      await readGate.promise
      events.push(`read-end:${args.id}`)
      activeReads--
      return `ok:${args.id}`
    },
  })

  const batch = [call("read", { id: "r1" }), call("write", { id: "w1" }), call("edit", { id: "e1" }), call("read", { id: "r2" }), call("pwsh", { id: "p1" })]
  const pending = executeToolBatch(batch, registry, { event: { isMaster: true }, logger: { info() {} } })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(events.filter(event => event.startsWith("read-start")).sort(), ["read-start:r1", "read-start:r2"])
  assert.deepEqual(
    events.filter(event => event.startsWith("write-start")),
    ["write-start:w1"],
  )

  writeGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    events.filter(event => event.startsWith("write-start")),
    ["write-start:w1", "write-start:e1", "write-start:p1"],
  )

  readGate.resolve()
  const results = await pending
  assert.equal(maxWrites, 1)
  assert.equal(maxReads, 2)
  assert.deepEqual(
    results.map(item => item.content),
    ["ok:r1", "ok:w1", "ok:e1", "ok:r2", "ok:p1"],
  )
  assert.deepEqual(events.filter(event => event.startsWith("write-")).slice(0, 6), ["write-start:w1", "write-end:w1", "write-start:e1", "write-end:e1", "write-start:p1", "write-end:p1"])
})
