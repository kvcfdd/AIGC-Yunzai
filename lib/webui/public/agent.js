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
  const roles = { user: "用户", assistant: "助手", tool: "工具", system: "系统" }
  function toolCard(name, input, result) {
    const status = result?.failed ? '<span class="ops-flag failed">执行失败</span>' : ""
    const args = input == null ? "" : `<div>调用输入</div><pre>${esc(formatInput(input))}</pre>`
    const output = result ? `<div>工具结果</div><p>${esc(result.content || "无文本结果")}</p>` : ""
    return `<details class="ops-call" open><summary><code>${esc(name || "工具")}</code>${status}</summary>${args}${output}</details>`
  }
  const rendered = new Set()
  return messages
    .map((m, i) => {
      if (rendered.has(m)) return ""
      let body = m.content ? `<p>${esc(m.content)}</p>` : ""
      if (m.role === "tool") body = toolCard(m.tool, m.input, m)
      if (m.calls?.length) {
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
          body += toolCard(call.name, call.arguments, result)
        }
      }
      return `<article class="ops-message"><small><span>第 ${m.turn} 轮 · ${roles[m.role] || "消息"}${m.calls?.length ? " · " + m.calls.length + " 次调用" : ""}</span>${when(m.created_at)}</small>${body || "<p>无文本内容</p>"}</article>`
    })
    .join("")
}

export function agentDetail(view, t, { esc, when, icon, flag }) {
  const button = (op, title, style = "") => `<button class="button ${style}" data-op="${op}">${title}</button>`
  const section = (title, html) => `<section class="ops-section"><h3>${title}</h3>${html}</section>`
  const text = content => `<div class="ops-text">${esc(content)}</div>`
  const tags = list => `<div class="ops-chips">${list.map(name => `<span class="ops-tool">${esc(name)}</span>`).join("")}</div>`
  const header = `<header><div class="ops-caption">${icon(view)}${esc(t.tag || "个人会话")}${flag(t)}</div><h2>${esc(t.prompt)}</h2><small>${esc(t.subtitle)}</small></header>`
  if (view === "sessions") {
    const messages = sessionMessages(t.messages, esc, when)
    const pager = `<div class="ops-pager"><span>${t.offset ? button("newer", "更新消息") : ""}</span><span>${t.more ? button("older", "更早消息") : ""}</span></div>`
    return (
      header +
      `<div class="ops-gauge"><div><span>最近一次窗口用量</span><b>${t.tokens ? t.tokens.toLocaleString() : "暂无统计"}${t.limit ? " / " + t.limit.toLocaleString() + " Token" : " · 压缩关闭"}</b></div>${t.limit ? `<i><b style="width:${Math.min(100, (t.tokens / t.limit) * 100)}%"></b></i>` : ""}</div>
      <div class="ops-actions">${button("context", "上下文", t.history ? "" : "primary")}${button("history", "完整历史", t.history ? "primary" : "")}${button("clear", "清理会话", "danger")}</div>` +
      (!t.history && t.summary ? section("压缩摘要", text(t.summary)) : "") +
      section(t.history ? "历史消息" : "窗口消息", (t.more || t.offset ? pager : "") + (messages || text("暂无消息")))
    )
  }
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
