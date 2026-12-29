import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import express from "express"
import { pathToFileURL } from "node:url"
import YAML from "yaml"

globalThis.logger = {
  blue: value => value,
  logger: { mark: () => {}, info: () => {}, warn: () => {}, error: console.error, debug: () => {}, trace: () => {} },
}

Object.assign(globalThis.logger, globalThis.logger.logger)
const kv = new Map()
globalThis.redis = {
  async get(key) {
    const item = kv.get(key)
    if (!item) return null
    if (item.exp && item.exp < Date.now()) {
      kv.delete(key)
      return null
    }
    return item.value
  },
  async set(key, value, opts) {
    kv.set(key, { value: String(value), exp: opts?.EX ? Date.now() + opts.EX * 1000 : null })
    return "OK"
  },
  async del(key) {
    return kv.delete(key) ? 1 : 0
  },
}
await globalThis.redis.set("webui:login:ui-key", "1", { EX: 600 })

const repo = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webui-ui-"))
fs.cpSync(path.join(repo, "config/default_config"), path.join(dir, "config/default_config"), { recursive: true })
fs.cpSync(path.join(repo, "config/default_config"), path.join(dir, "config/config"), { recursive: true })
const botFile = path.join(dir, "config/config/bot.yaml")
const botText = fs.readFileSync(botFile, "utf8")
fs.writeFileSync(botFile, /^file_watch:/m.test(botText) ? botText.replace(/^file_watch:.*$/m, "file_watch: false") : `${botText}\nfile_watch: false\n`)

process.chdir(dir)
const { registerWebUI } = await import(pathToFileURL(path.join(repo, "lib/webui/index.js")).href)
const app = Object.assign(express(), { skip_auth: [], quiet: [] })
app.use(express.json())
registerWebUI({ express: app, stat: { online: 2 }, bots: {}, package: { version: "test" }, url: "http://localhost:2536" })
const server = await new Promise(resolve => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s))
})
const base = `http://127.0.0.1:${server.address().port}/yunzai`
const check = (condition, message) => {
  if (!condition) throw new Error(message)
  console.log("ok:", message)
}

const { default: browser } = await import("../../lib/renderer/browser.js")
const aigcFile = path.join(dir, "config/config/aigc.yaml")
const read = () => fs.readFileSync(aigcFile, "utf8")
// 模拟升级后新增的三级字段和已删除的语音白名单。
const defaultsFile = path.join(dir, "config/default_config/aigc.yaml")
const defaults = YAML.parseDocument(fs.readFileSync(defaultsFile, "utf8"))
defaults.setIn(["knowledge", "rerank", "new_option"], 7)
defaults.deleteIn(["voice", "qq_whitelist"])
fs.writeFileSync(defaultsFile, String(defaults))
// 默认子代理列表为空，准备两条测试记录来检查搜索展开与单项撤销。
const fixture = YAML.parseDocument(read())
fixture.setIn(["voice", "qq_whitelist"], [12345])
fixture.set("subagents", [
  { name: "one", prompt: "第一条", context_window_k: 700 },
  { name: "two", prompt: "第二条", context_window_k: 350 },
])
fs.writeFileSync(aigcFile, String(fixture))

async function checkEditor(page) {
  const errors = []
  page.on("pageerror", err => errors.push(err.message))
  page.setDefaultTimeout(10000)
  const save = async () => {
    await page.click("#save")
    await page.waitForSelector("#save.is-saved")
  }
  const category = label => page.click(`#form-categories [data-category="${label}"]`)
  const field = key => page.locator(`[data-field="${key}"]`)
  const mode = name => page.click(`.segmented [data-mode="${name}"]`)
  const search = page.locator("#field-search")

  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" })
  await page.fill("#login-key", "ui-key")
  await page.locator('#gate-form button[type="submit"]').click()
  await page.waitForSelector("#home-nav.active")
  await page.click('#config-groups [data-name="core:aigc"]')
  await field("enable").waitFor()

  check((await field("voice.qq_whitelist").count()) === 0, "类型提示不会补回已删除的语音白名单")
  const added = field("knowledge.rerank.new_option").locator("input")
  check((await added.inputValue()) === "7" && !read().includes("new_option"), "新增嵌套字段展示默认值，读取时不写文件")
  await added.fill("8")
  await save()
  const savedConfig = YAML.parse(read())
  check(savedConfig.knowledge.rerank.new_option === 8 && savedConfig.voice.qq_whitelist[0] === 12345, "保存新增字段并保留旧配置原值")

  await page.keyboard.press("/")
  check(await search.evaluate(el => document.activeElement === el), "斜杠快捷键聚焦字段搜索")
  await search.fill("子代理 压缩")
  check(await field("subagents").locator('[data-item-path="context_window_k"]').first().isVisible(), "支持中文组合搜索")
  await page.keyboard.press("Control+k")
  check(await page.locator("#config-search").evaluate(el => document.activeElement === el), "切换到文件搜索")
  await page.selectOption("#section-jump", { label: "前台对话" })
  check((await field("front_tools").isVisible()) && !(await search.inputValue()), "分区跳转清除搜索并切换分类")

  await mode("yaml")
  await page.waitForSelector("#raw-editor")
  await mode("form")
  await category("基础")
  await field("enable").locator(".switch").click()
  await category("智能体")
  check(await field("enable").isHidden(), "按分类显示表单")
  const front = field("front_tools")
  await front.locator("summary").click()
  await front.locator("[data-multi-search]").fill("web_fetch")
  await front.locator(".multi-option:visible").first().click()
  check((await front.locator(".multi-preview").textContent()).includes("web_fetch"), "多选预览实时更新")
  await front.locator("[data-multi-input]").fill("UI-test,UI-test")
  await front.locator("[data-multi-input]").press("Enter")
  check((await front.locator('[data-multi-value="UI-test"]:checked').count()) === 1, "手动添加去重")
  await page.click("#form-changes")
  check((await page.locator("[data-field]:visible").count()) === 2 && (await field("enable").isVisible()), "跨分类核对未保存的配置")
  await front.locator(".field-undo").click()
  check((await front.isHidden()) && (await field("enable").locator("input").isChecked()), "单项撤销保留其他输入")
  await save()
  check(YAML.parse(read()).enable && !read().includes("UI-test"), "仅写入保留的修改")
  check(read().includes("# AIGC 开关"), "保留 YAML 注释")
  await mode("yaml")
  check(YAML.parse(await page.inputValue("#raw-editor")).enable, "再次打开 YAML 时读取表单保存的新内容")
  await mode("form")

  await page.setViewportSize({ width: 375, height: 800 })
  await category("智能体")
  const agents = field("subagents").locator("details.array-item")
  await agents.first().locator(".array-item-head").click()
  await page.click("#field-search-open")
  await search.fill("subagents.context_window_k")
  check((await field("subagents").locator('[data-item-path="context_window_k"]:visible').count()) === (await agents.count()), "嵌套字段搜索自动展开所有匹配的子代理")
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "手机搜索结果不产生水平溢出")
  await search.fill("仅用于检查私密内容是否被索引")
  check(!(await page.locator("[data-field]:visible").count()), "未命中的搜索隐藏无关字段")
  await search.press("Escape")
  check((await agents.first().evaluate(el => el.open)) && !(await agents.last().evaluate(el => el.open)), "清空搜索恢复先前手动展开状态")
  await agents.first().locator('[data-item-path="prompt"]').fill("仅用于检查私密内容是否被索引")
  await page.click("#field-search-open")
  await search.fill("仅用于检查私密内容是否被索引")
  check(!(await page.locator("[data-field]:visible").count()), "搜索不索引用户填写的提示词")
  await page.click("#field-search-clear")
  await page.click("#form-changes")
  check((await page.locator(".array-field:visible").count()) === 1 && (await agents.first().locator('[data-item-path="prompt"]').isVisible()), "核对修改时只展示改动过的子代理字段")
  await page.setViewportSize({ width: 320, height: 680 })
  check(await page.locator("#form-categories").evaluate(el => el.scrollWidth <= el.clientWidth), "窄屏核对时分类标签完整可见")
  await field("subagents").locator(".field-undo").click()
  await page.click('[data-dialog="ok"]')
  await page.waitForSelector("#save:disabled")

  await page.setViewportSize({ width: 1280, height: 900 })
  await page.click('[data-action="add-array-item"][data-array-path="mcp.servers"]')
  await page.click('[data-choice="http"]')
  await field("mcp.servers").locator('[data-item-path="url"]').last().waitFor()
  await category("基础")
  await page.click("#save")
  const invalid = page.locator('[data-validate="http-url"].invalid').last()
  await invalid.waitFor()
  check(await invalid.evaluate(el => document.activeElement === el), "保存失败时展开并定位其他分类中的无效字段")
  await field("mcp.servers").locator(".field-undo").click()
  await page.click('[data-dialog="ok"]')
  await page.waitForSelector("#save:disabled")

  await category("模型")
  await field("adapter").locator("select").selectOption("openai")
  await save()
  check(YAML.parse(read()).adapter === "openai", "保存下拉选择")
  const firstItem = field("models").locator("details.array-item").first()
  await firstItem.locator(".array-item-head").click()
  await firstItem.locator('[data-item-path="model"]').fill("UI-Model")
  await save()
  check(YAML.parse(read()).models[0].model === "UI-Model", "保存模型编辑")
  const beforeCount = YAML.parse(read()).models.length
  await page.click('[data-action="add-array-item"][data-array-path="models"]')
  await page.click('[data-choice="openai"]')
  await page.waitForSelector('[data-field="models"] .is-new')
  await save()
  check(YAML.parse(read()).models.length === beforeCount + 1, "选定类型后新增模型")

  await mode("yaml")
  const raw = await page.inputValue("#raw-editor")
  await page.fill("#raw-editor", raw.replace(/keywords:.*$/m, "keywords: [UI-Bot]"))
  await save()
  check(read().includes("keywords: [UI-Bot]"), "原始 YAML 可保存")
  await page.click("#config-history")
  await page.waitForSelector(".version-diff .added")
  await page.click(".config-history .primary")
  check((await page.inputValue("#raw-editor")) === raw && read().includes("keywords: [UI-Bot]"), "历史版本只载入草稿")
  await save()
  check(read() === raw, "主动保存后恢复历史版本")
  check(!errors.length, errors.length ? errors.join("\n") : "页面运行无异常")
}

try {
  await browser.runTask(async () => {
    const page = await (await browser.getBrowser()).newPage({ viewport: { width: 1280, height: 900 } })
    try {
      await checkEditor(page)
    } finally {
      await page.close()
    }
  })
} catch (err) {
  console.error(err)
  process.exitCode = 1
} finally {
  await browser.idleRestart()
  server.close()
  process.chdir(repo)
  if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith("webui-ui-")) fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(process.exitCode || 0)
