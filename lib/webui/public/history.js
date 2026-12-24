// 对齐相邻修改后的相同行，只展示变化片段，限制长文件的预览开销。
function differences(current, previous, esc) {
  const a = current.split(/\r?\n/),
    b = previous.split(/\r?\n/)
  let i = 0,
    j = 0
  const lines = []
  function add(type, n, text) {
    lines.push(`<div class="${type}"><span>${n}</span><b>${type === "removed" ? "−" : "+"}</b>${esc(text.slice(0, 500))}${text.length > 500 ? "…" : ""}</div>`)
  }
  while (i < a.length || j < b.length) {
    if (lines.length >= 150) {
      lines.push("<p>预览已截断，载入草稿后可查看全部内容</p>")
      break
    }
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    const nextA = b.indexOf(a[i], j + 1)
    const nextB = a.indexOf(b[j], i + 1)
    if (j >= b.length || (nextB !== -1 && (nextA === -1 || nextB - i <= nextA - j))) add("removed", i + 1, a[i++])
    else if (i >= a.length || nextA !== -1) add("added", j + 1, b[j++])
    else {
      add("removed", i + 1, a[i++])
      add("added", j + 1, b[j++])
    }
  }
  return lines.join("")
}

export function showHistory(name, { api, esc, restore }) {
  const dialog = document.createElement("dialog")
  dialog.className = "ops-modal config-history"
  dialog.setAttribute("aria-label", "配置历史")
  dialog.innerHTML = `<form method="dialog"><h2>配置历史</h2>
 <small>进程内保留最近 20 次保存前的 YAML，重启后清空。恢复时先载入草稿，保存后才会写入文件。</small>
 <select class="input" aria-label="选择历史版本" hidden></select>
 <small hidden class="diff-caption">恢复预览　<span>− 当前内容</span>　<b>+ 历史内容</b></small>
 <div class="version-diff mono">正在读取历史…</div>
 <footer><button class="button">关闭</button><button class="button primary" type="button" disabled>载入草稿</button></footer></form>`
  document.body.append(dialog)
  const select = dialog.querySelector("select")
  const preview = dialog.querySelector(".version-diff")
  const caption = dialog.querySelector(".diff-caption")
  const apply = dialog.querySelector(".primary")
  let version,
    seq = 0
  async function load() {
    const id = ++seq
    apply.disabled = true
    try {
      const data = await api("/config/history?name=" + encodeURIComponent(name) + "&id=" + select.value)
      if (id !== seq || !dialog.open) return
      version = data
      if (!data.versions.length) {
        preview.textContent = "这份配置还没有保存记录"
        return
      }
      select.replaceChildren(...data.versions.map(v => new Option(new Date(v.at).toLocaleString("zh-CN") + " · " + v.mode + "保存前", v.id, false, v.id === select.value)))
      select.hidden = caption.hidden = false
      const diff = differences(data.current.content, data.content, esc)
      preview.innerHTML = diff || "与当前文件一致"
      preview.scrollTop = 0
      apply.disabled = !diff
    } catch (err) {
      if (id === seq) preview.textContent = err.message
    }
  }
  select.onchange = load
  apply.onclick = () => {
    dialog.close()
    restore(version)
  }
  dialog.onclose = () => dialog.remove()
  dialog.showModal()
  load()
}
