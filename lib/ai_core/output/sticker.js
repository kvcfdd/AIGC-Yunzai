import fs from "node:fs/promises"
import path from "node:path"

/** 表情包目录：文件名与所在目录名都作为表情名参与匹配 */
export const STICKER_DIR = path.resolve("data/sticker")

/** 可作为表情包发送的图片扩展名 */
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"])

/** 递归收集表情包：每个文件记录文件名与各级目录名 */
async function collectStickers(dir, folders = []) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectStickers(abs, [...folders, entry.name])))
    } else if (entry.isFile() && IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      files.push({ path: abs, names: [path.basename(entry.name, path.extname(entry.name)), ...folders] })
    }
  }
  return files
}

/** 单个候选的最优匹配分数：文件名优先于目录名，精确优先于包含 */
function matchScore(names, query) {
  let best = 0
  for (let i = 0; i < names.length; i++) {
    const name = names[i].trim().toLowerCase()
    if (!name) continue
    const inFolder = i > 0
    if (name === query) best = Math.max(best, inFolder ? 100 : 120)
    else if (name.includes(query)) best = Math.max(best, inFolder ? 70 : 90)
    else if (query.includes(name) && name.length >= 2) best = Math.max(best, inFolder ? 40 : 60)
  }
  return best
}

/** 表情名可能带扩展名或路径，拆成多个候选关键词 */
function queryKeys(name) {
  const text = String(name || "")
    .trim()
    .replaceAll("\\", "/")
    .toLowerCase()
    .replace(/^.*?data\/sticker\//, "")
  if (!text) return []
  const keys = new Set([text])
  for (const part of text.split("/")) {
    const base = part.replace(/\.[a-z0-9]+$/i, "").trim()
    if (base) keys.add(base)
  }
  return [...keys]
}

/**
 * 按表情名解析表情包文件。
 * 支持文件名、目录名、带扩展名或带路径的写法；完全匹配优先，其次包含匹配；命中多个时随机返回一个。
 */
export async function resolveSticker(name, dir = STICKER_DIR) {
  const queries = queryKeys(name)
  if (!queries.length) return null
  const candidates = await collectStickers(dir)
  let best = 0
  let matched = []
  for (const item of candidates) {
    const score = Math.max(...queries.map(query => matchScore(item.names, query)))
    if (score > best) {
      best = score
      matched = [item.path]
    } else if (score === best && score > 0) {
      matched.push(item.path)
    }
  }
  if (!best) return null
  return matched[Math.floor(Math.random() * matched.length)]
}

/** 随机取一个表情包文件，目录中没有任何表情包时返回 null */
export async function randomSticker(dir = STICKER_DIR) {
  const candidates = await collectStickers(dir)
  if (!candidates.length) return null
  return candidates[Math.floor(Math.random() * candidates.length)].path
}

/** 列出表情包文件：返回相对 data/sticker 的路径，可按文件名、扩展名或目录名包含匹配 */
export async function listStickerFiles(keyword = "", { dir = STICKER_DIR } = {}) {
  const query = String(keyword || "")
    .trim()
    .replaceAll("\\", "/")
    .toLowerCase()
  const files = []
  for (const item of await collectStickers(dir)) {
    const rel = path.relative(dir, item.path).split(path.sep).join("/")
    if (query && !rel.toLowerCase().includes(query)) continue
    files.push(rel)
  }
  return files.sort((a, b) => a.localeCompare(b))
}
