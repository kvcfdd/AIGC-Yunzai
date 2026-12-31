import { storedValue } from "./values.js"
function executeAtomic(client, queue) {
  return client._tx(() => {
    if (queue.length > 1 && queue.every(([name]) => name === "hGetAll")) return client._readHashes(queue.map(([, args]) => storedValue(args[0])))
    return queue.map(([name, args]) => client[name](...args))
  }, true)
}

/** 管道命令在加载时创建一次，后续批次只分配各自的队列。 */
export default function createPipeline(commands, execute = executeAtomic, enqueue = (name, args) => [name, args], onDiscard) {
  class Pipeline {
    constructor(client, asPipeline = false) {
      this.client = client
      this.asPipeline = asPipeline
      this.queue = []
    }

    async exec(asPipeline = this.asPipeline) {
      const { client, queue } = this
      this.queue = []
      return execute(client, queue, asPipeline)
    }

    execAsPipeline() {
      return this.exec(true)
    }

    discard() {
      this.queue.length = 0
      if (!this.asPipeline) onDiscard?.(this.client)
      return "OK"
    }
  }

  for (const name of commands) {
    Pipeline.prototype[name] = function (...args) {
      this.queue.push(enqueue(name, args))
      return this
    }
  }
  return Pipeline
}
