/** 管道命令在加载时创建一次，后续批次只分配各自的队列。 */
export default function createPipeline(commands) {
  class Pipeline {
    constructor(client) {
      this.client = client
      this.queue = []
    }

    async exec() {
      const queue = this.queue
      this.queue = []
      return this.client._tx(() => queue.map(([name, args]) => this.client[name](...args)), true)
    }
  }

  for (const name of commands) {
    if (name === "multi") continue
    Pipeline.prototype[name] = Pipeline.prototype[name.toUpperCase()] = function (...args) {
      this.queue.push([name, args])
      return this
    }
  }
  return Pipeline
}
