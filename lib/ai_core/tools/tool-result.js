import { withAttachmentIndex } from "../media/attachment-refs.js"

/** 已登记的成品只传引用。正文给模型读取，结构化 ID 供调用方后续压缩，避免从模型文本提取。 */
export class AttachmentResult {
  constructor(text, ids) {
    this.text = withAttachmentIndex(text, ids)
    this.attachments = ids
  }
}

/** 工具结果可携带的媒体字段 —— file_paths 只记录本地路径，文件不内联。
 *  与落盘丢弃列表 (memory/persist.js 的 MEDIA_FIELDS) 分开: file_paths 落盘保留且需转发 */
export const TOOL_MEDIA_FIELDS = ["images", "image_paths", "videos", "video_paths", "audios", "audio_paths", "file_paths"]

/** 工具返回值 → 统一的工具消息字段。
 *
 *  支持三种返回:
 *  - 字符串: 直接作为 content
 *  - { text, images, image_paths, videos, video_paths, audios, audio_paths, file_paths }
 *    file_paths 只记录本地路径，文件不内联
 *  - 其它对象: JSON 序列化为 content
 */
export function normalizeToolResult(payload) {
  const result = { content: "" }
  for (const key of TOOL_MEDIA_FIELDS) result[key] = []

  let content = ""
  if (payload && typeof payload === "object") {
    if (typeof payload.text === "string" && payload.text) content = payload.text
    if (Array.isArray(payload.images) && payload.images.length) {
      result.images = payload.images
      result.image_paths = payload.image_paths
      content ||= "图片获取成功"
    }
    if (Array.isArray(payload.videos) && payload.videos.length) {
      result.videos = payload.videos
      result.video_paths = payload.video_paths
      content ||= "视频获取成功"
    }
    if (Array.isArray(payload.audios) && payload.audios.length) {
      result.audios = payload.audios
      result.audio_paths = payload.audio_paths
      content ||= "音频获取成功"
    }
    if (Array.isArray(payload.file_paths) && payload.file_paths.length) {
      result.file_paths = payload.file_paths
      content ||= "文件获取成功"
    }
  }
  if (!content) content = typeof payload === "string" ? payload : JSON.stringify(payload ?? "")
  result.content = content
  return result
}
