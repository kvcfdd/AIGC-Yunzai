import { createClient } from "../redis/index.js"
import { createPluginClient } from "../redis/plugin.js"
import { DEFAULT_FILE } from "../db.js"

/** 过期键后台清扫间隔 */
const SWEEP_INTERVAL_MS = 60000

const stores = new WeakMap()

/** 宿主固定访问 0 号库，插件连接的事务、订阅和选库状态只属于该连接。 */
export function hostRedis() {
  return stores.get(globalThis.redis) ?? globalThis.redis
}

export default async function redisInit(file = DEFAULT_FILE) {
  let store
  try {
    store = createClient(file)
    const client = createPluginClient(store)
    stores.set(client, store)
    store.startSweeper(SWEEP_INTERVAL_MS)
    Bot.makeLog("info", `正在载入数据库... ${logger.cyan(file)}`, "SQLite")
    return (global.redis = client)
  } catch (err) {
    store?.close()
    Bot.makeLog("error", ["数据库载入失败", err], "SQLite")
    await Bot.exit()
    return false
  }
}
