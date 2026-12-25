import assert from "node:assert/strict"
import browser from "../../lib/renderer/browser.js"
import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
globalThis.logger = { info() {}, debug() {}, mark() {}, error: console.error, warn: console.warn }
const configs = ["aigc", "bot"].map(key => ({ group: "core", name: "core:" + key, file: "config/config/" + key + ".yaml", label: key === "aigc" ? "智能对话" : "机器人设置", core: true }))
const files = Object.fromEntries(configs.map(c => [c.name, fs.readFileSync("config/default_config/" + c.name.substring(5) + ".yaml", "utf8")]))
const conf = name => ({ ...configs.find(c => c.name === name), effective: YAML.parse(files[name]), types: {}, labels: {}, hints: {}, choices: {}, comments: {}, keyLabels: {}, keyComments: {}, keyChoices: {}, switchKeys: [], jsonKeys: [], cronKeys: [], typeHints: {}, limits: {}, keyLimits: {}, readonly: {} })
const state = { configs, power: "running", instance: 123, system: { online: true, version: "3.0.1", bot: { nickname: "测试机器人" } }, plugins: [], groups: [], bots: [], features: [], tools: [], skills: [] }
const now = Date.now()
const owner = { user_id: "10241024", self_id: "2077001", group_id: "812340", created_at: now - 193000, updated_at: now - 34500 }
const jobs = [
  {
    prompt: "整理本周项目进展与待办事项",
    kind: "worker",
    status: "running",
    phase: "model",
    maxRounds: 40,
    rounds: 12,
    actions: ["pause", "append", "cancel"],
    steps: [
      { step: "收集本周提交及任务记录", status: "completed", evidence: "已核对 14 条变更记录" },
      { step: "汇总各模块的完成情况", status: "in_progress" },
      { step: "生成周报并复核内容", status: "pending" },
    ],
    checks: ["read", "grep", "web_search", "read"].map((tool, i) => ({ tool, round: i + 1, ok: i !== 2 })),
    progress: { rounds: 12, context_tokens: 17040 },
  },
  { prompt: "检索最新的文档与发布记录", kind: "subagent", status: "running", maxRounds: 15, rounds: 9, phase: "tools", tools: ["web_search"], actions: ["cancel"] },
  { prompt: "帮我找找上次说的那个活动", kind: "front", status: "running", phase: "model", maxRounds: 30, rounds: 3, actions: ["cancel"] },
  { prompt: "核对周末出行安排", kind: "worker", status: "need_input", result_summary: "请确认出发时间。", actions: ["resume", "cancel"] },
  { prompt: "整理测试环境说明文档", kind: "worker", status: "paused", actions: ["resume", "cancel"] },
  { prompt: "更新群公告的内容", kind: "worker", status: "done", actions: ["resume"] },
  { prompt: "导出知识库清单", kind: "worker", status: "done", actions: ["resume"] },
  { prompt: "同步远程数据", kind: "worker", status: "failed", actions: ["resume"] },
].map((row, i) => ({ ...owner, ...row, id: "t_8cea2a39ab049c3a840" + i }))
const schedules = [
  { prompt: "每个工作日上午提醒查看项目进度", cron: "0 9 * * 1-5", next_run_at: now + 86400000, last_run_at: now - 800000 },
  { prompt: "提醒准备明天的会议", next_run_at: now + 7600000 },
  { prompt: "整理晚间通知", last_error: "投递失败", failures: 3, next_run_at: null },
].map((row, i) => ({ ...owner, ...row, id: i + 1 }))
const calls = []
let previous
const root = path.resolve("lib/webui/public")
const go = async () => {
  let solverInstalled = true
  let singleDay = false
  const instance = await browser.getBrowser()
  const page = await instance.newPage({ viewport: { width: 1390, height: 900 }, reducedMotion: "reduce" })
  try {
    const errors = []
    page.on("pageerror", err => {
      errors.push(err.message)
      console.log(err.stack)
    })
    page.setDefaultTimeout(5000)
    await page.route("**/*", async route => {
      const req = route.request(),
        u = new URL(req.url())
      if (u.hostname !== "localhost" || !u.pathname.startsWith("/yunzai/")) return route.abort()
      const key = u.pathname.slice(8)
      const name = u.searchParams.get("name")
      if (!key.startsWith("api/")) {
        const file = path.join(root, key || "index.html")
        return file.startsWith(root + path.sep) && fs.existsSync(file) ? route.fulfill({ path: file }) : route.abort()
      }
      let data = { ok: true }
      if (key === "api/session") data.authenticated = true
      if (key === "api/state") Object.assign(data, state)
      if (key === "api/config") data.config = conf(name)
      if (key === "api/power") Object.assign(data, { power: "running", instance: 123 })

      if (key === "api/dashboard") {
        const series = [20, 30, 72, 46, 77, 68, 85].map((x, i) => {
          const input = [12700, 11000, 23000, 15200, 24500, 17600, 15000][i]
          const subagent = { input: 2500, cacheHit: 20 * x, output: 350 }
          const main = { input: input - 2500, cacheHit: (x * input) / 100 - subagent.cacheHit, output: Math.floor(input * 0.21) }
          return { date: "2026-12-" + (18 + i), input, cacheHit: (input * x) / 100, output: main.output + 350, channels: { subagent, main } }
        })
        const sum = list => {
          const total = {}
          for (const k of ["input", "cacheHit", "output"]) total[k] = list.reduce((s, d) => s + d[k], 0)
          total.total = total.input + total.output
          return total
        }
        data.system = state.system
        data.range = singleDay ? { from: series.at(-1).date, to: series.at(-1).date, days: 1 } : { from: series[0].date, to: series.at(-1).date, days: series.length }
        const geetest = { success: 1, failed: 1, total: 2, averageMs: 55.5 }
        data.geetest = solverInstalled ? { totals: geetest, series: [{ date: data.range.to, ...geetest }] } : null
        data.messages = { series: series.map((d, i) => ({ date: d.date, received: [74, 54, 130, 121, 178, 129, 140][i], sent: [20, 16, 42, 32, 53, 48, 29][i] })) }
        data.tokens = { channels: ["main", "subagent"].map(channel => ({ channel, ...sum(series.map(d => d.channels[channel])) })), series, totals: sum(series), users: [32000, 12000, 10750, 8700, 5100, 3250].map((total, i) => ({ id: 8000123 + i, total })), groups: [{ id: "8155", total: 71000 }] }
      }
      if (key === "api/tasks") Object.assign(data, { tasks: jobs, selected: u.searchParams.get("selected") || jobs[0].id })
      if (key === "api/schedules") Object.assign(data, { tasks: schedules, timezone: "Asia/Shanghai" })
      if (key === "api/sessions")
        data.tasks = [
          {
            ...owner,
            id: "u",
            prompt: "用户 10241024",
            subtitle: "机器人 2077001",
            tokens: 34729,
            limit: 100000,
            summary: "上次讨论了本周活动的签到安排。",
            messages: [
              { turn: 4, role: "user", content: "下次活动定在什么时候？", created_at: now },
              {
                turn: 4,
                role: "assistant",
                content: "我来核对活动日程和报名记录。",
                thinking: u.searchParams.get("thinking") === "1" ? "核对活动时间和已报名人数。" : undefined,
                created_at: now,
                calls: [
                  { id: "a", name: "read", arguments: JSON.stringify({ path: "活动安排/日程.md", limit: 20 }) },
                  { id: "b", name: "read", arguments: JSON.stringify({ path: "活动安排/报名记录.md", filter: "<status>已报名</status>" }) },
                ],
              },
              { turn: 4, role: "tool", tool: "read", callId: "b", content: "已有 12 人报名。", created_at: now },
              { turn: 4, role: "tool", tool: "read", callId: "a", content: "下次活动定于下周六下午三点举行。", created_at: now },
              { turn: 4, role: "assistant", content: "下周六下午三点。已有 12 人报名。", created_at: now },
              { turn: 5, role: "user", content: "地点也定了吗？", created_at: now },
              { turn: 5, role: "assistant", content: "定了，在二楼活动室。", created_at: now },
            ],
            history: u.searchParams.get("history") === "1",
          },
        ]
      if (key === "api/mcp") data.tasks = []
      if (key === "api/models") data.tasks = [{ id: "0", prompt: "主模型", adapter: "openai", protocols: ["openai"], users: ["前台", "后台任务"], media: { image: true } }]
      if (key === "api/skills") data.tasks = [{ id: "a", prompt: "周报助手", content: "生成工作报告", files: "SKILL.md", raw: "生成工作报告" }]
      if (req.method() === "POST") {
        calls.push([key, req.postDataJSON()])
        data.passed = true
        data.elapsed = 240
      }
      if (key === "api/config/history") Object.assign(data, { content: previous, current: { name, content: files[name] }, versions: [{ at: now, mode: "YAML", id: "1" }] })
      if (key === "api/raw") {
        if (req.method() === "PUT") {
          const body = req.postDataJSON()
          await new Promise(r => setTimeout(r, 600))
          previous = files[body.name]
          files[body.name] = body.content
          data.config = conf(body.name)
        } else data.content = files[name]
      }
      return route.fulfill({ json: data })
    })
    await page.goto("http://localhost/yunzai/")
    await page.waitForSelector("#app")

    const screenshot = async name => {
      if (process.env.CONSOLE_PREVIEW) await page.screenshot({ path: "temp/webui-" + name + ".png" })
    }
    const fits = async selector => {
      const overflow = await page.locator(selector).evaluate(node => Math.max(document.documentElement.scrollWidth - window.innerWidth, node.scrollWidth - node.clientWidth))
      assert.ok(overflow <= 1, selector + " 横向溢出 " + overflow)
    }
    const click = selector => page.locator(selector).first().click()
    const wait = selector => page.waitForSelector(selector)
    await wait("#cache-channel")
    assert.deepEqual(await page.locator(".geetest-metrics strong").allTextContents(), ["50%", "1", "1", "55.5 ms"])
    await click(".geetest-head")
    await wait(".geetest-head + .dash-table-wrap")
    assert.equal(await page.innerText(".geetest-head + .dash-table-wrap tbody td:last-child"), "55.5 ms")
    await click("#dash-refresh")
    await page.waitForSelector('#dash-results[aria-busy="false"]', { state: "attached" })
    assert.ok(await page.isVisible(".geetest-head + .dash-table-wrap"))
    solverInstalled = false
    await click("#dash-refresh")
    await page.waitForSelector('#dash-results[aria-busy="false"]', { state: "attached" })
    assert.equal(await page.locator(".geetest-head").count(), 0)
    solverInstalled = true
    singleDay = true
    await click("#dash-refresh")
    await page.waitForSelector('#dash-results[aria-busy="false"]', { state: "attached" })
    assert.equal(await page.locator(".geetest-head").count(), 1)
    assert.equal(await page.locator(".geetest-more").count(), 0)
    await page.locator(".cache-grid").evaluate(el => el.scrollIntoView({ block: "center" }))
    await screenshot("cache")
    await page.selectOption("#cache-channel", "subagent")
    await click('[data-rank="groups"]')
    assert.match(await page.innerText("#cache-ranks"), /8155/)
    await click("#tasks-nav")
    await wait(".ops-gauge")
    await screenshot("tasks")
    for (const width of [1024, 820, 390, 320]) {
      await page.setViewportSize({ width, height: 800 })
      await fits(".ops")
      await fits(".ops-filters")
    }
    await page.setViewportSize({ width: 1390, height: 900 })
    await click('[data-op="append"]')
    await page.fill("dialog textarea", "补充材料")
    await click('dialog [type="submit"]')
    await page.waitForFunction(() => !document.querySelector("dialog[open]"))
    assert.equal(calls.at(-1)[1].prompt, "补充材料")
    await click('[data-group-key="attention"]')
    await wait('[data-op="resume"]')
    await page.fill(".ops-filters input", "不存在")
    await wait(".ops-empty")
    await page.fill(".ops-filters input", "")
    await click('[data-page="schedules"]')
    await wait('[data-op="edit"]')
    await click("[data-theme-toggle]")
    await screenshot("schedule")
    await click('[data-op="edit"]')
    await page.fill("dialog textarea", "更新任务")
    await click("dialog [type=submit]")
    await page.waitForFunction(() => !document.querySelector("dialog[open]"))
    assert.equal(calls.at(-1)[1].action, "edit")
    await page.reload()
    await wait('[data-page="schedules"][aria-pressed=true]')
    await page.goBack()
    await wait(".ops-gauge")
    await page.setViewportSize({ width: 390, height: 844 })
    await screenshot("tasks-mobile")
    await click(".ops-row")
    await wait(".ops-back")
    await screenshot("task-detail")
    await click(".ops-back")
    await page.setViewportSize({ width: 1390, height: 900 })
    await click("#agent-nav")
    await wait(".ops-message")
    assert.equal(await page.locator(".ops-flag").count(), 0)
    assert.deepEqual(await page.locator(".ops-bubble").allTextContents(), ["下次活动定在什么时候？", "下周六下午三点。已有 12 人报名。", "地点也定了吗？", "定了，在二楼活动室。"])
    const checkChat = async () => {
      const user = await page.locator(".ops-message.user .ops-bubble").first().boundingBox()
      const bot = await page.locator(".ops-message.assistant .ops-bubble").first().boundingBox()
      assert.ok(user.x > bot.x && user.x + user.width > bot.x + bot.width)
      assert.equal(await page.locator(".ops-process[open], .ops-call[open]").count(), 0)
      assert.equal(await page.locator(".ops-process > summary").innerText(), "思考过程 · 2 次工具调用")
      assert.ok(await page.getByText("我来核对活动日程和报名记录。").isHidden())
      assert.ok(await page.getByText("核对活动时间和已报名人数。").isHidden())
    }
    await checkChat()
    await screenshot("sessions")
    const summaryText = page.locator(".ops-summary .ops-text")
    assert.ok(await summaryText.isHidden())
    await click(".ops-summary summary")
    assert.ok(await summaryText.isVisible())
    await click(".ops-summary summary")
    const cards = page.locator(".ops-call")
    assert.equal(await cards.count(), 2)
    await click(".ops-process > summary")
    assert.ok(await page.getByText("核对活动时间和已报名人数。").isVisible())
    assert.ok(await page.getByText("我来核对活动日程和报名记录。").isVisible())
    assert.ok(await cards.first().locator("pre").isHidden())
    await cards.first().locator("summary").click()
    await cards.last().locator("summary").click()
    assert.match(await cards.first().locator("pre").innerText(), /日程.md/)
    assert.match(await cards.first().locator("p").innerText(), /下周六/)
    assert.match(await cards.last().locator("p").innerText(), /12 人/)
    assert.equal(await cards.locator("status").count(), 0)
    assert.match(await cards.last().locator("pre").innerText(), /<status>已报名<\/status>/)
    await cards.first().evaluate(el => el.scrollIntoView({ block: "center" }))
    await screenshot("tool-inputs")
    await cards.first().locator("summary").click()
    assert.ok(await cards.first().locator("pre").isHidden())
    await click('[data-op="history"]')
    await wait('[data-op="history"].primary')
    assert.equal(await page.locator(".ops-summary").count(), 0)
    assert.equal(await cards.count(), 2)
    await page.setViewportSize({ width: 360, height: 800 })
    await click(".ops-row")
    await fits(".ops-detail")
    await checkChat()
    await screenshot("sessions-mobile")
    await click(".ops-process > summary")
    await cards.first().locator("summary").click()
    await cards.last().locator("summary").click()
    assert.match(await cards.last().locator("pre").innerText(), /报名记录.md/)
    await cards.first().evaluate(el => el.scrollIntoView({ block: "center" }))
    await screenshot("tool-inputs-mobile")
    await cards
      .first()
      .locator("pre")
      .evaluate(el => (el.textContent = "x".repeat(3000)))
    await fits(".ops-detail")
    await fits(".ops-call:first-of-type pre")
    await page.setViewportSize({ width: 1390, height: 900 })
    await click('[data-page="models"]')
    await click('[data-op="probe"]')
    await click("dialog [type=submit]")
    await wait("dialog output")
    await page.keyboard.press("Escape")
    await click('[data-page="mcp"]')
    await wait(".ops-empty")
    assert.equal(await page.locator(".ops-empty:visible").count(), 1)
    await click('[data-page="skills"]')
    await click('[data-op="save"]')
    await page.fill("dialog textarea", "新增的技能内容")
    await page.keyboard.press("Escape")
    await wait("dialog [role=alert]")
    assert.equal(await page.inputValue("dialog textarea"), "新增的技能内容")
    await page.keyboard.press("Escape")
    await click('[data-name="core:aigc"]')
    await page.waitForSelector("#form-nav")
    await click('button[data-mode="yaml"]')
    await page.fill("#raw-editor", (await page.inputValue("#raw-editor")) + "\n# 未保存")
    await click('[data-action="reload-raw"]')
    await click('[data-dialog="cancel"]')
    assert.match(await page.inputValue("#raw-editor"), /未保存/)
    const writeRequest = page.waitForRequest(req => req.method() === "PUT")
    await click("#save")
    await writeRequest
    assert.equal(await page.locator("#raw-editor").evaluate(node => !!node.closest("[inert]")), true)
    await wait("#save.is-saved")
    await click("#config-history")
    await wait(".version-diff .removed")
    await screenshot("history")
    await click("dialog .primary")
    await wait("#save:enabled")
    assert.doesNotMatch(await page.inputValue("#raw-editor"), /未保存/)
    await page.reload()
    await wait("#form-nav")
    assert.equal(await page.title(), "智能对话 · Yunzai")
    await page.setViewportSize({ width: 360, height: 800 })
    await fits(".toolbar")
    await screenshot("config-mobile")
    await click("#config-history")
    await wait(".version-diff .removed")
    await fits("dialog[open]")
    await page.keyboard.press("Escape")
    assert.deepEqual(errors, [])
    console.log("任务中心、缓存、智能体、草稿和导航验证通过")
  } catch (e) {
    console.log("界面状态", await page.title(), (await page.locator("#toast-text").innerText()).slice(0, 130))
    throw e
  } finally {
    await page.close()
    await instance.close()
  }
}
try {
  await browser.runTask(go)
} catch (e) {
  console.log(e.message)
  process.exit(1)
}
process.exit(0)
