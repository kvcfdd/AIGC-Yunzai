import { cancelSubagents } from "./background-subagents.js"

/** 请求调度器 — 负责同一用户的请求合并、排队与打断 */
export class RequestScheduler {
  constructor() {
    this.requests = new Map()
    this.groupFinishedAt = new Map()
    // 中止标记 — 让尚未注册的排队输入也能感知 #结束对话/#结束全部对话
    this.abortSeqs = new Map()
    this.abortAllSeq = 0
  }

  /** 请求键: self_id:user_id */
  requestKey(event) {
    return `${event.self_id}:${event.user_id}`
  }

  get(event) {
    return this.requests.get(this.requestKey(event))
  }

  /** 同步决定新输入的去向。排队后必须重新判断，其他分支在交接完成前不能让出执行权。 */
  plan(event, isAmbient) {
    const current = this.get(event)
    if (!current) return { action: "start" }
    if (isAmbient) return { action: "ignore" }
    if (current.controller.signal.aborted && current.phase !== "persisting") return { action: "start" }
    const injected = !!event._injected
    const group = event.isGroup && event.group_id != null ? String(event.group_id) : ""
    // 跨群或群私切换时排队，避免交接未完成输入、工具结果或压缩摘要。
    // 成品和带群聊提醒的结果逐个投递，避免通知合并后丢失回执或提醒。
    const separateDelivery = injected && (event._autoMention || current.event?._autoMention || current.event?._delivery?.effectStarted || event._agent_task?.attachments?.length || current.event?._agent_task?.attachments?.length)
    // 正在落盘的轮次不可重复合并。排队只等调度权释放，投递回执才等消息发完。
    if (separateDelivery || current.phase === "persisting" || current.injected !== injected || (current.group_id ?? "") !== group) {
      current.released ??= Promise.withResolvers()
      return { action: "wait", ready: current.released.promise }
    }
    if (!current.isAmbient && (current.phase === "tools" || current.phase === "compacting" || current.appendPending)) return { action: "append", current }
    return { action: "replace", current }
  }

  set(event, request) {
    const key = this.requestKey(event)
    this.requests.get(key)?.released?.resolve()
    this.requests.set(key, request)
  }

  /** 条件移除 — 仅当当前请求仍是同一个 controller 时删除，避免误删新请求 */
  delete(event, controller) {
    const key = this.requestKey(event)
    const req = this.requests.get(key)
    if (req?.controller !== controller) return
    this.requests.delete(key)
    req.released?.resolve()
    if (req.group_id) this.groupFinishedAt.set(req.group_id, Date.now())
  }

  /** 群内最近一次请求的结束时间，没有则返回 0 */
  lastFinishedAt(groupId) {
    return this.groupFinishedAt.get(String(groupId)) || 0
  }

  /** 中止标记 — 排队中的输入在等待结束后据此放弃本轮 */
  abortMark(event) {
    const key = this.requestKey(event)
    return { key, seq: this.abortSeqs.get(key) || 0, all: this.abortAllSeq }
  }

  /** 中止标记之后是否发生过针对该用户或全局的中止 */
  abortedSince(event, mark) {
    if (!mark) return false
    const key = this.requestKey(event)
    return this.abortAllSeq !== mark.all || (this.abortSeqs.get(key) || 0) !== mark.seq
  }

  /** 中止指定用户的进行中请求，返回是否命中 */
  abort(event, { keepSubagents = false } = {}) {
    if (!keepSubagents) cancelSubagents(event)
    const key = this.requestKey(event)
    this.abortSeqs.set(key, (this.abortSeqs.get(key) || 0) + 1)
    const req = this.get(event)
    if (!req) return false
    this.cancelRequest(req)
    return true
  }

  /** 只唤醒中止之前的排队者。落盘未结束时，之后到达的输入仍需等它完成。 */
  cancelRequest(request) {
    request.controller.abort()
    request.released?.resolve()
    request.released = null
  }

  /** 指定群内是否有进行中的请求 */
  hasActive(groupId) {
    const gid = String(groupId)
    for (const [, req] of this.requests) if (req.group_id === gid) return true
    return false
  }

  /** 中止指定群内正在进行的旁听请求，返回是否命中 */
  abortAmbient(groupId) {
    const gid = String(groupId)
    for (const [, req] of this.requests) {
      if (req.isAmbient && req.group_id === gid) {
        req.controller.abort()
        return true
      }
    }
    return false
  }

  /** 中止全部请求，返回被中止的请求键列表 */
  abortAll({ keepSubagents = false } = {}) {
    if (!keepSubagents) cancelSubagents()
    this.abortAllSeq++
    this.abortSeqs.clear()
    const keys = []
    for (const [key, req] of this.requests) {
      this.cancelRequest(req)
      keys.push(key)
    }
    return keys
  }
}

/** 全局请求调度器 */
export const requestScheduler = new RequestScheduler()
