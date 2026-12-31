import { storedValue } from "./values.js"
import { TABLE_LIST, databaseSql } from "./schema.js"

export class WatchError extends Error {
  constructor() {
    super("One (or more) of the watched keys has been changed")
  }
}

const installed = new WeakMap()

function statementsFor(state, db) {
  if (state.watchStatements?.db === db) return state.watchStatements
  const statements = {
    db,
    add: db.prepare("INSERT OR IGNORE INTO temp.redis_watch(idx,key,owner) VALUES(?,?,?)"),
    clear: db.prepare("DELETE FROM temp.redis_watch WHERE owner=?"),
    check: db.prepare("SELECT 1 FROM temp.redis_watch WHERE owner=? AND dirty=1 LIMIT 1"),
  }
  state.watchStatements = statements
  return statements
}

/** 临时触发器只跟踪当前连接上被观察的键。标记跟随 SQLite 保存点回滚，值改回原样仍能发现变更。 */
function install(client) {
  const db = client._getDb(),
    index = client._index
  const indexes = installed.get(db) ?? new Set()
  if (indexes.has(index)) return
  db.exec("CREATE TEMP TABLE IF NOT EXISTS redis_watch (idx INTEGER, key TEXT, owner INTEGER, dirty INTEGER DEFAULT 0, PRIMARY KEY(idx,key,owner)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS redis_watch_owner ON redis_watch(owner, dirty)")
  for (const table of [...TABLE_LIST, "redis_expires"]) {
    const target = databaseSql(index, table)
    for (const op of ["INSERT", "DELETE", "UPDATE"]) {
      const keys = op === "UPDATE" ? "IN (OLD.key,NEW.key)" : op === "INSERT" ? "=NEW.key" : "=OLD.key"
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS watch_${target}_${op} AFTER ${op} ON main.${target}
       BEGIN UPDATE redis_watch SET dirty=1 WHERE idx=${index} AND key ${keys} AND dirty=0; END`)
    }
  }
  indexes.add(index)
  installed.set(db, indexes)
}

/** FLUSHDB / FLUSHALL 即使没有删除任何行，也要让对应库的全部被观察键失效。 */
export function invalidateWatches(client, all = false) {
  const db = client._getDb()
  if (!installed.has(db)) return
  if (all) db.prepare("UPDATE temp.redis_watch SET dirty=1 WHERE dirty=0").run()
  else db.prepare("UPDATE temp.redis_watch SET dirty=1 WHERE idx=? AND dirty=0").run(client._index)
}

export function watch(state, ...keys) {
  const { client, watched, id } = state
  const db = client._getDb()
  install(client)
  const add = statementsFor(state, db).add
  const names = keys.flat().map(storedValue)
  client._tx(() => {
    for (const key of names) {
      client._state(key)
      add.run(client._index, key, id)
    }
  })
  const set = watched.get(client) ?? new Set()
  for (const key of names) set.add(key)
  watched.set(client, set)
  return "OK"
}

export function unwatch(state) {
  if (state.watched.size) {
    const db = state.engine.root._getDb()
    if (installed.has(db)) statementsFor(state, db).clear.run(state.id)
    state.watched.clear()
  }
  return "OK"
}

export function checkWatch(state) {
  if (!state.watched.size) return
  const db = state.engine.root._getDb()
  if (!installed.has(db)) throw new WatchError()
  for (const [client, keys] of state.watched) for (const key of keys) client._state(key)
  if (statementsFor(state, db).check.get(state.id)) throw new WatchError()
}
