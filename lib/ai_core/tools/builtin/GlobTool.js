import fs from "node:fs/promises"
import tools from "../tool-registry.js"
import { isMaster, resolveSearchRoots, displayPath } from "../workspace.js"
import { walkFiles, matchesGlob } from "../../helpers/walk-files.js"

const MAX_RESULTS = 100
const MAX_SCAN = 10_000

tools.register({
  name: "glob",
  capabilities: ["workspace"],
  description: "用途：按路径模式查找文件。使用时机：需要定位文件、了解目录结构或按扩展名筛选时；已知具体路径直接使用 read。",
  parameters: {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: 'glob 模式，如 "**/*.js"、"src/**/*.test.js"',
      },
      path: {
        type: "string",
        description: "搜索目录，默认项目根目录",
      },
    },
    required: ["pattern"],
  },
  execute: async (args, ctx) => {
    const { pattern, path: searchPath } = args
    if (typeof pattern !== "string" || pattern.trim().length === 0) throw new Error("pattern must be a non-empty string")

    const master = isMaster(ctx)
    const explicit = typeof searchPath === "string" && searchPath.trim().length > 0
    const roots = await resolveSearchRoots(ctx, searchPath)

    const matched = []
    let invalid = null
    let scanned = 0
    let stopped = false
    for (const root of roots) {
      if (stopped || invalid) break
      const st = await fs.stat(root).catch(() => null)
      if (!st?.isDirectory()) {
        if (master || explicit) throw new Error(`path is not a directory: ${searchPath || "."}`)
        continue
      }
      const res = await walkFiles(root, {
        maxFiles: MAX_SCAN - scanned,
        onFile: async (abs, rel) => {
          if (invalid) return
          try {
            if (matchesGlob(rel, pattern)) matched.push(abs)
          } catch (err) {
            invalid = err
          }
        },
      })
      scanned += res.seen
      if (res.stopped || scanned >= MAX_SCAN) stopped = true
    }
    if (invalid) throw new Error(`invalid glob pattern: ${invalid.message}`)
    if (!matched.length) return "No files found"

    const entries = await Promise.all(
      matched.map(async abs => {
        try {
          const s = await fs.stat(abs)
          return { abs, mtime: s.mtimeMs }
        } catch {
          return { abs, mtime: 0 }
        }
      }),
    )
    entries.sort((a, b) => a.mtime - b.mtime || a.abs.localeCompare(b.abs))
    const paths = entries.map(e => displayPath(e.abs))

    if (paths.length <= MAX_RESULTS) return paths.join("\n")
    return `${paths.slice(0, MAX_RESULTS).join("\n")}\n\n(Showing ${MAX_RESULTS} of ${paths.length} paths${stopped ? " (scan capped)" : ""}. Narrow the pattern or path to see more.)`
  },
})
