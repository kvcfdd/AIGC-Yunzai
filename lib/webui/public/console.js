import { enter } from "./motion.js"
import { agentDetail, agentAction, bindMcpTools, bindSessionChat } from "./agent.js"
import { renderList } from "./lazy-list.js"

export const consolePages = {
  tasks: { nav: "tasks", title: "任务中心", label: "智能体任务", description: "实时查看前台请求、异步子代理与后台任务", icon: "tasks" },
  schedules: { nav: "tasks", title: "任务中心", label: "定时任务", description: "查看提醒、周期任务与重试状态", icon: "clock" },
  sessions: { nav: "agent", title: "智能体管理", label: "会话", description: "查看个人上下文窗口、历史消息与压缩摘要", icon: "sessions" },
  models: { nav: "agent", title: "智能体管理", label: "模型", description: "检查已保存的对话模型与请求适配器", icon: "models" },
  mcp: { nav: "agent", title: "智能体管理", label: "MCP", description: "管理 MCP 连接与已加载工具", icon: "mcp" },
  skills: { nav: "agent", title: "智能体管理", label: "技能", description: "浏览技能目录，维护用户技能正文", icon: "skills" },
}
const icons = {
  tasks: "M3 6h2m4 0h12M3 12h2m4 0h12M3 18h2m4 0h12",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l4 2",
  sessions: "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-6 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3M8 10h8m-8 4h4",
  models: "m3 7 9-5 9 5-9 5ZM3 12l9 5 9-5M3 17l9 5 9-5",
  mcp: "M9 8V3m6 5V3M5 8h14m-12 0v4a5 5 0 0 0 10 0V8m-5 9v4",
  skills: "M4 19V6a3 3 0 0 1 3-3h13v18H7a2 2 0 0 1 0-4h13M9 8h6m-6 4h4",
  worker: "M3 9h18v11H3zM8 9V5h8v4M3 13h18m-9-1v3",
  subagent: "M5 7h5l2 5h6m-8-5 2-4h6M5 7v10h13m-2-2 2 2-2 2M5 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4",
  repeat: "m16 2 4 4-4 4M4 11V9a3 3 0 0 1 3-3h13M8 22l-4-4 4-4m12-1v2a3 3 0 0 1-3 3H4",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0M16 16l5 5",
  back: "M20 12H4m7-7-7 7 7 7",
  done: "M5 13l4 4L19 7",
  cross: "m6 6 12 12M6 18 18 6",
}
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name] || icons.sessions}"/></svg>`
const colors = { worker: "var(--indigo)", subagent: "var(--purple)", repeat: "var(--orange-ink)", clock: "var(--indigo)" }
const statuses = { running: "执行中", queued: "排队中", paused: "已暂停", pausing: "暂停中", need_input: "待回复", interrupted: "已中断", failed: "失败", incomplete: "未完成", cancelled: "已取消", done: "已完成", scheduled: "待执行", retry: "等待重试", stopped: "待核对", pending: "等待补发", connected: "已连接", offline: "未连接", syncing: "连接中", ready: "已配置" }
const phases = { preparing: "准备中", model: "模型推理", compacting: "压缩上下文", tools: "调用工具", persisting: "保存结果", finishing: "提交结果" }
const kinds = { front: "前台对话", ambient: "群聊旁听", inject: "消息注入", subagent: "异步子代理", worker: "后台任务", repeat: "周期任务", clock: "一次性任务" }
const actions = { pause: "暂停", cancel: "取消任务", append: "追加要求", resume: "继续任务", delete: "删除任务", edit: "编辑任务" }
const dates = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const when = ms => (ms ? dates.format(ms) : "—")
function elapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return sec + " 秒"
  if (sec < 3600) return Math.floor(sec / 60) + " 分 " + (sec % 60) + " 秒"
  return Math.floor(sec / 3600) + " 时 " + (Math.floor(sec / 60) % 60) + " 分"
}
function statusLabel(t) {
  if (t.pausing) return "pausing"
  if (t.status) return t.status
  if (!Object.hasOwn(t, "next_run_at")) return ""
  if (t.running) return "running"
  if (!t.next_run_at) return "stopped"
  if (t.pending) return "pending"
  if (t.failures) return "retry"
  return "scheduled"
}
function flag(t) {
  const status = statusLabel(t)
  return statuses[status] ? `<span class="ops-flag ${status}">${statuses[status]}</span>` : ""
}
function empty(label, desc) {
  return `<div class="ops-empty"><svg viewBox="0 0 120 90" aria-hidden="true"><g stroke-width="1.6"><path opacity=".36" d="M11 73h98M19 30h8m-4-4v8m72-19v7m-4-3.5h8M96 64h5"/><rect x="30" y="16" width="58" height="53" rx="8" fill="var(--card)" transform="rotate(-8 59 42)" opacity=".45"/><rect x="36" y="20" width="56" height="52" rx="8" fill="var(--card)"/><path d="M37 33h54M45 27h1m5 0h1M47 45h26m-26 8h18m-18 8h14"/><circle cx="84" cy="61" r="14" fill="var(--accent-soft)"/><path d="m78 61 4 4 8-9"/></g></svg><b>${label}</b><span>${desc}</span></div>`
}

export function showConsole(root, view, services) {
  const { api, toast, esc, navigate, confirmDialog, reloadIcon } = services
  const page = consolePages[view]
  const scheduled = view === "schedules"
  const sessions = view === "sessions"
  const live = page.nav === "tasks"
  const tabs = Object.entries(consolePages).filter(([, v]) => v.nav === page.nav)
  const el = document.createElement("div")
  el.className = "ops"
  root.replaceChildren(el)
  const find = s => el.querySelector(s)
  const tab = ([key, item]) => `<button data-page="${key}" aria-pressed="${view === key}">${icon(item.icon)}${item.label}</button>`
  el.innerHTML = `<div class="ops-top"><div class="ops-tabs">${tabs.map(tab).join("")}</div>
 <div class="ops-tools"><span class="ops-sync" role="status"></span><button type="button" class="button" data-refresh aria-label="刷新" title="刷新">${reloadIcon()}</button></div></div>
 <div class="ops-error" role="alert" hidden></div>
 <div class="ops-stats" hidden></div>
 <div class="ops-columns is-empty"><section class="card ops-index">
 <div class="ops-filters"><label>${icon("search")}<input type="search" aria-label="搜索列表" placeholder="${live ? "搜索任务、账号或群号" : "搜索名称或账号"}"></label>
 ${live ? `<select aria-label="筛选任务类型" class="ops-select"><option value="">全部类型</option>${(scheduled ? ["clock", "repeat"] : ["front", "worker", "subagent", "ambient", "inject"]).map(k => `<option value="${k}">${kinds[k]}</option>`).join("")}</select>` : ""}</div>
 <div class="ops-list"><div class="ops-loading">正在读取列表…</div></div><footer></footer></section>
 <section class="card ops-detail"><button class="button ops-back" data-back>${icon("back")}返回列表</button><div class="ops-body"></div></section></div>`
  let selected = "",
    filter = "",
    sessionList,
    stopList,
    stopChat,
    rows = [],
    timer,
    seq = 0,
    busy = false,
    editing = false,
    currentData,
    detailId,
    dialog
  let pageQuery = ""
  const list = find(".ops-list"),
    body = find(".ops-body"),
    search = find("input"),
    type = find("select"),
    sync = find(".ops-sync"),
    error = find(".ops-error")
  const stats = scheduled
    ? [
        ["全部计划", null],
        ["一次性", "clock"],
        ["周期执行", "repeat"],
        ["需关注", "attention"],
      ]
    : [
        ["全部任务", null],
        ["进行中", "active"],
        ["待处理", "attention"],
        ["已结束", "finished"],
      ]
  const category = t => {
    if (scheduled) return t.last_error || !t.next_run_at || t.failures || t.pending ? "attention" : t.kind
    if (["running", "queued"].includes(t.status)) return "active"
    if (["paused", "need_input", "interrupted", "failed", "incomplete"].includes(t.status) || t.delivery_status === "failed") return "attention"
    return "finished"
  }
  function inGroup(t, key) {
    return !key || t.kind === key || category(t) === key
  }
  function matches(t) {
    if ((filter && !inGroup(t, filter)) || (type?.value && type.value !== t.kind)) return false
    const q = search.value.trim().toLowerCase()
    return !q || [t.id, t.prompt, t.self_id, t.user_id, t.group_id, t.subtitle].join(" ").toLowerCase().includes(q)
  }
  function row(t) {
    const id = String(t.id),
      kind = t.kind || page.icon
    const label = kinds[kind] || t.tag
    const hint = t.subtitle || (scheduled ? (t.next_run_at ? "下次 " + when(t.next_run_at) : "已停止自动执行") : (t.phase && phases[t.phase]) || when(t.updated_at || t.created_at))
    return `<button class="ops-row" data-id="${esc(id)}" aria-current="${selected === id}" style="--tint:${colors[kind] || "var(--accent)"}">
     <span class="ops-symbol">${icon(kind)}</span>
     <span class="ops-meta"><span><b>${esc(t.prompt || t.id)}</b>${flag(t)}</span>
     <small>${esc([label, hint].filter(Boolean).join(" · "))}</small></span></button>`
  }
  function refreshList() {
    const reuse = sessions && sessionList?.rows === rows && sessionList.search === search.value
    const visible = reuse ? sessionList.visible : rows.filter(matches)
    if (!visible.some(t => String(t.id) === selected)) {
      selected = String(visible[0]?.id ?? "")
      el.classList.remove("detail-open")
    }
    if (live) {
      const statsBox = find(".ops-stats")
      statsBox.hidden = false
      const oldGroup = statsBox.contains(document.activeElement) && document.activeElement.dataset.groupKey
      const groupHTML = stats.map(([title, key]) => `<button data-group-key="${key || ""}" aria-pressed="${(key || "") === filter}"><span>${title}</span><b>${rows.filter(t => inGroup(t, key)).length}</b></button>`).join("")
      if (statsBox._last !== groupHTML) {
        statsBox.innerHTML = groupHTML
        statsBox._last = groupHTML
        if (typeof oldGroup === "string") statsBox.querySelector('[data-group-key="' + oldGroup + '"]')?.focus({ preventScroll: true })
      }
    }
    const oldFocus = list.contains(document.activeElement) && document.activeElement.dataset.id
    const position = list.scrollTop
    const hint = { tasks: "前台或后台开始执行后，列表会自动更新", schedules: "在对话中创建提醒或周期任务后，这里会自动更新", mcp: "在智能对话中配置 MCP 服务，再回到这里刷新", models: "在智能对话中添加模型，再回到这里测试", sessions: "收到首轮对话后，刷新即可查看个人上下文", skills: "添加 SKILL.md 后刷新即可查看" }
    const shortcut = !rows.length && ["models", "mcp"].includes(view) ? `<button class="button" data-setting="${view === "models" ? "models" : "mcp.servers"}">前往配置</button>` : ""
    find(".ops-columns").classList.toggle("is-empty", !visible.length)
    if (reuse) {
      list.querySelector('[aria-current="true"]')?.setAttribute("aria-current", "false")
      list.querySelector('[data-id="' + CSS.escape(selected) + '"]')?.setAttribute("aria-current", "true")
    } else if (sessions && visible.length) {
      stopList?.()
      const keepPosition = sessionList?.search === search.value
      stopList = renderList(list, visible, row, keepPosition ? list.childElementCount : 0)
      sessionList = { rows, search: search.value, visible }
      list._last = null
      list.scrollTop = keepPosition ? position : 0
      if (oldFocus) list.querySelector('[data-id="' + CSS.escape(oldFocus) + '"]')?.focus({ preventScroll: true })
    } else {
      stopList?.()
      sessionList = null
      const html = visible.map(row).join("") || empty(rows.length ? "没有匹配的结果" : "暂无" + page.label, rows.length ? "试试其他关键词或筛选条件" : hint[view] + shortcut)
      if (list._last !== html) {
        list.innerHTML = html
        list._last = html
        list.scrollTop = position
        if (oldFocus) list.querySelector('[data-id="' + CSS.escape(oldFocus) + '"]')?.focus({ preventScroll: true })
      }
    }
    const footer = find("footer")
    footer.textContent = visible.length + " 条" + (view === "tasks" ? " · 仅展示最近 100 条已结束的后台任务" : scheduled ? " · " + currentData.timezone : "")
    return visible.find(t => String(t.id) === selected)
  }
  const selectedItem = () => currentData?.tasks.find(t => String(t.id) === selected)
  function draw() {
    const item = refreshList()
    if (!item) {
      stopChat?.()
      body.replaceChildren()
      detailId = null
      return
    }
    if (currentData.selected != null && String(currentData.selected) !== selected) {
      if (detailId !== selected) {
        stopChat?.()
        body._last = null
        body.innerHTML = '<div class="ops-loading">正在读取详情…</div>'
      }
      return load(sessions)
    }
    const changed = detailId !== selected
    const detail = sessions ? selectedItem() : item
    const html = live ? taskDetail(item) : agentDetail(view, detail, { esc, when, icon, flag })
    if (changed || body._last !== html) {
      const focused = body.contains(document.activeElement) && document.activeElement.dataset.op
      const position = !changed && body.querySelector("h2")?.scrollTop
      stopChat?.()
      body.innerHTML = html
      if (sessions) stopChat = bindSessionChat(body.querySelector(".ops-chat"), detail, { api, esc, when })
      if (view === "mcp") bindMcpTools(body, detail, { api, esc })
      if (position) body.querySelector("h2").scrollTop = position
      body._last = html
      if (focused) body.querySelector('[data-op="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true })
    }
    const duration = body.querySelector("[data-elapsed]")
    if (duration) duration.textContent = elapsed(Date.now() - item.created_at)
    if (changed) {
      enter(body, { x: 6, y: 0, duration: 200 })
      detailId = selected
    }
  }

  function taskDetail(t) {
    const progress = t.progress
    const info = (k, v) => `<div><dt>${k}</dt><dd>${esc(v ?? "—")}</dd></div>`
    const section = (k, v) => (v ? `<section class="ops-section"><h3>${k}</h3><div class="ops-text">${esc(v)}</div></section>` : "")
    const running = ["running", "queued"].includes(t.status)
    const tools = (t.tools || []).join("、")
    const steps = (t.steps || []).map(s => `<li class="${esc(s.status)}"><i>${s.status === "completed" ? icon("done") : ""}</i><div>${esc(s.step)}${s.evidence ? `<small>${esc(s.evidence)}</small>` : ""}</div></li>`).join("")
    const checks = (t.checks || [])
      .slice(-40)
      .map(check => `<span class="ops-tool ${check.ok ? "" : "failed"}">${icon(check.ok ? "done" : "cross")}${check.round ? "第 " + Number(check.round) + " 轮 · " : ""}${esc(check.tool)}</span>`)
      .join("")
    const delivery = { pending: "等待投递", delivered: "已投递", failed: "投递失败" }
    const runInfo = scheduled ? info("下次执行", when(t.next_run_at)) + info("上次执行", when(t.last_run_at)) + info(t.cron ? "Cron 表达式" : "失败次数", t.cron || t.failures) : info("执行阶段", t.pausing ? "等待暂停" : phases[t.phase] || statuses[t.status]) + (running ? "<div><dt>已用时间</dt><dd data-elapsed></dd></div>" : info("创建时间", when(t.created_at))) + info("工具轮次", t.maxRounds ? t.rounds + " / " + t.maxRounds : progress ? progress.rounds + " 轮累计" : "—")
    const available = scheduled ? (t.running ? [] : t.pending || t.failures ? ["delete"] : ["edit", "delete"]) : t.actions || []
    const buttons = available.map(op => `<button type="button" class="button ${["cancel", "delete"].includes(op) ? "danger" : op === "pause" ? "" : "primary"}" data-op="${op}">${op === "resume" && t.status === "need_input" ? "回复并继续" : actions[op]}</button>`).join("")
    return `<header><div class="ops-caption">${icon(t.kind)}${kinds[t.kind]}${flag(t)}</div><h2>${esc(t.prompt || "正在准备任务")}</h2><small>${scheduled ? "定时任务 #" : ""}${esc(t.id)}</small></header>
   <dl class="ops-facts">${runInfo}${info("机器人", t.self_id)}${info("发起人", t.user_id)}${info("会话", t.group_id ? "群 " + t.group_id : "私聊")}</dl>
   ${t.maxRounds ? `<div class="ops-gauge"><div><span>本次工具调用</span><b>剩余 ${Math.max(0, t.maxRounds - t.rounds)} 轮</b></div><i><b style="width:${(100 * t.rounds) / t.maxRounds}%"></b></i></div>` : ""}
   ${buttons ? `<div class="ops-actions">${buttons}</div>` : ""}
   ${scheduled ? `<p class="ops-note">创建于 ${when(t.created_at)} · 页面时间按浏览器时区显示${t.pending ? "。已有待补发内容，只会补发剩余分段。" : t.failures ? "。已进入投递流程，请先核对执行结果。" : ""}</p>` : ""}
   ${t.last_error || t.error ? section("异常信息", t.last_error || t.error) : ""}
   ${tools ? section("正在调用", tools) : ""}
   ${steps ? `<section class="ops-section"><h3>执行计划<span>${t.steps.filter(s => s.status === "completed").length} / ${t.steps.length}</span></h3><ol class="ops-steps">${steps}</ol></section>` : ""}
   ${checks ? `<section class="ops-section"><h3>最近工具调用<span>${(t.checks || []).slice(-40).filter(c => !c.ok).length} 次失败</span></h3><div class="ops-chips">${checks}</div></section>` : ""}
   ${section(t.status === "need_input" ? "等待回复" : "执行结果", t.result_summary !== t.error ? t.result_summary : "")}
   ${section("详细结果", t.result_detail)}
   ${progress ? `<p class="ops-note">上下文 ${progress.context_tokens.toLocaleString()} Token · 累计 ${progress.rounds} 轮${t.status !== "cancelled" && !running && t.status !== "paused" && t.status !== "interrupted" ? " · " + (delivery[t.delivery_status] || "") : ""}</p>` : ""}
   ${section("投递说明", t.delivery_error)}`
  }

  async function load(detail = false) {
    clearTimeout(timer)
    if (!el.isConnected) return
    if (document.hidden || editing || busy) return
    const id = ++seq
    sync.textContent = currentData ? "更新中" : "正在加载"
    sync.classList.remove("failed")
    try {
      const data = await api("/" + view + "?selected=" + encodeURIComponent(selected) + pageQuery + (sessions ? "&thinking=1" : "") + (detail ? "&detail=1" : ""), { signal: AbortSignal.timeout(15000) })
      if (seq !== id || !el.isConnected || editing) return
      if (detail && !data.tasks.length) return load()
      currentData = data
      if (view === "mcp") body._last = null
      if (!detail) rows = data.tasks
      if (scheduled) rows.forEach(t => (t.kind = t.cron ? "repeat" : "clock"))
      error.hidden = true
      draw()
      sync.textContent = live ? "自动更新" : "已更新"
    } catch (err) {
      if (id !== seq || !el.isConnected) return
      sync.textContent = "更新失败"
      sync.classList.add("failed")
      error.hidden = false
      error.innerHTML = `${esc(err.message)} <button type="button" class="inline-button" data-refresh>重试</button>`
      if (!currentData) list.innerHTML = empty("读取失败", "请稍后重试")
      else if (body.querySelector(".ops-loading")) body.innerHTML = empty("详情读取失败", "请稍后重试")
    } finally {
      if (id === seq && live && el.isConnected && !document.hidden) timer = setTimeout(load, scheduled ? 15000 : 4000)
    }
  }
  let listPosition = 0
  function selectRow(id) {
    listPosition = window.scrollY
    if (id !== selected) pageQuery = ""
    selected = id
    el.classList.add("detail-open")
    draw()
    if (getComputedStyle(find(".ops-back")).display !== "none") window.scrollTo(0, 0)
  }
  function filterRows() {
    pageQuery = ""
    if (currentData) draw()
  }
  function openForm(title, html, submitLabel, submit) {
    return new Promise(resolve => {
      dialog = document.createElement("dialog")
      dialog.className = "ops-modal"
      dialog.setAttribute("aria-label", title)
      dialog.innerHTML = `<form><h2>${esc(title)}</h2>${html}<p role="alert" hidden></p><footer><button class="button" type="button">取消</button><button class="button primary" type="submit">${esc(submitLabel)}</button></footer></form>`
      el.append(dialog)
      const form = dialog.querySelector("form")
      const msg = form.querySelector('[role="alert"]')
      const cancel = form.querySelector("button")
      const original = new URLSearchParams(new FormData(form)).toString()
      let discarding = false
      function dismiss() {
        if (busy) return
        if (!discarding && form.querySelector("textarea") && new URLSearchParams(new FormData(form)).toString() !== original) {
          discarding = true
          msg.textContent = "有未提交的修改，关闭后将丢失。"
          msg.hidden = false
          cancel.textContent = "放弃修改"
          cancel.focus()
          return
        }
        dialog.close()
      }
      cancel.onclick = dismiss
      form.oninput = () => {
        if (discarding) msg.hidden = true
        discarding = false
        cancel.textContent = "取消"
      }
      form.onchange = () => {
        const output = form.querySelector("output")
        if (output) output.hidden = true
      }
      dialog.oncancel = e => {
        e.preventDefault()
        dismiss()
      }
      dialog.onclose = () => {
        dialog.remove()
        resolve()
      }
      form.onsubmit = async e => {
        e.preventDefault()
        if (busy) return
        busy = true
        const values = Object.fromEntries(new FormData(form))
        form.oninput()
        form.inert = true
        msg.hidden = true
        try {
          const result = await submit(values)
          if (result) {
            const output = form.querySelector("output")
            output.textContent = result.text
            output.classList.toggle("failed", !result.passed)
            output.hidden = false
          } else dialog.close()
        } catch (err) {
          msg.textContent = err.message
          msg.hidden = false
        } finally {
          busy = false
          form.inert = false
        }
      }
      dialog.showModal()
    })
  }
  async function manage(op) {
    const t = selectedItem()
    if (!t || editing || busy) return
    ++seq
    editing = true
    clearTimeout(timer)
    const send = async values => {
      await api("/" + view + "/" + encodeURIComponent(t.id), { method: "POST", body: { action: op, turns: t.turns, status: t.status, revision: t.revision, ...values } })
      toast(op === "delete" ? "定时任务已删除" : op === "edit" ? "定时任务已更新" : "操作已受理")
    }
    try {
      if (!live) {
        await agentAction(view, t, op, { ...services, openForm, query: q => (pageQuery = q) })
      } else if (op === "edit") {
        const field = t.cron ? `<label>Cron 表达式<input name="cron" class="input" value="${esc(t.cron)}" required></label><small>分 时 日 月 周</small>` : `<label>执行时间<input class="input" name="at" type="datetime-local" step="1" value="${esc(t.localAt)}" required></label>`
        await openForm("编辑定时任务 #" + t.id, `<label>任务指令<textarea class="input" rows="5" maxlength="1000" name="prompt" required>${esc(t.prompt)}</textarea></label>${field}<small>按服务器时区 ${esc(currentData.timezone)} 执行，接收会话保持不变。</small>`, "保存更改", send)
      } else if (op === "append" || op === "resume") {
        const optional = t.status === "paused"
        await openForm(actions[op], `<label>补充说明<textarea class="input" rows="5" maxlength="8000" name="prompt" ${optional ? "" : "required"} placeholder="${optional ? "留空可直接继续" : "输入给后台任务的说明"}"></textarea></label><small>执行结果将发回原会话。</small>`, actions[op], send)
      } else {
        const note = op === "pause" ? "当前工具批次结束后暂停，可以稍后继续。" : op === "delete" ? "删除后将停止调度，待补发内容也会移除。" : "已执行的操作无法撤回。"
        if (await confirmDialog(actions[op] + "？", String(t.prompt || t.id).slice(0, 90) + "\n" + note, actions[op])) await send({})
      }
    } catch (err) {
      toast(err.message, "error")
    } finally {
      editing = false
      load(sessions && op !== "clear")
    }
  }
  el.onclick = e => {
    const button = e.target.closest("button")
    if (!button || button.closest("dialog") || busy || editing) return
    const data = button.dataset
    if (data.page) navigate(data.page)
    if ("refresh" in data) load()
    if ("back" in data) {
      el.classList.remove("detail-open")
      window.scrollTo(0, listPosition)
      list.querySelector('[aria-current="true"]')?.focus({ preventScroll: true })
    }
    if ("groupKey" in data) {
      filter = data.groupKey
      type.value = ""
      el.classList.remove("detail-open")
      filterRows()
    }
    if (data.id) selectRow(data.id)
    if (data.op) manage(data.op)
  }
  search.oninput = filterRows
  if (type)
    type.onchange = () => {
      filter = ""
      filterRows()
    }
  const visible = () => {
    if (!document.hidden && (live || !currentData)) load()
  }
  document.addEventListener("visibilitychange", visible)
  load()
  return () => {
    ++seq
    stopList?.()
    stopChat?.()
    clearTimeout(timer)
    document.removeEventListener("visibilitychange", visible)
    dialog?.close()
    el.remove()
  }
}
