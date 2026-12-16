import os from "node:os"

function cpuSnapshot() {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle
    for (const value of Object.values(cpu.times)) total += value
  }
  return { idle, total }
}

/** 采样一小段时间的系统 CPU 占用 */
export async function sampleCpuUsage(waitMs = 150) {
  const start = cpuSnapshot()
  await new Promise(resolve => setTimeout(resolve, waitMs))
  const end = cpuSnapshot()
  const total = end.total - start.total
  if (total <= 0) return null
  return Math.max(0, Math.min(100, ((total - (end.idle - start.idle)) / total) * 100))
}

/** WebUI 与状态图使用相同的系统采样和进程内存口径。 */
export function systemResources(cpuUsage) {
  const memory = process.memoryUsage()
  const total = os.totalmem()
  const free = os.freemem()
  const cpus = os.cpus()
  return {
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu: {
      model: String(cpus[0]?.model || "").trim(),
      cores: cpus.length,
      usage: cpuUsage == null ? null : Math.round(cpuUsage * 10) / 10,
      load: os.loadavg().map(value => Math.round(value * 100) / 100),
    },
    memory: {
      total,
      free,
      used: total - free,
      usage: total ? ((total - free) / total) * 100 : 0,
      process: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external,
      },
    },
    uptime: { process: process.uptime(), system: os.uptime() },
  }
}
