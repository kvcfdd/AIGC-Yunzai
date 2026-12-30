import fs from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { ownerLabel } from "../helpers/owner.js"

/** 动作工具的工作目录 — 固定为 bot 项目根目录 */
export const WORKSPACE_ROOT = path.resolve(process.cwd())

/** 仅 master 可执行的工具；工具对所有用户可见，执行时由 ToolRegistry 统一校验 */
export const MASTER_ONLY_TOOLS = new Set(["pwsh", "bash", "write", "edit"])

export function isMaster(ctx) {
  return !!ctx?.event?.isMaster
}

export function nonMasterMsg(config) {
  return `权限不足：当前用户未经授权，仅身份标识为 ${ownerLabel(config)} 的账号可执行该工具`
}

/** 普通用户可访问的目录：读取、搜索与媒体来源；写入工具仅 bot_owner 可用 */
export const NON_MASTER_DIRS = ["data/aigc/chat", "data/aigc/tmp", "temp", "skills", "data/skills", "logs"]

/** 非 master 只读目录：在可访问目录之外，额外允许读取插件静态资源 */
export const NON_MASTER_READ_DIRS = [...NON_MASTER_DIRS, "plugins/miao-plugin/resources"]

/** 启动时注册的插件只读目录 */
const extraReadDirs = new Set()

/** 注册非 master 可读目录 */
export function addNonMasterReadDir(dir) {
  if (dir) extraReadDirs.add(path.resolve(dir))
}

/** 绝对路径是否位于指定目录列表内 */
function isUnderDirs(abs, dirs) {
  for (const dir of dirs) {
    const rel = path.relative(path.resolve(WORKSPACE_ROOT, dir), abs)
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true
  }
  return false
}

/** 绝对路径是否位于普通用户可访问目录 */
export function isUnderNonMasterDir(abs) {
  return isUnderDirs(abs, NON_MASTER_DIRS)
}

/** 绝对路径是否位于普通用户可读取目录 */
export function isUnderNonMasterReadDir(abs) {
  return isUnderDirs(abs, [...NON_MASTER_READ_DIRS, ...extraReadDirs])
}

/** 相对/绝对路径 → 工作区内绝对路径；越界抛错 */
export function resolveWorkspacePath(input, { allowRoot = false } = {}) {
  if (typeof input !== "string" || !input.trim()) throw new Error("path must be a non-empty string")
  const abs = path.resolve(WORKSPACE_ROOT, input)
  const rel = path.relative(WORKSPACE_ROOT, abs)
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`path escapes the project directory: ${input}`)
  if (!allowRoot && rel === "") throw new Error(`refusing to operate on the project root: ${input}`)
  return abs
}

/** 写入类路径解析：仅 master（bot_owner）可用，仍限制在项目目录内 */
export function resolveAccessiblePath(ctx, input, opts) {
  if (!isMaster(ctx)) throw new Error(nonMasterMsg(ctx?.config))
  return resolveWorkspacePath(input, opts)
}

/** 只读路径解析：普通用户可在 NON_MASTER_READ_DIRS 内读取；符号链接按真实路径复核，防止越界 */
export async function resolveReadablePath(ctx, input, opts) {
  const abs = resolveWorkspacePath(input, opts)
  if (isMaster(ctx)) return abs
  const denied = () => new Error(`当前用户权限不足：仅身份标识为 ${ownerLabel(ctx?.config)} 的账号允许读取 ${NON_MASTER_READ_DIRS.join("、")} 下的路径: ${input}`)
  if (!isUnderNonMasterReadDir(abs)) throw denied()
  let real
  try {
    real = await fs.realpath(abs)
  } catch {
    return abs
  }
  if (!isUnderNonMasterReadDir(real)) throw denied()
  return real
}

/** 搜索根目录：master 搜索整个工作区；非 master 未指定路径时只搜索可访问目录 */
export async function resolveSearchRoots(ctx, input) {
  if (isMaster(ctx)) return [resolveWorkspacePath(input || ".", { allowRoot: true })]
  if (typeof input === "string" && input.trim()) return [await resolveReadablePath(ctx, input, { allowRoot: true })]
  const roots = NON_MASTER_DIRS.map(dir => path.resolve(WORKSPACE_ROOT, dir))
  const verified = await Promise.all(
    roots.map(async abs => {
      try {
        const real = await fs.realpath(abs)
        return isUnderNonMasterReadDir(real) ? real : null
      } catch {
        return abs
      }
    }),
  )
  return verified.filter(Boolean)
}

/** 绝对路径 → 项目内相对路径（统一 / 分隔） */
export function displayPath(abs) {
  const rel = path.relative(WORKSPACE_ROOT, abs)
  return (rel || ".").split(path.sep).join("/")
}

/** 同一文件的写入串行执行，避免 WebUI 并发保存互相覆盖 */
const fileLocks = new Map()

export function withFileLock(file, task) {
  const key = process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file)
  const previous = fileLocks.get(key) || Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.catch(() => {})
  fileLocks.set(key, tail)
  tail.finally(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key)
  })
  return run
}

/** 同目录原子替换，失败时只清理本次临时文件。 */
export async function writeFileAtomic(abs, content, { verify = false } = {}) {
  let mode
  try {
    mode = (await fs.stat(abs)).mode
  } catch {
    /* new file */
  }

  const tmp = `${abs}.tmp-${process.pid}-${randomUUID()}`
  let written = false
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode })
    written = true
    await fs.rename(tmp, abs)
  } catch (err) {
    if (written || err.code !== "EEXIST") await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  if (verify && !(await fs.readFile(abs)).equals(Buffer.from(content))) throw new Error("文件写入后读取校验失败")
}

/** 输出尾部截断 — 保留最后 maxBytes 字节，并保证 UTF-8 边界 */
export function tailBytes(text, maxBytes = 64_000) {
  const s = String(text ?? "")
  const buf = Buffer.from(s, "utf8")
  if (buf.length <= maxBytes) return { text: s, truncated: false }
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return { text: buf.subarray(start).toString("utf8"), truncated: true }
}

/** 完整输出落盘到 temp/tool-output，返回项目内相对路径 */
export async function spillStream(name, text) {
  const dir = path.join(WORKSPACE_ROOT, "temp", "tool-output")
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${Date.now().toString(36)}-${process.pid}-${name}.log`)
  await fs.writeFile(file, text, "utf8")
  return displayPath(file)
}
