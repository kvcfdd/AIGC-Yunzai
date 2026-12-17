const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)")
export const reduceMotion = () => motionPreference.matches

// 连续切页时从当前位置接续。只处理入场动画，不取消控件本身的过渡。
const entering = new Map()
motionPreference.addEventListener?.("change", () => {
  if (reduceMotion()) for (const effect of entering.values()) effect.cancel()
})

export function enter(node, { x = 0, y = 7, opacity = 0.48, duration = 300, delay = 0 } = {}) {
  if (!node || reduceMotion() || !node.animate) return
  const previous = entering.get(node)
  const start = { opacity, transform: `translate(${x}px, ${y}px)` }
  if (previous) {
    const current = getComputedStyle(node)
    start.opacity = current.opacity
    start.transform = current.transform
    delay = 0
    previous.cancel()
  }
  const effect = node.animate([start, { opacity: 1, transform: "none" }], {
    id: "page-in",
    duration,
    delay,
    fill: "backwards",
    easing: "cubic-bezier(.22, .8, .22, 1)",
  })
  entering.set(node, effect)
  effect.onfinish = effect.oncancel = () => {
    if (entering.get(node) === effect) entering.delete(node)
  }
}

// 长表单只让首屏的几个分区错开出现，后面的字段始终可直接滚动、定位和编辑。
export function enterCards(cards, direction = 0) {
  let index = 0
  for (const card of cards) {
    if (card.hidden) continue
    enter(card, { x: direction * 9, y: direction ? 0 : 8, delay: index * 28, duration: direction ? 250 : 310 })
    if (++index === 4) break
  }
}
