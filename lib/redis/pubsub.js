import { nameId, storedValue } from "./values.js"
import { globToRe } from "./glob.js"

export function subscribe(state, patterns, channels, listener, buffers = false) {
  const map = patterns ? state.patterns : state.subscriptions
  for (const item of [channels].flat()) {
    const key = nameId(storedValue(item))
    const entry = map.get(key) ?? { match: patterns ? globToRe(key) : null, listeners: new Map() }
    entry.listeners.set(listener, !!buffers)
    map.set(key, entry)
  }
}

export function unsubscribe(state, patterns, channels, listener) {
  const map = patterns ? state.patterns : state.subscriptions
  for (const item of channels == null ? [...map.keys()] : [channels].flat().map(channel => nameId(storedValue(channel)))) {
    const entry = map.get(item)
    if (!entry) continue
    if (listener) entry.listeners.delete(listener)
    if (!listener || !entry.listeners.size) map.delete(item)
  }
}

function deliver(state, entry, channel, payload, pattern) {
  for (const [callback, binary] of entry.listeners) {
    const data = binary ? Buffer.from(payload) : String(payload)
    const name = binary ? Buffer.from(channel) : String(channel)
    queueMicrotask(() => {
      if (!state.open) return
      const report = error => {
        if (state.api.listenerCount("error")) state.api.emit("error", error)
        else globalThis.logger?.error?.("Redis 订阅回调失败", error)
      }
      try {
        if (callback) Promise.resolve(callback(data, name)).catch(report)
        else if (pattern != null) state.api.emit("pmessage", pattern, name, data)
        else state.api.emit("message", name, data)
      } catch (error) {
        report(error)
      }
    })
  }
}

export const pubCommands = {
  publish(state, channel, message) {
    let count = 0
    channel = storedValue(channel)
    message = storedValue(message)
    const id = nameId(channel)
    for (const other of state.engine.clients) {
      const entry = other.subscriptions.get(id)
      if (entry) {
        deliver(other, entry, channel, message)
        count++
      }
      for (const [pattern, entry] of other.patterns)
        if (entry.match.test(id)) {
          deliver(other, entry, channel, message, Buffer.from(pattern, "latin1").toString())
          count++
        }
    }
    return count
  },
  pubSubChannels(state, pattern = "*") {
    const re = globToRe(nameId(storedValue(pattern)))
    return [...new Set([...state.engine.clients].flatMap(c => [...c.subscriptions.keys()]))].filter(key => re.test(key)).map(key => Buffer.from(key, "latin1"))
  },
  pubSubNumPat(state) {
    return new Set([...state.engine.clients].flatMap(c => [...c.patterns.keys()])).size
  },
  pubSubNumSub(state, ...channels) {
    const counts = Object.create(null)
    for (const channel of channels.flat()) counts[channel] = [...state.engine.clients].filter(c => c.subscriptions.has(nameId(storedValue(channel)))).length
    return counts
  },
}
