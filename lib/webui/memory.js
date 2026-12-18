import { planRecall, recentTurns, recentOwners } from "../ai_core/memory/recent.js"
import * as noteStore from "../ai_core/memory/note-store.js"
import * as storyStore from "../ai_core/memory/summary-store.js"
import cfg from "../config/config.js"
import { HttpError } from "./store.js"

const NOTE_STATUSES = ["active", "done", "expired"]

function parseId(value) {
  const text = String(value ?? "").trim()
  if (!/^[1-9]\d*$/.test(text)) throw new HttpError(400, "id 无效")
  const id = Number(text)
  if (!Number.isSafeInteger(id)) throw new HttpError(400, "id 无效")
  return id
}

function queryText(value, label) {
  if (value == null) return ""
  if (Array.isArray(value)) throw new HttpError(400, `${label} 只能提供一个值`)
  return String(value)
}

function parseLimit(value, fallback = 200) {
  if (value == null || value === "") return fallback
  const limit = Number(queryText(value, "limit"))
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, "limit 必须是 1-500 的整数")
  return limit
}

function parseOffset(value) {
  if (value == null || value === "") return 0
  const offset = Number(queryText(value, "offset"))
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, "offset 必须是非负整数")
  return offset
}

/** 记忆管理页概览：便签与故事的归属列表 */
export function getOverview(database) {
  const dbh = noteStore.openDb(database)
  return {
    enabled: cfg.aigc?.memory?.enable === true,
    noteOwners: noteStore.listNoteOwners(dbh),
    recentOwners: recentOwners(dbh),
    storyOwners: storyStore.listStoryOwners(dbh),
  }
}

export function getNotes({ selfId, scope, ownerId, limit, offset, database }) {
  const self = queryText(selfId, "self_id")
  const targetScope = queryText(scope, "scope")
  const owner = queryText(ownerId, "owner_id")
  if (!self || !targetScope || !owner) throw new HttpError(400, "缺少 self_id / scope / owner_id")
  if (!["user", "group"].includes(targetScope)) throw new HttpError(400, "scope 只能是 user 或 group")
  return noteStore.listNotes(noteStore.openDb(database), { selfId: self, scope: targetScope, ownerId: owner, limit: parseLimit(limit), offset: parseOffset(offset) })
}

export function updateNote(id, payload = {}, database) {
  const dbh = noteStore.openDb(database)
  const existing = noteStore.getNote(dbh, parseId(id))
  if (!existing) throw new HttpError(404, "便签不存在")
  const version = Number(payload.updated_at)
  if (!Number.isSafeInteger(version)) throw new HttpError(400, "缺少有效的 updated_at")
  if (version !== existing.updated_at) throw new HttpError(409, "便签已被其他操作修改，请刷新后重试")
  if (payload.category !== undefined && !noteStore.NOTE_CATEGORIES.includes(String(payload.category))) throw new HttpError(400, "category 只能是 preference / fact / todo / other")
  if (payload.status !== undefined && !NOTE_STATUSES.includes(String(payload.status))) throw new HttpError(400, "status 只能是 active / done / expired")
  if (payload.content === undefined && payload.category === undefined && payload.status === undefined && payload.expires_at === undefined && payload.visibility === undefined) throw new HttpError(400, "没有可更新的字段")
  const patch = { source: "explicit" }
  if (payload.visibility !== undefined) patch.visibility = String(payload.visibility)
  if (payload.content !== undefined && payload.content !== existing.content) patch.sourceStoryId = null
  if (payload.content !== undefined) patch.content = payload.content
  if (payload.category !== undefined) patch.category = payload.category
  if (payload.status !== undefined) patch.status = payload.status
  if (payload.expires_at !== undefined) patch.expiresAt = payload.expires_at || null
  try {
    const note = noteStore.updateNote(dbh, existing.id, patch)
    if (!note) throw new HttpError(400, "便签更新失败")
    return note
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, err.message)
  }
}

export function deleteNote(id, database) {
  const dbh = noteStore.openDb(database)
  const existing = noteStore.getNote(dbh, parseId(id))
  if (!existing) throw new HttpError(404, "便签不存在")
  noteStore.deleteNote(dbh, existing.id)
  return { id: existing.id }
}

export function getStories({ selfId, userId, limit, offset, database }) {
  const self = queryText(selfId, "self_id")
  const user = queryText(userId, "user_id")
  if (!self || !user) throw new HttpError(400, "缺少 self_id / user_id")
  return storyStore.listStories(storyStore.openDb(database), { selfId: self, userId: user, limit: parseLimit(limit), offset: parseOffset(offset) })
}

export function getStory(id, database) {
  const story = storyStore.getStoryById(storyStore.openDb(database), parseId(id))
  if (!story) throw new HttpError(404, "记忆故事不存在")
  return story
}

export async function removeStory(id, database) {
  const storyId = parseId(id)
  const removed = await storyStore.deleteStory(storyStore.openDb(database), storyId)
  if (!removed) throw new HttpError(404, "记忆故事不存在")
  return { id: storyId }
}

/** 默认仅查本地数据，显式选择后才请求配置的向量及重排模型。 */
export async function previewRecall(payload, database) {
  const db = noteStore.openDb(database)
  const sid = { self_id: queryText(payload.self_id, "self_id"), user_id: queryText(payload.user_id, "user_id") }
  const text = queryText(payload.query, "query").trim()
  if (!sid.self_id || !sid.user_id || !text || text.length > 500) throw new HttpError(400, "请选择用户并输入 1 至 500 字的查询")
  const plan = planRecall(text, recentTurns(db, sid))
  const config = payload.useModels === true ? cfg : { aigc: { embeddings: { enable: false } } }
  const hits = plan.byDate || plan.query ? await storyStore.searchStories(sid, plan.query, { database: db, config, signal: AbortSignal.timeout(10000), limit: plan.limit, ...plan.range, expand: plan.mode === "deep", minSimilarity: cfg.aigc?.memory?.recall_min_similarity ?? 0.4 }) : []
  return { plan, hits }
}
