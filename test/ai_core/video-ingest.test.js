import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { videoFileToFrames, videoFileToSubtitles } from "../../lib/ai_core/media/ingest.js"

globalThis.logger = { info() {}, mark() {}, warn() {}, error() {}, debug() {} }

const hasFfmpeg = await new Promise(resolve => execFile("ffmpeg", ["-version"], err => resolve(!err)))
const skip = { skip: !hasFfmpeg && "ffmpeg 不可用" }
const runFfmpeg = args => new Promise((resolve, reject) => execFile("ffmpeg", ["-v", "error", ...args], err => (err ? reject(err) : resolve())))

test("video: 选择非 forced 文本字幕并保留数字对白", skip, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aigc-video-"))
  try {
    await fs.writeFile(path.join(dir, "first.srt"), "1\n00:00:00,000 --> 00:00:01,500\n强制字幕\n")
    await fs.writeFile(path.join(dir, "second.srt"), "1\n00:00:00,000 --> 00:00:01,500\n1984\n")
    const base = path.join(dir, "base.mp4")
    await runFfmpeg(["-f", "lavfi", "-i", "color=c=black:s=160x120:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", base])
    const file = path.join(dir, "sub.mp4")
    await runFfmpeg(["-i", base, "-i", path.join(dir, "first.srt"), "-i", path.join(dir, "second.srt"), "-map", "0", "-map", "1", "-map", "2", "-c", "copy", "-c:s", "mov_text", "-disposition:s:0", "forced", "-y", file])

    const text = await videoFileToSubtitles(file)
    assert.equal(text, "1984")
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

test("video: 按时间点均匀抽帧到上限", skip, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aigc-video-"))
  try {
    const file = path.join(dir, "long.mp4")
    await runFfmpeg(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=12", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-y", file])

    const frames = await videoFileToFrames(file)
    assert.equal(frames.length, 10)
    assert.ok(frames.every(frame => frame.startsWith("data:image/")))
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})
