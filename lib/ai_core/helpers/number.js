/** 数值解析与钳制 — 配置项统一按整数/浮点/0-1 范围处理 */

export function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

export function clampFloat(value, fallback, min, max) {
  const n = Number.parseFloat(value)
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

export function clamp01(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : 0
}
