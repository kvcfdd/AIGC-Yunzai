import sessionMethods from "./conversation-history.js"
import summaryMethods from "./daily-summary.js"
import * as storyStore from "./summary-store.js"

/** 会话管理，SQLite 持久化，按用户与时间组织，轮次写入时物化
 *  方法按职责拆分于各子模块，经原型合并保持 this 互调 */
class ConversationManager {
  /** 记忆故事检索 — 供感知层自动召回与工具共用 */
  searchStories(sid, query, options) {
    return storyStore.searchStories(sid, query, options)
  }
}

Object.assign(ConversationManager.prototype, sessionMethods, summaryMethods)

export default new ConversationManager()
