/** 看板按日期和范围批量读取统计值。兼容仅提供单键读取的客户端。 */
export async function readStrings(redis, keys) {
  if (!keys.length) return []
  if (redis?.mGet) {
    try {
      return await redis.mGet(keys)
    } catch {}
  }
  return Promise.all(
    keys.map(async key => {
      try {
        return await redis?.get?.(key)
      } catch {
        return null
      }
    }),
  )
}

const BATCH_SIZE = 256

async function* readUsageBatch(redis, entries) {
  let hashes
  if (redis.pipeline) {
    try {
      const batch = redis.pipeline()
      for (const entry of entries) batch.hGetAll(entry.key)
      hashes = await batch.execAsPipeline()
    } catch {
      // 扫描后键的类型可能变化，逐键重读以隔离坏数据。
    }
  }
  for (const [index, entry] of entries.entries()) {
    let fields
    try {
      fields = hashes ? hashes[index] : await redis.hGetAll(entry.key)
    } catch {
      continue
    }
    const input = Number(fields?.input) || 0
    const output = Number(fields?.output) || 0
    const cacheHit = Number(fields?.cache_hit) || 0
    if (input || output || cacheHit) yield { ...entry, input, output, cacheHit }
  }
}

/** 同一天只扫一次。群内的个人记录可同时计入两个范围，每个范围只计一次。 */
export async function* dailyTokenUsage(redis, day, { bot, user, group } = {}) {
  if (!redis) return
  const prefix = `aigc:token:${day}:`
  const pattern = bot ? prefix + bot + ":*" : user != null && !group ? prefix + `*:*:${user}:*` : prefix + "*"
  let entries = []
  try {
    const keys = redis.scanIterator ? redis.scanIterator({ MATCH: pattern, TYPE: "hash", COUNT: BATCH_SIZE }) : await redis.keys(pattern)
    for await (const key of keys) {
      const parts = String(key).split(":")
      if (parts.length !== 7 || parts[0] !== "aigc" || parts[1] !== "token" || parts[2] !== day) continue
      const [, , , botId, channel, userId, groupId] = parts
      if (bot && bot !== botId) continue
      if (user != null && user !== userId && (!group || group !== groupId)) continue
      entries.push({ key, channel, userId, groupId })
      if (entries.length === BATCH_SIZE) {
        const batch = entries
        entries = []
        yield* readUsageBatch(redis, batch)
      }
    }
  } catch (err) {
    globalThis.logger?.warn?.(`Token 统计扫描失败: ${err.message}`)
  }
  if (entries.length) yield* readUsageBatch(redis, entries)
}
