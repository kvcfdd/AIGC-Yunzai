import assert from "node:assert/strict"
import express from "express"
import browser from "../../lib/renderer/browser.js"

// 只提供静态页面和固定数据，不连接 Bot 或读写使用中的配置。
globalThis.logger = { ...console, mark: console.log }
const app = express()
const configs = [
  { name: "core:aigc", label: "AI 配置", effective: { enable: true, system_prompt: "测试内容", model_config: "test", max_tool_rounds: 30, subagents: [{ name: "web", prompt: "查询", background: false }] } },
  { name: "core:group", label: "群配置", effective: { default: { groupCD: 10, onlyReplyAt: 1 } } },
].map(item => ({ ...item, group: "core", types: {}, comments: {}, file: item.name.slice(5) + ".yaml" }))
const series = Array.from({ length: 7 }, (_, i) => ({ date: "2026-01-0" + (i + 1), received: [22, 30, 11, 16, 28, 18, 37][i], sent: 9 + i, channels: { main: { input: 10 + i * 3, output: 8 } } }))
const bot = { nickname: "云崽", avatar: "/yunzai/unused-avatar.png" }
const system = { bot, online: true, version: "3.3.0", node: "24.0", uptime: { process: 9320, system: 10321 } }
app.use("/yunzai", express.static("lib/webui/public"))
app.get("/yunzai/api/session", (_, res) => res.json({ authenticated: false, bot }))
app.post("/yunzai/api/login", (_, res) => res.json({ ok: true }))
app.get("/yunzai/api/state", (_, res) => res.json({ system, plugins: [], configs }))
app.get("/yunzai/api/dashboard", (_, res) => res.json({ system, messages: { series, totals: { received: 162, sent: 84 } }, tokens: { series, channels: [{ channel: "main", total: 189 }], totals: { input: 133, output: 56 } } }))
app.get("/yunzai/api/raw", (_, res) => res.json({ content: "enable: true" }))
app.get("/yunzai/api/kb", (_, res) => res.json({ kbs: [] }))
app.get("/yunzai/api/memory", (_, res) => res.json({}))
app.get("/yunzai/api/config", (req, res) => res.json({ config: configs.find(item => item.name === req.query.name) }))
const server = app.listen(0, "127.0.0.1")
try {
  await browser.runTask(async () => {
    const page = await (await browser.getBrowser()).newPage({ viewport: { width: 1360, height: 910 } })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on("pageerror", e => {
      errors.push(e.message)
      console.error(e)
    })
    const click = selector => page.locator(selector).first().click()
    const checkThemeSweep = async (theme, layer, direction) => {
      const sweep = await page.evaluate(async () => {
        document.querySelector("[data-theme-toggle]").click()
        const transition = document.activeViewTransition
        await transition.ready
        const wave = document.getAnimations().find(animation => animation.animationName === "theme-reveal")
        const result = [document.documentElement.dataset.theme, wave.effect.pseudoElement, wave.effect.getTiming().direction]
        await transition.finished
        return result
      })
      assert.deepEqual(sweep, [theme, `::view-transition-${layer}(root)`, direction])
    }
    const assertThemeButton = async () => {
      const button = page.locator("[data-theme-toggle]")
      assert.equal(await button.count(), 1)
      assert.ok(await button.isVisible())
      assert.ok(await button.evaluate(node => {
        const box = node.getBoundingClientRect()
        return box.right <= innerWidth && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      }))
    }
    const wait = selector => page.waitForSelector(selector)
    const settle = () =>
      page.evaluate(() =>
        Promise.allSettled(
          document
            .getAnimations()
            .filter(a => a.effect.getTiming().iterations === 1)
            .map(a => a.finished),
        ).then(() => true),
      )
    await page.addInitScript(() => {
      window.motion = []
      for (const name of ["animationstart", "transitionstart"]) document.addEventListener(name, e => window.motion.push(e.animationName || e.propertyName))
    })
    await page.goto("http://127.0.0.1:" + server.address().port + "/yunzai/")
    const assertIcon = async selector => {
      const icon = page.locator(selector)
      assert.equal(await icon.locator("img").count(), 0)
      const background = await icon.evaluate(el => getComputedStyle(el).backgroundImage)
      assert.match(background, /\/yunzai\/mark\.svg/)
      assert.ok(background.includes(await page.locator('link[rel="icon"]').getAttribute("href")))
    }
    await wait("#login-key")
    await assertIcon(".gate .app-icon")
    assert.equal(await page.locator(".gate-head h1").textContent(), bot.nickname)
    await page.fill("#login-key", "offline")
    await click(".login-submit")
    await wait(".dash-chart circle")
    await assertIcon(".brand .app-icon")
    await assertThemeButton()
    assert.equal(await page.locator("#brand-subtitle").textContent(), bot.nickname)
    assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").some(r => r.name.endsWith("/unused-avatar.png"))), false)
    await settle()
    assert.ok(await page.evaluate(() => ["dash-enter", "dash-grow", "dash-draw"].every(name => window.motion.includes(name))))
    if (process.env.MOTION_PREVIEW) await page.screenshot({ path: "temp/motion-home.png" })
    assert.equal(await page.locator(".dashboard [data-power]").count(), 0)
    await click("#sidebar-foot #power-toggle")
    assert.equal(await page.locator("#power-menu button:visible").count(), 3)
    assert.ok(await page.isDisabled('[data-power="start"]'))
    await page.keyboard.press("ArrowDown")
    assert.equal(await page.locator(":focus").getAttribute("data-power"), "restart")
    await page.keyboard.press("Escape")
    assert.ok(await page.locator("#power-toggle:focus[aria-expanded=false]").isVisible())
    await click("#power-toggle")
    await click("#dash-refresh")
    assert.ok(await page.isHidden("#power-menu"))
    await wait(".dash-update")
    await click('[data-dash-days="30"]')
    await wait('#dash-results[aria-busy="false"]')
    assert.ok(await page.evaluate(() => document.activeElement.matches('[data-dash-days="30"][aria-pressed="true"]')))
    await click('[data-name="core:aigc"]')
    await wait("#form-categories button")
    await page.evaluate(() => {
      for (const label of ["智能体", "模型", "基础"]) document.querySelector(`button[data-category="${label}"]`).click()
    })
    await click('button[data-category="智能体"]')
    await click(".array-item summary")
    await settle()
    assert.ok(await page.evaluate(() => {
      const nav = document.querySelector("#form-categories")
      const target = nav.querySelector('[aria-pressed="true"]')
      const matrix = new DOMMatrix(getComputedStyle(nav, "::after").transform)
      return Math.abs(matrix.e - target.offsetLeft) < 1 && Math.abs(matrix.a * 32 - target.offsetWidth) < 1
    }))
    await wait(".array-item-body")
    if (process.env.MOTION_PREVIEW) await page.screenshot({ path: "temp/motion-settings.png" })
    await click('button[data-category="基础"]')
    await click('[data-action="expand"]')
    await wait("#editor.open")
    await settle()
    assert.equal(await page.evaluate(() => document.activeElement.id), "editor-area")
    await page.keyboard.press("Escape")
    await page.waitForSelector("#editor", { state: "hidden" })
    await click('[data-mode="yaml"]')
    await wait("#raw-editor")
    await click('button[data-mode="form"]')
    await click('[data-action="logout"]')
    await wait("#dialog.open")
    await settle()
    // 在上一轮退场尚未结束时重新打开，旧动画的回调不能清空新内容。
    await page.evaluate(() => {
      document.querySelector('[data-dialog="cancel"]').click()
      document.querySelector('[data-action="logout"]').click()
    })
    await settle()
    assert.equal(await page.locator("#dialog.open .dialog-card").isVisible(), true)
    await click('[data-dialog="cancel"]')
    await page.waitForSelector("#dialog", { state: "hidden" })
    assert.equal(await page.locator("body.modal-open").count(), 0)
    await click("[data-theme-toggle]")
    await wait('html[data-theme="dark"]')
    await page.waitForFunction(() => window.motion.includes("theme-reveal"))
    await page.evaluate(() => {
      const button = document.querySelector("[data-theme-toggle]")
      button.click()
      button.click()
    })
    await page.waitForFunction(() => !document.activeViewTransition)
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark")
    await settle()
    await checkThemeSweep("light", "old", "reverse")
    await checkThemeSweep("dark", "new", "normal")
    const held = Promise.withResolvers()
    await page.route(
      "**/api/config?name=core%3Agroup",
      async route => {
        await held.promise
        await route.continue()
      },
      { times: 1 },
    )
    await click('[data-name="core:group"]')
    await wait(".main[data-loading]")
    await click("#kb-nav")
    await wait(".kb-page")
    held.resolve()
    await page.waitForFunction(() => !document.querySelector(".main[data-loading]"))
    await page.waitForLoadState("networkidle")
    await wait(".kb-page")
    await click("#memory-nav")
    await click('[data-name="core:group"]')
    await click(".section-head")
    await settle()
    await wait(".section-card[open] .card-body")
    for (const width of [320, 360, 390, 768, 820, 821, 1024, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await settle()
      await assertThemeButton()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await click("#sidebar-toggle")
    await settle()
    if (process.env.MOTION_PREVIEW) await page.screenshot({ path: "temp/motion-drawer.png" })
    await click("#home-nav")
    await settle()
    assert.equal(await page.locator("#sidebar-backdrop").isVisible(), false)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.ok(await page.evaluate(() => ["dash-refresh", "opacity", "transform"].every(name => window.motion.includes(name))))
    await click("#sidebar-toggle")
    await click('[data-name="core:aigc"]')
    await click('button[data-category="智能体"]')
    await click("#field-search-open")
    await settle()
    assert.ok(await page.evaluate(() => document.activeElement.id === "field-search" && document.activeElement.clientWidth > 200))
    await page.fill("#field-search", "model_config")
    await page.keyboard.press("Escape")
    await settle()
    assert.ok(await page.locator('button[data-category="智能体"][aria-pressed=true]').isVisible())
    await checkThemeSweep("light", "old", "reverse")
    await checkThemeSweep("dark", "new", "normal")
    await page.emulateMedia({ reducedMotion: "reduce" })
    await assertThemeButton()
    await click("[data-theme-toggle]")
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light")
    await click('button[data-category="基础"]')
    await click('button[data-category="智能体"]')
    await assertThemeButton()
    await settle()
    if (process.env.MOTION_PREVIEW) await page.screenshot({ path: "temp/motion-small.png" })
    await click(".array-item summary")
    assert.deepEqual(
      await page.evaluate(() =>
        document
          .getAnimations()
          .filter(a => a.effect.getComputedTiming().endTime > 1)
          .map(a => a.id || a.animationName || a.transitionProperty),
      ),
      [],
    )
    await page.setViewportSize({ width: 320, height: 700 })
    await page.fill('[data-field="max_tool_rounds"] input', "32")
    await wait("#form-changes")
    await assertThemeButton()
    assert.ok(await page.locator("#config-title").evaluate(node => node.scrollWidth <= node.clientWidth))
    if (process.env.MOTION_PREVIEW) await page.screenshot({ path: "temp/motion-dirty.png" })
    await page.setViewportSize({ width: 812, height: 375 })
    await click("#sidebar-toggle")
    await click("#power-toggle")
    const menu = await page.locator("#power-menu").boundingBox()
    const toggle = await page.locator("#power-toggle").boundingBox()
    assert.ok(menu.y >= 0 && menu.y + menu.height < toggle.y && toggle.y + toggle.height <= 375)
    await page.keyboard.press("Escape")
    assert.ok(await page.isHidden("#power-menu"))
    assert.ok(await page.isVisible("#sidebar-close"))
    await click("#power-toggle")
    await click('[data-power="stop"]')
    await click('[data-dialog="cancel"]')
    assert.ok(await page.isHidden("#power-menu"))
    assert.equal(await page.inputValue('[data-field="max_tool_rounds"] input'), "32")
    assert.deepEqual(errors, [])
    await page.close()
    console.log("WebUI motion OK")
  })
} catch (e) {
  console.error(e)
  process.exitCode = 1
} finally {
  server.close()
  await browser.idleRestart()
  process.exit(process.exitCode || 0)
}
