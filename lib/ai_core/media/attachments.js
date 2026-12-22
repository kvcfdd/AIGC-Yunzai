import { randomBytes } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { MEDIA_CACHE_DIR, MAX_IMAGE_BYTES, MAX_VIDEO_DOWNLOAD, MAX_AUDIO_DOWNLOAD, MAX_FILE_DOWNLOAD, cacheAttachmentFile, mediaToFile } from "./ingest.js"
import { ATTACHMENT_TYPES, attachmentIds } from "./attachment-refs.js"
import { sessionOf } from "../helpers/session.js"
import { isUnderNonMasterDir } from "../tools/workspace.js"
import { MediaResolver } from "../perception/media-resolver.js"

const LIMITS = { image: MAX_IMAGE_BYTES, video: MAX_VIDEO_DOWNLOAD, audio: MAX_AUDIO_DOWNLOAD, file: MAX_FILE_DOWNLOAD }
const LABELS = { image: "图片", video: "视频", audio: "音频", file: "文件" }
const resolver = new MediaResolver()
const unavailable = () => new Error("附件不存在、已失效或无权访问，请重新提供附件")

/** 和 worker 共用连接，授权、追加指令和结果状态可以在同一事务中提交。 */
export function initAttachmentTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aigc_attachment (
      id TEXT PRIMARY KEY, self_id TEXT NOT NULL, user_id TEXT NOT NULL, group_id TEXT NOT NULL,
      kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attachment_session ON aigc_attachment(self_id, user_id, group_id);
    CREATE INDEX IF NOT EXISTS idx_attachment_updated ON aigc_attachment(updated_at);
    CREATE TABLE IF NOT EXISTS aigc_worker_attachment (
      task_id TEXT NOT NULL, id TEXT NOT NULL, result_order INTEGER, PRIMARY KEY(task_id,id)
    );
    CREATE INDEX IF NOT EXISTS idx_worker_attachment_id ON aigc_worker_attachment(id);
    CREATE TRIGGER IF NOT EXISTS aigc_worker_attachment_cleanup AFTER DELETE ON aigc_worker_task
    BEGIN DELETE FROM aigc_worker_attachment WHERE task_id = OLD.task_id; END;
  `)
}

function owner(event) {
  const { self_id, user_id, group_id } = sessionOf(event)
  return [self_id, user_id, group_id ?? ""]
}

function cachePath(file) {
  return path.relative(MEDIA_CACHE_DIR, path.dirname(file)) === ""
}

async function inspect(file, kind) {
  const real = await realpath(file)
  const info = await stat(real)
  if (!info.isFile() || info.size <= 0 || info.size > LIMITS[kind]) throw unavailable()
  return { real, size: info.size }
}

/** 附件表仅记录缓存原件。前台按会话鉴权，后台还需持有本任务的授权。 */
export class AttachmentStore {
  constructor(open) {
    this.open = open
  }

  authorize(row, event, taskId) {
    const [self, user, group] = owner(event)
    if (!row || row.self_id !== self || row.user_id !== user || row.group_id !== group) throw unavailable()
    if (taskId && !this.open().prepare("SELECT 1 FROM aigc_worker_attachment WHERE task_id=? AND id=?").get(taskId, row.id)) throw unavailable()
    return row
  }

  /** 对通过 media 工具显式给出的旧缓存路径也做相同检查。 */
  checkPath(real, event, taskId) {
    if (!cachePath(real)) return
    const row = this.open().prepare("SELECT * FROM aigc_attachment WHERE path=?").get(real)
    if (row) return this.authorize(row, event, taskId)
  }

  async resolve(ids, event, taskId) {
    const rows = []
    for (const id of attachmentIds(ids)) {
      const row = this.authorize(this.open().prepare("SELECT * FROM aigc_attachment WHERE id=?").get(id), event, taskId)
      const info = await inspect(row.path, row.kind).catch(() => null)
      if (!info || !cachePath(info.real) || info.real !== row.path || info.size !== row.size) throw unavailable()
      rows.push(row)
    }
    return rows
  }

  /** 任务启动和续聊仅授权明确选择的 ID；此处在写事务内复核，避免排队前引用已失效。 */
  grant(taskId, ids, event) {
    const db = this.open()
    for (const id of ids) {
      this.authorize(db.prepare("SELECT * FROM aigc_attachment WHERE id=?").get(id), event)
      db.prepare("INSERT OR IGNORE INTO aigc_worker_attachment(task_id,id) VALUES (?,?)").run(taskId, id)
    }
  }

  setResults(taskId, ids) {
    const db = this.open()
    db.prepare("UPDATE aigc_worker_attachment SET result_order=NULL WHERE task_id=? AND result_order IS NOT NULL").run(taskId)
    for (const [i, id] of ids.entries()) {
      if (!db.prepare("UPDATE aigc_worker_attachment SET result_order=? WHERE task_id=? AND id=?").run(i, taskId, id).changes) throw unavailable()
    }
  }

  results(taskId) {
    return this.open()
      .prepare("SELECT id FROM aigc_worker_attachment WHERE task_id=? AND result_order IS NOT NULL ORDER BY result_order")
      .all(taskId)
      .map(row => row.id)
  }

  async register(kind, file, inline, { event, taskId, signal }) {
    const session = owner(event)
    // MCP 等只返回内联原件。长图预览切片不能充当多张原图。
    if (!file) {
      if (Array.isArray(inline)) inline = inline.length === 1 ? inline[0] : null
      if (typeof inline !== "string" || !inline.startsWith("data:")) return
      file = (await mediaToFile(inline, { kind, raw: true, maxBytes: LIMITS[kind], signal })).file
    }
    const { real, size } = await inspect(file, kind)
    // 把原本只在本机可见的路径复制到共享缓存前，复核实际文件权限。
    if (!event.isMaster && !isUnderNonMasterDir(real)) throw unavailable()
    const cached = cachePath(real) ? real : await realpath(await cacheAttachmentFile(real, kind))
    if (!cachePath(cached)) throw unavailable()
    signal?.throwIfAborted()
    const db = this.open()
    const existing = this.checkPath(cached, event, taskId)
    if (existing) {
      if (existing.size !== size || existing.kind !== kind) throw unavailable()
      db.prepare("UPDATE aigc_attachment SET updated_at=? WHERE id=?").run(Date.now(), existing.id)
      return existing
    }
    const id = ATTACHMENT_TYPES[kind] + "_" + randomBytes(12).toString("hex")
    db.transaction(() => {
      db.prepare("INSERT INTO aigc_attachment(id,self_id,user_id,group_id,kind,path,size,updated_at) VALUES (?,?,?,?,?,?,?,?)").run(id, ...session, kind, cached, size, Date.now())
      if (taskId) this.grant(taskId, [id], event)
    })()
    return { id, kind, path: cached }
  }

  /** 顺序对应各类媒体的源文件序号，单个失效来源不阻塞同批的正常消息。 */
  async annotate(message, context) {
    const ids = []
    const labels = []
    for (const kind of Object.keys(ATTACHMENT_TYPES)) {
      const paths = message[kind + "_paths"] || []
      const inline = message[kind + "s"] || []
      for (let i = 0; i < Math.max(paths.length, inline.length); i++) {
        context.signal?.throwIfAborted()
        try {
          const row = await this.register(kind, paths[i], inline[i], context)
          if (!row) continue
          ids.push(row.id)
          if (kind === "file") paths[i] = row.path
          labels.push(LABELS[kind] + (i + 1) + "=" + row.id + (context.taskId ? " 原件=" + row.path : ""))
        } catch (err) {
          context.signal?.throwIfAborted()
          if (context.taskId && kind === "file") throw err
          context.logger?.warn?.("附件登记失败: " + err.message)
          labels.push(LABELS[kind] + (i + 1) + "无法转交")
        }
      }
    }
    if (ids.length) message.attachments = ids
    if (labels.length) message.content = (message.content || "") + "\n[附件 " + labels.join("，") + "]"
  }

  /** 只在执行时还原预览，沿用前台的切片、转码及 provider 能力降级。 */
  async hydrate(message, { event, taskId, signal }) {
    const rows = await this.resolve(message.attachments, event, taskId)
    if (!rows.length) return message
    const labels = rows.map(({ kind, id, path }, i) => i + 1 + "." + LABELS[kind] + "=" + id + (taskId ? " 原件=" + path : ""))
    const label = "\n[附件 " + labels.join("，") + "]"
    const result = { ...message, content: message.content.includes(label) ? message.content : message.content + label }
    for (const kind of Object.keys(ATTACHMENT_TYPES)) {
      const paths = rows.filter(row => row.kind === kind).map(row => row.path)
      if (!paths.length) continue
      signal?.throwIfAborted()
      result[kind + "_paths"] = paths
      if (kind === "file") continue
      const resolved = kind === "image" ? await resolver.resolveImages(paths, signal) : kind === "video" ? await resolver.resolveVideo(paths, signal) : await resolver.resolveAudio(paths, signal)
      result[kind + "s"] = resolved.uris
    }
    signal?.throwIfAborted()
    return result
  }
}
