function rate(bucket) {
  return bucket?.input > 0 ? Math.min(100, Math.max(0, ((bucket.cacheHit || 0) * 100) / bucket.input)) : null
}

function chart(data, channel, esc, fmtNum) {
  const bucket = channel ? data.channels.find(c => c.channel === channel) : data.totals
  const hit = rate(bucket)
  if (hit == null) return '<div class="cache-empty">所选范围内暂无输入用量</div>'
  const days = data.series || []
  const bars = days
    .map(day => {
      const item = channel ? day.channels?.[channel] : day
      const pct = rate(item)
      const label = day.date + " · " + (pct == null ? "无输入" : pct.toFixed(1) + "% · 命中 " + fmtNum(item.cacheHit) + " / " + fmtNum(item.input))
      return `<button type="button" aria-label="${esc(label)}" data-day="${esc(label)}" class="cache-bar${pct == null ? " no-input" : ""}"><i style="height:${pct || 0}%"></i></button>`
    })
    .join("")
  return `<div class="cache-numbers"><div><strong>${hit.toFixed(1)}<small>%</small></strong>输入命中率</div><div><b>${fmtNum(bucket.cacheHit)}</b>命中 Token</div><div><b>${fmtNum(Math.max(0, bucket.input - (bucket.cacheHit || 0)))}</b>未命中 Token</div></div>
    <div class="cache-bars">${bars}</div>
    <div class="cache-dates"><span>${esc(days[0]?.date?.slice(5))}</span><span aria-live="polite">按输入量加权</span><span>${days.length > 1 ? esc(days.at(-1).date.slice(5)) : ""}</span></div>`
}

function ranks(items, esc, fmtNum) {
  if (!items?.length) return '<div class="cache-empty">暂无用量记录</div>'
  return items.map((item, i) => `<div class="rank-row"><span>${String(i + 1).padStart(2, "0")}</span><span>${esc(item.id)}</span><i><b style="width:${(100 * item.total) / (items[0].total || 1)}%"></b></i><strong>${fmtNum(item.total)}</strong></div>`).join("")
}

export function cachePanel(data, esc, channelInfo, fmtNum) {
  return `<div class="dash-grid cache-grid">
    <section class="card"><header class="card-head"><h2>缓存命中趋势</h2><select aria-label="选择缓存统计通道" class="ops-select" id="cache-channel"><option value="">全部通道</option>${(data.channels || []).map(row => `<option value="${esc(row.channel)}">${esc(channelInfo(row.channel).label)}</option>`).join("")}</select></header>
    <div id="cache-chart">${chart(data, "", esc, fmtNum)}</div></section>
    <section class="card"><header class="card-head"><h2>Token 用量排行</h2><div class="ops-switch"><button data-rank="users" aria-pressed="true">用户</button><button data-rank="groups" aria-pressed="false">群聊</button></div></header>
    <div id="cache-ranks">${ranks(data.users, esc, fmtNum)}</div></section>
  </div>`
}

export function bindCachePanel(root, data, esc, fmtNum) {
  const box = root.querySelector("#cache-chart")
  if (!box) return
  root.querySelector("#cache-channel").onchange = e => (box.innerHTML = chart(data, e.target.value, esc, fmtNum))
  const hint = e => {
    const label = box.querySelector("[aria-live]")
    if (label) label.textContent = e.target.closest("[data-day]")?.dataset.day || "按输入量加权"
  }
  box.onpointerover = box.onfocusin = hint
  box.onpointerleave = box.onfocusout = () => hint({ target: box })
  for (const button of root.querySelectorAll("[data-rank]"))
    button.onclick = () => {
      for (const item of button.parentElement.children) item.setAttribute("aria-pressed", item === button)
      root.querySelector("#cache-ranks").innerHTML = ranks(data[button.dataset.rank], esc, fmtNum)
    }
}
