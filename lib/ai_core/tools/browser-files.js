import fs from "node:fs/promises"
import path from "node:path"
import { fileTypeFromBuffer } from "file-type"
import { cacheAttachmentFile, MAX_FILE_DOWNLOAD } from "../media/ingest.js"
import { attachmentIds } from "../media/attachment-refs.js"
import { neutralizeReservedTags } from "../helpers/xml.js"
import { browserTempFile } from "./browser-network.js"
import { AttachmentResult } from "./tool-result.js"

export async function uploadFiles(page, target, args, ctx, signal) {
  const ids = attachmentIds(args.attachments)
  if (!!args.file_path === !!ids.length) throw new Error("upload 需要一组附件 ID 或一个 temp/ 文件路径")
  let files
  if (ids.length) {
    if (!ctx.attachments) throw new Error("附件服务不可用")
    const rows = await ctx.attachments.resolve(ids, ctx.event, ctx.workerState?.taskId)
    files = rows.map(row => row.path)
  } else {
    if (!ctx.toolPolicy?.allows("read")) throw new Error("上传本地文件需要 read 权限")
    files = [await browserTempFile(args.file_path)]
  }
  // Chromium 的请求拦截会省略磁盘文件分段，通过内存文件保留 multipart 原始字节。
  const payloads = []
  let size = 0
  for (const file of files) {
    const stat = await fs.stat(file)
    size += stat.size
    if (!stat.isFile() || !stat.size || size > MAX_FILE_DOWNLOAD) throw new Error("只能上传非空普通文件，单次总计最多 20 MB")
    const buffer = await fs.readFile(file, { signal })
    if (buffer.length !== stat.size) throw new Error("文件已变化，请重新选择")
    const name = path.basename(file).replace(/^aigc_(?:file|image|video|audio)_\d+_[a-z0-9]+_/, "")
    const mimeType = (await fileTypeFromBuffer(buffer).catch(() => null))?.mime ?? { ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".md": "text/markdown", ".svg": "image/svg+xml", ".html": "text/html" }[path.extname(name).toLowerCase()] ?? "application/octet-stream"
    payloads.push({ name, mimeType, buffer })
  }
  signal.throwIfAborted()
  if (await target.evaluate(el => el.matches('input[type="file"]'))) {
    await target.setInputFiles(payloads)
  } else {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), target.click()])
    signal.throwIfAborted()
    await chooser.setFiles(payloads)
  }
}

// 仅接收 download 动作当前点击触发的第一个下载，忽略页面自行触发的下载。
const downloads = new WeakMap()
export function handleDownload(download) {
  const page = download.page()
  const accept = downloads.get(page)
  if (accept) {
    downloads.delete(page)
    accept(download)
  } else void download.cancel().catch(() => {})
}

export async function downloadFile(page, click, ctx, signal) {
  if (!ctx.attachments) throw new Error("附件服务不可用")
  const pending = Promise.withResolvers()
  downloads.set(page, pending.resolve)
  const timer = setTimeout(() => pending.reject(new Error("没有检测到文件下载，请选择下载按钮或链接")), 15000)
  const onClose = () => pending.reject(new Error("下载页面已关闭"))
  page.once("close", onClose)
  let file
  let cached
  try {
    const [download] = await Promise.all([pending.promise, click()])
    file = download
    const source = await download.path()
    const { size } = await fs.stat(source)
    if (!size || size > MAX_FILE_DOWNLOAD) throw new Error("下载文件为空或超过 20 MB")
    signal.throwIfAborted()
    const name = download.suggestedFilename()
    cached = await cacheAttachmentFile(source, "file", name)
    const row = await ctx.attachments.register("file", cached, null, { event: ctx.event, taskId: ctx.workerState?.taskId, signal })
    cached = null
    return new AttachmentResult(neutralizeReservedTags("已下载 " + name.slice(0, 128) + "，共 " + size + " 字节"), [row.id])
  } finally {
    clearTimeout(timer)
    downloads.delete(page)
    page.off("close", onClose)
    await file?.delete().catch(() => {})
    if (cached) await fs.unlink(cached).catch(() => {})
  }
}
