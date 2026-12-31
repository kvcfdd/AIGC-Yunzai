import { hostRedis } from "../config/redis.js"

// 关机只暂停插件事件分发，保留 WebUI、适配器和定时任务。
export const power = {
  startedAt: undefined,
  stoppedAt: 0,
  restarting: false,
  restartKey: "Yz:restart",

  get state() {
    if (this.restarting) return "restarting"
    return this.stoppedAt ? "stopped" : "running"
  },

  start() {
    if (this.state !== "stopped") return false
    this.stoppedAt = 0
    this.startedAt = Date.now()
    return true
  },

  stop(time = Date.now()) {
    if (this.state !== "running") return false
    this.stoppedAt = time
    return true
  },

  saveRestart(info) {
    if (this.stoppedAt) info = { isStop: true, time: this.stoppedAt }
    if (info) return hostRedis().set(this.restartKey, JSON.stringify(info))
  },
}
