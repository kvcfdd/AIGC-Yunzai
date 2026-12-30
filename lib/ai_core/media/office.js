// 只对明确支持的文档调用原生解析器，普通文本和网页沿用各自的读取方式。
export const OFFICE_TYPES = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
}

const EXT_BY_MIME = new Map(Object.entries(OFFICE_TYPES).map(([ext, mime]) => [mime, ext]))
EXT_BY_MIME.set("text/rtf", "rtf")
// 这些后缀常被拿来存放 HTML/CSV 文本导出，内容不是二进制文档时按文本处理
const TEXT_FALLBACK_EXTS = new Set(["doc", "xls", "ppt", "rtf"])

/** 启发式判断是否为可读文本（无魔数的文本兜底）:
 *  前 4096 字节 UTF-8 严格解码成功 且 可打印字符(含多字节/制表/换行)占比 > 90% */
export function looksLikeText(buf) {
  if (!buf.length) return false
  const sample = buf.subarray(0, 4096)
  try {
    // 采样截断可能切在多字节字符中间，文件更长时只校验完整序列
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: buf.length > sample.length })
  } catch {
    return false
  }
  let printable = 0
  for (const b of sample) {
    if (b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x20) printable++
  }
  return printable / sample.length > 0.9
}

/** 无后缀的下载文件按签名识别。旧版 Office 共用 OLE 容器，需要文件名或 MIME 提示。 */
export function sniffDocMime(buffer) {
  const head5 = buffer.toString("latin1", 0, 5)
  if (head5 === "%PDF-") return OFFICE_TYPES.pdf
  if (head5 === "{\\rtf") return OFFICE_TYPES.rtf
  if (buffer.toString("latin1", 0, 4) !== "PK\x03\x04") return
  const head = buffer.toString("latin1", 0, 65536)
  if (head.includes("[Content_Types].xml")) {
    if (head.includes("word/")) return OFFICE_TYPES.docx
    if (head.includes("xl/")) return OFFICE_TYPES.xlsx
    if (head.includes("ppt/")) return OFFICE_TYPES.pptx
  }
  if (!head.includes("mimetype")) return
  for (const type of [OFFICE_TYPES.odt, OFFICE_TYPES.ods, OFFICE_TYPES.odp]) {
    if (head.includes(type)) return type
  }
}

export function documentMime(buffer, ext, declared = "") {
  const type = sniffDocMime(buffer)
  if (type) return type
  // 部分客户端把 CSV 上报为 Excel 文件。
  const known = Object.hasOwn(OFFICE_TYPES, ext) ? ext : ext !== "csv" && ext !== "tsv" ? EXT_BY_MIME.get(declared) : null
  if (!known) return
  if (TEXT_FALLBACK_EXTS.has(known) && looksLikeText(buffer)) return
  return OFFICE_TYPES[known]
}

/** 输入只传字节，避免解析器自行访问路径或网址。只提取正文，分块和向量化由知识库负责。
 *  @param {number} [timeoutSecs] 解析超时秒数，测试可传 0 触发超时告警。 */
export async function extractDocument(buffer, mime, signal, timeoutSecs = 30) {
  const ext = EXT_BY_MIME.get(mime)
  if (!ext) throw new Error("不支持的文档格式")
  signal?.throwIfAborted()
  const { extract } = await import("@xberg-io/xberg").catch(err => {
    globalThis.logger?.warn?.("文档解析器加载失败：" + err.message)
    throw new Error("无法加载 Xberg，请检查当前平台的原生依赖是否安装完整")
  })
  signal?.throwIfAborted()
  const output = await extract({ kind: "bytes", bytes: buffer, filename: "document." + ext, mimeType: mime }, { outputFormat: "markdown", disableOcr: true, useLayoutForMarkdown: false, useCache: false, maxArchiveDepth: 0, extractionTimeoutSecs: timeoutSecs }).catch(err => {
    globalThis.logger?.debug?.("文档解析失败：" + err.message)
    const modern = { doc: "DOCX", xls: "XLSX", ppt: "PPTX" }[ext]
    if (modern) throw new Error("旧版 " + ext.toUpperCase() + " 解析失败，请另存为 " + modern + " 后重试")
    throw new Error(ext.toUpperCase() + " 文档解析失败，请检查格式、加密状态或文件大小")
  })
  signal?.throwIfAborted()
  const doc = output.results?.[0]
  const docMime = String(doc?.mimeType || "")
    .split(";")[0]
    .trim()
    .toLowerCase()
  if (output.errors?.length || !doc || !EXT_BY_MIME.has(docMime)) throw new Error("文档解析失败或内容与文件格式不符")
  // 超时只会进入 processingWarnings，不能把残缺正文当成完整结果
  const timedOut = (doc.processingWarnings || []).some(warning => /timeout|timed\s*out|time[_\s-]?limit/i.test(`${warning?.source || ""} ${warning?.message || ""}`))
  if (timedOut) throw new Error(ext === "pdf" ? "PDF 解析超时，未能读取全部页面" : "文档解析超时，内容可能不完整")
  const text = doc.content?.trim()
  if (!text) throw new Error(ext === "pdf" ? "PDF 未提取到文字，扫描件需先进行 OCR" : "未提取到文档正文")
  return text
}
