import { isRecord, storedValue } from "./values.js"
import { EventEmitter } from "node:events"
import { watch, unwatch, checkWatch, WatchError } from "./watch.js"
import { subscribe, unsubscribe } from "./pubsub.js"
import { iterate, scanFields } from "./scan.js"
import { blocking, wake, waitForData, timeoutFor, canWake, retryReady } from "./queue.js"
import { COMMANDS, commandProxy, createClient, registerAliases } from "./index.js"
import { engineFor, createState, activity, connect, disconnect, connectionCommands } from "./connection.js"
import createPipeline from "./pipeline.js"
import { checkArguments, checkRaw, ErrorReply, rawCommand, rawReply, validateExpiration } from "./protocol.js"

const commands = [...COMMANDS.filter(name => name !== "multi" && name !== "pipeline" && !name.endsWith("Iterator")), ...Object.keys(connectionCommands)]
const subscriptions = new Set(["subscribe", "pSubscribe", "unsubscribe", "pUnsubscribe"])
const controls = ["watch", ...subscriptions]
registerAliases([...commands, ...controls])
const optionsKey = Symbol("Command Options")

/** 接受插件通过 node-redis 或当前客户端生成的 commandOptions。 */
function hasOptions(value) {
  return value != null && typeof value === "object" && (value[optionsKey] || Object.getOwnPropertySymbols(value).some(key => key.description === "Command Options"))
}

function formatReply(value, buffers) {
  if (typeof value === "bigint") return Number(value)
  if (Buffer.isBuffer(value)) return buffers ? value : value.toString()
  if (typeof value === "string") return buffers ? Buffer.from(value) : value
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) value[key] = formatReply(value[key], buffers)
  }
  return value
}

function applyTransform(command, value) {
  return command.transform && !(value instanceof Error) ? command.transform(value) : value
}

class MultiErrorReply extends Error {
  constructor(replies, errorIndexes) {
    super(`${errorIndexes.length} commands failed, see .replies and .errorIndexes for more information`)
    this.replies = replies
    this.errorIndexes = errorIndexes
  }
}

function replyError(error) {
  if (error instanceof ErrorReply || error.code?.startsWith("SQLITE_")) return error
  if (error.message.startsWith("WRONGTYPE")) return new ErrorReply("WRONGTYPE Operation against a key holding the wrong kind of value")
  return new ErrorReply(error.message.startsWith("ERR ") ? error.message : "ERR " + error.message)
}

function prepare(name, args) {
  const raw = name === "sendCommand" || name === "addCommand"
  if (name === "addCommand") checkRaw(args[0])
  const options = raw ? args[1] : hasOptions(args[0]) ? args.shift() : undefined
  if (raw) ({ name, args } = rawCommand(args[0]))
  checkArguments(name, args)
  return { name, args, raw, signal: options?.signal, buffers: !!options?.returnBuffers, transform: raw && typeof options === "function" ? options : undefined }
}

/** 插件可能循环复用同一个成员对象或选项。排队后只保留这次调用的参数。 */
function snapshot(value) {
  if (!value || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(snapshot)
  if (Buffer.isBuffer(value)) return Buffer.from(value)
  if (value instanceof Date) return new Date(value)
  if (value instanceof Map) return new Map([...value].map(snapshot))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)]))
  return value
}

function enqueue(name, args) {
  try {
    const command = prepare(name, args)
    command.args = command.args.map(snapshot)
    return command
  } catch (error) {
    return replyError(error)
  }
}

/** 插件可能把游标转为数字后再传回。底层仍按最后一项定位，删除已读条目不影响后续分页。 */
function scanPage(state, name, args) {
  const index = name === "scan" ? 0 : 1
  const cursor = Number(args[index] ?? 0)
  const after = cursor === 0 ? 0 : state.cursors.get(cursor)
  if (after === undefined) throw new ErrorReply("ERR invalid cursor")
  args[index] = after
  const page = state.client[name](...args)
  if (page.cursor !== 0) {
    const id = ++state.lastCursor
    state.cursors.set(id, page.cursor)
    if (state.cursors.size > 1024) state.cursors.delete(state.cursors.keys().next().value)
    page.cursor = id
  }
  return page
}

function run(state, command) {
  const { name, args, raw, buffers } = command
  try {
    validateExpiration(name, args)
    if (blocking.has(name)) command.timeout = timeoutFor(name, args)
    let value
    if (subscriptions.has(name)) {
      const patterns = name.startsWith("p")
      const action = name.toLowerCase().includes("unsubscribe") ? unsubscribe : subscribe
      if (!raw) return action(state, patterns, ...args)
      action(state, patterns, args.length ? args : undefined)
      value = [name.toLowerCase(), args.at(-1) ?? null, state.subscriptions.size + state.patterns.size]
    } else if (Object.hasOwn(connectionCommands, name)) value = connectionCommands[name](state, ...args)
    else if (raw && name === "hGetAll") return formatReply(state.client._hashPairs(args[0]).flat(), buffers)
    else if (raw && name === "hRandFieldCountWithValues") value = state.client._randomFields(...args).flat()
    else if (name === "scan" || name.endsWith("Scan") || name === "hScanNoValues") value = scanPage(state, name, args)
    else value = state.client[name](...args)
    return formatReply(raw ? rawReply(name, args, value) : value, buffers)
  } catch (error) {
    throw replyError(error)
  }
}

function checkConnection(state, code) {
  activity(state)
  if (state.api.isPubSubActive && !["SUBSCRIBE", "PSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE", "PING", "QUIT"].includes(code)) throw new ErrorReply("ERR only SUBSCRIBE, UNSUBSCRIBE, PING and QUIT are allowed in subscriber mode")
}

/** 使用保存点隔离单条命令。EXEC 的运行期错误跟随结果返回，其余命令仍会提交。 */
function executeBatch(state, pending, asPipeline) {
  checkConnection(state)
  try {
    return executeCommands(state, pending, asPipeline)
  } finally {
    if (!asPipeline) unwatch(state)
    if (state.engine.waiting.size && pending.some(canWake)) wake(state.engine)
  }
}

function executeCommands(state, pending, asPipeline) {
  const { client } = state
  if (!asPipeline && pending.some(cmd => cmd instanceof Error)) throw new ErrorReply("EXECABORT Transaction discarded because of previous errors.")
  for (const cmd of pending) cmd.signal?.throwIfAborted()
  const errorIndexes = []
  const replies = client._tx(() => {
    if (!asPipeline) checkWatch(state)
    if (pending.length > 1 && pending.every(cmd => cmd.name === "hGetAll" && !cmd.raw)) {
      try {
        return client._readHashes(pending.map(cmd => storedValue(cmd.args[0]))).map((hash, i) => formatReply(hash, pending[i].buffers))
      } catch (error) {
        if (!error.message.startsWith("WRONGTYPE")) throw error
        // 逐项重读以返回准确的失败位置。
      }
    }
    return pending.map((cmd, index) => {
      try {
        if (cmd instanceof Error) throw cmd
        return client._tx(() => run(state, cmd), true)
      } catch (error) {
        if (!(error instanceof ErrorReply)) throw error
        errorIndexes.push(index)
        return error
      }
    })
  }, true)
  // 转换器是插件代码，应在写事务提交后执行。
  for (const [i, cmd] of pending.entries()) replies[i] = applyTransform(cmd, replies[i])
  if (errorIndexes.length) throw new MultiErrorReply(replies, errorIndexes)
  return replies
}

const PluginPipeline = createPipeline([...commands, "addCommand"], executeBatch, enqueue, unwatch)

/** 通过 sendCommand 进入的事务也只在 EXEC 时持有 SQLite 写事务。 */
function dispatch(state, name, args) {
  const raw = name === "sendCommand"
  const code = raw ? String(args[0]?.[0]).toUpperCase() : name.toUpperCase()
  checkConnection(state, code)
  if (raw) {
    try {
      checkRaw(args[0])
    } catch (error) {
      state.queue?.push(replyError(error))
      throw error
    }
  }
  if (raw && ["MULTI", "EXEC", "DISCARD", "QUIT"].includes(code) && args[0].length !== 1) {
    const message = `wrong number of arguments for '${code.toLowerCase()}' command`
    if (code === "EXEC" && state.queue) {
      state.queue = null
      unwatch(state)
      throw new ErrorReply("EXECABORT Transaction discarded because of: " + message)
    }
    const error = new ErrorReply("ERR " + message)
    state.queue?.push(error)
    throw error
  }
  if (raw && code === "MULTI") {
    if (state.queue) throw new ErrorReply("ERR MULTI calls can not be nested")
    state.queue = []
    return "OK"
  }
  if (raw && (code === "DISCARD" || code === "EXEC")) {
    const queue = state.queue
    state.queue = null
    if (!queue) throw new ErrorReply("ERR " + code + " without MULTI")
    if (code === "DISCARD") return unwatch(state)
    try {
      return executeBatch(state, queue, false)
    } catch (err) {
      if (err instanceof WatchError) return null
      if (err instanceof MultiErrorReply) return err.replies
      throw err
    }
  }
  if (code === "WATCH") {
    const params = raw ? args[0].slice(1) : args
    if (state.queue) throw new ErrorReply("ERR WATCH inside MULTI is not allowed")
    if (!params.length) throw new ErrorReply("ERR wrong number of arguments for 'watch' command")
    return watch(state, ...params)
  }
  if (raw && code === "QUIT") {
    state.api.close()
    return "OK"
  }
  if (state.queue) {
    const command = enqueue(name, args)
    state.queue.push(command)
    if (command instanceof Error) throw command
    return "QUEUED"
  }
  const command = prepare(name, args)
  command.signal?.throwIfAborted()
  const result = run(state, command)
  if (command.timeout != null && result === null) {
    const client = state.client
    command.args = command.args.map(snapshot)
    const pending = waitForData(state, command, () => retryReady(client, command, run))
    return command.transform ? pending.then(value => applyTransform(command, value)) : pending
  }
  if (state.engine.waiting.size && canWake(command)) wake(state.engine)
  return applyTransform(command, name === "select" ? undefined : result)
}

/** 传入存储实例时由调用方管理其生命周期。按路径创建时最后一个连接关闭后释放存储。 */
export function createPluginClient(source) {
  const engine = typeof source === "string" ? engineFor(createClient(source)) : engineFor(source, false)
  return makeClient(createState(engine), true)
}

function makeClient(state, open = false) {
  const api = (state.api = new Proxy(new EventEmitter(), commandProxy))
  Object.defineProperties(api, {
    isOpen: { get: () => state.open },
    isReady: { get: () => state.open },
    isPubSubActive: { get: () => !!(state.subscriptions.size || state.patterns.size) },
  })
  api.commandOptions = options => ({ ...options, [optionsKey]: true })
  api.connect = async () => {
    if (!state.engine.root.isOpen) {
      state.engine = engineFor(createClient(state.engine.root._file))
      if (state.sweeper) state.engine.root.startSweeper(state.sweeper.interval)
    }
    return connect(state)
  }
  api.close = () => disconnect(state)
  api.quit = async () => {
    api.close()
    return "OK"
  }
  api.disconnect = async () => api.close()
  api.duplicate = (opts = {}) => makeClient(createState(state.engine, opts.database ?? opts.db ?? state.initialDatabase, opts.name))
  api.executeIsolated = async fn => {
    const other = api.duplicate()
    await other.connect()
    try {
      return await fn(other)
    } finally {
      other.close()
    }
  }
  api.startSweeper = interval => {
    activity(state)
    state.sweeper = { interval }
    state.engine.root.startSweeper(interval)
  }
  api.sweep = budget => {
    activity(state)
    return state.client.sweep(budget)
  }
  function batch(asPipeline) {
    checkConnection(state)
    return new Proxy(new PluginPipeline(state, asPipeline), commandProxy)
  }
  api.multi = () => batch(false)
  api.pipeline = () => batch(true)
  for (const name of [...commands, ...controls, "sendCommand"]) api[name] = async (...args) => dispatch(state, name, args)
  for (const method of Object.keys(scanFields)) {
    api[method + "Iterator"] = (...args) => {
      const options = hasOptions(args[0]) ? args.shift() : undefined
      const signal = options?.signal
      return iterate(
        state.client,
        method,
        args,
        () => {
          checkConnection(state)
          signal?.throwIfAborted()
        },
        item => formatReply(item, !!options?.returnBuffers),
      )
    }
  }
  if (open) connect(state)
  return api
}
