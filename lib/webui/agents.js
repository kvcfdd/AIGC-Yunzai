import { createHash, randomInt } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import sharp from "sharp"
import YAML from "yaml"
import { withFileLock, writeFileAtomic } from "../ai_core/tools/workspace.js"
import { contextThreshold } from "../ai_core/core/tool-compaction.js"
import conversationStore from "../ai_core/memory/sqlite-store.js"
import { supportedAdapters, resolveModelConfig } from "../ai_core/llm/index.js"
import { mediaCapabilities } from "../ai_core/llm/media-capabilities.js"
import { abortable } from "../ai_core/helpers/abortable.js"
import { HttpError } from "./store.js"

const hash = value => createHash("sha256").update(value).digest("hex")
const protocols = supportedAdapters()
const sessionId = row => Buffer.from(JSON.stringify([row.self_id, row.user_id])).toString("base64url")

// 切换会话或翻阅消息时，只查询选中的账号，避免重新汇总所有历史。
function sessionKeys(id) {
  try {
    const [self_id, user_id] = JSON.parse(Buffer.from(id, "base64url").toString("utf8"))
    if (typeof self_id === "string" && typeof user_id === "string" && sessionId({ self_id, user_id }) === id) return [self_id, user_id]
  } catch {}
  throw new HttpError(400, "会话无效")
}

// 调用参数原样传给页面，签名和其他回放字段留在库内。
const toolMetadata = `CASE WHEN json_valid(payload) THEN
  CASE role
    WHEN 'assistant' THEN CASE WHEN json_type(payload,'$.tool_calls')='array' THEN json_extract(payload,'$.tool_calls') END
    WHEN 'tool' THEN json_extract(payload,'$.name','$.tool_call_id','$.is_error')
  END
END`

// 只提取助手已保存的思考文本，部分适配器按片段保存。
const thinkingText = `CASE WHEN role='assistant' AND json_valid(payload) THEN
  CASE
    WHEN json_type(payload,'$.reasoning_content')='text' AND json_extract(payload,'$.reasoning_content')!=''
      THEN json_extract(payload,'$.reasoning_content')
    WHEN json_type(payload,'$.reasoning_parts')='array' THEN (
      SELECT group_concat(CASE WHEN part.type='object' THEN
        CASE WHEN json_type(part.value,'$.text')='text' AND json_extract(part.value,'$.redacted') IS NULL
          THEN json_extract(part.value,'$.text') END
      END, '') FROM json_each(payload,'$.reasoning_parts') AS part
    )
  END
END`

function toolCalls(raw) {
  if (!raw) return []
  return JSON.parse(raw)
    .filter(call => typeof call?.function?.name === "string")
    .map(({ id, function: fn }) => ({
      id,
      name: fn.name,
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    }))
}

function sessions({ memory, config }, database, query) {
  const db = database || conversationStore._getDb()
  const before = query.before == null ? [] : String(query.before).split(":").map(Number)
  if (before.length && (typeof query.before !== "string" || !/^\d+:\d+$/.test(query.before) || !before.every(Number.isSafeInteger))) throw new HttpError(400, "消息位置无效")
  const keys = query.detail === "1" || before.length ? sessionKeys(query.selected) : []
  const where = keys.length ? "WHERE self_id=? AND user_id=?" : ""
  // 连续向上滚动只需读取更早的消息，目录和清理校验信息沿用打开会话时的版本。
  const tasks = before.length
    ? [{ self_id: keys[0], user_id: keys[1] }]
    : db
        .prepare(
          `SELECT self_id,user_id,max(updated) AS updated FROM (
    SELECT self_id,user_id,max(created_at) AS updated FROM aigc_message ${where} GROUP BY self_id,user_id
    UNION ALL
    SELECT self_id,user_id,max(created_at) AS updated FROM aigc_context ${where} GROUP BY self_id,user_id
  ) GROUP BY self_id,user_id ORDER BY updated DESC, self_id, user_id`,
        )
        .all(...keys, ...keys)
  for (const row of tasks) {
    row.id = sessionId(row)
    row.prompt = "用户 " + row.user_id
    row.subtitle = "机器人 " + row.self_id
  }
  const task = tasks.find(t => t.id === query.selected) || tasks[0]
  if (task) {
    const args = [task.self_id, task.user_id]
    const offset = before.length ? 0 : Math.max(0, Math.min(1000000, parseInt(query.offset, 10) || 0))
    const history = query.history === "1"
    const table = history ? "aigc_message" : "aigc_context"
    const order = history ? "id" : "seq"
    const list = db
      .prepare(
        `SELECT turn,role,${order} AS position,substr(content,1,8193) AS content,created_at,
      ${toolMetadata} AS meta, ${query.thinking === "1" ? `substr(${thinkingText},1,8193)` : "NULL"} AS thinking FROM ${table}
      WHERE self_id=? AND user_id=? AND role!='summary' ${before.length ? `AND (turn, ${order}) < (?, ?)` : ""}
      ORDER BY turn DESC, ${order} DESC LIMIT 31 OFFSET ?`,
      )
      .all(...args, ...before, offset)
    const rows = list.slice(0, 30).reverse()
    // 本批可能从并行调用的中间开始，只向前查同轮最近的助手消息。
    const first = rows[0]
    let preceding = []
    if (first?.role === "tool" && list.length > 30) {
      const previous = db
        .prepare(
          `SELECT ${toolMetadata} AS calls
        FROM ${table} WHERE self_id=? AND user_id=? AND turn=? AND ${order}<? AND role='assistant' ORDER BY ${order} DESC LIMIT 1`,
        )
        .get(...args, first.turn, first.position)
      preceding = toolCalls(previous?.calls)
    }
    task.messages = rows.map(({ meta, position, thinking, ...message }) => {
      if (message.content?.length > 8192) message.content = message.content.slice(0, 8192) + "…"
      if (thinking?.trim()) message.thinking = thinking.length > 8192 ? thinking.slice(0, 8192) + "…" : thinking
      if (message.role !== "tool" || message.turn !== first.turn) preceding = []
      if (message.role === "assistant" && meta) {
        message.calls = toolCalls(meta)
        message.tool = message.calls[0]?.name
      }
      if (message.role === "tool" && meta) {
        const [name, id, failed] = JSON.parse(meta)
        message.tool = name
        message.callId = id
        message.failed = !!failed
        if (id && preceding.length) message.input = preceding.find(call => call.id === id)?.arguments
      }
      return message
    })
    if (!before.length) {
      if (!history) task.summary = db.prepare("SELECT content FROM aigc_context WHERE self_id=? AND user_id=? AND role='summary'").get(...args)?.content
      task.tokens = memory.getSessionTokens(...args)
      if (!task.tokens && memory.estimateSessionTokens) {
        task.tokens = memory.estimateSessionTokens(...args)
        task.estimated = task.tokens > 0
      }
      task.limit = contextThreshold(config)
      task.lastId = db.prepare("SELECT max(id) AS id FROM aigc_message WHERE self_id=? AND user_id=?").get(...args).id
    }
    task.history = history
    task.offset = offset
    task.more = list.length > 30
    task.nextCursor = task.more ? `${first.turn}:${first.position}` : null
  }
  return { tasks, selected: task?.id, hasMore: false }
}

async function clearSession({ memory, requestScheduler }, database, input) {
  const { self_id, user_id, lastId } = input
  if (typeof self_id !== "string" || typeof user_id !== "string" || sessionId(input) !== input.id) throw new HttpError(400, "会话无效")
  const db = database || conversationStore._getDb()
  await memory.awaitCompaction(self_id, user_id)
  const latest = db.prepare("SELECT max(id) AS id FROM aigc_message WHERE self_id=? AND user_id=?").get(self_id, user_id)
  if (requestScheduler.get({ self_id, user_id }) || latest.id !== lastId) throw new HttpError(409, "会话正在使用或已有新消息，请刷新后再试")
  const clearing = memory.clearSession(self_id, user_id)
  memory.beginCompaction(self_id, user_id, clearing)
  await clearing
}

function modelList(config) {
  const aigc = config.aigc || {}
  if (!Array.isArray(aigc.models)) return []
  return aigc.models.map((m, i) => {
    const name = m.name || m.model || "model-" + (i + 1)
    const users = []
    let adapter = aigc.adapter || "gemini"
    const main = aigc.model_config || aigc.models[0]?.name || aigc.models[0]?.model || "model-1"
    if (name === main) users.push("前台")
    for (const [label, entry] of [["群聊旁听", aigc.proactive_group_chat], ["后台任务", aigc.worker], ["记忆整理", aigc.memory], ["多模态", aigc.multimodal], ...(aigc.subagents || []).map(agent => ["子代理 · " + agent.name, agent])]) {
      if (entry && (entry.model_config || main) === name) {
        if (!users.length && entry.adapter) adapter = entry.adapter
        users.push(label)
      }
    }
    const special = users.length ? "" : m.dimensions != null || (aigc.embeddings?.enable && aigc.embeddings.model_config === name) ? "向量嵌入" : [aigc.memory?.rerank_model, aigc.knowledge?.rerank?.model_config].includes(name) ? "重排" : ""
    return { id: String(i), prompt: name, subtitle: m.model || "未指定模型", tag: special || adapter, users, adapter, protocols, media: mediaCapabilities(m, adapter), special, revision: hash(JSON.stringify(m)) }
  })
}

async function probe({ config, provider }, input) {
  const models = modelList(config)
  const row = models.find(t => t.id === input.id)
  if (!row || row.special || row.revision !== input.revision || !protocols.includes(input.adapter) || !["text", "tools", "image"].includes(input.mode)) throw new HttpError(400, "请核对模型与请求类型")
  const modelConfig = resolveModelConfig({ adapter: input.adapter, model_config: row.prompt, retry_count: 0, max_output_tokens: 512 }, config.aigc)
  if (models.filter(m => m.prompt === row.prompt).length > 1) throw new HttpError(400, "存在重名的模型配置，请先修改名称")
  const signal = AbortSignal.timeout(30000)
  const options = { channel: "webui", modelConfig, signal, skipMediaFallback: true }
  const message = { role: "user", content: "这是连通性测试。请只回复 OK。" }
  let color
  if (input.mode === "tools") {
    message.content = "请调用一次 ping 工具，不需要文字回复。"
    options.tools = [{ type: "function", function: { name: "ping", description: "测试连接", parameters: { type: "object", properties: {} } } }]
  }
  if (input.mode === "image") {
    if (!mediaCapabilities(modelConfig).image) throw new HttpError(400, "该配置关闭了图片输入")
    const [name, background] = [
      ["红", "#ff0000"],
      ["绿", "#00ff00"],
      ["蓝", "#0000ff"],
    ][randomInt(3)]
    color = name
    const image = await sharp({ create: { width: 128, height: 128, channels: 3, background } })
      .png()
      .toBuffer()
    message.images = ["data:image/png;base64," + image.toString("base64")]
    message.content = "图片是红色、绿色还是蓝色？只回答一个汉字。"
  }
  const start = Date.now()
  try {
    const res = await abortable(provider.chat([message], options), signal)
    const ok = !res.failed && !res.blocked && (options.tools ? res.tool_calls?.some(call => call.function?.name === "ping") : res.content?.trim() === (color || "OK"))
    return { elapsed: Date.now() - start, passed: !!ok }
  } catch (err) {
    const reason = signal.aborted ? "请求超时" : err.code === "NO_API_KEY" ? "未配置 API Key" : err.status ? "HTTP " + Number(err.status) : "请求失败，请检查模型配置和实时日志"
    throw new HttpError(400, reason)
  }
}

async function skills(store, selected) {
  const tasks = (await store.list()).map(s => ({ id: s.name, prompt: s.name, tag: s.source === "builtin" ? "内置" : s.source === "user" ? "用户" : s.source, subtitle: s.description }))
  const task = tasks.find(t => t.id === selected) || tasks[0]
  if (task) {
    const skill = await store.get(task.id)
    if (!skill) throw new HttpError(404, "技能文件不可用")
    task.files = skill.files
    task.content = skill.content
    if (skill.source === "user") {
      task.raw = await fs.readFile(skill.file, "utf8")
      task.revision = hash(task.raw)
    }
  }
  return { tasks, selected: task?.id }
}

async function updateSkill(store, { id, revision, content }) {
  const skill = await store.get(id)
  if (!skill || skill.source !== "user") throw new HttpError(403, "只可编辑已有的用户技能")
  if (typeof content !== "string" || !content.trim() || content.length > 200000) throw new HttpError(400, "请填写有效的技能内容，最多 20 万字符")
  const dir = path.basename(skill.dir)
  const root = store.roots.find(r => r.source === "user" && path.join(r.dir, dir, "SKILL.md") === skill.file)
  if (!root) throw new HttpError(403, "技能目录无效")
  await withFileLock(skill.file, async () => {
    if ((await fs.realpath(skill.file)) !== path.join(await fs.realpath(root.dir), dir, "SKILL.md")) throw new HttpError(403, "不支持编辑链接文件")
    if (hash(await fs.readFile(skill.file)) !== revision) throw new HttpError(409, "技能已被修改，请刷新后再试")
    if (/^\uFEFF?---\r?\n/.test(content)) {
      const header = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
      if (!header || YAML.parseDocument(header[1]).errors.length) throw new HttpError(400, "技能元数据格式有误")
    }
    if (store.parseSkill(dir, content, skill.file).name !== id) throw new HttpError(400, "请保留原技能名称，避免引用失效")
    await writeFileAtomic(skill.file, content)
    store.setRoots(store.roots)
  })
}

export function getAgents(ai, database, view, query) {
  if (view === "sessions") return sessions(ai, database, query)
  if (view === "skills") return skills(ai.skills, query.selected)
  if (view === "models") return { tasks: modelList(ai.config) }
  if (view === "mcp") {
    const servers = ai.mcp.getServers()
    if (query?.tool != null) {
      const server = servers.find((_, index) => String(index) === query.selected)
      if (!server || hash(JSON.stringify(server)) !== query.revision) throw new HttpError(409, "服务已变化，请刷新后再试")
      const tool = ai.mcp.toolDefinition(server, query.tool)
      if (!tool) throw new HttpError(404, "工具已下线或来源已变化，请刷新工具列表")
      return { tool }
    }
    return { tasks: ai.mcp.overview().map(t => ({ ...t, revision: hash(JSON.stringify(servers[t.id])), subtitle: t.tools.length + " 个工具" })) }
  }
  throw new HttpError(404, "页面不存在")
}

export async function manageAgent(ai, database, view, input) {
  if (view === "sessions" && input.action === "clear") return clearSession(ai, database, input)
  if (view === "skills" && input.action === "save") return updateSkill(ai.skills, input)
  if (view === "models" && input.action === "probe") return probe(ai, input)
  if (view === "mcp" && input.action === "reconnect") {
    const item = getAgents(ai, database, view, {}).tasks.find(t => t.id === input.id && t.revision === input.revision)
    if (!item) throw new HttpError(409, "服务已变化，请刷新后再试")
    try {
      await ai.mcp.reconnect(Number(item.id))
    } catch (err) {
      throw new HttpError(409, err.message)
    }
    return
  }
  throw new HttpError(400, "不支持的操作")
}
