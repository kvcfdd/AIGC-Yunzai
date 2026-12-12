import { formatUsageDate } from "../../lib/ai_core/llm/token-usage.js"

/** 统计范围：含今天在内的最近 30 天 */
const RANGE_DAYS = 30

const CHANNEL_ORDER = ["main", "ambient", "multimodal", "subagent", "worker", "memory", "default"]
const CHANNEL_META = {
  main: { label: "主对话", color: "#4c6ef5" },
  ambient: { label: "群旁听", color: "#12b886" },
  multimodal: { label: "多模态", color: "#f59f00" },
  subagent: { label: "子代理", color: "#7950f2" },
  worker: { label: "后台任务", color: "#e8590c" },
  memory: { label: "记忆总结", color: "#1098ad" },
  default: { label: "其他", color: "#94a3b8" },
}

function pad(value) {
  return String(value).padStart(2, "0")
}

function formatDateTime(date) {
  return `${formatUsageDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 含今天在内的最近若干天，按日期升序 */
function recentDays(count, now) {
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const days = []
  for (let offset = count - 1; offset >= 0; offset--) {
    const day = new Date(base)
    day.setDate(base.getDate() - offset)
    days.push(formatUsageDate(day))
  }
  return days
}

/** 数值转中文单位，避免看板出现超长数字 */
function formatTokens(value) {
  const number = Math.max(0, Math.round(Number(value) || 0))
  if (number < 10000) return number.toLocaleString("en-US")
  if (number >= 100000000) return `${trimUnit(number / 100000000)}亿`
  return `${trimUnit(number / 10000)}万`
}

function trimUnit(value) {
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return String(Number(value.toFixed(digits)))
}

function emptyPeriod() {
  return { input: 0, output: 0, cacheHit: 0, channels: new Map() }
}

function emptyScope() {
  return { d30: emptyPeriod(), today: emptyPeriod() }
}

function addUsage(period, channel, usage) {
  period.input += usage.input
  period.output += usage.output
  period.cacheHit += usage.cacheHit

  const bucket = period.channels.get(channel) || { input: 0, output: 0, total: 0 }
  bucket.input += usage.input
  bucket.output += usage.output
  bucket.total += usage.input + usage.output
  period.channels.set(channel, bucket)
}

/** aigc:token:<date>:<bot>:<channel>:<user>:<group|-> */
function parseUsageKey(key) {
  const parts = String(key).split(":")
  if (parts.length !== 7 || parts[0] !== "aigc" || parts[1] !== "token") return null
  return { date: parts[2], channel: parts[4], user: parts[5], group: parts[6] }
}

async function listTokenKeys(redis, pattern) {
  try {
    return (await redis?.keys?.(pattern)) || []
  } catch {
    return []
  }
}

async function readUsage(redis, key) {
  try {
    const values = (await redis?.hGetAll?.(key)) || {}
    return { input: Number(values.input) || 0, output: Number(values.output) || 0, cacheHit: Number(values.cache_hit) || 0 }
  } catch {
    return null
  }
}

function finalizePeriod(period, todayChannels) {
  const total = period.input + period.output
  const channels = [...period.channels.entries()]
    .map(([id, bucket]) => {
      const meta = CHANNEL_META[id] || { label: id, color: "#94a3b8" }
      return { id, label: meta.label, color: meta.color, total: bucket.total, totalText: formatTokens(bucket.total), todayText: formatTokens(todayChannels?.get(id)?.total || 0) }
    })
    .filter(item => item.total > 0)
    .sort((a, b) => {
      const ai = CHANNEL_ORDER.indexOf(a.id)
      const bi = CHANNEL_ORDER.indexOf(b.id)
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || b.total - a.total
    })

  const max = channels.reduce((value, item) => Math.max(value, item.total), 0)
  for (const item of channels) item.percent = max ? Math.max(2, Math.round((item.total / max) * 100)) : 0

  return { total, input: period.input, output: period.output, cacheHit: period.cacheHit, totalText: formatTokens(total), inputText: formatTokens(period.input), outputText: formatTokens(period.output), cacheText: formatTokens(period.cacheHit), channels }
}

function finalizeScope(scope) {
  return { d30: finalizePeriod(scope.d30, scope.today.channels), today: finalizePeriod(scope.today) }
}

/**
 * 汇总看板数据
 * 群聊展示当前用户与当前群，私聊展示当前用户，主人私聊额外展示全站总计；
 * 每项都包含近 30 天与今天的消耗，并按调用类型拆分
 */
export const buildTokenBoard = async ({ redis = globalThis.redis, user_id, group_id, isMaster = false, user_name = "", group_name = "", now = new Date() } = {}) => {
  const uid = String(user_id || "")
  const gid = String(group_id || "")
  const today = formatUsageDate(now)
  const days = recentDays(RANGE_DAYS, now)
  const wantGroup = !!gid
  const wantTotal = !wantGroup && isMaster === true

  const scopes = { user: emptyScope() }
  if (wantGroup) scopes.group = emptyScope()
  if (wantTotal) scopes.total = emptyScope()

  for (const day of days) {
    const base = `aigc:token:${day}:`
    const keys = new Set()
    if (wantTotal) {
      for (const key of await listTokenKeys(redis, `${base}*`)) keys.add(key)
    } else {
      for (const key of await listTokenKeys(redis, `${base}*:*:${uid}:*`)) keys.add(key)
      if (wantGroup) for (const key of await listTokenKeys(redis, `${base}*:*:*:${gid}`)) keys.add(key)
    }

    for (const key of keys) {
      const parsed = parseUsageKey(key)
      if (!parsed) continue
      const usage = await readUsage(redis, key)
      if (!usage || (!usage.input && !usage.output && !usage.cacheHit)) continue

      const isToday = day === today
      if (parsed.user === uid) {
        addUsage(scopes.user.d30, parsed.channel, usage)
        if (isToday) addUsage(scopes.user.today, parsed.channel, usage)
      }
      if (wantGroup && parsed.group === gid) {
        addUsage(scopes.group.d30, parsed.channel, usage)
        if (isToday) addUsage(scopes.group.today, parsed.channel, usage)
      }
      if (wantTotal) {
        addUsage(scopes.total.d30, parsed.channel, usage)
        if (isToday) addUsage(scopes.total.today, parsed.channel, usage)
      }
    }
  }

  const view = {
    updated: formatDateTime(now),
    scopes: [{ key: "user", label: "我的消耗", note: user_name, ...finalizeScope(scopes.user) }],
  }
  if (wantGroup) view.scopes.push({ key: "group", label: "本群消耗", note: group_name, ...finalizeScope(scopes.group) })
  if (wantTotal) view.scopes.push({ key: "total", label: "总消耗", note: "全部用户与群聊", ...finalizeScope(scopes.total) })
  view.empty = view.scopes.every(scope => scope.d30.total === 0)
  return view
}

export class TokenBoard extends plugin {
  constructor() {
    super({
      name: "Token看板",
      dsc: "Token看板",
      event: "message",
      rule: [{ reg: /^#(T|t)oken看板$/i, fnc: "show" }],
    })
  }

  async show() {
    const data = await buildTokenBoard({
      user_id: this.e.user_id,
      group_id: this.e.group_id,
      isMaster: this.e.isMaster,
      user_name: this.e.sender?.card || this.e.sender?.nickname || "",
      group_name: this.e.group_name || "",
    })
    let image = false
    try {
      image = await this.e.runtime.render("system", "token-board", data, { retType: "base64" })
    } catch (err) {
      logger.error(`Token 看板渲染失败: ${err.message}`)
    }
    if (!image) return this.reply("Token 看板生成失败，请稍后再试")
    return this.reply(image)
  }
}
