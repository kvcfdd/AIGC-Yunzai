import { enterCards, reduceMotion } from "./motion.js"

// 每一行对应一张卡片。对象配置沿用自身的标题与说明，未列出的新配置仍由通用表单展示。
export const aigcGroups = [
  {
    label: "基础",
    sections: [["消息接入", "enable", "private_chat_enable", "reply_on_bare_at", "group_whitelist", "qq_blacklist", "prefix_filter"], ["对话与回复", "group_history_enable", "private_history_enable", "auto_split_max_chars", "show_thinking", "system_prompt"], "proactive_group_chat"],
  },
  {
    label: "模型",
    sections: [["模型配置", "model_config", "adapter", "proxy", "models"], "multimodal"],
  },
  {
    label: "智能体",
    sections: [["前台对话", "max_tool_rounds", "front_context_window_k", "front_tools", "front_skills"], ["任务分配", "subagents"], "worker", "search", "mcp"],
  },
  { label: "记忆与知识", sections: ["memory", "knowledge", "embeddings"] },
  { label: "语音", sections: ["voice", "transcription"] },
]

const nav = document.querySelector("#form-nav")
const categories = document.querySelector("#form-categories")
const changes = document.querySelector("#form-changes")
const search = document.querySelector("#field-search")
const summary = document.querySelector("#filter-summary")
const jump = document.querySelector("#section-jump")
const toolbar = nav.closest(".toolbar")
let category = ""
let modifiedOnly = false
let sections = []

// 只索引字段元信息，避免搜索结果泄露密钥、提示词或其他用户填写的值。
function indexField(row, prefix) {
  const info = row.querySelector(":scope > .field-info")
  const path = row.dataset.field || row.dataset.key
  const label = info?.querySelector("label")?.firstChild?.textContent || ""
  const text = [prefix, path, label, info?.querySelector("p")?.textContent].join(" ").toLowerCase()
  const children = [...row.querySelectorAll(".array-field")].map(field => indexField(field, [prefix, label].join(" ")))
  return { row, text, path, children }
}

function matches(text, words) {
  return words.every(word => text.includes(word))
}

function showDetails(details, expanded) {
  if (expanded && !details.open) {
    details.dataset.autoOpen = "true"
    details.open = true
  } else if (!expanded && details.dataset.autoOpen) {
    details.open = false
    delete details.dataset.autoOpen
  }
}

function filterField({ row, text, children }, words) {
  // 整组增删时展示完整列表，单独改值时只展开改动过的字段。
  const review = modifiedOnly && children.length && row.querySelector(".array-field[data-edited]")
  const direct = !review && matches(text, words)
  let nested = false
  for (const child of children) {
    child.row.hidden = review ? !child.row.hasAttribute("data-edited") : !direct && !matches(child.text, words)
    if (!child.row.hidden) nested = true
  }
  if (children.length) {
    for (const item of row.querySelectorAll(".array-item")) {
      item.hidden = !direct && !item.querySelector(".array-field:not([hidden])")
      showDetails(item, !direct && !item.hidden)
    }
    for (const group of row.querySelectorAll(".array-subgroup")) group.hidden = !group.querySelector(".array-field:not([hidden])")
    row.classList.toggle("nested-match", !direct && nested)
  }
  return direct || nested
}

// 下划线属于滚动容器，切换时只改变目标几何位置，CSS 会从中途位置继续过渡。
function alignCategory() {
  const selected = categories.querySelector('[aria-pressed="true"]')
  if (!selected || !categories.clientWidth) return
  const x = selected.offsetLeft
  const scale = selected.offsetWidth / 32
  categories.style.setProperty("--tab-transform", `translateX(${x}px) scaleX(${scale})`)
}
new ResizeObserver(alignCategory).observe(categories)

function applyFilter() {
  const words = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const searching = words.length > 0
  nav.classList.toggle("has-query", searching)
  for (const button of categories.children) button.setAttribute("aria-pressed", String(!modifiedOnly && button.dataset.category === (searching ? "" : category)))
  changes.setAttribute("aria-pressed", String(modifiedOnly))
  changes.title = modifiedOnly ? "返回原分类" : "只看已修改的配置"
  let count = 0
  for (const { card, fields } of sections) {
    const include = searching || modifiedOnly || !category || card.dataset.category === category
    for (const field of fields) {
      const match = filterField(field, words)
      field.row.hidden = !include || !match || (modifiedOnly && !field.row.classList.contains("modified"))
      if (!field.row.hidden) count++
    }
    for (const group of card.querySelectorAll(".subgroup")) group.hidden = !group.querySelector("[data-field]:not([hidden])")
    card.hidden = !include || (fields.length ? fields.every(field => field.row.hidden) : searching || modifiedOnly)
    if (card.matches("details")) showDetails(card, !card.hidden && (searching || modifiedOnly))
  }
  alignCategory()
  summary.hidden = !searching && !modifiedOnly
  if (!summary.hidden) summary.querySelector("span").textContent = modifiedOnly ? `已修改 ${count} 项` : count ? `找到 ${count} 项配置` : "没有匹配的配置项，试试其他关键词"
}

function selectCategory(label = "") {
  category = label
  modifiedOnly = false
  search.value = ""
  nav.classList.remove("search-open")
  applyFilter()
  window.scrollTo(0, 0)
  categories.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduceMotion() ? "instant" : "smooth" })
}

export function revealSetting(target) {
  const card = target.closest(".card")
  if (!card) return
  if (!nav.hidden) selectCategory(card.dataset.category || "")
  for (let node = target; node; node = node.parentElement) if (node.matches("details")) node.open = true
  const row = target.closest(".field")
  const field = row && row !== card.querySelector(".field") ? row : card
  window.scrollTo({ top: field.getBoundingClientRect().top + window.scrollY - toolbar.offsetHeight - 12, behavior: "instant" })
  if (target.matches("input,textarea,select")) target.focus({ preventScroll: true })
}

export function updateModified(dirty) {
  if (nav.hidden) return
  let count = 0
  for (const { fields } of sections) {
    for (const { row, path } of fields) {
      const modified = dirty.has(path)
      row.classList.toggle("modified", modified)
      if (modified) count++
    }
  }
  changes.hidden = !count
  changes.textContent = `已改 ${count} 项`
  if (modifiedOnly) {
    if (!count) modifiedOnly = false
    applyFilter()
  }
}

export function resetFormNavigation() {
  search.value = ""
  category = ""
  modifiedOnly = false
  nav.classList.remove("search-open")
}

export function showFormNavigation(enabled, dirty) {
  nav.hidden = true
  changes.hidden = true
  summary.hidden = true
  jump.hidden = true
  toolbar.classList.remove("has-form")
  sections = []
  if (!enabled) return
  for (const card of document.querySelectorAll("#content > .card")) {
    const title = card.querySelector(":scope > .card-head h2")?.textContent
    if (!title) continue
    const prefix = [card.dataset.category, title].join(" ")
    const fields = [...card.querySelectorAll("[data-field]")].map(row => indexField(row, prefix))
    sections.push({ card, title, fields })
  }
  jump.hidden = sections.length < 3
  if (!jump.hidden) jump.replaceChildren(new Option("跳转分区", ""), ...sections.map(({ title }, index) => new Option(title, String(index))))
  // 自定义编辑器（如喵喵帮助）保留分区跳转，只有标准表单启用字段过滤。
  if (!sections.some(({ fields }) => fields.length)) return
  nav.hidden = false
  toolbar.classList.add("has-form")
  const labels = [...new Set(sections.map(({ card }) => card.dataset.category).filter(Boolean))]
  categories.replaceChildren()
  if (labels.length) {
    for (const label of ["", ...labels]) {
      const button = document.createElement("button")
      button.type = "button"
      button.dataset.category = label
      button.textContent = label || "全部"
      categories.append(button)
    }
  }
  updateModified(dirty)
  applyFilter()
}

export function focusFieldSearch() {
  if (nav.hidden) return false
  nav.classList.add("search-open")
  search.focus()
  search.select()
  return true
}

jump.addEventListener("change", () => {
  const target = sections[jump.value]
  if (target) revealSetting(target.card)
  jump.value = ""
})
categories.addEventListener("click", event => {
  const button = event.target.closest("[data-category]")
  if (!button) return
  const previous = categories.querySelector('[aria-pressed="true"]')
  const direction = previous && previous !== button ? Math.sign(button.offsetLeft - previous.offsetLeft) : 0
  selectCategory(button.dataset.category)
  if (direction)
    enterCards(
      sections.map(({ card }) => card),
      direction,
    )
})
changes.addEventListener("click", () => {
  modifiedOnly = !modifiedOnly
  search.value = ""
  nav.classList.remove("search-open")
  applyFilter()
  window.scrollTo(0, 0)
})
summary.querySelector("button").addEventListener("click", () => selectCategory())
document.querySelector("#field-search-open").addEventListener("click", focusFieldSearch)
document.querySelector("#field-search-clear").addEventListener("click", () => selectCategory(category))
search.addEventListener("input", () => {
  modifiedOnly = false
  applyFilter()
  window.scrollTo(0, 0)
})
search.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.isComposing) {
    event.preventDefault()
    selectCategory(category)
    search.blur()
  }
})
