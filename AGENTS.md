# AGENTS.md

## 1. 项目定位

AIGC-Yunzai 由两部分组成：

1. **Bot 宿主框架**：适配器接入、事件分发、插件运行时、配置、渲染、WebUI、SQLite 持久化。
2. **内置 LLM Agent**：触发感知、单轮对话编排、工具调用循环、记忆、知识库、技能、MCP、TTS、定时注入。

它不是“Bot 外挂一个 AI 服务”，而是把 Agent 运行时作为宿主的子系统：`Bot.aigc` 与插件系统同级，AI 可以调用宿主能力（读写文件、执行命令、操作群/用户、调用插件命令、渲染图片），宿主也可以向 AI 注入消息、注册工具与技能。

运行形态是**单 Node 进程、ESM、无构建步骤**。默认同时提供 HTTP/WebSocket 服务、插件热加载、共享 Chromium 渲染和 WebUI；所有状态最终落到 SQLite 与本地文件，不依赖外部 Redis。

## 2. 总体架构

```
QQ / OneBot / QQBot / GSUID / stdin
              │
              ▼
      plugins/adapter  ──►  Bot（EventEmitter + 服务定位器）
              │                    │
              │                    ├─► lib/events/* ──► PluginsLoader ──► plugin rules / accept / handler
              │                    │                                            │
              │                    │                                            ├─► e.runtime ──► genshin / miao 模型
              │                    │                                            └─► e.runtime.render ──► renderer ──► Chromium
              │                    │
              │                    ├─► Bot.aigc（AIGC Agent）
              │                    │      ├─ 感知 / 触发
              │                    │      ├─ 对话编排 / 工具循环
              │                    │      ├─ LLM Provider
              │                    │      ├─ 记忆 / 知识库 / 技能 / MCP
              │                    │      └─ 输出 / TTS / 定时注入
              │                    │
              │                    └─► WebUI（同一 Express，挂载 /yunzai）
              │
              ▼
       SQLite（data/db/data.db、data/aigc/knowledge/kb.db） + 本地文件
```

分层职责：

| 层 | 职责 | 主要位置 |
| --- | --- | --- |
| 接入层 | 平台适配器、WebSocket/HTTP 接入、平台事件 → 统一事件 | `plugins/adapter`、`lib/events`、`lib/bot.js` |
| 调度层 | 事件总线、插件发现与匹配、权限、上下文、冷却/黑白名单 | `lib/plugins`、`lib/listener` |
| 基础能力层 | 配置、SQLite、Redis 兼容层、渲染、WebUI、工具函数 | `lib/config`、`lib/db.js`、`lib/redis`、`lib/renderer`、`renderers`、`lib/webui` |
| AI 层 | 触发感知、对话编排、工具、记忆、知识库、模型接入、输出 | `lib/ai_core`、`plugins/system/aigc.js` |
| 插件层 | 宿主插件、游戏插件、示例插件、插件 Agent 资产 | `plugins/*` |
| 外部依赖 | QQ 协议端、LLM/Embedding/TTS API、MCP Server、Git 远端 | 网络 |

顶层目录职责：

| 目录/文件 | 职责 |
| --- | --- |
| `app.js` | 进程入口与启动模式选择 |
| `lib/` | 宿主核心：Bot、配置、事件、插件运行时、渲染、存储、WebUI、AIGC |
| `lib/ai_core/` | AIGC Agent 运行时（感知、编排、模型、工具、记忆、知识库、输出） |
| `renderers/` | 渲染后端（Playwright、独立 HTTP 渲染服务） |
| `plugins/` | 宿主插件、适配器、示例插件，以及独立游戏插件仓库 |
| `config/default_config/` | 宿主默认配置（随版本发布） |
| `config/config/` | 用户运行时配置（启动时生成，通常不进入版本库） |
| `skills/` | 内置 AI 技能 |
| `data/` | 运行时状态：SQLite、媒体缓存、长期记忆、插件数据 |
| `temp/` | 渲染模板、ViewData、工具输出等可丢弃产物 |
| `logs/` | 命令日志与错误日志 |
| `test/` | AI 核心测试与 WebUI 冒烟脚本 |
| `resources/` | 宿主静态资源 |

## 3. 进程生命周期

### 3.1 启动入口

`app.js` 是唯一入口，根据启动参数选择模式：

- `stop`：向本地 HTTP 服务发送退出请求。
- `daemon`：守护进程，反复拉起主进程，直到主进程以约定退出码结束。
- `pm2` / `start`：标记为 PM2 或外部托管启动，影响退出与重启策略。
- 默认：前台内部启动。

随后创建全局 `Bot`（`lib/bot.js` 中的 `Yunzai` 类实例）并调用 `Bot.run()`。

### 3.2 `Bot.run()` 启动序列

启动顺序是架构上的硬约束：

1. `lib/config/init.js`：日志、时区、全局错误捕获、SQLite/Redis 兼容层初始化。
2. 动态加载 `lib/ai_core`，挂到 `Bot.aigc`。
3. 初始化 MCP 连接。
4. 恢复持久化定时任务（`aigc.schedule.init`），注入 `aigc.injectMessage`，并初始化后台任务存储、恢复未完成任务（`aigc.worker.init`）。
5. 启动 Express / HTTP / WebSocket 服务。
6. 注册 WebUI。
7. 可选启动 HTTPS。
8. 加载插件（`lib/plugins/loader.js`）。
9. 扫描已加载插件的 Agent 资产（`lib/ai_core/plugin-assets.js`）。
10. 加载事件监听与适配器（`lib/listener/loader.js`）。
11. 将 `Bot.stat.online` 置为 2，触发 `online` 事件。

要点：

- **AIGC 核心先于插件加载**：插件在构造/初始化阶段就可以访问 `Bot.aigc`。
- **插件 Agent 资产在插件之后、监听器之前加载**：插件可以先注册工具/技能根，再开始接消息。
- **服务先启动、监听器最后加载**：HTTP 服务在插件加载前已开始监听（鉴权中间件会等待 `online` 完成后放行），适配器要等插件就绪后才接入消息。
- `stat.online` 有 `0 → 1 → 2` 三态；HTTP/WS 鉴权中间件会等待 `online` 完成后再放行。

### 3.3 退出与重启

- 内部启动：直接 `process.exit()`。
- 外部启动：以约定退出码交给守护进程。
- PM2：调用 PM2 脚本重启/停止。
- `/exit` HTTP 端点只接受本机请求。
- 重启前会关闭存储客户端；Windows 上不走 `process.execve`，而是重新拉起子进程。

## 4. 消息接入与事件总线

### 4.1 适配器层

适配器位于 `plugins/adapter`，启动时注册到 `Bot.adapter`，由监听器加载器统一 `load()`：

- **OneBotv11**：反向 WebSocket，路径 `/OneBotv11`；把 OneBot 事件转成统一事件，把统一消息段转成 OneBot API 调用。
- **QQBot**：QQ 开放平台官方 SDK，支持 WebSocket / Webhook，处理 Markdown、按钮、被动回复等平台差异。
- **GSUIDClient**：作为客户端连接早柚核心。
- **stdin**：交互式终端输入，默认 bot_owner；用于无协议端时本地调试。

需要反向 WebSocket 的适配器通过 `Bot.wsf` 注册路径处理器，所有适配器都通过 `Bot.em()` 投递事件。平台差异被收敛在适配器内部，插件层只面对统一事件对象。

### 4.2 事件归一化

`Bot.em(name, data)` 会先调用 `Bot.prepareEvent()` 补齐：

- `bot` / `friend` / `group` / `member` 对象；
- `reply` 发送函数；
- 昵称、群名、发送者信息；
- 适配器 ID / 名称。

事件名支持层级：如 `message.group.normal` 会依次触发 `message.group.normal`、`message.group`、`message`。

`PluginsLoader.dealEvent()` 再派生插件常用字段：

- `e.msg`（文本拼接）、`e.img` / `e.video` / `e.audio` / `e.file`；
- `e.atBot`、`e.at`、`e.reply_id`、`e.getReply`；
- `e.isPrivate` / `e.isGroup` / `e.isMaster`；
- `e.logText`、`e.recall`、`e.only_reply_at`。

### 4.3 事件分发

`lib/events/*` 是宿主级监听器：

- `message` / `notice` / `request` → `PluginsLoader.deal(e)`；
- `connect` → 注册 Bot 账号、发送上线通知；
- `online` → 一次性启动完成标记。

`Bot` 是 EventEmitter，同时是**多账号服务定位器**：

- 内部维护 `bots` 映射与 `uin` 数组；
- 访问 `Bot.xxx` 时优先取宿主方法，其次取 `util` 方法，最后回退到某个 Bot 账号；
- `Bot.pickFriend` / `pickGroup` / `pickMember` 负责跨账号路由；
- `Bot.uin` 在多账号时解析为一个可用账号。

## 5. 插件运行时

### 5.1 发现与加载

`lib/plugins/loader.js` 扫描 `plugins/`：

- 目录下存在 `index.js`：整个目录作为一个模块导入，模块导出的每个插件类都注册；**不参与热更新**。
- 目录下没有 `index.js`：该目录顶层每个 `.js` 文件分别作为插件加载，并由 chokidar 监听；子目录（如 `agent/`）不会被当作插件。
- 模块可以导出 `apps` 映射，加载器会展开。

加载单个插件时：

1. 用第一个实例执行 `init()` 并收集 `task`；
2. 再用第二个实例作为“处理实例”保存到优先级表；
3. 编译 `rule.reg` 为正则；
4. 注册 `handler`；
5. 按 `priority` 升序排序。

这意味着**构造函数应保持轻量**，真正的 I/O 放在 `init()` 或按需执行；插件实例会按事件反复创建。

### 5.2 插件模型

插件是 `lib/plugins/plugin.js` 的子类，核心字段：

- `name` / `dsc`：功能名与描述；群级 enable/disable 也按 `name` 匹配。
- `event`：监听事件，默认 `message`。
- `priority`：数字越小越先执行。
- `rule`：命令规则数组，元素包含正则、处理方法、可选事件、权限、日志开关。
- `task`：定时任务数组（cron + 方法名），由 `node-schedule` 注册。
- `handler`：跨插件钩子注册。
- `accept(e)`：规则匹配前的预处理钩子。
- `init()`：加载期初始化；返回 `"return"` 可跳过该插件。

### 5.3 单条消息的调度流程

`PluginsLoader.deal(e)` 的职责链：

1. 统计收发消息。
2. 黑白名单检查。
3. 冷却、重复消息节流、禁言检查。
4. 事件字段归一化。
5. 初始化 `e.runtime`。
6. 按事件类型与群级 enable/disable 过滤插件。
7. 执行各插件的 `getContext` 会话钩子。
8. 判断 `only_reply_at`：不满足则直接结束（非私聊/非 @/非别名消息不进入规则阶段）。
9. 游戏前缀标准化：星铁前缀 → `#星铁` + `e.game = "sr"`；绝区零前缀 → `#绝区零` + `e.game = "zzz"`。
10. 依次执行 `accept(e)`：返回真值停止后续 accept，返回 `"return"` 终止整条事件。
11. 按优先级遍历规则：先匹配事件，再匹配正则；权限通过后执行处理方法。
12. 处理方法返回 `false` 表示“未消费”，继续尝试后续规则/插件；其他返回值（包括 `undefined`）表示消费该事件。
13. 规则一旦匹配就结束遍历，即使处理函数抛错或权限不足；只有显式 `false` 才放行。

群配置的 `onlyReplyAt` 决定规则阶段是否执行：默认允许所有群消息进入；开启“仅 @”后，非 @/非别名消息不会到达插件，AIGC 的群旁听也依赖这一前提。

### 5.4 权限、上下文与 Handler

- `permission` 支持 `master` / `owner` / `admin` / `all`，规范写法为 `master` 并兼容 `bot_owner`，在处理方法执行前检查。
- 插件上下文（`setContext` / `getContext` / `awaitContext` / `finish`）按“插件 + Bot + 用户/群”存储，用于多步对话。
- `lib/plugins/handler.js` 是跨插件钩子注册表：按 key 分组、按优先级执行，处理函数可通过 `reject` 决定是否继续传递。典型用途是让游戏插件接管验证码、请求错误等宿主事件。

### 5.5 Runtime 与全局变量

`lib/plugins/runtime.js` 为每条事件构建 `e.runtime`：

- `uid` / `user` / `hasCk`；
- `getMysInfo` / `getMysApi` / `createMysApi`；
- `render(plugin, path, data, cfg)`；
- `handler` 代理；
- 在模块加载时尝试导入 genshin 模型与 miao 版本信息，缺失则降级。

宿主在启动时设置以下全局变量，插件应直接使用而不是 import：

`Bot`、`logger`、`redis`、`segment`、`plugin`、`Renderer`。

### 5.6 热更新边界

- 无 `index.js` 的插件目录：顶层 `.js` 文件变更后自动重新导入。
- 有 `index.js` 的插件目录：不热更新，必须重启。
- `lib/`、`renderers/`、配置默认值、构造函数/定时任务中捕获的值：需要重启。
- YAML 用户配置由 watcher 重新读取，但已捕获到内存的值不会自动刷新。

## 6. 配置系统

### 6.1 双层 YAML

- `config/default_config/*.yaml`：随宿主发布的默认值。
- `config/config/*.yaml`：运行时用户配置；启动时从默认值补齐缺失文件，通常被 git 忽略。

`lib/config/config.js` 提供：

- `cfg.<name>` / `cfg.getConfig(name)` / `cfg.getAllCfg(name)`；
- 默认层与用户层的浅合并；
- 文件监听与缓存失效；
- `cfg.setConfig(name, key, value)` 写入用户层；
- 群级配置按 `default → bot:default → group → bot:group` 叠加。

### 6.2 配置域

- `other`：bot_owner、黑白名单、私聊策略、加好友/入群策略。
- `server`：HTTP/WS 端口、URL、鉴权、HTTPS。
- `bot`：日志等级、插件加载超时、消息统计、数据保留、定时更新/重启。
- `group`：群级冷却、@ 策略、别名、功能启停。
- `renderer`：浏览器并发、重启阈值、空闲回收、渲染格式。
- `aigc`：Agent 的全部行为（模型、工具、记忆、知识库、MCP、TTS、系统提示词）。
- `db`：SQLite 文件路径。
- `gsuid` / `qqbot` / `maint_task`：对应适配器与维护任务。

### 6.3 WebUI 配置面

WebUI 位于 `lib/webui`，与主服务共用 Express，挂载在 `/yunzai`：

- bot_owner 发送 `#登录` 获取一次性密钥，换取会话 Cookie；
- 配置编辑支持“按 schema 的字段编辑”和“原始 YAML 编辑”；
- 配置写入走原子替换，并触发宿主缓存失效；
- 同时提供仪表盘、知识库管理、记忆便签与故事管理、miao 帮助主题管理。

WebUI 只管理宿主核心配置；游戏插件自己的配置体系（如 miao 的 schema/YAML、genshin 的 `defSet`/`config`）仍由插件自身负责。

## 7. 存储层

### 7.1 统一 SQLite

主库默认 `data/db/data.db`，同时承载：

- 插件/sequelize 表；
- Redis 兼容层表；
- AIGC 对话历史与上下文表；
- AIGC 记忆故事与长期便签表；
- AIGC 定时任务表；
- 消息/token 统计键。

`lib/db.js` 通过共享连接注册表复用同一个可写 better-sqlite3 连接；`lib/modules/sqlite3` 是 sqlite3 API 垫片，供 sequelize 等旧接口使用。

### 7.2 Redis 兼容层

`lib/redis` 不是 Redis 客户端，而是**基于 SQLite 的 node-redis v4 形状兼容层**：

- 支持 string / hash / zset / set / list / pipeline 等常用命令；
- 惰性过期 + 后台清扫；
- 命令名大小写别名；
- 未实现的命令会直接抛错，而不是静默失败。

因此：需要新的 Redis 能力时，应在 `lib/redis/` 补充实现，而不是引入真实 Redis 依赖。

### 7.3 AIGC 数据

- `aigc_message`：只增不减的完整对话历史，供记忆故事整理与审计。
- `aigc_context`：当前实际发送给模型的上下文窗口（摘要 + 最近若干轮），可被压缩重写。
- `aigc_memory_story`：按天按话题切分的记忆故事，含时间段、大意、重要性、原始对话与向量状态；支持全文检索与向量检索。
- `aigc_memory_note`：用户与群的长期便签，含类别、状态、来源故事、过期时间与最后确认时间。
- `aigc_schedule`：持久化定时/一次性任务。
- `aigc_worker_task`：后台任务的上下文、状态、token 与投递记录。
- `aigc_attachment` 保存附件 ID、会话归属、类型、缓存路径、大小与时间。`aigc_worker_attachment` 保存任务可用的原件、工具产物和本轮成品顺序，不存媒体二进制。
- `aigc:token:*` 与 `Yz:count:*`：token 用量与消息统计，按保留期清理。

### 7.4 知识库独立库

知识库使用独立 SQLite 文件 `data/aigc/knowledge/kb.db`，避免污染对话记忆库：

- `kb` / `kb_document` / `kb_chunk` 存元数据与分块；
- FTS5 trigram 全文索引；不可用时回退 LIKE；
- `sqlite-vec` 存向量（启用 embedding 时）；
- 文档解析、分块、向量化、写入在串行任务队列中执行，WebUI 可轮询进度。

### 7.5 文件状态

- `data/aigc/chat`：下载/转码后的媒体缓存，供历史引用。
- `data/sticker`：模型可发送的表情包，文件名与所在目录名作为表情名参与匹配。
- `data/aigc/tmp`：临时文件。
- `temp/`：渲染模板、ViewData、工具输出等可丢弃产物。
- `logs/`：命令日志与错误日志。
- `data/` 整体是运行时状态，不进入宿主版本库。

## 8. 渲染子系统

### 8.1 渲染器抽象

`lib/renderer/Renderer.js` 定义渲染器基类：

- `id` / `type` / `render`；
- `dealTpl()`：art-template 渲染模板，写入 `temp/html`；
- 模板文件变更监听；
- 输出为图片或图片数组。

`lib/renderer/loader.js` 扫描 `renderers/*/index.js`，加载所有渲染后端；默认使用 `playwright`。

### 8.2 浏览器单例

`lib/renderer/browser.js` 是进程级 Chromium 单例：

- 所有任务经 `browser.runTask()` 进入统一并发队列；
- 并发上限、任务计数重启、空闲回收由 `renderer.yaml` 控制；
- `getBrowser()` 在任务上下文外会直接抛错，防止绕过队列；
- 任务回调内再次 `runTask()` 会直接执行，避免自锁。

任何插件或子系统都不得自行启动 Chromium；必须复用该单例。

### 8.3 Playwright 渲染流水线

`renderers/playwright` 的流程：

1. art-template 渲染 HTML 到 `temp/html`；
2. 从浏览器单例获取实例，创建独立 context/page；
3. 加载页面、注入全局样式；
4. 等待字体与图片解码；
5. 定位容器并调整视口；
6. 截图（支持 PNG/JPEG/WebP、超限降级、长图分片）；
7. 关闭 context。

### 8.4 独立渲染服务

`renderers/server` 可选启用一个独立的 HTTP 渲染服务（默认本机端口）：

- 接收 HTML 或 URL、选择器、视口、格式等参数；
- 同样走浏览器单例队列；
- 返回图片二进制；
- 供非 Yunzai 生态项目复用渲染能力。

### 8.5 插件侧入口与调试

插件通常通过 `e.runtime.render()` 或 miao 的 `Common.render()` 渲染：

- 自动计算插件资源路径、miao 资源路径、布局路径、模板路径；
- 默认发送图片；`retType: "base64"` 可只取图片数据；
- 宿主运行时硬编码了 `plugins/miao-plugin/resources` 作为布局与资源根，因此标准渲染路径与 miao-plugin 强耦合。

调试流程：`node . dev` 会把每次渲染的数据写入 `temp/ViewData/`，`pnpm web` 启动模板调试页重放这些数据。

## 9. AIGC 智能体子系统

### 9.1 分层总览

```
适配器消息 / 注入消息 / 定时任务
              │
              ▼
       感知层：trigger / turn-input / media-resolver / system-prompt
              │
              ▼
       编排层：request-scheduler → dialogue → tool-loop / compaction
              │                    │
              │                    ├─► tools（builtin / plugin / MCP）
              │                    ├─► skills
              │                    ├─► memory
              │                    └─► knowledge
              ▼
       模型层：provider（gemini / openai / anthropic / responses）
              │
              ▼
       输出层：reply-format / reply-sender / TTS / turn-trace
              │
              ▼
       持久化：SQLite + 文件
```

`lib/ai_core/index.js` 是组装点，导出 provider、memory、tools、mcp、skills、knowledge、voice、dialogue、worker、schedule、requestScheduler、injectMessage，并挂到 `Bot.aigc`。

### 9.2 触发与感知

AIGC 的入口是 `plugins/system/aigc.js`：

- 它是优先级最低的插件，带 catch-all 规则，因此只处理“前面插件都没有消费”的消息；
- 提供 `#开启aigc` / `#关闭aigc` / `#结束对话` / `#结束全部对话` / `#我的记忆` / `#群记忆` / `#删除记忆`等管理命令；
- 裸 @ 是否进入对话由 `reply_on_bare_at` 控制。

`perception/trigger.js` 负责门控：

- 全局开关、私聊开关、仅真好友私聊；
- QQ 黑名单、群白名单；
- 群内 @bot 触发；
- 群旁听：关键词或概率触发，但在已有请求进行中、或上一条请求刚结束时保持静默；旁听轮以 `<ambient_notice>` 作为用户消息，不注入触发用户长期便签、工作区与权限提示；语音白名单只看群环境，不看触发用户；
- 前缀过滤；
- 注入消息绕过用户侧前缀过滤。

感知层还把平台消息转成“一个 turn”：

- 文本重建（@、图片、文件、合并转发等转成可读文本）；
- 媒体解析（图片/视频/音频/文件下载、转码、缓存、内联编码或路径引用）；
- 系统提示词构建（人格、技能目录、协作提示、系统策略；工具按配置直接挂载为函数定义，能力型提示按实际挂载生成）；
- 每轮实时上下文（长期记忆、知识库检索结果、群聊历史、触发方式；工作区提示跟随实际挂载的文件或命令工具且仅 bot_owner，工具锁定提示仅普通用户，语音与后台任务可用性按配置提示；背景资料在前，这些约束靠后）。

### 9.3 单轮对话编排

`core/dialogue.js` 负责一轮从输入到输出的完整流程：

1. 请求调度：同一用户已有请求时合并/排队/打断；
2. 媒体预处理：把本轮媒体变成模型可消费的形式；
3. 构建用户消息与运行时上下文；
4. 读取历史、上下文、记忆摘要，必要时压缩；
5. 进入工具循环；
6. 落盘本轮记录（完整历史 + 实际上下文）；
7. 解析并发送回复（文本/语音/表情包/分条/引用）；
8. 可选转发本轮过程轨迹。

### 9.4 请求调度与打断

`core/request-scheduler.js` 按 `self_id:user_id` 维护进行中的请求：

- `plan()` 按阶段决定新输入的去向。准备和模型生成阶段可以打断并同步交接未完成的输入，工具执行、压缩和插话预处理期间只追加消息，落盘期间排队，避免把同一轮同时作为历史和未完成输入重播。
- 用户输入与系统注入相遇时排队，不同目标群或私聊的注入也互相排队。排队者在调度权释放后重新判断，下一轮读历史前还需等待压缩完成。合并的注入消息单独等到回复发送结束后获取投递结果。
- `#结束对话` 可中止该用户请求；
- 群内出现 @bot 时，可中止该群的旁听请求；
- 记录群内最近一次请求结束时间，用于旁听静默期；
- `#结束全部对话` 可中止所有请求。

### 9.5 工具循环与上下文压缩

`core/tool-loop.js` 是 Agent 的核心循环：

- 调模型；
- 若返回 `tool_calls`，同批并发执行并回传，继续下一轮；一次回复调用多个工具只计一轮；
- 若返回文本，结束本轮；
- 有最大思考轮次上限，超限后额外强制一次纯文本回复；
- 思考轮次状态栏：前台不显示；后台只在配置超过 50 轮且当前达到第 50 轮后显示；子代理始终显示。

架构上采用“**API 增量请求、本地全量累积**”：

- 本轮实际发送给 API 的消息、实际写入上下文的记录、完整历史记录三者分开维护；
- 工具结果可携带文本、图片、音频、视频、文件路径；
- 大输出可截断/落盘，避免撑爆上下文；
- 工具调用组可被压缩成摘要，保留最近若干轮；
- 前台达到 `aigc.front_context_window_k`、后台达到 `aigc.worker.context_window_k` 时触发压缩，单位 k token，默认 100 与 600，0 表示关闭；压缩保留最近 1/10 的轮次，至少 3 轮、最多 10 轮，前台不再按轮次触发压缩；
- 压缩在每次模型请求前同步检查并按需执行，轮末还会异步压缩一次；两者都用屏障避免下一轮读到压缩中的上下文；
- 同一循环被前台与后台任务复用，通过 `toolPolicy` 限制可用工具，并把压缩摘要随结果返回供任务续聊。

工具循环各模块的分工如下。

- `core/tool-loop.js` 编排模型请求、插话、工具批次与轮末快照。轮次用尽时强制文本回复，与普通请求共用消息构造和输出清洗。
- `core/tool-batch.js` 并发执行同批工具，按调用顺序返回结果。参数、执行或序列化错误只影响单次调用。每批工具绑定发起该批调用时的会话，发送中间文本时到达的插话从下一批起生效。
- `core/context-window.js` 管理单次循环的模型上下文、用量基线、请求前与轮末压缩及摘要写回。完整历史独立保留。`core/tool-compaction.js` 提供 token 估算、阈值判断、工具组选择与轮次保留策略。
- `llm/message-builders.js` 只在请求副本中添加运行环境、摘要与缓存标记。Responses 回放项同步清洗正文，并移除因截断或强制文本回复而未执行的工具调用。

### 9.6 记忆体系

分为三层：

1. **会话上下文**：`aigc_message`（完整历史）+ `aigc_context`（当前窗口）+ 压缩摘要。
2. **记忆故事**：`aigc_memory_story`，每天由总结模型按话题整理 1-3 个故事，保存时间段、大意、重要性与原始对话；支持全文/向量检索与重排。`memory_search` 返回带 `story_id` 的大意，`memory_read` 按 `story_id` 读取原文；非旁听、非注入轮还会自动召回最多 3 条相关故事注入运行时上下文。
3. **长期便签**：`aigc_memory_note`，按用户与群保存类别、状态、来源故事、过期时间与最后确认时间；每轮自动注入有效便签，通过 `memory_update` 工具或 WebUI 记忆页维护，群便签不限制用户身份，后台任务不能写入。故事生成后由小模型继续沉淀用户便签的新增、更新、过期与完成操作；沉淀前会检索同一用户过去最多 5 条相关故事作为只读上下文，故事行仍按天独立、不做跨天合并；未完成沉淀的日子最多重试 3 次。

前台从首轮起在同一个 SQLite 事务中写入历史与实际上下文，普通轮复用序列化结果。上下文追加通过保存点隔离，失败时保留历史与已有摘要，下一次读取按最近 10 个实际存在的轮号重建上下文。历史写入失败时释放压缩屏障，并清零本次 token 基线。

记忆的清理：

- `#结束对话` 结束单个用户的会话：清空历史与实际上下文；
- `#结束全部对话` 结束全部会话；
- `#(删除|清除|清理)[全部]记忆` 删除记忆故事与用户便签，并记录清除时间点；
- 定时任务按保留期清理历史、统计与 token 记录；
- 所有批量删除每批最多 200 行，批间让出事件循环；单会话按索引前缀分批，过期轮次从临时轮次表驱动删除，记忆故事先摘 FTS 再分批删除，清理期间检索回退 LIKE；
- 记忆故事任务按天补齐；WebUI 删除某天最后一个故事时写入按天墓碑，夜间任务不再重建该天，清除记忆会移除墓碑。
- 旧版 `aigc_memory_day` 表与 `data/aigc/memory` Markdown 不再读取，也不参与清除命令；升级后需要手动清理。

旁听模式不注入发送者个人画像，并过滤黑名单用户的历史发言，避免隐私与语境割裂。

### 9.7 工具系统

`tools/tool-registry.js` 是全局工具注册中心：

- 工具定义：`name` / `description` / `parameters`（JSON Schema）/ `execute` / `permission` / `enabled` / `source` / `requiresSession` / `requiresWorker` / `capabilities`。
- **配置直挂**：前台、子代理与后台可见的工具分别由 `aigc.front_tools`、`aigc.subagents[].tools`、`aigc.worker.tools` 选择；选中的工具全部直接导出为函数定义，不再有渐进式目录与 `tool_view` / `tool_exec`。`skill`、`subagent`、`worker_task` 不参与选择，由配置状态自动挂载，配置项中的同名条目一律忽略。
- **挂载即提示**：`mountedTools()` 与实际函数定义使用同一可见性判断，汇总工具名、能力与是否含会话工具；能力型提示由 `tools/prompt-hints.js` 按能力生成，前台、子代理与后台共用，未挂载的工具不产生对应提示。
- **触发方式不改结构**：系统提示词与工具函数定义只由配置与挂载集合决定，旁听、注入与普通前台轮保持一致以复用缓存前缀；触发方式相关的行为限制放在工具执行层。
- 插件与 MCP 工具不区分调用方式，选中即直接挂载；后台执行层按来源拒绝插件工具，MCP 工具可由 `aigc.worker.tools` 选中后使用。
- `requiresSession` 标记依赖当前会话对象的工具，例如发送媒体、互动、群管理、记忆、用户信息、拉黑、定时任务与插件命令；这些工具不会下发给后台，执行层也会拒绝，WebUI 的后台工具列表直接隐藏。
- `requiresWorker` 标记仅后台任务可用的工具，当前为 `worker_finish` 与 `request_input`；前台与子代理的挂载集合直接过滤，执行层也会拒绝。
- 前台与后台技能分别由 `aigc.front_skills`、`aigc.worker.skills` 选择；配置了技能时对应侧自动挂载 `skill` 工具，未配置时工具与技能目录都不出现。
- 工具执行上下文由 `tool-context.js` 注入服务（配置、记忆、LLM、调度、技能、Redis、日志、Bot、注入器），工具不直接依赖全局单例。

内置工具按能力分组：

- 文件系统：读、写、编辑、glob、grep；
- Shell：PowerShell / Bash（bot_owner-only）；
- Web：搜索、抓取；
- 媒体：`media` 负责加载与发送，依赖会话环境；`media_load` 只负责加载给模型，后台可用；
- 表情包：`sticker_list` 列出 `data/sticker` 中的表情包文件、存放位置与扩展名，支持关键词筛选；
- Agent 元能力：技能加载、子代理调用、插件命令、记忆检索/原文回查/更新、知识库检索、定时任务；
- 后台任务：`worker_task` 派发/续聊/查询/取消，`worker_finish` 仅供后台执行器结束任务，`request_input` 仅供后台执行器向用户提问并挂起；
- 宿主操作：用户信息、互动、拉黑、群成员管理、群名片、群公告、消息撤回；
- MCP：外部服务器工具。

`plugin_command` 以当前用户身份复制事件执行插件命令，复用正常规则匹配与权限检查；插件文本回复拦截给模型，图片等非文本内容正常发送并回传图片；跳过冷却与消息统计，同时上报 GSUID 并按 msg_id 最多等待 10 秒回包，回包文本同样拦截，图片发送并回传；本地插件执行超过 10 秒仍未结束时立即返回已产生的内容，没有内容时提示仍在执行；本地已命中且执行完成时立即结束等待，只合并当时已到达的回包；本地未命中且插件侧无回包时提示可能正则错误或仍在执行；执行时跳过 AIGC 兜底避免递归。

权限与边界：

- 前台 `pwsh` / `bash` / `write` / `edit` 仅 bot_owner 可执行；后台作为内部执行器按 `worker.tools` 配置执行，不继承会话权限；
- 非 bot_owner 只能读取与搜索，且限制在 `data/aigc/chat`、`data/aigc/tmp`、`temp`、`skills`、`data/skills`、`logs` 等目录；
- 路径解析会拒绝越界与项目根目录操作；
- 写入使用原子替换；
- 工具参数由各工具自行校验；
- 工具结果统一规范化，媒体字段与文本分离。

### 9.8 技能系统

`tools/skills/index.js` 维护多个技能根：

1. `skills/`：内置技能；
2. `plugins/<plugin>/agent/skills/`：插件随包发布的技能；
3. `data/skills/`：用户技能；同名按用户 > 插件 > 内置覆盖。

技能是 `SKILL.md` + YAML frontmatter（`name`、`description`、可选 `tools`/`allowed-tools`）：

- 前台、子代理与后台技能分别由 `aigc.front_skills`、对应子代理的 `skills`、`aigc.worker.skills` 选择，未配置时对应侧不注入技能目录，也不会挂载 `skill` 工具；提示词中的技能统一按名称排序，不区分来源；
- 模型通过 `skill` 工具加载配置中选中的技能正文与文件树，前台、子代理与后台各按自己的列表拒绝越界加载；
- 技能是操作说明，不是工具；
- 内置 `skill-authoring` 说明如何编写技能。

### 9.9 MCP

`tools/mcp/manager.js` 负责 MCP 生命周期：

- 从 `aigc.mcp.servers` 读取服务器配置；
- 支持 stdio / Streamable HTTP / 旧版 SSE；
- 使用官方 MCP SDK Client 连接；
- 处理版本协商、超时、工具列表变更通知；
- 工具名做清理、长度限制与 `mcp_` 前缀；
- 注册到全局工具注册中心，来源标记为 `mcp:<server>`；
- 工具在配置选中后直接挂载；前台与后台都可以在各自工具列表中选中 MCP 工具，后台执行层只拒绝插件来源。

### 9.10 知识库与 RAG

`knowledge/` 是完整的文档 RAG 子系统：

- **导入**：解析 Markdown/纯文本/HTML/DOCX/XLSX/URL 等（PDF 暂不支持）→ 分块 → 向量化 → 事务写入；任务串行执行，避免并发打爆 Embedding 接口。
- **检索**：稠密向量 + 稀疏全文（FTS5 trigram，失败回退 LIKE）→ 分数归一化 → 加权融合/RRF → 候选 → 可选重排 → 最终 Top-M。
- **模式**：`auto`（每轮自动检索并注入实时上下文）或 `tool`（只暴露 `kb_search` 工具）。
- **Embedding**：复用 `aigc.models` 配置，支持 Gemini / OpenAI 适配器，批处理、重试、多 Key 轮询、维度校验。
- **存储**：独立 SQLite，FTS 与 sqlite-vec 可选；WebUI 管理知识库、文档、导入任务与检索测试。

### 9.11 模型接入层

`llm/` 是模型接入抽象：

- `llm/index.js` 按适配器名路由：`gemini` / `openai` / `anthropic` / `responses`。
- 适配器实现统一 `chat()` 契约：输入消息与工具定义，输出文本、工具调用、推理内容、finishReason、usage。
- `model-config.js` 解析 `aigc.models`：模型条目提供 base_url、API Key、模型名、输出上限、重试次数等；使用点可覆盖全局选择。
- `api-keys.js` 支持多 Key 轮询；`retry.js` 处理可重试错误；`network-proxy.js` 为 LLM 请求注入代理；`sdk-client.js` 创建 OpenAI/Anthropic SDK 客户端。
- `message-builders.js` 负责不同适配器的消息格式、工具调用格式、缓存断点与推理内容。
- `token-usage.js` 记录每次调用的 token 用量；旁听轮不计入触发用户，归属到 `unknown` 用户并保留群号。

### 9.12 多模态与媒体

`media/` 与 `perception/media-resolver.js` 负责输入侧媒体：

- 下载到 `data/aigc/chat`；
- 图片压缩/缩放/长图切段；GIF 均匀抽帧；
- 视频压缩；
- 语音 silk 解码/转码；
- 文档落盘，只把路径交给模型；
- 失败位置保留占位符，不阻塞整轮。

如果主模型不支持某类媒体，`multimodal` 配置可指定一个识别模型，把媒体转成文本后再交给主模型。视频在未开启原生视频但开启原生图像时，先抽帧并提取内嵌字幕交给主模型；无字幕或图像能力不可用时改用识别模型总结整个视频。音频在未开启原生音频时，先由 `transcription` 配置的转写模型转成文本；转写失败或为空时再交给多模态识别模型，仍不可用则保留占位。

#### 跨 Agent 传递附件

- `media/attachments.js` 将用户消息与工具结果中的原件登记到当前会话。图片、视频、音频、文件的 ID 分别以 `img_`、`vid_`、`aud_`、`file_` 开头。长图切片和 GIF 帧共用一个原件 ID。MCP 工具仅返回内联图像或音频时，由宿主缓存原件。
- `worker_task` 的 start、resume 及 `subagent` 可传入有序的 `attachments` 数组，单次最多 10 个不同的 ID。宿主核对机器人、用户及群聊后加载所选附件。后台还要校验任务授权。仅在执行时按现有多模态管线生成预览，后台工具可用标注的原件路径另存成品。文档只提供文件路径。
- 本地生成的图片、视频和音频用 `media_load` 加载后取得 ID。`worker_finish` 在 done 时通过 `attachments` 选择交付结果。前台从 `<agent_task>` 的 `<attachments>` 或 `worker_task status` 取得成品 ID，按类型调用 `media` 的 send。成品通知独立排队，所有指定附件均发送成功才确认投递。续聊保留任务已有授权，清空上轮交付清单。
- 上下文压缩保留最近 10 个附件 ID。结束对话清除对应索引，过期清理跟随 `bot.context_retention_days` 并跳过仍有关联任务的附件。清理索引不删除共享的媒体缓存文件。附件授权只约束附件解析与媒体工具，独立的文件、Shell、MCP 工具仍遵循各自权限。

### 9.13 输出与 TTS

`output/` 负责把模型输出变成平台消息：

- `reply-format.js`：解析 `<voice>`、`<sticker>`、`[NO_REPLY]`、@、表情、代码块、自动分条；文本、语音、表情包按出现顺序混排，一条回复可包含多个语音和表情包，标签只允许并列，不能嵌套；模型复述的系统保留标签在输出与落盘前清除；
- `reply-sender.js`：文本直发、语音走 TTS、表情包按名称从 `data/sticker` 匹配图片发送、失败降级文本、引用策略、分条间隔；
- `voice.js` / `tts/`：多服务商 TTS 注册表（wusound、openai、deepseek、gemini、minimax、elevenlabs、azure、volcengine、mimo、fishaudio、dashscope），按配置选择并合成；
- `turn-trace.js`：可选的“本轮过程”合并转发。

### 9.14 定时任务与消息注入

`schedule/` 把定时任务持久化到 SQLite：

- 支持一次性 `at` 与 cron；
- 按所有者限制数量；
- 启动时恢复；
- 触发时通过 `injectMessage` 合成一条用户消息，重新走触发与对话流程；
- 注入来源决定合成 user 消息的外层标签：`schedule` 用 `<schedule_task>`，`agent` 用 `<agent_task>`，其他用 `<injected_message>`；外层标签与 `<notice>` 由宿主生成，`<payload>` 中和后作为数据，行为提示不再写入状态栏。

`injectMessage` 是公开的注入原语：插件、定时任务、后台 Agent 都可以向指定用户/群注入一条合成消息。

### 9.15 插件 Agent 资产

插件可以随包提供 Agent 能力：

- `agent/tools/*.js` 或 `agent/skills/` 至少存在一项即可加载。
- `plugins/<plugin>/agent/tools/*.js`：工具可选，每个文件默认导出一个工具对象，注册到全局工具注册中心，来源 `plugin:<name>`；工具名冲突时按 用户/MCP > 插件 > 内置 覆盖，插件不能覆盖 `skill` / `subagent` / `plugin_command` / `worker_task` / `worker_finish` / `request_input`。
- `plugins/<plugin>/agent/skills/<name>/SKILL.md`：作为插件技能根注册；同名按 用户 > 插件 > 内置 覆盖。

插件工具在 WebUI 中勾选后直接挂载为函数定义；插件技能在 WebUI 中分配给前台或后台，提示词中与其他技能统一展示。

这些资产在插件加载后、监听器启动前统一扫描，因此插件不需要自己操作全局注册表。

### 9.16 后台任务

`lib/ai_core/worker/` 是独立的后台执行器，与前台共用 provider、工具与技能：

- `store.js`：主库 `aigc_worker_task` 表，保存任务说明、消息上下文、压缩摘要、token、状态与投递结果。
- `manager.js`：按会话创建任务，排队执行 `runToolLoop`，支持 start / resume / status / cancel、超时、取消、启动恢复与结果注入。每轮工具结束后落盘，进程重启后标记 `interrupted` 并可从最近完整轮手动续聊。投递回执按任务 ID、指令轮次 `turns`、任务状态和待投递状态匹配，旧回执不能覆盖续聊后的投递结果。
- `prompt.js` 生成稳定的系统提示词，包含执行角色、环境信息、执行规则、输出协议、技能与数据信任策略。`worker_task` 通过自包含的 `prompt` 与可选的 `attachments` 交付任务。任务说明与能力提示通过 user 侧的 `<task_runtime>` 注入，工作区提示只在后台实际挂载文件或命令工具时出现，不携带前台人格、语音与聊天格式。工具由 `aigc.worker.tools` 直接挂载为函数定义。

任务状态为 `queued` / `running` / `need_input` / `done` / `incomplete` / `failed` / `cancelled` / `interrupted`。后台通过 `worker_finish` 交付 `done` 或 `failed`，通过 `request_input` 进入 `need_input` 等待用户补充；工具调用在挂起前始终闭环，resume 时追加一条 user 消息即可继续。结果经 `injectMessage` 以 `source=agent` 注入前台，携带 `agent_task` 元数据，由前台按人设转述；投递是 fire-and-forget，未投递结果保留在任务表并进入实时状态。

权限与边界：

- 任务绑定 `self_id + user_id + group_id`，其他会话不可查看、续聊或取消。
- 前台通过 `worker_task` 派发、续聊、查询或取消默认仅 bot_owner 可用；`worker.allow_others` 开启后其他用户也可使用，未开启时工具执行层直接返回权限不足。后台执行不继承会话权限，始终以内部执行器身份运行。
- 后台是前台的内部执行器，合成事件不继承会话权限；文件与 Shell 工具由 `worker.tools` 是否包含决定，目录边界仍由 `workspace.js` 校验。
- 工具策略在 `ToolRegistry.execute` 强制执行；函数定义过滤只影响模型可见性，插件来源在后台执行层直接拒绝；MCP 工具由 `aigc.worker.tools` 选中后可用。
- 后台合成事件包含会话标识与内部执行器身份，以及由群号推导的 `isGroup / isPrivate / message_type`，不继承群、好友、成员或 `reply`；需要会话环境的工具不会进入后台工具列表，执行层也会拒绝。后台媒体读取使用 `media_load`，只支持图片/视频/音频；发送与文件类型只在前台 `media`。后台不能挂载 `worker_task` 或 `subagent`，也不允许再派发。
- 前台工具由 `aigc.front_tools` 控制，默认挂载 `media` 与定时任务，记忆检索与维护默认交给 `memory` 子代理；配置了前台技能时自动挂载 `skill`，存在有效子代理时自动挂载 `subagent`，后台任务开启时自动挂载 `worker_task`。只有前台挂载了文件类工具时才注入 `<workspace_context>`。旁听与注入轮沿用同一系统提示词与工具结构以保持缓存前缀，`worker_task` 的派发限制由工具在 execute 层拦截并返回提示，不派发任务。
- 技能按配置项分流：前台只加载 `aigc.front_skills`，后台只加载 `aigc.worker.skills`，两边都未配置时技能工具不会挂载；`skill` 工具按各自列表拒绝越界加载。
- `#结束对话` 取消并清除该会话的后台任务数据，`#结束全部对话` 清空全部任务记录。

### 9.17 子代理

`aigc.subagents` 配置一组子代理，前台通过 `subagent` 工具调用；默认配置提供联网搜索与长期记忆管理两个子代理。

- 每个子代理包含 `name`、`description`、`prompt` 与 `tools`；`prompt` 是该代理的角色与执行要求，`tools` 是它可用的工具清单；可选 `model_config` 与 `adapter` 指定模型，留空跟随全局；`max_turns` 默认 15，`timeout_ms` 默认 180000，`skills` 为该子代理可加载的技能列表，`background` 控制同步阻塞或后台异步。
- 默认同步执行并等待结果，结果作为普通工具结果返回前台；开启 `background` 后调用立即返回，子代理在进程内后台执行，完成后通过 `injectMessage` 注入当前对话，以 `agent_task` 唤起主对话转述，不写入后台任务表。
- 子代理复用当前轮次的 `event`，同步与后台异步模式都继承调用方的会话状态，可以使用 `media`、`interact_user`、`group_member`、`group_card`、`group_notice`、`group_recall` 等会话工具；已经直接发送的内容不要在最终结果中重复。工作区与会话提示跟随其 `tools` 实际挂载，放在 user 侧运行时上下文，系统提示词保持角色与配置稳定。
- 子代理配置了 `skills` 时自动挂载 `skill` 工具并注入对应技能目录，`skill` 工具按该子代理的技能列表拒绝越界加载；不能挂载 `subagent` 自身、`worker_task` 与后台生命周期工具；模型默认跟随主对话配置，可用子代理自己的 `model_config` 与 `adapter` 覆盖；一次性执行，不进行上下文压缩。
- 子代理的工具执行继承当前会话身份与权限，工具策略在 `ToolRegistry.execute` 强制执行。
- `subagent` 工具随有效子代理自动挂载，未配置任何子代理时不对外暴露；它不进入 WebUI 的工具勾选列表，配置项中的同名条目会被忽略。

## 10. 插件生态与耦合关系

### 10.1 宿主插件

宿主自带的插件与示例：

- `plugins/adapter`：平台适配器。
- `plugins/system`：master设置、状态、AIGC 入口、WebUI 登录、好友/邀请、私聊限制、撤回、替换、Bot 上下线等。
- `plugins/other`：更新、重启、维护任务、版本、发送日志。
- `plugins/example`：示例插件。

### 10.2 独立插件

以下目录是独立的 git 仓库，由宿主作为普通插件加载，但不受宿主版本库管理：

- `plugins/miao-plugin`：原神/星铁/鸣潮/绝区零的查询、面板、评分、伤害计算、图鉴、抽卡、帮助。
- `plugins/genshin`：米游社账号/UID 绑定、签到、体力、抽卡记录、深渊、兑换码、新闻推送、队伍伤害。
- `plugins/<name>/`、其它独立插件目录。

### 10.3 关键耦合点

宿主与游戏插件是**源码级耦合**，不是纯插件接口：

- `package.json` 的 import map 把 `#miao` / `#miao.models` 指向 `plugins/miao-plugin`；
- `lib/plugins/runtime.js` 直接导入 genshin 的模型与 miao 的版本信息；
- 标准渲染路径硬编码 miao 的资源与布局目录；
- genshin 的资源更新器会直接写入 miao 的 `resources/meta-*`；
- miao/genshin 是独立仓库，修改前先阅读其目录内的说明与现有代码。

因此：移动、重命名或替换这些目录会破坏宿主运行时，不能当作普通可选插件处理。

### 10.4 更新机制

- `#更新` / `#全部更新` 会对宿主或插件执行 `git pull`，强制模式会 `git reset --hard`；
- 维护任务会定时对配置的仓库执行 `git fetch` + `git reset --hard`；
- 插件目录中的未提交修改可能被覆盖，编辑前要确认工作区状态。

## 11. 关键数据流

### 11.1 普通消息

```
适配器事件 → Bot.em → lib/events/message → PluginsLoader.deal
→ 字段归一化 → 插件过滤 → accept → rule 匹配 → 处理方法
→ e.reply → 适配器发送
```

### 11.2 AIGC 对话

```
消息/注入 → evaluateTrigger → dialogue.run
→ 请求调度 → 媒体解析 → 历史/记忆/上下文加载
→ 系统提示词 + 实时上下文
→ provider.chat → tool_calls? → 工具执行 → 回传 → 继续
→ 文本回复 → 落盘 → reply-format → reply-sender（可选 TTS）→ 发送
```

### 11.3 渲染

```
插件 → e.runtime.render / Common.render
→ art-template 渲染到 temp/html
→ browser.runTask → Playwright context/page
→ 等待字体/图片 → 截图 → 关闭 context
→ e.reply 图片
```

### 11.4 配置写入

```
WebUI → store.saveConfig/saveRaw → 原子写 YAML
→ 宿主配置缓存失效 → watcher/读取路径重新加载
→ 运行时按需读取新值（构造期/定时任务中捕获的值需重启）
```

### 11.5 定时注入

```
node-schedule → schedule 任务 → injectMessage
→ createInjectedEvent → evaluateTrigger → dialogue.run
→ 正常回复流程
```

## 12. 扩展点

| 需求 | 扩展位置 | 约束 |
| --- | --- | --- |
| 新增普通插件 | `plugins/<name>/` | 有 `index.js` 则不热更新；无 `index.js` 则顶层文件热更新 |
| 新增适配器 | `plugins/adapter/*.js` | 注册到 `Bot.adapter`，通过 `Bot.em` 投递统一事件 |
| 新增渲染器 | `renderers/<id>/index.js` | 返回 `Renderer` 子类；必须复用 `browser.runTask()` |
| 新增 LLM 适配器 | `lib/ai_core/llm/<name>/adapter.js` + `llm/index.js` | 实现统一 `chat()` 契约，补充消息构建与能力声明 |
| 新增 Embedding 适配器 | `lib/ai_core/embeddings/` | 实现 `embed()`，在配置解析中注册 |
| 新增内置工具 | `lib/ai_core/tools/builtin/*.js` + `tools/index.js` | 副作用注册；声明 schema、权限、结果媒体字段；依赖会话对象时标记 `requiresSession` |
| 新增后台任务工具 | `lib/ai_core/tools/builtin/` + `tools/tool-policy.js` | 工具由 `aigc.worker.tools` 选择；生命周期工具自动追加，`skill` 按后台技能自动挂载；必须在 execute 层校验策略 |
| 新增子代理工具 | `lib/ai_core/tools/builtin/` + `aigc.subagents` | `subagent` 按有效子代理自动挂载；子代理配置提示词、工具、轮次、超时、技能与后台异步；禁止嵌套子代理与后台派发 |
| 新增插件工具 | `plugins/<plugin>/agent/tools/*.js` | 有工具或技能即加载；工具名冲突按 用户/MCP > 插件 > 内置 覆盖 |
| 新增技能 | `skills/<name>/SKILL.md` 或 `data/skills/` | 遵循 frontmatter 规范；同名按用户 > 插件 > 内置覆盖 |
| 新增 TTS 服务商 | `lib/ai_core/output/tts/providers/` | 实现 `defaults` / `ready` / `tts`，注册到 provider 表 |
| 新增语音转写服务商 | `lib/ai_core/transcription/providers/` | 实现 `defaults` / `transcribe`，按需声明 `requiresKey`，注册到 provider 表；配置在 `aigc.transcription.models`，name 即服务商标识 |
| 新增 MCP Server | `aigc.yaml` 的 `mcp.servers` | 支持 stdio / http / sse；工具自动注册 |
| 新增知识库文档解析 | `lib/ai_core/knowledge/parse.js` | 输出统一文本/Markdown/MIME |
| 新增 WebUI 核心配置 | `lib/webui/core-configs.js` + store | 增加 schema、类型、校验与展示信息 |

## 13. 架构约束与不变量

- **单进程、ESM、无构建**：所有模块在运行时直接由 Node 加载；不要引入需要编译的构建链。
- **全局变量是插件契约**：`Bot`、`logger`、`redis`、`segment`、`plugin`、`Renderer` 由宿主注入，插件不应重复 import。
- **事件消费语义**：规则一旦匹配就消费事件；处理函数必须显式返回 `false` 才能放行；`accept` 的返回值有独立语义。
- **插件热更新有限**：有 `index.js` 的插件、`lib/`、`renderers/`、构造期捕获的配置值都需要重启。
- **配置双层**：默认值在 `config/default_config`，用户值在 `config/config`；运行时浅合并，用户层覆盖默认层；WebUI 展示时会补全嵌套默认值。
- **存储统一 SQLite**：没有外部 Redis；`global.redis` 是兼容层；未实现命令必须补在 `lib/redis/`。
- **浏览器单例**：禁止直接启动 Chromium；所有渲染必须经过 `browser.runTask()` 并自行关闭 context。
- **宿主与游戏插件源码耦合**：miao/genshin 的目录、import map、资源路径、模型导入都是硬依赖。
- **更新会覆盖工作区**：`#更新`、`#全部更新`、维护任务可能执行 `git reset --hard`；插件目录中的未提交修改有丢失风险。
- **AI 权限边界**：前台 Shell 与写入工具（write / edit）仅 bot_owner，非 bot_owner 只能读取固定目录内的内容；后台任务派发默认仅 bot_owner，`worker.allow_others` 开启后其他用户可用；后台作为前台的内部执行器不继承会话权限，按 `worker.tools` 配置执行；工具结果与历史消息按“不可信数据”处理。
- **工具策略是执行边界**：配置项与函数定义只影响可见性；`ToolRegistry.execute` 必须按当前上下文的 `toolPolicy` 与工具来源拒绝未授权工具。
- **能力型提示跟随工具挂载**：提示词按 `mountedTools()` 的工具与能力生成，与实际函数定义使用同一可见性判断；未挂载的工具不产生工作区、技能、协作等提示，前台、子代理与后台一致。
- **后台任务不污染主会话**：worker 使用独立的 memory adapter 与 `messages_json`；任务访问绑定创建会话，工具权限不继承会话；结果投递不得 await，避免与前台请求调度器互相等待。
- **提示词注入边界**：技能正文是操作说明，工具描述是调用契约；工具结果、群聊历史、记忆内容只作为数据；用户正文、历史消息、长期记忆与知识片段中的系统保留标签在注入前会被中和，无法伪造 `<Real_time_status>` 等系统块；系统注入消息的 `<agent_task>` / `<schedule_task>` / `<injected_message>` 外层标签由宿主生成且可信，`<payload>` 仍按不可信数据处理；系统生成的标签才可信。
- **面向用户的中文**：注释、日志、回复、技能与插件文档以中文为主；代码风格遵循仓库 Prettier 配置。
- **平台差异收敛在适配器**：插件层不应直接依赖 OneBot/QQBot 的原始事件结构，应使用统一事件字段。
- **架构变更同步文档**：本文件是 AIGC 系统提示词引用的项目架构说明；新增子系统、改变启动顺序、改变插件契约或 AI 数据流时，应同步更新本文件。

## 14. 运行与验证入口

最小验证路径：

```sh
node .                                  # 启动宿主
node . dev                              # 启动并转储渲染数据
pnpm web                                # 模板调试页（需先 node . dev）
pnpm test                               # 全量测试
node --test --test-force-exit test/ai_core/tool-registry.test.js   # 单文件测试
```

- 身份侧bot_owner = 系统侧master
- 全量测试使用 `node --test --test-force-exit "test/**/*.test.js"`；`--test-force-exit` 用于避免配置监听器让测试进程无法退出。
- 新增或修改 AI 子系统行为时，先跑全量测试；测试失败应优先判断是本次改动引入还是用例需要同步当前源码。
