let Common
try {
  Common = (await import("#miao")).Common
} catch {}

const contexts = new Map()

function takeContext(key, type, expected) {
  const group = contexts.get(key)
  const entry = group?.get(type)
  if (!entry || (expected && entry !== expected)) return
  clearTimeout(entry.timer)
  group.delete(type)
  if (!group.size) contexts.delete(key)
  return entry
}

export default class plugin {
  /**
   * @param name 插件名称
   * @param dsc 插件描述
   * @param handler handler配置
   * @param handler.key handler支持的事件key
   * @param handler.fn handler的处理func
   * @param namespace namespace，设置handler时建议设置
   * @param event 执行事件，默认message
   * @param priority 优先级，数字越小优先级越高
   * @param rule
   * @param rule.reg 命令正则
   * @param rule.fnc 命令执行方法
   * @param rule.event 执行事件，默认message
   * @param rule.log  false时不显示执行日志
   * @param rule.permission 权限 master，owner，admin，all；master 兼容 bot_owner 写法
   * @param task
   * @param task.name 定时任务名称
   * @param task.cron 定时任务cron表达式
   * @param task.fnc 定时任务方法名
   * @param task.log  false时不显示执行日志
   */
  constructor({ name = "your-plugin", dsc = "无", handler, namespace, event = "message", priority = 5000, task = { name: "", fnc: "", cron: "" }, rule = [] }) {
    /** 插件名称 */
    this.name = name
    /** 插件描述 */
    this.dsc = dsc
    /** 监听事件，默认message https://oicqjs.github.io/oicq/#events */
    this.event = event
    /** 优先级 */
    this.priority = priority
    /** 定时任务，可以是数组 */
    this.task = task
    /** 命令规则 */
    this.rule = rule

    if (handler) {
      this.handler = handler
      this.namespace = namespace || ""
    }
  }

  /**
   * @param msg 发送的消息
   * @param quote 是否引用回复
   * @param data.recallMsg 群聊是否撤回消息，0-120秒，0不撤回
   * @param data.at 是否at用户
   */
  reply(msg = "", quote = false, data = {}) {
    if (!this.e?.reply || !msg) return false
    return this.e.reply(msg, quote, data)
  }

  conKey(isGroup = false) {
    return `${this.name}.${this.self_id || this.e.self_id}.${isGroup ? this.group_id || this.e.group_id : this.user_id || this.e.user_id}`
  }

  /**
   * @param type 执行方法
   * @param isGroup 是否群聊
   * @param time 操作时间
   * @param timeout 操作超时回复
   */
  setContext(type, isGroup, time = 120, timeout = "操作超时已取消", resolve) {
    const key = this.conKey(isGroup)
    takeContext(key, type)?.resolve?.(false)
    if (!contexts.has(key)) contexts.set(key, new Map())
    // 同一事件可以挂多个上下文，每个上下文单独持有定时器和等待回调。
    const entry = { event: this.e, resolve }
    contexts.get(key).set(type, entry)
    if (time)
      entry.timer = setTimeout(() => {
        if (!takeContext(key, type, entry)) return
        resolve ? resolve(false) : this.reply(timeout, true)
      }, time * 1000)
    return entry.event
  }

  getContext(type, isGroup) {
    const group = contexts.get(this.conKey(isGroup))
    if (!group) return
    if (type) return group.get(type)?.event
    return Object.fromEntries(Array.from(group, ([name, entry]) => [name, entry.event]))
  }

  finish(type, isGroup) {
    takeContext(this.conKey(isGroup), type)?.resolve?.(false)
  }

  awaitContext(isGroup, time, timeout) {
    return new Promise(resolve => this.setContext("resolveContext", isGroup, time, timeout, resolve))
  }

  resolveContext(context) {
    for (const isGroup of [true, false]) {
      const key = this.conKey(isGroup)
      const entry = contexts.get(key)?.get("resolveContext")
      if (!entry || entry.event !== context) continue
      takeContext(key, "resolveContext").resolve?.(this.e)
      return
    }
  }

  async renderImg(plugin, tpl, data, cfg) {
    return Common.render(plugin, tpl, data, { ...cfg, e: this.e })
  }
}
