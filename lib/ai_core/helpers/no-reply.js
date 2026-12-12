/** 静默输出标识；模型只输出该标识时不发送任何内容 */
export const NO_REPLY = "[NO_REPLY]"

/** 是否为本轮静默输出 */
export function isNoReply(text) {
  return (
    String(text ?? "")
      .trim()
      .toUpperCase() === NO_REPLY
  )
}
