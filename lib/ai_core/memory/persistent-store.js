import { neutralizeReservedTags } from "../helpers/xml.js"
import { formatDate } from "../helpers/time.js"
import { activeChars, addNote, categoryLabel, clearAllUserNotes, clearOwnerNotes, deleteNote, listActiveNotes, normalizeNoteContent, noteLimit, openDb, updateNote } from "./note-store.js"

const MAX_LINES_PER_CALL = 5
const SCOPE_LABEL = { user: "用户画像", group: "群画像" }

function ownerFor(scope, event) {
  if (scope === "user") return event?.user_id ? String(event.user_id) : ""
  if (scope === "group") return event?.isGroup && event?.group_id ? String(event.group_id) : ""
  return ""
}

function truncate(text, max) {
  if (text.length <= max) return { text, truncated: false }
  return { text: `${text.slice(0, Math.max(0, max - 12))}\n…(已截断)`, truncated: true }
}

/** 偏好、待办、近期确认和当前话题优先。召回本身不改变事实可信度。 */
export function selectNotes(notes, query) {
  if (!query || notes.length <= 8) return notes
  const now = Date.now()
  const terms = new Set(
    String(query)
      .toLowerCase()
      .match(/[a-z0-9_]+|[\p{Script=Han}](?=[\p{Script=Han}])/gu) || [],
  )
  return notes
    .map(note => {
      const age = Math.max(0, now - note.last_confirmed_at) / 86400000
      const text = note.content.toLowerCase()
      const relevance = [...terms].filter(t => text.includes(t)).length
      const priority = note.category === "todo" ? 3 : note.category === "preference" ? 2 : 0
      return { note, score: Math.min(6, relevance) + priority + note.confidence + Math.exp(-age / 60) }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(x => x.note)
}

function formatNote(note) {
  const deadline = note.expires_at ? `（截止 ${formatDate(new Date(note.expires_at), "compact").slice(0, 16)}）` : ""
  return `- [${categoryLabel(note.category)}] ${note.content}${deadline}`
}

function usageText(database, { selfId, scope, ownerId, excludeId = 0 }) {
  const notes = listActiveNotes(database, { selfId, scope, ownerId, limit: 200 })
  return { notes, used: activeChars(database, { selfId, scope, ownerId, excludeId }), limit: noteLimit(scope) }
}

/**
 * 构造注入每轮 runtime context 的长期便签块。
 * 群聊：当前用户画像 + 群画像；私聊：用户画像。
 * 旁听不注入发送者个人画像，避免个人资料进入群语境。
 */
export async function buildPersistentMemoryContext(event, { isAmbient = false, database, query = "" } = {}) {
  if (!event?.self_id) return ""
  try {
    const dbh = openDb(database)
    const sections = []

    if (!isAmbient && event.user_id) {
      const selfId = String(event.self_id)
      const ownerId = String(event.user_id)
      const notes = listActiveNotes(dbh, { selfId, scope: "user", ownerId })
      if (notes.length) sections.push({ scope: "user", notes, used: activeChars(dbh, { selfId, scope: "user", ownerId }) })
    }
    if (event.isGroup && event.group_id) {
      const selfId = String(event.self_id)
      const ownerId = String(event.group_id)
      const notes = listActiveNotes(dbh, { selfId, scope: "group", ownerId })
      if (notes.length) sections.push({ scope: "group", notes, used: activeChars(dbh, { selfId, scope: "group", ownerId }) })
    }

    if (!sections.length) return ""

    const blocks = []
    for (const { scope, notes, used } of sections) {
      const limit = noteLimit(scope)
      const selected = selectNotes(notes, query)
      const cut = truncate(selected.map(formatNote).join("\n"), limit)
      const percent = Math.min(100, Math.round((used / limit) * 100))
      blocks.push(`## ${SCOPE_LABEL[scope]} [${percent}% — ${used}/${limit} 字]\n${neutralizeReservedTags(cut.text)}`)
    }

    return `<persistent_memory>\n${blocks.join("\n\n")}\n</persistent_memory>`
  } catch (err) {
    logger.warn(`长期便签读取失败，本轮跳过注入: ${err.message}`)
    return ""
  }
}

/** 当前用户或当前群的画像条目文本，供命令直接回复；没有有效记录时返回空字符串 */
export function readProfileNotes(scope, event, database) {
  if (!event?.self_id) return ""
  const ownerId = ownerFor(scope, event)
  if (!ownerId) return ""
  try {
    const notes = listActiveNotes(openDb(database), { selfId: String(event.self_id), scope, ownerId, limit: 200 })
    return notes.map(formatNote).join("\n")
  } catch (err) {
    logger.warn(`画像读取失败: ${err.message}`)
    return ""
  }
}

/** 读取指定 QQ 的用户画像，供状态栏注入被 @ 的用户 */
export async function readUserProfile(qq, { selfId, maxChars = 1200, database } = {}) {
  if (!selfId || !qq) return ""
  try {
    const dbh = openDb(database)
    const notes = listActiveNotes(dbh, { selfId: String(selfId), scope: "user", ownerId: String(qq), limit: 200 }).filter(note => note.visibility === "public")
    if (!notes.length) return ""
    return truncate(notes.map(note => note.content).join("；"), maxChars).text
  } catch (err) {
    logger.warn(`用户便签读取失败: ${err.message}`)
    return ""
  }
}

/** 单次写入内容 → 规范化条目数组 */
function normalizeLines(content) {
  const lines = String(content ?? "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => normalizeNoteContent(line))
  if (!lines.length) throw new Error("内容不能为空")
  if (lines.length > MAX_LINES_PER_CALL) throw new Error(`一次最多写入 ${MAX_LINES_PER_CALL} 行`)
  return lines
}

function formatEntries(notes) {
  return notes.length ? notes.map(note => `- ${note.content}`).join("\n") : "（无）"
}

function assertCapacity(database, { selfId, scope, ownerId, lines, excludeId = 0 }) {
  const current = usageText(database, { selfId, scope, ownerId, excludeId })
  const existing = new Set(current.notes.filter(note => note.id !== excludeId).map(note => note.content))
  const added = lines.filter(line => !existing.has(line)).reduce((sum, line) => sum + line.length, 0)
  if (current.used + added <= current.limit) return
  throw new Error(`记忆已满（${current.used}/${current.limit} 字），新内容会超出上限。当前条目：\n${formatEntries(current.notes)}\n请用 replace 合并重叠条目，或 remove 删除过时条目后重试。`)
}

/**
 * 写入/删除长期便签。
 * @returns {Promise<string>} 给模型看的执行结果
 */
export async function updatePersistentMemory({ scope, action = "append", content, oldText, category, factKey, expiresAt, event, database } = {}) {
  if (!event?.self_id) throw new Error("缺少当前对话上下文")
  if (!["user", "group"].includes(scope)) throw new Error(`未知 scope: ${scope}`)
  const ownerId = ownerFor(scope, event)
  if (!ownerId) throw new Error(scope === "user" ? "当前上下文没有用户 ID" : "当前不在群聊中，无法写入群记忆")
  // 群画像不限制用户身份，群内成员都可以维护；后台任务不是真实群聊语境，仍然不能写入
  if (scope === "group" && event._internal) throw new Error("后台任务不能修改群记忆")

  const dbh = openDb(database)
  const selfId = String(event.self_id)
  const label = SCOPE_LABEL[scope]
  const lines = normalizeLines(content)
  const existing = listActiveNotes(dbh, { selfId, scope, ownerId, limit: 200 })

  if (action === "remove") {
    const targets = new Set(lines)
    const hits = existing.filter(note => targets.has(note.content))
    if (!hits.length) return `没有找到要删除的条目。当前${label}条目：\n${formatEntries(existing)}`
    for (const note of hits) deleteNote(dbh, note.id)
    return `已从${label}删除 ${hits.length} 条（当前 ${usageText(dbh, { selfId, scope, ownerId }).used}/${noteLimit(scope)} 字）`
  }

  if (action === "append") {
    const known = new Set(existing.map(note => note.content))
    const added = lines.filter(line => !known.has(line))
    if (!added.length) return "这些内容已经记住了，无需重复写入"
    assertCapacity(dbh, { selfId, scope, ownerId, lines: added })
    dbh.transaction(() => {
      for (const line of added) addNote(dbh, { selfId, scope, ownerId, content: line, category, factKey: lines.length === 1 ? factKey : undefined, expiresAt, revive: true, source: "tool", sourceStoryId: null })
    })()
    return `已写入${label}（当前 ${usageText(dbh, { selfId, scope, ownerId }).used}/${noteLimit(scope)} 字）：${added.join(" / ")}`
  }

  if (action === "replace") {
    if (lines.length !== 1) throw new Error("replace 一次只能替换为一行")
    if (!String(oldText ?? "").trim()) throw new Error("replace 需要 old_text 定位原条目")
    const needle = normalizeNoteContent(oldText)
    const hits = existing.filter(note => note.content.includes(needle))
    if (!hits.length) throw new Error(`没有找到包含 "${needle}" 的条目。当前${label}条目：\n${formatEntries(existing)}`)
    if (hits.length > 1) throw new Error(`"${needle}" 匹配到 ${hits.length} 条，请提供更精确的片段：\n${formatEntries(hits)}`)
    const hit = hits[0]
    if (lines[0] !== hit.content) assertCapacity(dbh, { selfId, scope, ownerId, lines: [lines[0]], excludeId: hit.id })
    updateNote(dbh, hit.id, { content: lines[0], category, expiresAt, status: "active", source: "tool", sourceStoryId: null, factKey })
    return `已更新${label}（当前 ${usageText(dbh, { selfId, scope, ownerId }).used}/${noteLimit(scope)} 字）：${hit.content} → ${lines[0]}`
  }

  throw new Error(`未知 action: ${action}`)
}

/** 删除长期便签；scope=user 删除当前用户，scope=users 删除全部用户，scope=group 删除当前群 */
export async function clearPersistentMemory({ scope = "user", event, database } = {}) {
  const dbh = openDb(database)
  if (scope === "users") {
    await clearAllUserNotes(dbh)
    return
  }
  if (!event?.self_id) return
  const ownerId = ownerFor(scope, event)
  if (!ownerId) return
  await clearOwnerNotes(dbh, { selfId: String(event.self_id), scope, ownerId })
}
