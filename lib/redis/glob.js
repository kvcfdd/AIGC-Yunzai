/** Redis glob 匹配 —— 用于 keys() 与 scan() 的 MATCH 模式
 *  支持 * ? [abc] [^abc] 与 \ 转义，与 Redis 的 stringmatchlen 语义一致
 */

const BS = String.fromCharCode(92)
const SPECIAL = ".*+?^${}()|[]/-" + BS
const escapeRe = s => [...s].map(ch => (SPECIAL.includes(ch) ? BS + ch : ch)).join("")

export function globToRe(glob) {
  let re = "^"
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]

    if (c === BS && i + 1 < glob.length) {
      re += escapeRe(glob[++i])
      continue
    }
    if (c === "*") {
      while (glob[i + 1] === "*") i++
      re += ".*"
      continue
    }
    if (c === "?") {
      re += "."
      continue
    }
    if (c === "[") {
      let j = i + 1
      let neg = false
      let cls = ""
      if (glob[j] === "^") {
        neg = true
        j++
      }
      for (; j < glob.length && glob[j] !== "]"; j++) cls += (glob[j] === BS || glob[j] === "^" || glob[j] === "]" ? BS : "") + glob[j]
      if (j >= glob.length) {
        re += `${BS}[`
        continue
      }
      re += `[${neg ? "^" : ""}${cls}]`
      i = j
      continue
    }
    re += escapeRe(c)
  }
  return new RegExp(`${re}$`, "s")
}

export function globPrefix(glob) {
  let prefix = ""
  for (let i = 0; i < glob.length; i++) {
    if ("*?[".includes(glob[i])) break
    if (glob[i] === BS && i + 1 < glob.length) i++
    prefix += glob[i]
  }
  return prefix
}

export function prefixEnd(prefix) {
  const chars = Array.from(prefix)
  while (chars.length) {
    const code = chars.pop().codePointAt(0)
    if (code < 0x10ffff) return chars.join("") + String.fromCodePoint(code === 0xd7ff ? 0xe000 : code + 1)
  }
  return null
}
