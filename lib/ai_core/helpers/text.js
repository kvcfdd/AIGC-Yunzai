/** 文本截断；超出上限时保留前 limit 个字符并追加 ... */
export function truncateText(text, limit) {
  const value = String(text ?? "")
  return value.length > limit ? `${value.slice(0, limit)}...` : value
}
