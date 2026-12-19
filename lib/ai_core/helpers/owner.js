/** 默认身份标识 */
export const DEFAULT_OWNER_LABEL = "bot_owner"

/** AI 可见的身份标识，由 aigc.owner_label 控制，不预设对话关系 */
export function ownerLabel(config) {
  const label = config?.aigc?.owner_label
  return typeof label === "string" && label.trim() ? label.trim() : DEFAULT_OWNER_LABEL
}
