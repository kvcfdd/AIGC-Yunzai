import { spawnSync } from "node:child_process"
import os from "node:os"

let pythonVersion

/** 可读的系统标识：系统名、版本、架构 */
function osLabel() {
  const arch = process.arch
  const release = os.release()
  if (process.platform === "win32") return `${os.version() || "Windows"} (${release}) ${arch}`
  if (process.platform === "darwin") return `macOS ${release} ${arch}`
  return `${os.type()} ${release} ${arch}`
}

/** 检测 Python 版本；只执行一次，失败时返回空串 */
function detectPython() {
  if (pythonVersion !== undefined) return pythonVersion
  const commands = process.platform === "win32" ? ["python", "py"] : ["python3", "python"]
  pythonVersion = ""
  for (const command of commands) {
    const res = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 1000, windowsHide: true })
    const text = `${res.stdout || ""}${res.stderr || ""}`
    const match = text.match(/Python\s+([\d.]+)/i)
    if (match) {
      pythonVersion = match[1]
      break
    }
  }
  return pythonVersion
}

/** 后台执行环境的稳定信息 */
export function runtimeEnvironment() {
  return {
    os: osLabel(),
    root: process.cwd().replaceAll("\\", "/"),
    shell: process.platform === "win32" ? "PowerShell" : "bash",
    node: process.version,
    python: detectPython(),
  }
}
