import { popCount, storedValue } from "./values.js"

export const blocking = new Set(["blPop", "brPop", "blMove", "brPopLPush", "blmPop", "bzPopMin", "bzPopMax", "bzmPop"])
const producers = new Set(["lPush", "rPush", "lPushX", "rPushX", "lMove", "blMove", "rPopLPush", "brPopLPush", "sortStore", "zAdd", "zIncrBy", "zUnionStore", "zDiffStore", "zInterStore", "zRangeStore", "copy", "move", "rename", "renameNX"])
export function canWake(command) {
  return producers.has(command.name)
}

/** 开始等待后，只有期望类型的键就绪才会触发消费。首次读取仍按正常规则检查类型。 */
export function retryReady(client, command, read) {
  const { name, args } = command
  const index = name === "blmPop" || name === "bzmPop" ? 1 : 0
  const kind = name.startsWith("bz") ? "zset" : "list"
  const ready = [args[index]].flat().filter(key => client.type(key) === kind)
  if (!ready.length) return null
  const next = args.slice()
  next[index] = name === "blMove" || name === "brPopLPush" ? ready[0] : ready
  return read({ client }, { ...command, args: next })
}

export function timeoutFor(name, args) {
  const value = name === "blmPop" || name === "bzmPop" ? args[0] : args.at(-1)
  if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))) throw new Error("ERR timeout is not a float or out of range")
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0 || seconds * 1000 > Number.MAX_SAFE_INTEGER) throw new Error("ERR timeout is negative or out of range")
  return Math.ceil(seconds * 1000)
}

/** 命令先同步尝试一次。事务中只做这一次尝试，事务外再决定是否等待。 */
export default {
  lmPop(keys, side, options) {
    return this._multiPop(keys, side, options, false)
  },
  zmPop(keys, side, options) {
    return this._multiPop(keys, side, options, true)
  },
  blmPop(timeout, keys, side, options) {
    return this.lmPop(keys, side, options)
  },
  bzmPop(timeout, keys, side, options) {
    return this.zmPop(keys, side, options)
  },
  blPop(keys) {
    return this._popOne(keys, "LEFT", false)
  },
  brPop(keys) {
    return this._popOne(keys, "RIGHT", false)
  },
  bzPopMin(keys) {
    return this._popOne(keys, "MIN", true)
  },
  bzPopMax(keys) {
    return this._popOne(keys, "MAX", true)
  },
  blMove(source, target, from, to) {
    return this.lMove(source, target, from, to)
  },
  brPopLPush(source, target) {
    return this.rPopLPush(source, target)
  },

  _popOne(keys, side, sorted) {
    const result = this._multiPop(keys, side, {}, sorted)
    if (!result) return null
    return sorted ? { key: result.key, ...result.elements[0] } : { key: result[0], element: result[1][0] }
  },
  _multiPop(keys, side, options, sorted) {
    side = String(side).toUpperCase()
    const list = [keys].flat().map(storedValue)
    if (!list.length || !(sorted ? ["MIN", "MAX"] : ["LEFT", "RIGHT"]).includes(side)) throw new Error("ERR syntax error")
    const count = popCount(options?.COUNT ?? options?.count ?? 1)
    if (!count) throw new Error("ERR count should be greater than 0")
    return this._tx(() => {
      for (const key of list) {
        if (!this._state(key, sorted ? "zset" : "list")) continue
        if (sorted) return { key, elements: this._zPop(key, side === "MAX", count) }
        return [key, this._pop(key, side === "LEFT", count)]
      }
      return null
    })
  },
}

/** 等待队列只存重试函数，不占用写锁。生产者提交后按登记顺序交付。 */
export function waitForData(state, command, read) {
  return new Promise((resolve, reject) => {
    const { timeout, signal } = command
    const { waiting } = state.engine
    let timer
    const deadline = timeout ? Date.now() + timeout : Infinity
    const waiter = { state, read, finish, deadline, moves: canWake(command) }
    function finish(value, error) {
      if (!waiting.delete(waiter)) return
      state.blocked--
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      if (error) reject(error)
      else resolve(value)
    }
    function abort() {
      finish(null, signal.reason ?? new Error("已取消等待"))
    }
    function expire() {
      const left = deadline - Date.now()
      if (left <= 0) finish(null)
      else timer = setTimeout(expire, Math.min(2147483647, left))
    }
    state.blocked = (state.blocked ?? 0) + 1
    waiting.add(waiter)
    if (timeout) expire()
    if (signal?.aborted) abort()
    else signal?.addEventListener("abort", abort, { once: true })
  })
}

export function wake(engine) {
  if (!engine.waiting.size || engine.draining) return
  engine.draining = true
  try {
    let moved
    do {
      moved = false
      for (const waiter of engine.waiting) {
        // 同步操作可能延迟定时器，消费前仍须检查截止时间。
        if (waiter.deadline <= Date.now()) {
          waiter.finish(null)
          continue
        }
        try {
          const value = waiter.read()
          if (value == null) continue
          waiter.finish(value)
          // 移动会使目标列表就绪，最早等待它的请求可能已经检查过。
          if (waiter.moves) {
            moved = true
            break
          }
        } catch (err) {
          waiter.finish(null, err)
        }
      }
    } while (moved && engine.waiting.size)
  } finally {
    engine.draining = false
  }
}
