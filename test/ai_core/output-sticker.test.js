import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseReplyParts } from "../../lib/ai_core/output/reply-format.js"
import { randomSticker, resolveSticker, listStickerFiles } from "../../lib/ai_core/output/sticker.js"
import { createReplySender } from "../../lib/ai_core/output/reply-sender.js"

globalThis.logger = { warn() {}, error() {} }
globalThis.segment = { image: file => ({ type: "image", file }) }

test("output: sticker 标签单独成段", () => {
  assert.deepEqual(parseReplyParts("<sticker>开心</sticker>"), [{ type: "sticker", name: "开心" }])
})

test("output: sticker 可与文字混排", () => {
  assert.deepEqual(parseReplyParts("笑死<sticker>开心</sticker>"), [
    { type: "text", text: "笑死" },
    { type: "sticker", name: "开心" },
  ])
  assert.deepEqual(parseReplyParts("<sticker>无语</sticker>哈哈哈"), [
    { type: "sticker", name: "无语" },
    { type: "text", text: "哈哈哈" },
  ])
  assert.deepEqual(parseReplyParts("前<sticker>猫猫</sticker>后"), [
    { type: "text", text: "前" },
    { type: "sticker", name: "猫猫" },
    { type: "text", text: "后" },
  ])
})

test("output: 空 sticker 标签与残留标签不泄漏", () => {
  assert.deepEqual(parseReplyParts("<sticker></sticker>"), [])
  assert.deepEqual(parseReplyParts("<sticker>开心"), [{ type: "text", text: "开心" }])
  assert.deepEqual(parseReplyParts("a</sticker>b"), [{ type: "text", text: "ab" }])
})

test("output: 文本、语音、表情包按顺序组合", () => {
  assert.deepEqual(parseReplyParts("文字<sticker>开心</sticker><voice>语音</voice>"), [
    { type: "text", text: "文字" },
    { type: "sticker", name: "开心" },
    { type: "voice", text: "语音" },
  ])
  assert.deepEqual(parseReplyParts("<voice>语音</voice><sticker>开心</sticker>", { allowVoice: false }), [
    { type: "text", text: "语音" },
    { type: "sticker", name: "开心" },
  ])
})

test("output: 一条回复支持多个表情包", () => {
  assert.deepEqual(parseReplyParts("<sticker>开心</sticker><sticker>无语</sticker>"), [
    { type: "sticker", name: "开心" },
    { type: "sticker", name: "无语" },
  ])
})

test("output: sticker 之间的文本仍按上限分条", () => {
  assert.deepEqual(parseReplyParts("一\n\n二<sticker>开心</sticker>三\n\n四", { maxChars: 200 }), [
    { type: "text", text: "一" },
    { type: "text", text: "二" },
    { type: "sticker", name: "开心" },
    { type: "text", text: "三" },
    { type: "text", text: "四" },
  ])
})

test("output: 表情包目录匹配与未命中", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    await fs.writeFile(path.join(dir, "开心.gif"), "gif")
    await fs.writeFile(path.join(dir, "开心大笑.png"), "png")
    await fs.mkdir(path.join(dir, "猫猫"))
    await fs.writeFile(path.join(dir, "猫猫", "1.webp"), "webp")
    await fs.writeFile(path.join(dir, "猫猫", "2.png"), "png")

    assert.equal(await resolveSticker("开心", dir), path.join(dir, "开心.gif"), "文件名精确匹配优先")
    assert.equal(await resolveSticker("开心.gif", dir), path.join(dir, "开心.gif"), "带扩展名可匹配")
    assert.equal(await resolveSticker("猫猫/2.png", dir), path.join(dir, "猫猫", "2.png"), "带路径可精确匹配")
    assert.equal(await resolveSticker("data/sticker/猫猫/1.webp", dir), path.join(dir, "猫猫", "1.webp"), "带存放前缀也可匹配")
    const cat = await resolveSticker("猫猫", dir)
    assert.equal(path.dirname(cat), path.join(dir, "猫猫"), "目录名参与匹配")
    assert.match(path.extname(cat), /\.(?:webp|png)$/)
    assert.equal(await resolveSticker("不存在", dir), null)
    assert.equal(await resolveSticker("", dir), null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("output: 列出表情包文件路径并支持关键词筛选", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    await fs.writeFile(path.join(dir, "开心.gif"), "gif")
    await fs.writeFile(path.join(dir, "开心大笑.png"), "png")
    await fs.writeFile(path.join(dir, "Happy.png"), "png")
    await fs.mkdir(path.join(dir, "猫猫"))
    await fs.writeFile(path.join(dir, "猫猫", "1.webp"), "webp")
    await fs.writeFile(path.join(dir, "猫猫", "2.png"), "png")
    await fs.mkdir(path.join(dir, "表情"))
    await fs.mkdir(path.join(dir, "表情", "无语"))
    await fs.writeFile(path.join(dir, "表情", "无语", "1.jpg"), "jpg")

    const all = await listStickerFiles("", { dir })
    assert.deepEqual(new Set(all), new Set(["开心.gif", "开心大笑.png", "Happy.png", "猫猫/1.webp", "猫猫/2.png", "表情/无语/1.jpg"]))
    assert.equal(
      all.every(file => /\.(?:gif|png|webp|jpg|jpeg|bmp)$/i.test(file)),
      true,
      "展示文件扩展名",
    )
    assert.deepEqual(new Set(await listStickerFiles("开心", { dir })), new Set(["开心.gif", "开心大笑.png"]))
    assert.deepEqual(new Set(await listStickerFiles("猫", { dir })), new Set(["猫猫/1.webp", "猫猫/2.png"]))
    assert.deepEqual(await listStickerFiles("webp", { dir }), ["猫猫/1.webp"], "扩展名可作为关键词")
    assert.deepEqual(await listStickerFiles("HAPPY", { dir }), ["Happy.png"], "英文关键词不区分大小写")
    assert.deepEqual(await listStickerFiles("不存在", { dir }), [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("output: 发送匹配到的表情包图片", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    await fs.writeFile(path.join(dir, "开心.gif"), "gif")
    const replies = []
    const sender = createReplySender({
      event: { isGroup: false, user_id: "1", reply: async msg => replies.push(msg) },
      reply: async () => {},
      config: { aigc: {} },
      stickerDir: dir,
    })
    await sender.sendParts(sender.parseReplyParts("<sticker>开心</sticker>"))
    assert.deepEqual(replies, [{ type: "image", file: path.join(dir, "开心.gif") }])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("output: 一条回复内的多个表情包全部发送", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    await fs.writeFile(path.join(dir, "开心.gif"), "gif")
    await fs.writeFile(path.join(dir, "无语.png"), "png")
    const replies = []
    const record = async msg => replies.push(msg)
    const sender = createReplySender({
      event: { isGroup: false, user_id: "1", reply: record },
      reply: record,
      config: { aigc: {} },
      stickerDir: dir,
    })
    const originalSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args)
    try {
      await sender.sendParts(sender.parseReplyParts("前<sticker>开心</sticker><sticker>无语</sticker>后"))
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
    assert.deepEqual(replies, ["前", { type: "image", file: path.join(dir, "开心.gif") }, { type: "image", file: path.join(dir, "无语.png") }, "后"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("output: 未匹配到表情包时随机发送一个已有表情包", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    await fs.writeFile(path.join(dir, "开心.gif"), "gif")
    await fs.writeFile(path.join(dir, "无语.png"), "png")
    const replies = []
    const record = async msg => replies.push(msg)
    const sender = createReplySender({
      event: { isGroup: false, user_id: "1", reply: record },
      reply: record,
      config: { aigc: {} },
      stickerDir: dir,
    })
    await sender.sendParts(sender.parseReplyParts("<sticker>不存在</sticker>"))
    assert.equal(replies.length, 1)
    assert.equal(replies[0].type, "image")
    assert.ok([path.join(dir, "开心.gif"), path.join(dir, "无语.png")].includes(replies[0].file))
    assert.equal((await randomSticker(dir)) !== null, true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("output: 表情包目录为空时未匹配仍降级匹配 QQ 表情", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yz-sticker-"))
  try {
    const replies = []
    const sender = createReplySender({
      event: { isGroup: false, user_id: "1", reply: async () => {} },
      reply: async (msg, quote) => replies.push({ msg, quote }),
      config: { aigc: {} },
      stickerDir: dir,
    })
    await sender.sendParts(sender.parseReplyParts("<sticker>开心</sticker><sticker>不存在</sticker>"))
    assert.deepEqual(
      replies.map(r => r.msg),
      [[{ type: "face", id: 412 }], [{ type: "text", data: { text: "[不存在]" } }]],
      "能匹配 QQ 表情时发表情，匹配不到时保留 [xx] 文本",
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
