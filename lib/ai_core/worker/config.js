/** 后台任务配置 — 默认 YAML 与用户配置的 worker 块浅合并，补齐被用户配置整块覆盖的默认值 */
export function resolveWorkerConfig(config = {}) {
  let defaults = {}
  try {
    defaults = config?.getdefSet?.("aigc")?.worker || {}
  } catch {
    defaults = {}
  }
  return { ...defaults, ...(config?.aigc?.worker || {}) }
}
