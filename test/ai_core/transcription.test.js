import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import http from "node:http"
import { resolveTranscriptionConfig, transcribeAudio } from "../../lib/ai_core/transcription/index.js"
import { audioDataUriToWav, wavInfo } from "../../lib/ai_core/transcription/util.js"

globalThis.logger = { info() {}, mark() {}, warn() {}, error() {}, debug() {} }

const hasFfmpeg = await new Promise(resolve => execFile("ffmpeg", ["-version"], err => resolve(!err)))

/** 构造指定采样率与声道的 16bit WAV data URI */
function wavDataUri(seconds = 1, sampleRate = 16000, channels = 1) {
  const dataSize = sampleRate * 2 * channels * seconds
  const buf = Buffer.alloc(44 + dataSize)
  buf.write("RIFF", 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write("WAVE", 8)
  buf.write("fmt ", 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2 * channels, 28)
  buf.writeUInt16LE(channels * 2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write("data", 36)
  buf.writeUInt32LE(dataSize, 40)
  return `data:audio/wav;base64,${buf.toString("base64")}`
}

function deepseekConfig(baseURL) {
  return {
    transcription: {
      models: [{ name: "deepseek", base_url: baseURL, api_keys: "test-key", timeout_ms: 5000 }],
    },
  }
}

test("transcription: name 即服务商标识并用于选择配置", () => {
  const cfg = resolveTranscriptionConfig({
    transcription: {
      model_config: "deepseek",
      models: [{ name: "deepseek", api_keys: "b" }],
    },
  })
  assert.equal(cfg.name, "deepseek")
  assert.equal(cfg.providerName, "deepseek")
  assert.equal(cfg.opts.base_url, "https://api.deepseek.com/v1")
  assert.deepEqual(cfg.keys, ["b"])
})

test("transcription: 未配置、缺少 Key 或未知服务商时不可用", () => {
  assert.equal(resolveTranscriptionConfig({}), null)
  assert.equal(resolveTranscriptionConfig({ transcription: { models: [{ name: "deepseek" }] } }), null)
  assert.equal(resolveTranscriptionConfig({ transcription: { models: [{ name: "openai" }] } }), null)
  assert.equal(resolveTranscriptionConfig({ transcription: { models: [{ name: "unknown", api_keys: "x" }] } }), null)
})

test("transcription: DeepSeek ASR multipart 请求与结果", async t => {
  let requests = 0
  let captured = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", chunk => chunks.push(chunk))
    req.on("end", () => {
      requests++
      captured = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body: Buffer.concat(chunks).toString("latin1"),
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ request_id: "req-1", text: "上海今天天气怎么样？", duration_ms: 3200 }))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  const config = deepseekConfig(`http://127.0.0.1:${port}/v1`)
  const audioPath = `test-asr-${Date.now()}-${Math.random()}.wav`

  const text = await transcribeAudio(wavDataUri(), { path: audioPath, config })
  assert.equal(text, "上海今天天气怎么样？")
  assert.equal(captured.method, "POST")
  assert.equal(captured.url, "/v1/tools/asr")
  assert.equal(captured.authorization, "Bearer test-key")
  assert.match(captured.contentType, /multipart\/form-data/)
  assert.match(captured.body, /name="file"/)
  assert.match(captured.body, /RIFF/)

  const again = await transcribeAudio(wavDataUri(), { path: audioPath, config })
  assert.equal(again, "上海今天天气怎么样？")
  assert.equal(requests, 1, "同一音频只请求一次")
})

test("transcription: OpenAI Whisper 兼容接口", async t => {
  let captured = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", chunk => chunks.push(chunk))
    req.on("end", () => {
      captured = { url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString("latin1") }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ text: "hello world" }))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  const config = { transcription: { models: [{ name: "openai", base_url: `http://127.0.0.1:${port}`, api_keys: "test-key", model: "whisper-1", timeout_ms: 5000 }] } }
  const text = await transcribeAudio(wavDataUri(), { path: `test-asr-${Date.now()}-${Math.random()}.wav`, config })
  assert.equal(text, "hello world")
  assert.equal(captured.url, "/v1/audio/transcriptions")
  assert.equal(captured.authorization, "Bearer test-key")
  assert.match(captured.body, /name="model"/)
  assert.match(captured.body, /whisper-1/)
})

test("transcription: OpenAI 自定义 Authorization 头优先", async t => {
  let captured = null
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      captured = { authorization: req.headers.authorization }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ text: "custom auth" }))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  const config = { transcription: { models: [{ name: "openai", base_url: `http://127.0.0.1:${port}`, api_keys: "test-key", headers: { Authorization: "Token custom" }, timeout_ms: 5000 }] } }
  const text = await transcribeAudio(wavDataUri(), { path: `test-asr-${Date.now()}-${Math.random()}.wav`, config })
  assert.equal(text, "custom auth")
  assert.equal(captured.authorization, "Token custom")
})

test("transcription: 非目标采样率 WAV 转为 16kHz 单声道", { skip: !hasFfmpeg && "ffmpeg 不可用" }, async () => {
  const input = wavDataUri(0.2, 44100)
  const out = await audioDataUriToWav(input, { sampleRate: 16000 })
  const info = wavInfo(out)
  assert.equal(info.sampleRate, 16000)
  assert.equal(info.channels, 1)
  assert.ok(out.length < Buffer.from(input.split(",")[1], "base64").length)
})

test("transcription: 超出上限的 WAV 不被快路径放行", { skip: !hasFfmpeg && "ffmpeg 不可用" }, async () => {
  await assert.rejects(audioDataUriToWav(wavDataUri(), { maxBytes: 100 }), /过大/)
})

test("transcription: Xinference 本地服务无需 Key", async t => {
  let captured = null
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      captured = { url: req.url, authorization: req.headers.authorization }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ text: "本地转写" }))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  const config = { transcription: { models: [{ name: "xinference", base_url: `http://127.0.0.1:${port}/v1`, model: "whisper-large-v3" }] } }
  const text = await transcribeAudio(wavDataUri(), { path: `test-asr-${Date.now()}-${Math.random()}.wav`, config })
  assert.equal(text, "本地转写")
  assert.equal(captured.url, "/v1/audio/transcriptions")
  assert.equal(captured.authorization, undefined)
})

test("transcription: 非 2xx 抛出带状态码的错误", async t => {
  const server = http.createServer((req, res) => {
    req.resume()
    res.writeHead(429, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "busy" }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  await assert.rejects(transcribeAudio(wavDataUri(), { path: `test-asr-${Date.now()}-${Math.random()}.wav`, config: deepseekConfig(`http://127.0.0.1:${port}/v1`) }), err => err.status === 429 && /429/.test(err.message))
})

test("transcription: 失败结果短暂缓存，不重复请求", async t => {
  let requests = 0
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      requests++
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "down" }))
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())

  const port = server.address().port
  const config = deepseekConfig(`http://127.0.0.1:${port}/v1`)
  const audioPath = `test-asr-fail-${Date.now()}-${Math.random()}.wav`

  await assert.rejects(transcribeAudio(wavDataUri(), { path: audioPath, config }))
  const text = await transcribeAudio(wavDataUri(), { path: audioPath, config })
  assert.equal(text, "")
  assert.equal(requests, 1, "同一音频失败后短时间内不再请求")
})
