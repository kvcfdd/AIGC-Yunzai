const levels = ["TRACE", "DEBUG", "INFO", "MARK", "WARN", "ERROR", "FATAL"]
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 })
const storageKey = "yunzai-log-levels"

function logRow(record) {
  const row = document.createElement("div")
  row.className = "log-row"
  row.dataset.level = record.level
  const time = document.createElement("time")
  time.textContent = timeFormat.format(record.time)
  const level = document.createElement("b")
  level.textContent = record.level
  const message = document.createElement("span")
  message.textContent = record.message
  row.append(time, level, message)
  return row
}

export function showLogs(root, api, showLogin) {
  root.innerHTML = `
    <section class="card log-panel">
      <div class="log-tools">
        <div class="log-status" role="status"><strong id="log-connection">连接中</strong><span id="log-count"></span></div>
        <label class="log-search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/></svg>
          <input type="search" id="log-search" placeholder="搜索日志内容" aria-label="搜索日志内容" autocomplete="off" spellcheck="false" />
        </label>
        <button type="button" class="button" id="log-pause" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg><span>暂停</span></button>
        <button type="button" class="button" id="log-clear" title="仅清空当前页面的日志"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>清屏</button>
      </div>
      <div class="log-levels" role="group" aria-label="日志等级，可多选">
        <button type="button" data-level="">全部</button>
        ${levels.map(level => `<button type="button" data-level="${level}">${level}</button>`).join("")}
      </div>
      <div class="log-viewport">
        <div id="log-list" tabindex="0" role="region" aria-label="日志内容"></div>
        <p id="log-empty"></p>
        <button type="button" class="button" id="log-latest" hidden>↓ 回到最新</button>
      </div>
    </section>`
  const find = selector => root.querySelector(selector)
  const list = find("#log-list")
  const search = find("#log-search")
  const pause = find("#log-pause")
  const status = find("#log-connection")
  const latest = find("#log-latest")
  const empty = find("#log-empty")
  const filters = find(".log-levels")
  const records = []
  let frozen = null
  let selected = new Set()
  try {
    selected = new Set(JSON.parse(localStorage.getItem(storageKey) || "[]").filter(level => levels.includes(level)))
  } catch {}

  function matches(record) {
    return (!selected.size || selected.has(record.level)) && (!search.value || record.message.toLowerCase().includes(search.value.trim().toLowerCase()))
  }

  function atBottom() {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 24
  }

  function updateCount() {
    const total = (frozen || records).length
    const count = list.childElementCount
    find("#log-count").textContent = count === total ? `${count} 条` : `${count} / ${total} 条`
    empty.hidden = count > 0
    empty.textContent = total ? "没有符合筛选条件的日志" : frozen ? "已暂停显示" : "等待新日志…"
  }

  function redraw() {
    for (const button of filters.children) button.setAttribute("aria-pressed", button.dataset.level ? selected.has(button.dataset.level) : !selected.size)
    list.replaceChildren(...(frozen || records).filter(matches).map(logRow))
    list.scrollTop = list.scrollHeight
    latest.hidden = true
    updateCount()
  }

  filters.onclick = event => {
    const level = event.target.closest("button")?.dataset.level
    if (level === undefined) return
    if (!level) selected.clear()
    else if (selected.has(level)) selected.delete(level)
    else selected.add(level)
    if (selected.size === levels.length) selected.clear()
    try {
      localStorage.setItem(storageKey, JSON.stringify([...selected]))
    } catch {}
    redraw()
  }
  search.oninput = redraw
  list.onscroll = () => (latest.hidden = atBottom())
  latest.onclick = () => (list.scrollTop = list.scrollHeight)
  pause.onclick = () => {
    frozen = frozen ? null : records.slice()
    pause.setAttribute("aria-pressed", !!frozen)
    pause.querySelector("span").textContent = frozen ? "继续" : "暂停"
    pause.querySelector("path").setAttribute("d", frozen ? "m7 4 13 8-13 8Z" : "M8 5v14M16 5v14")
    if (frozen) updateCount()
    else redraw()
  }
  find("#log-clear").onclick = () => {
    records.length = 0
    if (frozen) frozen = []
    redraw()
  }

  // 只追加本批命中的行，用户向上翻阅时保持阅读位置。
  function append(batch) {
    const follow = atBottom()
    const fragment = document.createDocumentFragment()
    for (const record of batch) {
      records.push(record)
      if (!frozen && matches(record)) fragment.append(logRow(record))
    }
    list.append(fragment)
    const removed = records.splice(0, Math.max(0, records.length - 500))
    if (frozen) return
    for (const record of removed) if (matches(record)) list.firstElementChild?.remove()
    if (follow) list.scrollTop = list.scrollHeight
    latest.hidden = atBottom()
    updateCount()
  }

  let source, retry
  let cursor = ""
  function connect() {
    source = new EventSource(api + "/logs" + (cursor ? "?after=" + encodeURIComponent(cursor) : ""))
    source.onopen = () => {
      status.textContent = "已连接"
      status.classList.add("connected")
    }
    source.onmessage = event => {
      cursor = event.lastEventId
      append(JSON.parse(event.data))
    }
    const expired = () => showLogin("会话已过期，请重新登录")
    source.addEventListener("expired", expired)
    source.onerror = async () => {
      status.classList.remove("connected")
      status.textContent = "重连中"
      // 浏览器放弃自动重连时，先区分会话过期和服务暂时不可用。
      if (source.readyState !== EventSource.CLOSED) return
      const session = await fetch(api + "/session", { signal: AbortSignal.timeout(4000) })
        .then(res => res.json())
        .catch(() => null)
      if (!list.isConnected) return
      if (session?.authenticated === false) return expired()
      retry = setTimeout(connect, 3000)
    }
  }
  redraw()
  connect()
  return () => {
    clearTimeout(retry)
    source.close()
    root.replaceChildren()
  }
}
