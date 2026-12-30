import { rememberRecent } from "./recent.js"
import store from "./sqlite-store.js"
import { CONTEXT_KEEP_TURNS, estimateContextTokens } from "../core/tool-compaction.js"
import { REPLAY_MODEL } from "../llm/model-config.js"
import { HISTORY_CREATED_AT, HISTORY_TURN, MEDIA_FIELDS, REQUEST_ONLY_FIELDS, RESPONSE_TOKENS, groupMessagesByTurn, prepareForPersist } from "./persist.js"
import { clearAllUserMemory, clearUserMemory } from "./summary-store.js"
import { clearBrowserSessions } from "../tools/browser-sessions.js"

/** 落盘时无条件丢弃的媒体字段 —— 落盘前已由 applyMediaPathMarkers 转成文本标记；
 *  file_paths 保留在 payload 中，历史回放时作为独立路径部件下发 */
const MEDIA_KEYS = new Set(MEDIA_FIELDS)

/** 行 → 消息对象。payload 原样展开，任何字段都不做解释/改名/解析 ——
 *  tool_calls[].function.arguments 是 JSON 字符串，一旦被「规范化」成对象，
 *  回放时会带着空参数发出且不报错
 *  轮次以 Symbol 挂在消息上，供上下文裁剪按轮分组；Symbol 不落库 */
function rowToMessage(row) {
  let payload = {}
  try {
    payload = JSON.parse(row.payload) || {}
  } catch {
    logger.warn(`对话记录附加字段解析失败 (turn=${row.turn})，已忽略`)
  }
  const message = { role: row.role, content: row.content, ...payload }
  message[HISTORY_TURN] = row.turn
  if (row.created_at) message[HISTORY_CREATED_AT] = row.created_at
  return message
}

/** 两张表共用同一消息格式，实际上下文另带轮内序号 */
function packMessage(sid, m, turn, seq) {
  const payload = {}
  for (const [k, v] of Object.entries(m)) {
    if (k === "role" || k === "content" || MEDIA_KEYS.has(k) || REQUEST_ONLY_FIELDS.has(k)) continue
    payload[k] = v
  }
  return {
    self_id: sid.self_id,
    user_id: sid.user_id,
    turn,
    ...(seq != null && { seq }),
    role: m.role,
    content: m.content ?? null,
    created_at: Number(m[HISTORY_CREATED_AT]) || Number(m.time) || Date.now(),
    response_tokens: m[RESPONSE_TOKENS],
    payload: JSON.stringify(payload),
  }
}

/** 调用方在同一事务中分配轮号并写入全部消息 */
function insertHistory(sid, records) {
  const turn = (store.lastMessage(sid)?.turn ?? 0) + 1
  for (const record of records) record.turn = turn
  return { turn, lastUserRow: store.insertMany(records) }
}

/** 会话级增量 token 计数与轮末压缩锁 */
const sessionTokens = new Map()
const pendingCompactions = new Map()
let clearingAll = null
const fallbackContexts = new Map()
const sessionKeyStr = (self_id, user_id) => `${String(self_id)}:${String(user_id)}`

/** 对话上下文管理，SQLite 持久化，按用户与时间组织，轮次写入时物化
 *  方法按职责拆分于子模块，经原型合并保持 this 互调 */
export default {
  /** 会话标识 —— 统一转字符串: 框架有时给 number 有时给 string */
  sessionKey(self_id, user_id) {
    return { self_id: String(self_id), user_id: String(user_id) }
  },

  /** 未落盘的计数优先，重启后从当前窗口末行恢复。 */
  getSessionTokens(self_id, user_id) {
    const key = sessionKeyStr(self_id, user_id)
    if (fallbackContexts.has(key)) return 0
    return sessionTokens.get(key) ?? store.contextTokens(this.sessionKey(self_id, user_id))
  },

  /** 旧窗口仅供页面预览，缺少系统提示与工具目录，不能用作下一轮压缩基线。 */
  estimateSessionTokens(self_id, user_id) {
    const sid = this.sessionKey(self_id, user_id)
    let tokens = 0
    for (const row of store.iterateContext(sid)) tokens += estimateContextTokens([rowToMessage(row)])
    return tokens
  },

  setSessionTokens(self_id, user_id, tokens) {
    const key = sessionKeyStr(self_id, user_id)
    const value = Math.max(0, Math.floor(Number(tokens) || 0))
    sessionTokens.set(key, value)
  },

  /** 登记轮末异步压缩；同一会话的下一轮会 await 它 */
  beginCompaction(self_id, user_id, promise) {
    const key = sessionKeyStr(self_id, user_id)
    const tracked = Promise.resolve(promise).catch(err => logger.warn(`上下文压缩失败: ${err.message}`))
    pendingCompactions.set(key, tracked)
    tracked.finally(() => {
      if (pendingCompactions.get(key) === tracked) pendingCompactions.delete(key)
    })
    return tracked
  },

  awaitCompaction(self_id, user_id) {
    const pending = pendingCompactions.get(sessionKeyStr(self_id, user_id))
    if (pending && clearingAll) return Promise.all([pending, clearingAll])
    return pending || clearingAll || Promise.resolve()
  },

  /** 整轮原子落盘到只增不减的历史表 —— 旧轮次永不删除 */
  async appendMessages(sid, msgs) {
    if (!msgs?.length) return null
    const records = msgs.map(m => packMessage(sid, m, 0))
    return { turn: store.transaction(() => insertHistory(sid, records)).turn }
  },

  /** 群上下文只收本轮完整消息，临时旁听提示和触发者的媒体不随历史回放。 */
  appendGroupRound(event, msgs, isAmbient) {
    if (!msgs?.length) return
    const userId = isAmbient ? null : String(event.user_id)
    const name = event.sender?.card || event.sender?.nickname || ""
    const messages = msgs.map(m => {
      if (isAmbient && m.role === "user") return { role: "user", time: m.time, group_speaker: "", content: "[系统•旁听]" }
      const copy = { ...m }
      if (m[REPLAY_MODEL]) copy.replay_model = m[REPLAY_MODEL]
      if (copy.role === "user") {
        delete copy.chat_type
        delete copy.group_name
        delete copy.group_id
        copy.group_speaker = `${name} QQ:${userId}`.trim()
      }
      prepareForPersist(copy, { keepFullTools: true })
      return copy
    })
    store.appendGroupRound(String(event.self_id), String(event.group_id), userId, JSON.stringify(messages))
  },

  /** 按写入顺序回放，黑名单用户的提问与对应的工具过程、回复一并略过。 */
  getGroupMessages(self_id, group_id, blacklist, replayKey) {
    const blocked = new Set((blacklist || []).map(String))
    return store.groupRounds(String(self_id), String(group_id)).flatMap(row => {
      if (row.user_id != null && blocked.has(row.user_id)) return []
      return JSON.parse(row.messages).map(m => {
        // 仅修改本次回放的副本。来源未知或模型不匹配时保留正文、调用参数和结果。
        if (!replayKey || m.replay_model !== replayKey) {
          delete m.reasoning_content
          delete m.reasoning_parts
          delete m.response_items
          delete m.signature
          for (const call of m.tool_calls || []) delete call.signature
        }
        delete m.replay_model
        m[HISTORY_TURN] = row.id
        return m
      })
    })
  },

  /** 一轮个人对话原子落盘。
   *  落盘前把媒体编码转为文本标记，并删除媒体字段。
   *  contextMsgs 是实际发送给模型的版本
   *  msgs 保持完整版本写入只增不减的历史表，供定时总结使用 */
  async appendRound(sid, msgs, { persist = true, contextMsgs = msgs, recentSid = null, contextTokens = 0 } = {}) {
    if (!persist || !msgs?.length) return
    const prepare = list =>
      list.map(m => {
        const copy = { ...m }
        prepareForPersist(copy)
        return packMessage(sid, copy, 0)
      })
    const full = prepare(msgs)
    let contextError
    const { turn, lastUserRow } = store.transaction(() => {
      const saved = insertHistory(sid, full)
      try {
        // 首轮也可能已压缩工具链。有独立上下文时，不能等下轮从完整历史播种。
        if (contextTokens || contextMsgs !== msgs || store.hasContext(sid)) {
          const sameMessages = contextMsgs.length === msgs.length && contextMsgs.every((msg, i) => msg === msgs[i])
          // 普通轮的历史与上下文复用序列化结果。嵌套事务用保存点隔离缓存写入失败。
          store.appendContextMessages(sid, sameMessages ? full : prepare(contextMsgs), contextTokens)
        }
      } catch (err) {
        contextError = err
        try {
          store.invalidateContext(sid)
        } catch (markError) {
          logger.warn(`实际上下文失效标记写入失败: ${markError.message}`)
        }
      }
      return saved
    })
    sessionTokens.delete(sessionKeyStr(sid.self_id, sid.user_id))
    if (recentSid) {
      try {
        rememberRecent(store._getDb(), recentSid, turn, msgs, Date.now(), lastUserRow)
      } catch (err) {
        logger.warn(`近期记忆写入失败: ${err.message}`)
      }
    }
    if (contextError) {
      logger.warn(`实际上下文追加失败，回退到完整历史: ${contextError.message}`)
      fallbackContexts.set(sessionKeyStr(sid.self_id, sid.user_id), true)
      try {
        await store.clearContextMessages(sid)
      } catch (clearErr) {
        logger.warn(`实际上下文消息清理失败: ${clearErr.message}`)
      }
    }
    return { turn, contextAppendFailed: !!contextError }
  },

  /** 读取实际上下文：有上下文表时用摘要 + 最近若干轮；
   *  冷启动时只带原表最近 10 轮，并以这 10 轮播种上下文表，
   *  避免首次请求携带积压历史，同时立即进入两表模式 */
  async getMessages(self_id, user_id) {
    const sid = this.sessionKey(self_id, user_id)
    const key = sessionKeyStr(self_id, user_id)
    const rows = store.contextRows(sid)
    const summary = rows.find(row => row.role === "summary")?.content || ""
    // 只有摘要也代表上下文已经压缩过，不能再按冷启动重新播种历史，否则会抵消压缩
    if (rows.length && !rows.some(row => row.needs_rebuild) && !fallbackContexts.has(key)) {
      return { messages: rows.filter(row => row.role !== "summary").map(rowToMessage), summary }
    }
    const messages = store.recentMessages(sid, CONTEXT_KEEP_TURNS).map(rowToMessage)
    if (!messages.length) return { messages, summary }
    // 冷启动或上下文追加失败时，用最近 10 轮重建上下文并保留已有摘要
    if (!(await this.saveContextHistory(self_id, user_id, messages, summary))) fallbackContexts.set(key, true)
    return { messages, summary }
  },

  /** 压缩后整体替换实际上下文，历史表不受影响
   *  @returns 是否写入成功 */
  async saveContextHistory(self_id, user_id, messages, summary = "", contextTokens = 0) {
    const sid = this.sessionKey(self_id, user_id)
    const key = sessionKeyStr(self_id, user_id)
    const records = []
    groupMessagesByTurn(messages).forEach((group, index) => {
      group.messages.forEach((m, seq) => records.push(packMessage(sid, m, index + 1, seq)))
    })
    try {
      store.replaceContext(sid, String(summary || ""), records, contextTokens)
      sessionTokens.delete(key)
      fallbackContexts.delete(key)
      return true
    } catch (err) {
      logger.warn(`实际上下文写入失败: ${err.message}`)
      return false
    }
  },

  /** 结束会话：清空历史表、实际上下文与内存中的会话状态 */
  clearSession(self_id, user_id) {
    const sid = this.sessionKey(self_id, user_id)
    const key = sessionKeyStr(self_id, user_id)
    // 先捕获上一轮任务，再登记清理，后续对话等清理结束后才读取窗口。
    const clearing = this.awaitCompaction(self_id, user_id).then(async () => {
      await clearBrowserSessions(self_id, user_id)
      await store.clearUser(sid)
      await store.clearContext(sid)
      fallbackContexts.delete(key)
      sessionTokens.delete(key)
    })
    this.beginCompaction(self_id, user_id, clearing)
    return clearing
  },

  /** 清除个人记忆：删除记忆故事并记录清除时间点，之后整理任务不会从旧消息里
   *  重新生成；会话上下文与历史不受影响，长期便签由 persistent-store 清理 */
  async clearMemory(self_id, user_id, { database, now } = {}) {
    await clearUserMemory(this.sessionKey(self_id, user_id), { database, now })
  },

  /** 结束全部会话：清空所有历史与实际上下文 */
  clearAll() {
    if (clearingAll) return clearingAll
    // 只等待已经登记的压缩。新请求和个人清理都排在本次清理之后。
    const pending = [...pendingCompactions.values()]
    clearingAll = Promise.allSettled(pending)
      .then(async () => {
        await clearBrowserSessions()
        await store.clearAllChunked()
        await store.clearAllContextChunked()
        sessionTokens.clear()
        fallbackContexts.clear()
      })
      .finally(() => {
        clearingAll = null
      })
    return clearingAll
  },

  /** 清除全部记忆：删除所有记忆故事并记录全局清除时间点 */
  async clearAllMemory({ database, now } = {}) {
    await clearAllUserMemory({ database, now })
  },

  /** 清理超过保留期的轮次，并删除实际上下文中已过期的轮次 */
  async pruneOld(days) {
    const n = Number(days)
    if (!Number.isFinite(n) || n <= 0) return 0
    await Promise.allSettled([clearingAll, ...pendingCompactions.values()])
    const cutoff = Date.now() - n * 86400000
    const deleted = await store.deleteTurnsBeforeChunked(cutoff)
    await store.clearOrphanContextChunked()
    await store.clearExpiredContextChunked(cutoff)
    return deleted
  },
}
