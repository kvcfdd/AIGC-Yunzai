import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const cwd = process.cwd()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webui-miao-"))
process.chdir(dir)
test.after(() => {
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
})
const config = "plugins/miao-plugin/config"
const themes = "plugins/miao-plugin/resources/help/theme"
fs.mkdirSync(config, { recursive: true })
fs.mkdirSync("config/default_config", { recursive: true })
fs.writeFileSync("config/default_config/bot.yaml", "file_watch: false\n")
fs.writeFileSync(`${config}/help_default.js`, "export const helpList = []")
const { getConfig, saveRaw, listMiaoThemes, renameMiaoTheme, deleteMiaoTheme } = await import("../../lib/webui/store.js")

test("帮助源码每次保存都校验，依赖恢复后可重试同一份源码，普通读取复用成功结果", async () => {
  const name = "special:miao-help"
  const source = 'import title from "./title.mjs"\nexport const helpCfg = { title, file: import.meta.url }\n'
  const dependency = `${config}/title.mjs`
  await assert.rejects(saveRaw(name, source), { status: 400 })
  assert.equal(fs.existsSync(`${config}/help.js`), false)
  fs.writeFileSync(dependency, 'export default "第一次"')
  const saved = await saveRaw(name, source)
  assert.equal(saved.helpCfg.title, "第一次")
  assert.match(saved.helpCfg.file, /\/config\/help\.js$/)
  fs.writeFileSync(dependency, 'throw new Error("依赖暂不可用")\nexport default "旧值"')
  assert.equal((await getConfig(name)).helpCfg.title, "第一次")
  await assert.rejects(saveRaw(name, source), /依赖暂不可用/)
  assert.equal(fs.readFileSync(`${config}/help.js`, "utf8"), source)
  fs.writeFileSync(dependency, 'export default "已恢复"')
  assert.equal((await saveRaw(name, source)).helpCfg.title, "已恢复")
  assert.equal(
    fs.readdirSync(config).some(file => file.startsWith(".help-validate-")),
    false,
  )
})

test("主题改名或删除后同名同源码可读取新数据，脚本失败后也可重新加载", async () => {
  function create(name, value) {
    const root = `${themes}/${name}`
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(`${root}/main.png`, "")
    fs.writeFileSync(`${root}/config.js`, 'import color from "./color.mjs"\nexport default { style: { fontColor: color } }')
    if (value) fs.writeFileSync(`${root}/color.mjs`, `export default "${value}"`)
  }
  const color = async name => (await listMiaoThemes()).find(theme => theme.name === name).style.fontColor
  create("first", "red")
  assert.equal(await color("first"), "red")
  await renameMiaoTheme("first", "second")
  create("first", "green")
  assert.equal(await color("first"), "green")
  await deleteMiaoTheme("second")
  create("second")
  assert.equal(await color("second"), undefined)
  create("second", "blue")
  assert.equal(await color("second"), "blue")
})
