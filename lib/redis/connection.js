import path from "node:path"
import { globToRe } from "./glob.js"
import { databaseIndex } from "./keyspace.js"
import { integer } from "./values.js"
import { pubCommands } from "./pubsub.js"
import { unwatch } from "./watch.js"

const engines = new WeakMap()
let nextId = 0

/** 同一进程同一主库共享客户端、消息总线和等待队列。内存库只在 duplicate 之间共享。 */
export function engineFor(root, owned = true) {
  const db = root._getDb()
  let engine = engines.get(db)
  if (!engine?.root.isOpen) {
    const file = path.resolve(root._file)
    engine = {
      root,
      owned,
      clients: new Set(),
      waiting: new Set(),
      started: Date.now(),
      config: {
        databases: "16",
        timeout: "0",
        appendonly: "no",
        maxmemory: "0",
        "maxmemory-policy": "noeviction",
        dir: db.memory ? process.cwd() : path.dirname(file),
        dbfilename: db.memory ? "memory" : path.basename(file),
      },
    }
    engines.set(db, engine)
  }
  return engine
}

export function createState(engine, index = 0, name = null) {
  return { engine, initialDatabase: databaseIndex(index), initialName: name, open: false, cursors: new Map(), lastCursor: 0, subscriptions: new Map(), patterns: new Map(), watched: new Map() }
}

export function activity(state) {
  if (!state.open) throw new Error("The client is closed")
  if (!state.engine.config.timeout || state.engine.config.timeout === "0") return
  state.lastActivity = Date.now()
  if (state.timer) return
  function check() {
    const timeout = Number(state.engine.config.timeout) * 1000
    const left = timeout - (Date.now() - state.lastActivity)
    if (!timeout || !state.open) return
    if (state.subscriptions.size || state.patterns.size || state.blocked) state.lastActivity = Date.now()
    else if (left <= 0) return state.api.close()
    state.timer = setTimeout(check, Math.min(2147483647, Math.max(1, timeout - (Date.now() - state.lastActivity)))).unref()
  }
  check()
}

export function connect(state) {
  if (state.open) return state.api
  state.client = state.engine.root._database(state.initialDatabase)
  state.id = ++nextId
  state.name = state.initialName
  state.open = true
  state.engine.clients.add(state)
  state.api.emit("connect")
  activity(state)
  state.api.emit("ready")
  return state.api
}

export function disconnect(state) {
  if (!state.open) return
  unwatch(state)
  state.queue = null
  for (const waiter of state.engine.waiting) if (waiter.state === state) waiter.finish(null, new Error("The client is closed"))
  state.open = false
  clearTimeout(state.timer)
  state.timer = null
  state.cursors.clear()
  state.subscriptions.clear()
  state.patterns.clear()
  const { clients, root } = state.engine
  clients.delete(state)
  if (!clients.size && state.engine.owned) {
    engines.delete(root._db)
    root.close()
  }
  state.api.emit("end")
}

export const connectionCommands = {
  ...pubCommands,
  unwatch,
  select(state, index) {
    state.client = state.engine.root._database(databaseIndex(index))
    return "OK"
  },
  clientId(state) {
    return state.id
  },
  clientGetName(state) {
    return state.name
  },
  clientSetName(state, name) {
    if (/[^!-~]/.test(name)) throw new Error("ERR Client names cannot contain spaces, newlines or special characters.")
    state.name = String(name) || null
    return "OK"
  },
  configGet(state, ...patterns) {
    const result = Object.create(null)
    const filter = (patterns.length ? patterns.flat() : ["*"]).map(p => globToRe(String(p).toLowerCase()))
    for (const [key, value] of Object.entries(state.engine.config)) if (filter.some(re => re.test(key))) result[key] = value
    return result
  },
  configSet(state, ...args) {
    const entries = args.length === 1 && typeof args[0] === "object" ? Object.entries(args[0]) : Array.from({ length: Math.ceil(args.length / 2) }, (_, i) => args.slice(i * 2, i * 2 + 2))
    if (!entries.length) throw new Error("ERR syntax error")
    let timeout
    for (const [key, value] of entries) {
      if (String(key).toLowerCase() !== "timeout") throw new Error("ERR Unsupported CONFIG parameter: " + key)
      timeout = Number(integer(value))
      if (timeout < 0 || timeout > 2147483647) throw new Error("ERR Invalid timeout")
    }
    state.engine.config.timeout = String(timeout)
    for (const client of state.engine.clients) {
      clearTimeout(client.timer)
      client.timer = null
      activity(client)
    }
    return "OK"
  },
  info(state, section = "default") {
    const { engine } = state
    const filter = String(section).toLowerCase()
    const lines = []
    function add(name, build) {
      if (["all", "default", "everything", name.toLowerCase()].includes(filter)) lines.push("# " + name, ...build(), "")
    }
    add("Server", () => ["redis_version:7.4.0", "redis_mode:standalone", "storage_engine:sqlite", "uptime_in_seconds:" + Math.floor((Date.now() - engine.started) / 1000)])
    add("Clients", () => ["connected_clients:" + engine.clients.size, "blocked_clients:" + engine.waiting.size])
    add("Memory", () => ["used_memory:" + process.memoryUsage().heapUsed, "maxmemory:0"])
    add("Persistence", () => ["loading:0", "aof_enabled:0"])
    add("Keyspace", () =>
      engine.root._allDatabases().flatMap(c => {
        const n = c.dbSize()
        if (!n) return []
        const { count, avg } = c._stmt("SELECT count(*) AS count,avg(expires_at-?) AS avg FROM redis_expires WHERE expires_at>?").get(Date.now(), Date.now())
        return [`db${c._index}:keys=${n},expires=${count},avg_ttl=${Math.round(avg || 0)}`]
      }),
    )
    return lines.join("\r\n")
  },
}
