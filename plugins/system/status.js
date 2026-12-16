import cfg from "../../lib/config/config.js"
import PluginsLoader from "../../lib/plugins/loader.js"
import { buildStatusBoard, statusText } from "./lib/status-board.js"

// 同时出图的请求分开写模板文件，防止不同会话读到彼此的统计。完成后复用槽位。
const rendering = new Set()

export class status extends plugin {
  constructor() {
    super({
      name: "状态统计",
      dsc: "#状态 #状态 详情 #统计",
      event: "message",
      rule: [{ reg: "^#(状态|统计)", fnc: "status" }],
    })
  }

  async status() {
    const e = this.e
    const view = await buildStatusBoard(e, { loader: PluginsLoader, version: cfg.package.version })
    if (view.error) return this.reply(view.error)
    if (e.isMaster && /^#状态\s*详情\s*$/.test(e.msg)) {
      return this.reply(Bot.makeForwardArray([statusText(view), this.botTime(), this.pluginTime()]))
    }

    let slot = 0
    while (rendering.has(slot)) slot++
    rendering.add(slot)
    let image
    try {
      image = await e.runtime.render("system", "status", { ...view, saveId: `status-${slot}` }, { retType: "base64" })
    } catch (err) {
      logger.warn(`状态图渲染失败，改用文字回复：${err.message}`)
    } finally {
      rendering.delete(slot)
    }
    return this.reply(image || statusText(view))
  }

  botTime() {
    let msg = "账号在线时长"
    for (const i of Bot.uin) if (Bot[i]?.stat?.start_time) msg += `\n${Bot.getTimeDiff(Bot[i].stat.start_time * 1000)} ${i}`
    return msg
  }

  pluginTime() {
    const times = Object.entries(PluginsLoader.load_time).sort(([, a], [, b]) => b - a)
    return ["插件加载用时", ...times.map(([name, elapsed]) => `${name}  ${Bot.getTimeDiff(0, elapsed)}`)].join("\n")
  }
}
