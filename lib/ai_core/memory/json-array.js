/** 从模型输出中提取 JSON 数组，容忍代码块包裹、前后说明与尾逗号 */
export function parseJsonArray(text) {
  const raw = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim()
  const start = raw.indexOf("[")
  const end = raw.lastIndexOf("]")
  if (start < 0 || end <= start) {
    try {
      const value = JSON.parse(raw)
      if (value && typeof value === "object" && !Array.isArray(value)) return [value]
    } catch {}
    return null
  }
  const body = raw.slice(start, end + 1)
  try {
    const list = JSON.parse(body)
    return Array.isArray(list) ? list : null
  } catch {
    try {
      const list = JSON.parse(body.replace(/,\s*([\]}])/g, "$1"))
      return Array.isArray(list) ? list : null
    } catch {
      return null
    }
  }
}
