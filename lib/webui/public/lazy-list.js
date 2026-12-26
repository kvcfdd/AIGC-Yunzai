// 接近末项时再创建下一批，支持横向、纵向列表和逐行生成的内容。
export function renderList(list, items, render = item => item, initial = 0) {
  const iterator = items[Symbol.iterator]()
  let index = 0
  const batch = 50
  const append = count => {
    const end = index + count
    let html = ""
    while (index < end) {
      const item = iterator.next()
      if (item.done) break
      html += render(item.value, index++)
    }
    list.insertAdjacentHTML("beforeend", html)
    return index === end && index !== items.length
  }
  list.replaceChildren()
  if (!append(typeof IntersectionObserver === "function" ? Math.max(batch, initial) : Infinity)) return
  const observer = new IntersectionObserver(
    entries => {
      if (!list.isConnected || !entries.some(entry => entry.isIntersecting && entry.target === list.lastElementChild)) return
      observer.disconnect()
      if (append(batch)) observer.observe(list.lastElementChild)
    },
    { rootMargin: "400px", scrollMargin: "400px" },
  )
  observer.observe(list.lastElementChild)
  return () => observer.disconnect()
}

// 续读成功后重新检查末尾位置，内容仍不足一屏就继续。失败时停在原处等待重试。
export function loadOnScroll(marker, load) {
  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          entries => {
            if (entries.some(entry => entry.isIntersecting)) read()
          },
          { rootMargin: "400px", scrollMargin: "400px" },
        )
      : null
  let stopped = false
  let busy = false
  function check() {
    if (marker.getBoundingClientRect().top <= window.innerHeight + 400) read()
  }
  function watch() {
    if (observer) observer.observe(marker)
    else {
      window.addEventListener("scroll", check, true)
      window.addEventListener("resize", check)
      check()
    }
  }
  function unwatch() {
    observer?.disconnect()
    window.removeEventListener("scroll", check, true)
    window.removeEventListener("resize", check)
  }
  async function read() {
    if (stopped || busy || !marker.isConnected) return
    busy = true
    unwatch()
    marker.textContent = "正在加载…"
    try {
      const more = await load()
      if (stopped || !marker.isConnected) return
      if (!more) return marker.remove()
      marker.textContent = ""
    } catch {
      if (stopped || !marker.isConnected) return
      marker.innerHTML = '<button type="button" class="inline-button">加载失败，点击重试</button>'
      marker.firstElementChild.onclick = read
      return
    } finally {
      busy = false
    }
    watch()
  }
  watch()
  return () => {
    stopped = true
    unwatch()
  }
}
