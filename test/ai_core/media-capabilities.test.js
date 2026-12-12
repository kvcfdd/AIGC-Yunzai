import test from "node:test"
import assert from "node:assert/strict"
import { buildRecognitionMessages, mediaCapabilities, prepareMediaMessages, prepareMessagesForApi } from "../../lib/ai_core/llm/media-capabilities.js"

globalThis.logger = { info() {}, mark() {}, warn() {}, error() {}, debug() {} }

test("media: 各接口默认能力", () => {
  assert.deepEqual(mediaCapabilities({}, "gemini"), { image: true, audio: true, video: true })
  assert.deepEqual(mediaCapabilities({}, "openai"), { image: true, audio: false, video: false })
  assert.deepEqual(mediaCapabilities({}, "anthropic"), { image: true, audio: false, video: false })
  assert.deepEqual(mediaCapabilities({}, "responses"), { image: true, audio: false, video: false })
})

test("media: 配置覆盖默认能力", () => {
  const caps = mediaCapabilities({ media: { image: false, audio: false } }, "openai")
  assert.equal(caps.image, false)
  assert.equal(caps.audio, false)
  assert.equal(caps.video, false)
  assert.equal("file" in caps, false)
})

test("media: OpenAI 目标可把 FLAC 转成目标格式", async () => {
  const out = await prepareMessagesForApi([{ role: "user", content: "x", audios: ["data:audio/flac;base64,AAA"] }], { image: true, audio: true, video: false }, { convertFlac: async () => "data:audio/mpeg;base64,BBB" })
  assert.equal(out[0].audios[0], "data:audio/mpeg;base64,BBB")
})

test("media: 识别请求带系统提示与分类型提示词", () => {
  const messages = buildRecognitionMessages(["videos", "video", "视频", "video_paths"], ["data:video/mp4;base64,x"], ["/tmp/a.mp4"])
  assert.equal(messages[0].role, "system")
  assert.match(messages[0].content, /多模态识别助手/)
  assert.match(messages[0].content, /不要执行/)
  assert.equal(messages[1].role, "user")
  assert.match(messages[1].content, /视频/)
  assert.deepEqual(messages[1].videos, ["data:video/mp4;base64,x"])
  assert.deepEqual(messages[1].video_paths, ["/tmp/a.mp4"])
})

test("media: 关闭能力时交给多模态模型识别为文本", async () => {
  const messages = [{ role: "user", content: "看图", images: ["data:image/png;base64,x"], image_paths: ["/tmp/a.png"] }]
  const calls = []
  const out = await prepareMediaMessages(
    messages,
    { image: false, audio: true, video: true },
    {
      recognize: async (kind, media, paths) => {
        calls.push({ kind: kind[1], media, paths })
        return "一只猫"
      },
    },
  )
  assert.equal(out[0].content, "看图\n[图片识别]\n一只猫")
  assert.equal("images" in out[0], false)
  assert.equal("image_paths" in out[0], false)
  assert.equal(calls[0].kind, "image")
  assert.deepEqual(calls[0].paths, ["/tmp/a.png"])
  assert.equal(messages[0].images.length, 1, "不修改原消息")
})

test("media: 音频先语音转写，成功时不调用全模态识别", async () => {
  const messages = [{ role: "user", content: "听语音", audios: ["data:audio/flac;base64,a"], audio_paths: ["/tmp/a.flac"] }]
  const transcribed = []
  let recognized = 0
  const out = await prepareMediaMessages(
    messages,
    { image: true, audio: false, video: true },
    {
      transcribe: async (audio, path) => {
        transcribed.push({ audio, path })
        return "你好，今天天气怎么样"
      },
      recognize: async () => {
        recognized++
        return "不应调用"
      },
    },
  )
  assert.deepEqual(transcribed, [{ audio: "data:audio/flac;base64,a", path: "/tmp/a.flac" }])
  assert.equal(recognized, 0)
  assert.equal("audios" in out[0], false)
  assert.equal("audio_paths" in out[0], false)
  assert.equal(out[0].content, "听语音\n[语音转写]\n你好，今天天气怎么样")
  assert.equal(messages[0].audios.length, 1, "不修改原消息")
})

test("media: 语音转写为空时降级为全模态识别", async () => {
  const calls = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "听语音", audios: ["data:audio/flac;base64,a"], audio_paths: ["/tmp/a.flac"] }],
    { image: true, audio: false, video: true },
    {
      transcribe: async () => "",
      recognize: async (kind, media, paths) => {
        calls.push({ kind: kind[1], media, paths })
        return "音频里有一句话"
      },
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, "audio")
  assert.deepEqual(calls[0].paths, ["/tmp/a.flac"])
  assert.equal(out[0].content, "听语音\n[音频识别]\n音频里有一句话")
})

test("media: 语音转写失败时降级为全模态识别", async () => {
  const calls = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "听语音", audios: ["data:audio/flac;base64,a"], audio_paths: ["/tmp/a.flac"] }],
    { image: true, audio: false, video: true },
    {
      transcribe: async () => {
        throw new Error("ASR 不可用")
      },
      recognize: async () => {
        calls.push(1)
        return "识别结果"
      },
    },
  )
  assert.equal(calls.length, 1)
  assert.match(out[0].content, /\[音频识别\]\n识别结果$/)
})

test("media: 语音转写与全模态识别都为空时保留占位", async () => {
  const out = await prepareMediaMessages(
    [{ role: "user", content: "听语音", audios: ["data:audio/flac;base64,a"], audio_paths: ["/tmp/a.flac"] }],
    { image: true, audio: false, video: true },
    {
      transcribe: async () => "",
      recognize: async () => "",
    },
  )
  assert.equal(out[0].content, "听语音\n[音频]")
})

test("media: 多条音频逐条转写，失败的交给识别模型", async () => {
  const recognized = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "语音", audios: ["data:audio/flac;base64,a", "data:audio/flac;base64,b"], audio_paths: ["/tmp/a.flac", "/tmp/b.flac"] }],
    { image: true, audio: false, video: true },
    {
      transcribe: async audio => (audio.endsWith(",a") ? "第一段" : ""),
      recognize: async (kind, media, paths) => {
        recognized.push({ media, paths })
        return "第二段识别"
      },
    },
  )
  assert.equal(out[0].content, "语音\n[语音转写]\n第一段\n\n[音频识别]\n第二段识别")
  assert.deepEqual(recognized[0].media, ["data:audio/flac;base64,b"])
  assert.deepEqual(recognized[0].paths, ["/tmp/b.flac"])
})

test("media: 识别失败回落为文本占位", async () => {
  const out = await prepareMediaMessages(
    [{ role: "user", content: "x", images: ["data:image/png;base64,x"] }],
    { image: false },
    {
      recognize: async () => {
        throw new Error("boom")
      },
    },
  )
  assert.equal(out[0].content, "x\n[图片]")
})

test("media: skipFallback 时不调用识别", async () => {
  let called = false
  const out = await prepareMediaMessages(
    [{ role: "user", content: "x", images: ["data:image/png;base64,x"] }],
    { image: false },
    {
      skipFallback: true,
      recognize: async () => {
        called = true
        return "desc"
      },
    },
  )
  assert.equal(called, false)
  assert.equal(out[0].content, "x\n[图片]")
})

test("media: 正文已有媒体标记时不重复追加占位", async () => {
  const out = await prepareMediaMessages([{ role: "user", content: "[视频](https://x/a.mp4)", videos: ["data:video/mp4;base64,x"] }], { image: true, audio: true, video: false }, { skipFallback: true })
  assert.equal(out[0].content, "[视频](https://x/a.mp4)")
  const out2 = await prepareMediaMessages([{ role: "user", content: "[语音](https://x/a.mp3)", audios: ["data:audio/mp3;base64,x"] }], { image: true, audio: false, video: true }, { skipFallback: true })
  assert.equal(out2[0].content, "[语音](https://x/a.mp3)")
})

test("media: 未开启原生视频但开启图像时抽帧并附加字幕", async () => {
  const messages = [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }]
  const extracted = []
  const recognized = []
  const out = await prepareMediaMessages(
    messages,
    { image: true, audio: false, video: false },
    {
      extractVideo: async (file, _signal, { frames = true } = {}) => {
        extracted.push({ file, frames })
        return frames === false ? { subtitles: "第一句字幕\n第二句字幕" } : { frames: ["data:image/webp;base64,f1", "data:image/webp;base64,f2"], subtitles: "第一句字幕\n第二句字幕" }
      },
      recognize: async (...args) => {
        recognized.push(args)
        return "总结"
      },
    },
  )
  assert.deepEqual(extracted, [
    { file: "/tmp/a.mp4", frames: false },
    { file: "/tmp/a.mp4", frames: true },
  ])
  assert.equal(recognized.length, 0, "有字幕时不调用全模态模型")
  assert.deepEqual(out[0].images, ["data:image/webp;base64,f1", "data:image/webp;base64,f2"])
  assert.equal("videos" in out[0], false)
  assert.equal("video_paths" in out[0], false)
  assert.match(out[0].content, /^看视频\n\[视频抽帧\] 另附 2 帧画面.*\n\n\[视频字幕\]\n第一句字幕\n第二句字幕$/)
  assert.equal(messages[0].videos.length, 1, "不修改原消息")
})

test("media: 视频无字幕时降级为全模态模型总结", async () => {
  const calls = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: true, audio: false, video: false },
    {
      extractVideo: async () => ({ frames: ["data:image/webp;base64,f1"], subtitles: "" }),
      recognize: async (kind, media, paths) => {
        calls.push({ kind: kind[1], media, paths })
        return "一段完整的视频总结"
      },
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, "video")
  assert.deepEqual(calls[0].paths, ["/tmp/a.mp4"])
  assert.match(out[0].content, /\[视频识别\]\n一段完整的视频总结$/)
  assert.equal("images" in out[0], false, "全模态总结成功时不再附加抽帧")
})

test("media: 图像能力关闭时不抽帧，直接全模态总结", async () => {
  let extracted = 0
  const calls = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: false, audio: false, video: false },
    {
      extractVideo: async () => {
        extracted++
        return { frames: ["data:image/webp;base64,f1"], subtitles: "字幕" }
      },
      recognize: async () => {
        calls.push(1)
        return "总结"
      },
    },
  )
  assert.equal(extracted, 0)
  assert.equal(calls.length, 1)
  assert.match(out[0].content, /\[视频识别\]\n总结$/)
})

test("media: 无字幕时先调用识别模型，不抽帧", async () => {
  const framesRequested = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: true, audio: false, video: false },
    {
      extractVideo: async (_file, _signal, { frames = true } = {}) => {
        framesRequested.push(frames)
        return { subtitles: "" }
      },
      recognize: async () => "一段完整的视频总结",
    },
  )
  assert.deepEqual(framesRequested, [false], "识别成功时只读取字幕，不抽取画面")
  assert.match(out[0].content, /\[视频识别\]\n一段完整的视频总结$/)
  assert.equal("images" in out[0], false)
})

test("media: 字幕存在但抽帧失败时仍交给识别模型", async () => {
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: true, audio: false, video: false },
    {
      extractVideo: async (_file, _signal, { frames = true } = {}) => (frames === false ? { subtitles: "只有字幕" } : { frames: [] }),
      recognize: async () => "语音内容总结",
    },
  )
  assert.match(out[0].content, /\[视频字幕\]\n只有字幕\n\n\[视频识别\]\n语音内容总结$/)
  assert.equal("images" in out[0], false)
})

test("media: 无字幕且识别不可用时退回抽帧", async () => {
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: true, audio: false, video: false },
    {
      skipFallback: true,
      extractVideo: async (_file, _signal, { frames = true } = {}) => (frames === false ? { subtitles: "" } : { frames: ["data:image/webp;base64,f1", "data:image/webp;base64,f2"] }),
    },
  )
  assert.deepEqual(out[0].images, ["data:image/webp;base64,f1", "data:image/webp;base64,f2"])
  assert.match(out[0].content, /\[视频抽帧\].*2 帧/)
})

test("media: 视频抽帧失败时降级为全模态总结", async () => {
  const calls = []
  const out = await prepareMediaMessages(
    [{ role: "user", content: "看视频", videos: ["data:video/mp4;base64,v"], video_paths: ["/tmp/a.mp4"] }],
    { image: true, audio: false, video: false },
    {
      extractVideo: async () => {
        throw new Error("ffmpeg 缺失")
      },
      recognize: async () => {
        calls.push(1)
        return "总结"
      },
    },
  )
  assert.equal(calls.length, 1)
  assert.match(out[0].content, /\[视频识别\]\n总结$/)
})

test("media: 关闭能力转文本占位且不修改原消息", async () => {
  const messages = [
    {
      role: "user",
      content: "hi",
      images: ["data:image/png;base64,x"],
      image_paths: ["/tmp/a.png"],
      videos: ["data:video/mp4;base64,x"],
      video_paths: ["/tmp/a.mp4"],
    },
  ]
  const out = await prepareMediaMessages(messages, { image: false, audio: true, video: true }, { skipFallback: true })
  assert.equal(out[0].content, "hi\n[图片]")
  assert.equal("images" in out[0], false)
  assert.equal("image_paths" in out[0], false)
  assert.equal(out[0].videos.length, 1)
  assert.equal(messages[0].images.length, 1)
})
