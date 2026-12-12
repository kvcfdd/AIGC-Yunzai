/** LLM 周边服务商配置的通用处理：对象判断、一层深合并与 URL 拼接 */

export function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** 一层深合并：headers 等对象与默认值合并，其余字段直接覆盖 */
export function mergeConfig(defaults, layer) {
  const out = { ...(defaults || {}) }
  for (const [key, value] of Object.entries(layer || {})) {
    const base = out[key]
    out[key] = isObject(value) && isObject(base) ? { ...base, ...value } : value
  }
  return out
}

/** 拼接 URL 路径，去掉 base 末尾多余斜杠 */
export function joinURL(base, suffix) {
  return `${String(base || "").replace(/\/+$/, "")}${suffix}`
}
