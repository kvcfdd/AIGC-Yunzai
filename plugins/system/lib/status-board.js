import moment from "moment"
import { hostRedis } from "../../../lib/config/redis.js"
import { setImmediate } from "node:timers/promises"
import { sampleCpuUsage, systemResources } from "../../../lib/common/system-info.js"
import { readStrings } from "../../../lib/common/usage-stats.js"

const number = value => Number(value).toLocaleString("en-US")
const dayKey = date => date.format("YYYY:MM:DD")
const directions = ["receive", "send"]

function duration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—"
  const mins = Math.floor(seconds / 60)
  if (mins >= 1440) return `${Math.floor(mins / 1440)} 天 ${Math.floor(mins / 60) % 24} 小时`
  if (mins >= 60) return `${Math.floor(mins / 60)} 小时 ${mins % 60} 分`
  if (mins) return `${mins} 分 ${Math.floor(seconds) % 60} 秒`
  return `${Math.floor(seconds)} 秒`
}

function size(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

function meter(value) {
  if (value == null) return { value: 0, text: "—" }
  const rounded = Math.round(value * 10) / 10
  return { value: rounded, text: `${rounded}%` }
}

async function overview({ bot, loader, version, now, resources }) {
  const { cpu, memory, uptime, platform, arch, node } = resources || systemResources(await sampleCpuUsage())
  const system = platform.split(" ")[0]
  const accounts = []
  for (const id of bot.uin) {
    const account = bot.bots[id]
    if (!account || account.adapter?.id === "stdin" || account.adapter?.name === "标准输入") continue
    const started = account.stat?.start_time
    const connected = account.ws?.readyState == null || account.ws.readyState === 1
    accounts.push({
      name: account.nickname || account.info?.nickname || String(id),
      adapter: account.adapter?.name || account.adapter?.id || "—",
      elapsed: !connected ? "已断开" : started ? duration(now.getTime() / 1000 - started) : "—",
    })
  }
  return {
    online: bot.stat.online === 2,
    version,
    uptime: duration(uptime.process),
    systemUptime: duration(uptime.system),
    os: `${{ win32: "Windows", darwin: "macOS", linux: "Linux" }[system] || system} ${arch}`,
    node,
    cpu: meter(cpu.usage),
    cores: cpu.cores,
    memory: meter(memory.usage),
    memoryText: `${size(memory.used)} / ${size(memory.total)}`,
    rss: size(memory.process.rss),
    plugins: loader.priority.length,
    tasks: loader.task.length,
    accounts: accounts.slice(0, 5),
    accountCount: accounts.length,
  }
}

/** 只允许主人指定统计对象。普通用户即使附加参数，也仅查询自己和当前群。 */
function queryOf(e) {
  const query = {}
  if (!e.isMaster) return query
  const words = e.msg
    .replace(/^#(状态|统计)/, "")
    .trim()
    .split(/\s+/)
  for (let i = 0; i < words.length; i += 2) {
    const key = words[i]
    if (["日期", "消息", "机器人", "用户", "群"].includes(key)) query[key] = words[i + 1] || ""
  }
  return query
}

function parseDate(raw, today) {
  const value = raw.replace(/[^\d]/g, "")
  const prefix = { 2: today.format("YYYYMM"), 4: today.format("YYYY"), 8: "" }[value.length]
  if (prefix == null) return null
  const date = moment(prefix + value, "YYYYMMDD", true)
  return date.isValid() ? date : null
}

function periods(today) {
  return [...["今日", "昨日", "前日"].map((label, i) => ({ label, key: dayKey(today.clone().subtract(i, "days")) })), { label: "本月", key: today.format("YYYY:MM") }, { label: "今年", key: today.format("YYYY") }, { label: "累计", key: "total" }]
}

function scopesFor(e, query) {
  const scopes = []
  const add = (key, label, id, note = id) => {
    if (id) scopes.push({ key: `${key}:${id}`, label, note })
  }
  if (e.isMaster) {
    add("bot", "机器人", query.机器人)
    add("user", "用户", query.用户)
    add("group", "群聊", query.群)
    if (scopes.length) return scopes
    scopes.push({ key: "total", label: "全部消息" }, { key: "user", label: "用户数", distinct: true }, { key: "group", label: "群聊数", distinct: true })
    add("bot", "当前机器人", e.self_id)
  }
  add("user", "我的消息", e.user_id, e.sender?.card || e.sender?.nickname || e.user_id)
  add("group", "本群消息", e.group_id, e.group_name || e.group_id)
  return scopes
}

/** 每种收发方向各扫一次，按键末尾的日期归桶，避免每个统计周期重复全量扫描。 */
async function distinctCounts(redis, prefix, rows, direction) {
  const byPeriod = new Map(rows.map(row => [row.key, row]))
  let cursor = 0
  while (true) {
    const page = await redis.scan(cursor, { MATCH: `${prefix}*`, COUNT: 2000 })
    for (const key of page.keys) {
      const suffix = key.match(/:(\d{4}(?::\d{2}){0,2}|total)$/)?.[1]
      const row = byPeriod.get(suffix)
      if (row) row[direction]++
    }
    cursor = page.cursor
    if (cursor === 0 || cursor === "0") break
    await setImmediate()
  }
}

async function counts(redis, type, scope, dates) {
  const rows = dates.map(date => ({ ...date, receive: 0, send: 0 }))
  const prefix = direction => `Yz:count:${direction}:${type}:${scope.key}:`
  if (scope.distinct) {
    for (const direction of directions) await distinctCounts(redis, prefix(direction), rows, direction)
  } else {
    const keys = rows.flatMap(row => directions.map(direction => prefix(direction) + row.key))
    const values = await readStrings(redis, keys)
    for (const [index, row] of rows.entries()) {
      row.receive = Number(values[index * 2]) || 0
      row.send = Number(values[index * 2 + 1]) || 0
    }
  }
  return rows
}

function trend(rows, label) {
  const peak = Math.max(...rows.flatMap(row => [row.receive, row.send]))
  const scale = 10 ** Math.floor(Math.log10(peak || 1))
  const top = Math.ceil(peak / scale) * scale || 1
  const series = rows.map(row => ({ label: row.label, receive: (row.receive / top) * 100, send: (row.send / top) * 100 }))
  const last = rows.at(-1)
  return { label, received: number(last.receive), sent: number(last.send), series, top: number(top), middle: number(top / 2), empty: !peak }
}

export async function buildStatusBoard(e, { redis = hostRedis(), bot = globalThis.Bot, loader, version, now = new Date(), resources } = {}) {
  const today = moment(now)
  const query = queryOf(e)
  const date = query.日期 == null ? null : parseDate(query.日期, today)
  if (query.日期 != null && !date) return { error: "日期无效，请使用 YYYYMMDD、MMDD 或 DD，例如 #统计 日期 20261216。" }
  const type = query.消息 || "msg"
  if (/[:*?\[\]\\]/.test(type)) return { error: "请指定单个消息类型，例如 #统计 消息 image。" }
  const summary = e.isMaster && /^#状态(?:\s*详情)?\s*$/.test(e.msg)
  const scopes = summary ? [{ key: "total", label: "全部消息" }] : scopesFor(e, query)
  if (!scopes.length) return { error: "当前会话没有可查询的消息记录。" }

  const view = {
    skyUrl: new URL("../resources/status-sky.svg", import.meta.url).href,
    title: summary ? "运行状态" : "消息统计",
    updated: today.format("YYYY-MM-DD HH:mm"),
    type: type === "msg" ? "" : type,
    date: date?.format("YYYY-MM-DD") || "",
    sections: [],
  }
  const dates = date ? [{ label: view.date, key: dayKey(date) }] : periods(today)
  let recent
  if (!date) {
    const week = Array.from({ length: 7 }, (_, i) => {
      const day = today.clone().subtract(6 - i, "days")
      return { key: dayKey(day), label: i === 6 ? "今日" : day.format("MM/DD") }
    })
    recent = await counts(redis, type, scopes[0], week)
    view.chart = trend(recent, [scopes[0].label, scopes[0].note].filter(Boolean).join(" · "))
  }
  if (summary) {
    view.system = await overview({ bot, loader, version, now, resources })
  } else {
    for (const scope of scopes) {
      // 图表和明细共用同一批日计数，避免高频收发时出现两个不同的今日数值。
      const prefix =
        recent && scope === scopes[0]
          ? recent
              .slice(-3)
              .reverse()
              .map((row, index) => ({ ...row, label: dates[index].label }))
          : []
      const rows = prefix.concat(await counts(redis, type, scope, dates.slice(prefix.length)))
      view.sections.push({ label: scope.label, note: scope.note, rows: rows.map(row => ({ label: row.label, receive: number(row.receive), send: number(row.send) })) })
    }
  }
  return view
}

export function statusText(view) {
  const lines = [`${view.title}  ${view.updated}`]
  const s = view.system
  if (s) {
    lines.push(`Yunzai v${s.version} · ${s.online ? "在线" : "未就绪"} · 运行 ${s.uptime}`, `${s.os} · Node.js ${s.node} · 系统运行 ${s.systemUptime}`, `CPU ${s.cpu.text} · 内存 ${s.memory.text} · 进程 ${s.rss}`, `账号 ${s.accountCount} · 插件 ${s.plugins} · 定时任务 ${s.tasks}`)
    for (const item of s.accounts) lines.push(`${item.name} · ${item.adapter} · ${item.elapsed}`)
  }
  if (view.type) lines.push(`消息类型 ${view.type}`)
  if (view.chart) lines.push(`${view.chart.label} · 今日收 ${view.chart.received} 发 ${view.chart.sent}`)
  for (const section of view.sections) {
    lines.push("", [section.label, section.note].filter(Boolean).join(" · "))
    for (const row of section.rows) lines.push(`${row.label}  收 ${row.receive}  发 ${row.send}`)
  }
  return lines.join("\n")
}
