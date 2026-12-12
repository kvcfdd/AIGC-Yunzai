/** 请求调度器 — 负责同一用户/群的请求合并、排队与打断。
 *
 *  存储结构: requestKey(self_id:user_id) → { controller, isAmbient, injected, requestedAt, pendingTurns, carryMessages, event, sender, contextBuilder, pendingRuntimeContext, group_id, done, appendMessages, appendPending, localPending, phase }
 */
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

  set(event, request) {
    this.requests.set(this.requestKey(event), request)
  }

  /** 条件移除 — 仅当当前请求仍是同一个 controller 时删除，避免误删新请求 */
  delete(event, controller) {
    const key = this.requestKey(event)
    const req = this.requests.get(key)
    if (req?.controller !== controller) return
    this.requests.delete(key)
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
  abort(event) {
    const key = this.requestKey(event)
    this.abortSeqs.set(key, (this.abortSeqs.get(key) || 0) + 1)
    const req = this.get(event)
    if (!req) return false
    req.controller.abort()
    return true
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
  abortAll() {
    this.abortAllSeq++
    const keys = []
    for (const [key, req] of this.requests) {
      req.controller.abort()
      keys.push(key)
    }
    return keys
  }
}

/** 全局请求调度器 */
export const requestScheduler = new RequestScheduler()
