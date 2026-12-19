import test from "node:test"
import assert from "node:assert/strict"
import { stripReservedTags } from "../../lib/ai_core/helpers/xml.js"
import { parseReplyParts, sanitizeVoiceText, stripVoiceTags, stripVoiceEmotionTags, toMessageSegments, stripQuotePrefix } from "../../lib/ai_core/output/reply-format.js"

globalThis.segment = { at: qq => ({ type: "at", qq }) }
globalThis.Bot = { gml: new Map() }

test("output: 旧版 xix/reply 标签不再特殊处理", () => {
  assert.deepEqual(parseReplyParts("第一条<xix>第二条"), [{ type: "text", text: "第一条<xix>第二条" }])
  assert.deepEqual(parseReplyParts("<reply>一</reply>"), [{ type: "text", text: "<reply>一</reply>" }])
  assert.deepEqual(parseReplyParts("单条"), [{ type: "text", text: "单条" }])
  assert.deepEqual(parseReplyParts(""), [])
})

test("output: 开启自动分条后有空行按空行切分，无空行按换行切分", () => {
  assert.deepEqual(parseReplyParts("第一条\n\n第二条", { maxChars: 200 }), [
    { type: "text", text: "第一条" },
    { type: "text", text: "第二条" },
  ])
  assert.deepEqual(parseReplyParts("第一条\n第二条\n第三条", { maxChars: 200 }), [
    { type: "text", text: "第一条" },
    { type: "text", text: "第二条" },
    { type: "text", text: "第三条" },
  ])
  assert.deepEqual(
    parseReplyParts("第一条\n第二条\n\n第三条", { maxChars: 200 }),
    [
      { type: "text", text: "第一条\n第二条" },
      { type: "text", text: "第三条" },
    ],
    "存在空行时按空行切分",
  )
  assert.deepEqual(parseReplyParts("第一条\n\n第二条"), [{ type: "text", text: "第一条\n\n第二条" }], "默认 0 关闭时不切分")
})

test("output: 自动分条跳过代码", () => {
  const fenced = "看代码：\n\n```js\nconst a = 1\n\nconst b = 2\n```"
  assert.deepEqual(parseReplyParts(fenced, { maxChars: 200 }), [{ type: "text", text: fenced }], "围栏代码块不切分")

  const plain = "const a = 1;\n\nconst b = 2;"
  assert.deepEqual(parseReplyParts(plain, { maxChars: 200 }), [{ type: "text", text: plain }], "无围栏的代码特征不切分")
})

test("output: 自动分条字符上限可配置", () => {
  const long = `${"一".repeat(100)}\n\n${"二".repeat(100)}`
  assert.equal(long.length, 202)
  assert.deepEqual(parseReplyParts(long), [{ type: "text", text: long }], "默认 0 关闭")
  assert.equal(parseReplyParts(long, { maxChars: 300 }).length, 2, "自定义上限生效")
  assert.deepEqual(parseReplyParts("一二\n\n三四", { maxChars: 4 }), [{ type: "text", text: "一二\n\n三四" }], "低于自定义上限才切分")
})

test("output: 文本与语音按出现顺序混排", () => {
  assert.deepEqual(parseReplyParts("文字<voice>语音</voice>末尾"), [
    { type: "text", text: "文字" },
    { type: "voice", text: "语音" },
    { type: "text", text: "末尾" },
  ])
})

test("output: 多条语音按顺序输出", () => {
  assert.deepEqual(parseReplyParts("<voice>一</voice>文字<voice>二</voice>"), [
    { type: "voice", text: "一" },
    { type: "text", text: "文字" },
    { type: "voice", text: "二" },
  ])
})

test("output: voice 与 sticker 标签不能嵌套", () => {
  assert.deepEqual(parseReplyParts("<voice>前<sticker>开心</sticker>后</voice>"), [{ type: "voice", text: "前开心后" }], "外层 voice 生效，内层标记只保留文字")
  assert.deepEqual(parseReplyParts("<sticker>开心<voice>语音</voice></sticker>"), [{ type: "sticker", name: "开心语音" }], "外层 sticker 生效，内层标记只保留文字")
})

test("output: 语音不可用时只去标签按文本发送", () => {
  assert.deepEqual(parseReplyParts("文字<voice>语音</voice>末尾", { allowVoice: false }), [{ type: "text", text: "文字语音末尾" }])
  assert.deepEqual(parseReplyParts("<voice>一</voice><voice>二</voice>", { allowVoice: false }), [{ type: "text", text: "一二" }])
})

test("output: 语音降级文本移除情绪标签", () => {
  assert.equal(stripVoiceEmotionTags("{{靠近耳边，压低声音}}跟你说个事……{{害羞又开心}}其实我超想你的！"), "跟你说个事……其实我超想你的！")
  assert.deepEqual(parseReplyParts("<voice>{{靠近耳边，压低声音}}跟你说个事……{{害羞又开心}}其实我超想你的！</voice>", { allowVoice: false }), [{ type: "text", text: "跟你说个事……其实我超想你的！" }])
  assert.deepEqual(parseReplyParts("纯文本{{保留}}<voice>{{害羞}}语音</voice>", { allowVoice: false }), [{ type: "text", text: "纯文本{{保留}}语音" }], "语音块外的情绪标签不动")
  assert.deepEqual(parseReplyParts("纯文本{{保留}}"), [{ type: "text", text: "纯文本{{保留}}" }], "纯文本回复不动")
  assert.deepEqual(parseReplyParts("<voice>{{害羞}}你好</voice>"), [{ type: "voice", text: "{{害羞}}你好" }], "语音可用时保留情绪标签")
})

test("output: 只清除残留的 voice 标签", () => {
  assert.equal(stripVoiceTags("你好<voice>世界</voice>"), "你好世界")
  assert.equal(stripVoiceTags("你好<xix><reply>世界</reply>"), "你好<xix><reply>世界</reply>")
  assert.deepEqual(parseReplyParts("<voice></voice><xix>"), [{ type: "text", text: "<xix>" }])
  assert.deepEqual(parseReplyParts("<voice></voice>文字"), [{ type: "text", text: "文字" }])
})

test("output: 语音文本只清 XML 标签，保留换行与标点", () => {
  assert.equal(sanitizeVoiceText("<tag>你好。</tag>\n第二行！"), "你好。\n第二行！")
  assert.equal(sanitizeVoiceText("第一句。\n\n第二句？"), "第一句。\n\n第二句？", "换行与标点原样保留")
  assert.equal(sanitizeVoiceText("**重点** [笑] 😀"), "**重点** [笑] 😀", "只去标签，其余内容不清理")
  assert.equal(sanitizeVoiceText("a < b\nc > d"), "a < b\nc > d", "孤立尖括号不跨行吞内容")
  assert.equal(sanitizeVoiceText(undefined), "")
})

test("output: 引用前缀清理", () => {
  assert.equal(stripQuotePrefix("[引用 abc] hi"), "hi")
  assert.equal(stripQuotePrefix("hi"), "hi")
})

test("output: 清除模型复述的系统标签块", () => {
  const leaked = [
    "正式回复",
    "",
    "<Real_time_status>",
    "  <chat_context><history_messages>内部历史</history_messages></chat_context>",
    "</real_time_status>",
    "",
    '<permission_policy note="用户权限受限，部分操作不可用">',
    "后台任务",
    "</permission_policy>",
    "",
    "<ambient_notice>系统提示</ambient_notice>",
    "<injected_message>狗的光瞬叶: 评价</injected_message>",
    "<schedule_task>[系统] 提醒</schedule_task>",
    "<memory_update>[system] 无</memory_update>",
    "<system_policy>严格遵循</system_policy>",
  ].join("\n")
  assert.equal(stripReservedTags(leaked).trim(), "正式回复")
  assert.deepEqual(parseReplyParts(leaked), [{ type: "text", text: "正式回复" }])
})

test("output: 未闭合的系统标签不泄漏后续内容", () => {
  assert.equal(stripReservedTags("正式<Real_time_status>内部历史"), "正式")
  assert.equal(stripReservedTags("正式</permission_policy>回复"), "正式回复")
  assert.equal(stripReservedTags("正式<voice>语音</voice>"), "正式<voice>语音</voice>", "回复标签不受影响")
  assert.deepEqual(parseReplyParts("<voice>你好<Real_time_status>内部</Real_time_status>再见</voice>"), [{ type: "voice", text: "你好再见" }])
  assert.deepEqual(parseReplyParts("<sticker>开心<system_policy>严格</system_policy></sticker>"), [{ type: "sticker", name: "开心" }])
})

test("output: 表情名转 face 段（含优先级与别名）", () => {
  assert.deepEqual(toMessageSegments("[微笑]hi", {}), [
    { type: "face", id: 14 },
    { type: "text", data: { text: "hi" } },
  ])
  assert.deepEqual(toMessageSegments("[害羞]", {}), [{ type: "face", id: 6 }], "同名时优先小黄脸")
  assert.deepEqual(toMessageSegments("[马到成功]", {}), [{ type: "face", id: 470 }], "规范名优先于协议端别名")
  assert.deepEqual(toMessageSegments("[端午]", {}), [{ type: "face", id: 415 }], "协议端别名可用")
})

test("output: @ 转 at 段", () => {
  const parts = toMessageSegments("hi @123", { isGroup: false })
  assert.equal(Array.isArray(parts), true)
  assert.equal(
    parts.some(p => p.type === "at" && p.qq === "123"),
    true,
  )
  assert.equal(toMessageSegments("plain", {}), "plain")
})
