import { registerHooks } from "node:module"
import { parentPort, workerData } from "node:worker_threads"

// 以目标路径执行本次读取的源码，保留相对导入，首次保存也无需创建临时脚本。
const { url, source } = workerData
registerHooks({
  resolve(specifier, context, next) {
    return specifier === url ? { url, shortCircuit: true } : next(specifier, context)
  },
  load(id, context, next) {
    return id === url ? { format: "module", source, shortCircuit: true } : next(id, context)
  },
})

const mod = await import(url)
parentPort.postMessage({
  valid: !!(mod.helpCfg || mod.helpList || mod.default),
  helpCfg: mod.helpCfg ?? mod.default?.helpCfg,
  helpList: Array.isArray(mod.helpList) ? mod.helpList : mod.default?.helpList,
  style: mod.style ?? mod.default?.style,
})
