import { sessionOf } from "../helpers/session.js"

const idle = new Map()
const active = new Set()
const IDLE_MS = 15 * 60 * 1000

function take(key) {
  const entry = idle.get(key)
  if (entry) {
    clearTimeout(entry.timer)
    idle.delete(key)
  }
  return entry
}

async function release(entry) {
  const { key, session } = entry
  active.delete(entry)
  if (!session.context) return
  if (entry.discard || !session.page || session.page.isClosed()) return session.dispose()
  const old = take(key) ?? (idle.size >= 8 ? take(idle.keys().next().value) : null)
  entry.timer = setTimeout(() => {
    if (take(key) === entry) void session.dispose()
  }, IDLE_MS).unref()
  idle.set(key, entry)
  await old?.session.dispose()
}

/** 仅普通前台和同步子代理可以续用各自的页面。并行循环不会借到使用中的页面。 */
export function browserSession(ctx, create) {
  const state = ctx.toolState ?? ctx
  if (state.browser) return state.browser
  const scope = state.channel === "main" ? "main" : state.channel === "subagent" && state.agentName ? "agent:" + state.agentName : null
  const retain = scope && state.resources && !ctx.workerState && !ctx.isAmbient && !ctx.event?._delivery && !state.injected
  const owner = sessionOf(ctx.event)
  const key = JSON.stringify([owner, scope])
  const entry = (retain && take(key)) || { key, owner, session: create() }
  const { session } = entry
  state.browser = session
  if (retain) active.add(entry)
  state.resources?.defer(() => {
    if (!retain) return session.dispose()
    if (!state.completed || ctx.signal?.aborted || session.owner !== JSON.stringify([owner, undefined])) entry.discard = true
    return release(entry)
  })
  return session
}

/** 结束对话时也清除登录态，正在收尾的循环不得把旧页面放回。 */
export async function clearBrowserSessions(selfId, userId) {
  const matches = ({ owner }) => selfId === undefined || (owner.self_id === String(selfId) && owner.user_id === String(userId))
  for (const entry of active) if (matches(entry)) entry.discard = true
  const closing = []
  for (const entry of idle.values()) if (matches(entry)) closing.push(take(entry.key).session.dispose())
  await Promise.all(closing)
}
