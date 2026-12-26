function formatInput(input) {
  try {
    // 超出安全整数范围的账号等参数保留原文，避免格式化时丢失精度。
    let unsafe = false
    const parsed = JSON.parse(input, (_, value) => {
      if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) unsafe = true
      return value
    })
    return unsafe ? input : JSON.stringify(parsed, null, 2)
  } catch {
    return input
  }
}

function sessionMessages(messages, esc, when) {
  const chat = []
  const rendered = new Set()
  function toolCard(name, input, result, id) {
    const status = result?.failed ? '<span class="ops-flag failed">执行失败</span>' : ""
    const args = input == null ? "" : `<div>调用输入</div><pre>${esc(formatInput(input))}</pre>`
    const output = result ? `<div>工具结果</div><p>${esc(result.content || "无文本结果")}</p>` : ""
    return `<details class="ops-call" data-call="${esc(id || "")}"><summary><code>${esc(name || "工具")}</code>${status}</summary>${args}${output}</details>`
  }

  // 同轮连续的思考和工具批次归到下一条回复，遇到用户插话就单独保留。
  for (const [i, m] of messages.entries()) {
    if (rendered.has(m)) continue
    const role = m.role === "tool" ? "assistant" : m.role
    let entry = chat.at(-1)
    if (role !== "assistant" || entry?.role !== role || entry.turn !== m.turn || entry.content) {
      entry = { role, turn: m.turn, start: i, steps: [], calls: 0 }
      chat.push(entry)
    }
    entry.time = m.created_at
    if (m.thinking) {
      entry.thinking = true
      entry.steps.push(`<p>${esc(m.thinking)}</p>`)
    }
    if (m.role === "tool") {
      entry.calls++
      entry.steps.push(toolCard(m.tool, m.input, m, m.callId))
    } else if (m.calls?.length) {
      if (m.content) entry.steps.push(`<p>${esc(m.content)}</p>`)
      const results = new Map()
      for (let j = i + 1; messages[j]?.role === "tool" && messages[j].turn === m.turn; j++) {
        const result = messages[j]
        if (result.callId) results.set(result.callId, result)
      }
      for (const call of m.calls) {
        const result = results.get(call.id)
        if (result) {
          rendered.add(result)
          results.delete(call.id)
        }
        entry.calls++
        entry.steps.push(toolCard(call.name, call.arguments, result, call.id))
      }
    } else entry.content = m.content
  }

  return chat
    .map((entry, index) => {
      const stamp = `第 ${esc(entry.turn)} 轮 · ${when(entry.time)}`
      if (entry.role !== "user" && entry.role !== "assistant") return `<div class="ops-system"><small>系统 · ${stamp}</small><p>${esc(entry.content)}</p></div>`
      const user = entry.role === "user"
      const avatar = user ? '<span class="ops-user-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 7 0 0 1 16 0"/></svg></span>' : '<span class="app-icon" aria-hidden="true"></span>'
      const label = [entry.thinking && "思考过程", entry.calls && `${entry.calls} 次工具调用`].filter(Boolean).join(" · ")
      const steps = label ? `<details class="ops-process"><summary>${label}</summary><div>${entry.steps.join("")}</div></details>` : ""
      const bubble = entry.content || !steps ? `<p class="ops-bubble">${esc(entry.content || "无文本内容")}</p>` : ""
      const span = (chat[index + 1]?.start ?? messages.length) - entry.start
      return `<article class="ops-message ${user ? "user" : "assistant"}" data-rows="${span}">${avatar}
        <div class="ops-chat-text"><small><b>${user ? "用户" : "AI 助手"}</b>${stamp}</small>${steps}${bubble}</div>
      </article>`
    })
    .join("")
}

// 两批消息可能在同一轮思考或工具调用中间断开，只重新拼接交界处的第一条助手气泡。
function prependMessages(start, older, head, esc, when) {
  const first = start.nextElementSibling
  const join = first?.classList.contains("assistant") && older.at(-1)?.turn === head[0].turn
  if (join) older.push(...head.slice(0, Number(first.dataset.rows)))
  const template = document.createElement("template")
  template.innerHTML = sessionMessages(older, esc, when)
  if (join) {
    const merged = template.content.lastElementChild
    if (first.querySelector(".ops-process[open]")) merged.querySelector(".ops-process").open = true
    const opened = new Set([...first.querySelectorAll(".ops-call[open]")].map(call => call.dataset.call))
    for (const call of merged.querySelectorAll(".ops-call")) if (opened.has(call.dataset.call)) call.open = true
    first.remove()
  }
  start.after(template.content)
}

export function bindSessionChat(chat, task, { api, esc, when }) {
  const start = chat.querySelector(".ops-chat-start")
  let cursor = task.nextCursor
  let head = task.messages
  let loading = false
  let ready = false
  const controller = new AbortController()
  async function readOlder() {
    if (!cursor || loading || !chat.clientHeight || chat.scrollTop > 100 || start.querySelector("button")) return
    loading = true
    start.textContent = "正在加载更早消息…"
    try {
      const query = new URLSearchParams({ selected: task.id, history: Number(task.history), detail: 1, thinking: 1, before: cursor })
      const data = await api("/sessions?" + query, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      if (!chat.isConnected || controller.signal.aborted) return
      const batch = data.tasks[0]
      const bottom = chat.scrollHeight - chat.scrollTop
      if (batch?.messages.length) {
        prependMessages(start, batch.messages, head, esc, when)
        head = batch.messages
      }
      cursor = batch?.nextCursor
      start.textContent = cursor ? "向上滚动查看更早消息" : "已到最早消息"
      chat.scrollTop = chat.scrollHeight - bottom
    } catch {
      if (controller.signal.aborted) return
      start.innerHTML = '<button type="button" class="inline-button">加载失败，点击重试</button>'
      start.firstElementChild.onclick = () => {
        start.textContent = ""
        readOlder()
      }
    } finally {
      loading = false
    }
    // 多条工具记录折叠后可能仍然不足一屏。
    if (cursor && !start.querySelector("button") && chat.scrollTop <= 100) readOlder()
  }
  // 手机端先展示列表，详情可见后才能测出消息区高度。
  const observer = new ResizeObserver(() => {
    if (!chat.clientHeight) return
    if (!ready) {
      chat.scrollTop = chat.scrollHeight
      ready = true
    }
    readOlder()
  })
  observer.observe(chat)
  chat.onscroll = readOlder
  return () => {
    observer.disconnect()
    controller.abort()
    chat.onscroll = null
  }
}

// 保留换行和制表符，其他控制符与隐形字符按 UTF-16 码元转义，确保 JSON 仍可解析。
function revealControls(text) {
  return text.replace(/(?![\r\n\t])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, char =>
    char
      .split("")
      .map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join(""),
  )
}

export function bindMcpTools(body, task, { api, esc }) {
  const panel = body.querySelector(".ops-mcp-detail")
  if (!panel) return
  const buttons = body.querySelectorAll("[data-mcp-tool]")
  let seq = 0
  async function show(button) {
    const id = ++seq
    const name = button.dataset.mcpTool
    const title = `<h3>${esc(name)}</h3>`
    for (const item of buttons) item.setAttribute("aria-pressed", String(item === button))
    panel.hidden = false
    panel.innerHTML = title + '<div class="ops-text">正在读取工具定义…</div>'
    panel.scrollIntoView({ block: "nearest" })
    try {
      const query = new URLSearchParams({ selected: task.id, revision: task.revision, tool: name })
      const { tool } = await api("/mcp?" + query, { signal: AbortSignal.timeout(15000) })
      if (id !== seq || !panel.isConnected) return
      const json = JSON.stringify(tool.inputSchema, null, 2)
      const description = revealControls(tool.description)
      const schema = revealControls(json)
      const notice = description !== tool.description || schema !== json ? '<p class="ops-note">检测到不可见字符，已用 Unicode 转义显示。</p>' : ""
      panel.innerHTML = `${title}${notice}<h4>工具描述</h4><div class="ops-text">${esc(description || "未提供描述")}</div><h4>输入参数 · JSON Schema</h4><pre tabindex="0">${esc(schema)}</pre>`
      if (panel.getBoundingClientRect().top > window.innerHeight * 0.7) panel.scrollIntoView({ block: "nearest" })
    } catch (err) {
      if (id !== seq || !panel.isConnected) return
      panel.innerHTML = `${title}<div class="ops-text">${esc(err.message)} <button type="button" class="inline-button">重试</button></div>`
      panel.querySelector("button").onclick = () => show(button)
    }
  }
  for (const button of buttons)
    button.onclick = () => {
      if (button.getAttribute("aria-pressed") === "false") return show(button)
      ++seq
      button.setAttribute("aria-pressed", "false")
      panel.hidden = true
      panel.replaceChildren()
    }
}

export function agentDetail(view, t, { esc, when, icon, flag }) {
  const button = (op, title, style = "") => `<button class="button ${style}" data-op="${op}">${title}</button>`
  const section = (title, html) => `<section class="ops-section"><h3>${title}</h3>${html}</section>`
  const text = content => `<div class="ops-text">${esc(content)}</div>`
  const tags = list => `<div class="ops-chips">${list.map(name => `<span class="ops-tool">${esc(name)}</span>`).join("")}</div>`
  const title = `<h2>${esc(t.prompt)}</h2><small>${esc(t.subtitle)}</small>`
  if (view === "sessions") {
    const messages = sessionMessages(t.messages, esc, when)
    const usage = t.tokens ? t.tokens.toLocaleString() + (t.limit ? "" : " Token") : "暂无统计"
    const start = t.nextCursor ? `<div class="ops-chat-start" role="status">向上滚动查看更早消息</div>` : ""
    const summary = !t.history && t.summary ? `<details class="ops-summary"><summary>${icon("sessions")}压缩摘要</summary>${text(t.summary)}</details>` : ""
    return `<header class="ops-chat-head">
        <div>${title}</div>
        <div class="ops-gauge"><div><span>${t.estimated ? "窗口用量估算" : "最近窗口用量"}</span><b>${usage}${t.limit ? " / " + t.limit.toLocaleString() + " Token" : " · 压缩关闭"}</b></div>${t.limit ? `<i><b style="width:${Math.min(100, (t.tokens / t.limit) * 100)}%"></b></i>` : ""}</div>
      </header>
      <div class="ops-actions">${button("context", "上下文", t.history ? "" : "primary")}${button("history", "完整历史", t.history ? "primary" : "")}${button("clear", "清理会话", "danger")}</div>
      ${summary}
      <section class="ops-chat" tabindex="0" aria-label="${t.history ? "历史消息" : "窗口消息"}">
        ${start}${messages || text("暂无消息")}
      </section>`
  }
  const header = `<header><div class="ops-caption">${icon(view)}${esc(t.tag || "个人会话")}${flag(t)}</div>${title}</header>`
  if (view === "skills") return header + (t.raw != null ? `<div class="ops-actions">${button("save", "编辑技能", "primary")}</div>` : "") + section("文件目录", text(t.files)) + section("技能正文", text(t.content))
  if (view === "models") {
    return (
      header +
      `<div class="ops-actions">${!t.special ? button("probe", "测试连接", "primary") : ""}<button class="button" data-setting="models">模型配置</button></div>` +
      section("使用位置", t.users.length ? tags(t.users) : text("没有对话通道引用")) +
      (!t.special
        ? section(
            "默认适配器与媒体输入",
            tags([
              t.adapter,
              ...Object.keys(t.media)
                .filter(key => t.media[key])
                .map(k => ({ image: "图片", audio: "音频", video: "视频" })[k] || k),
            ]),
          )
        : "")
    )
  }
  const tools = t.tools.map(name => `<button type="button" class="ops-tool" data-mcp-tool="${esc(name)}" aria-pressed="false" aria-controls="mcp-detail">${esc(name)}</button>`).join("")
  return header + `<div class="ops-actions">${t.status !== "syncing" ? button("reconnect", "重新连接", "primary") : ""}<button class="button" data-setting="mcp.servers">服务配置</button></div>` + (t.error ? section("连接信息", text(t.error)) : "") + (tools ? section("已注册工具<span>点击查看描述和参数</span>", `<div class="ops-chips">${tools}</div>`) + '<section id="mcp-detail" class="ops-section ops-mcp-detail" aria-live="polite" hidden></section>' : section("已注册工具", text("暂未加载工具")))
}

export async function agentAction(view, t, op, { api, toast, esc, openForm, confirmDialog, query, data }) {
  const send = values => api("/" + view, { method: "POST", body: { action: op, id: t.id, revision: t.revision, ...values } })
  if (view === "sessions") {
    if (op === "clear") {
      if (!(await confirmDialog("清理个人会话？", "将删除机器人 " + t.self_id + " 与用户 " + t.user_id + " 的个人窗口与历史，无法撤销。群聊窗口、记忆便签、故事与后台任务将保留。", "清理会话"))) return
      await send({ self_id: t.self_id, user_id: t.user_id, lastId: t.lastId })
      query("")
      toast("已清理个人会话")
    } else query("&history=" + Number(op === "history"))
  }
  if (view === "skills") {
    await openForm("编辑 " + t.prompt, `<label>SKILL.md<textarea class="input mono skill-editor" name="content" spellcheck="false" required rows="16">${esc(t.raw)}</textarea></label><small>保存后供后续技能调用使用，技能名称需保持不变。</small>`, "保存技能", async values => {
      await send(values)
      data.skills = (await api("/state")).skills
      toast("技能已保存")
    })
  }
  if (view === "mcp" && (await confirmDialog("重新连接 " + t.prompt + "？", "会中断该服务正在进行的调用，并按已保存的配置重新加载工具。", "重新连接"))) {
    await send({})
    data.tools = (await api("/state")).tools
    toast("已重新连接")
  }
  if (view === "models") {
    await openForm(
      "测试 " + t.prompt,
      `<label>请求适配器<select class="input" name="adapter">${t.protocols.map(p => `<option ${p === t.adapter ? "selected" : ""}>${p}</option>`).join("")}</select></label>
     <label>测试内容<select class="input" name="mode"><option value="text">文本回复</option><option value="tools">工具调用</option><option value="image">图片识别</option></select></label>
     <small>使用保存的配置发送一次请求，可能产生费用。测试只发送固定指令或纯色图片，工具调用仅检查返回格式。</small><output hidden></output>`,
      "开始测试",
      async values => {
        const result = await send(values)
        return { passed: result.passed, text: (result.passed ? "测试通过" : "已响应，结果未通过校验") + " · " + result.elapsed + " 毫秒" }
      },
    )
  }
}
