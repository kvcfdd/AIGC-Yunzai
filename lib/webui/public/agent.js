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
  function toolCard(name, input, result) {
    const status = result?.failed ? '<span class="ops-flag failed">执行失败</span>' : ""
    const args = input == null ? "" : `<div>调用输入</div><pre>${esc(formatInput(input))}</pre>`
    const output = result ? `<div>工具结果</div><p>${esc(result.content || "无文本结果")}</p>` : ""
    return `<details class="ops-call"><summary><code>${esc(name || "工具")}</code>${status}</summary>${args}${output}</details>`
  }

  // 同轮连续的思考和工具批次归到下一条回复，遇到用户插话或分页边界就单独保留。
  for (const [i, m] of messages.entries()) {
    if (rendered.has(m)) continue
    const role = m.role === "tool" ? "assistant" : m.role
    let entry = chat.at(-1)
    if (role !== "assistant" || entry?.role !== role || entry.turn !== m.turn || entry.content) {
      entry = { role, turn: m.turn, steps: [], calls: 0 }
      chat.push(entry)
    }
    entry.time = m.created_at
    if (m.thinking) {
      entry.thinking = true
      entry.steps.push(`<p>${esc(m.thinking)}</p>`)
    }
    if (m.role === "tool") {
      entry.calls++
      entry.steps.push(toolCard(m.tool, m.input, m))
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
        entry.steps.push(toolCard(call.name, call.arguments, result))
      }
    } else entry.content = m.content
  }

  return chat
    .map(entry => {
      const stamp = `第 ${esc(entry.turn)} 轮 · ${when(entry.time)}`
      if (entry.role !== "user" && entry.role !== "assistant") return `<div class="ops-system"><small>系统 · ${stamp}</small><p>${esc(entry.content)}</p></div>`
      const user = entry.role === "user"
      const avatar = user ? '<span class="ops-user-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 7 0 0 1 16 0"/></svg></span>' : '<span class="app-icon" aria-hidden="true"></span>'
      const label = [entry.thinking && "思考过程", entry.calls && `${entry.calls} 次工具调用`].filter(Boolean).join(" · ")
      const steps = label ? `<details class="ops-process"><summary>${label}</summary><div>${entry.steps.join("")}</div></details>` : ""
      const bubble = entry.content || !steps ? `<p class="ops-bubble">${esc(entry.content || "无文本内容")}</p>` : ""
      return `<article class="ops-message ${user ? "user" : "assistant"}">${avatar}
        <div class="ops-chat-text"><small><b>${user ? "用户" : "AI 助手"}</b>${stamp}</small>${steps}${bubble}</div>
      </article>`
    })
    .join("")
}

export function agentDetail(view, t, { esc, when, icon, flag }) {
  const button = (op, title, style = "") => `<button class="button ${style}" data-op="${op}">${title}</button>`
  const section = (title, html) => `<section class="ops-section"><h3>${title}</h3>${html}</section>`
  const text = content => `<div class="ops-text">${esc(content)}</div>`
  const tags = list => `<div class="ops-chips">${list.map(name => `<span class="ops-tool">${esc(name)}</span>`).join("")}</div>`
  const title = `<h2>${esc(t.prompt)}</h2><small>${esc(t.subtitle)}</small>`
  if (view === "sessions") {
    const messages = sessionMessages(t.messages, esc, when)
    const pager = `<div class="ops-pager"><span>${t.offset ? button("newer", "更新消息") : ""}</span><span>${t.more ? button("older", "更早消息") : ""}</span></div>`
    const summary = !t.history && t.summary ? `<details class="ops-summary"><summary>${icon("sessions")}压缩摘要</summary>${text(t.summary)}</details>` : ""
    return `<header class="ops-chat-head">
        <div>${title}</div>
        <div class="ops-gauge"><div><span>最近窗口用量</span><b>${t.tokens ? t.tokens.toLocaleString() : "暂无统计"}${t.limit ? " / " + t.limit.toLocaleString() + " Token" : " · 压缩关闭"}</b></div>${t.limit ? `<i><b style="width:${Math.min(100, (t.tokens / t.limit) * 100)}%"></b></i>` : ""}</div>
      </header>
      <div class="ops-actions">${button("context", "上下文", t.history ? "" : "primary")}${button("history", "完整历史", t.history ? "primary" : "")}${button("clear", "清理会话", "danger")}</div>
      <section class="ops-chat" aria-label="${t.history ? "历史消息" : "窗口消息"}">
        ${summary}${t.more || t.offset ? pager : ""}${messages || text("暂无消息")}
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
  return header + `<div class="ops-actions">${t.status !== "syncing" ? button("reconnect", "重新连接", "primary") : ""}<button class="button" data-setting="mcp.servers">服务配置</button></div>` + (t.error ? section("连接信息", text(t.error)) : "") + section("已注册工具", t.tools.length ? tags(t.tools) : text("暂未加载工具"))
}

export async function agentAction(view, t, op, { api, toast, esc, openForm, confirmDialog, query, data }) {
  const send = values => api("/" + view, { method: "POST", body: { action: op, id: t.id, revision: t.revision, ...values } })
  if (view === "sessions") {
    if (op === "clear") {
      if (!(await confirmDialog("清理个人会话？", "将删除机器人 " + t.self_id + " 与用户 " + t.user_id + " 的个人窗口与历史，无法撤销。群聊窗口、记忆便签、故事与后台任务将保留。", "清理会话"))) return
      await send({ self_id: t.self_id, user_id: t.user_id, lastId: t.lastId })
      query("")
      toast("已清理个人会话")
    } else {
      const offset = op === "older" ? t.offset + 30 : op === "newer" ? Math.max(0, t.offset - 30) : 0
      const history = ["older", "newer"].includes(op) ? t.history : op === "history"
      query("&history=" + Number(history) + "&offset=" + offset)
    }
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
