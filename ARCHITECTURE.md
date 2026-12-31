# ARCHITECTURE.md

## 1. 项目定位

AIGC-Yunzai 由两部分组成：

1. **Bot 宿主框架**：适配器接入、事件分发、插件运行时、配置、渲染、WebUI、SQLite 持久化。
2. **内置 AI Agent**：触发感知、单轮对话编排、工具调用循环、记忆、知识库、技能、MCP、TTS、定时注入。

它不是“Bot 外挂一个 AI 服务”，而是把 Agent 运行时作为宿主的子系统：`Bot.aigc` 与插件系统并列，AI 可以调用宿主能力，包括读写文件、执行命令、操作群和用户、调用插件命令、发送媒体文件；宿主与插件也可以向 AI 注入消息、注册工具与技能。

运行形态是**单 Node 进程、ESM、无构建步骤**。默认同时提供 HTTP/WebSocket 服务、插件热加载、共享 Chromium 渲染和 WebUI；所有状态最终落到 SQLite 与本地文件，不依赖外部 Redis。

身份对应关系：系统配置与源码中的 `master` 即主人权限；AI 可见的身份标识由 `aigc.owner_label` 控制，默认 `bot_owner`，仅用于标记账号与工具权限，不预设对话关系，称呼与相处方式以人设为准；权限校验兼容 `master` 与 `bot_owner` 两种写法。

## 2. 总体架构

```
QQ / OneBot / QQBot / GSUID / stdin
              │
              ▼
      plugins/adapter  ──►  Bot，EventEmitter + 服务定位器
              │                    │
              │                    ├─► lib/events/* ──► PluginsLoader ──► plugin rules / accept / handler
              │                    │                                            │
              │                    │                                            ├─► e.runtime ──► genshin / miao 模型
              │                    │                                            └─► e.runtime.render ──► renderer ──► Chromium
              │                    │
              │                    ├─► Bot.aigc，AI Agent
              │                    │      ├─ 感知 / 触发
              │                    │      ├─ 对话编排 / 工具循环
              │                    │      ├─ LLM Provider
              │                    │      ├─ 记忆 / 知识库 / 技能 / MCP
              │                    │      └─ 输出 / TTS / 定时注入
              │                    │
              │                    └─► WebUI，同一 Express，挂载 /yunzai
              ▼
       SQLite data/db/data.db、data/aigc/knowledge/kb.db 与本地文件
```

分层职责：

| 层 | 职责 | 主要位置 |
| --- | --- | --- |
| 接入层 | 平台适配器、HTTP/WebSocket 接入、平台事件归一化 | `plugins/adapter`、`lib/events`、`lib/bot.js` |
| 调度层 | 事件总线、插件发现与匹配、权限、上下文、冷却与黑白名单 | `lib/plugins`、`lib/listener` |
| 基础能力层 | 配置、SQLite、Redis 兼容层、渲染、WebUI、工具函数 | `lib/config`、`lib/db.js`、`lib/redis`、`lib/renderer`、`renderers`、`lib/webui`、`lib/util.js` |
| AI 层 | 触发感知、对话编排、工具、记忆、知识库、模型接入、输出 | `lib/ai_core`、`plugins/system/aigc.js` |
| 插件层 | 宿主插件、游戏插件、示例插件、插件 Agent 资产 | `plugins/*` |
| 外部依赖 | QQ 协议端、LLM / Embedding / TTS API、MCP Server、Git 远端 | 网络 |

顶层目录职责：

| 目录或文件 | 职责 |
| --- | --- |
| `app.js` | 进程入口与启动模式选择 |
| `lib/` | 宿主核心：Bot、配置、事件、插件运行时、渲染、存储、WebUI、AIGC |
| `lib/ai_core/` | AI Agent 运行时：感知、编排、模型、工具、记忆、知识库、输出 |
| `renderers/` | 渲染后端：Playwright 与独立 HTTP 渲染服务 |
| `plugins/` | 宿主插件、适配器、示例插件，以及独立游戏插件仓库 |
| `config/default_config/` | 宿主默认配置，随版本发布 |
| `config/config/` | 用户运行时配置，启动时生成，不进入版本库 |
| `skills/` | 内置 AI 技能 |
| `data/` | 运行时状态：SQLite、媒体缓存、知识库、表情包、用户技能与插件数据，不进入版本库 |
| `temp/` | 可丢弃产物：渲染模板 HTML、ViewData、工具输出 |
| `logs/` | 命令日志与错误日志 |
| `test/` | 数据库、AI 核心与 WebUI 测试 |
| `resources/` | 宿主静态资源 |

## 3. 进程生命周期

### 3.1 启动入口

`app.js` 是唯一入口，按 `app_type` 环境变量或第一个命令行参数选择模式：

- `stop`：请求本地 `/exit` 端点后退出。
- `daemon`：循环拉起 `start` 子进程，直到子进程以退出码 255 结束。
- `pm2` / `start`：分别标记 `global.start_type` 为 `pm2` 或 `external`，影响退出与重启策略。
- 默认：内部启动。

随后创建全局 `Bot`，即 `lib/bot.js` 中 `Yunzai` 类的实例，并调用 `Bot.run()`。

### 3.2 `Bot.run()` 启动序列

启动顺序是架构上的硬约束：

1. `lib/config/init.js`：初始化日志、时区、全局错误捕获与 SQLite/Redis 兼容层。
2. 动态加载 `lib/ai_core`，挂到 `Bot.aigc`。
3. 初始化 MCP 连接。
4. 初始化持久化定时任务并传入 `aigc.injectMessage` 作为注入器，再初始化后台任务存储并执行启动恢复。
5. 启动 Express / HTTP / WebSocket 服务。
6. 注册 WebUI。
7. 配置了 HTTPS 证书时启动 HTTPS。
8. 加载插件，由 `lib/plugins/loader.js` 扫描导入。
9. 扫描已加载插件的 Agent 资产，由 `lib/ai_core/plugin-assets.js` 加载。
10. 加载宿主事件监听与适配器，由 `lib/listener/loader.js` 加载。
11. 将 `Bot.stat.online` 置为 2，触发 `online`。

要点：

- **AIGC 核心先于插件加载**：插件在构造或初始化阶段就可以访问 `Bot.aigc`。
- **插件 Agent 资产在插件之后、监听器之前加载**：插件可以先注册工具与技能根，再开始接消息。
- **服务先启动、监听器最后加载**：HTTP 服务在插件加载前已开始监听，鉴权与升级请求会等待 `online` 完成后放行；适配器要等插件就绪后才接入消息。
- `stat.online` 有 `0 → 1 → 2` 三态；HTTP/WS 鉴权中间件会等待 `online` 完成。
- `Bot.fileToUrl()` 将临时文件保存在内存中。文件过期、下载次数用完或被同名文件替换时清除原定时器并释放文件引用。最近 1000 个失效文件名用于返回过期提示。

### 3.3 退出与重启

- `Bot.exit()` 先关闭存储客户端；内部启动直接 `process.exit(code)`，外部启动以退出码 255 通知守护进程停止，PM2 模式通过 `pnpm stop` 停止。
- `Bot.restart()` 先关闭存储客户端；非 Windows 优先 `process.execve` 原地替换；不走原地替换时，内部启动拉起子进程，PM2 模式调用 `pnpm run restart`，外部启动退出后由守护进程拉起。
- `lib/plugins/power.js` 统一管理聊天命令、定时任务与 WebUI 的开关机状态。关机时插件加载器只向标记 `allowWhenStopped` 的开机和控制台登录插件分发事件，主人仍能发送 `#开机` 或 `#登录`。进程、适配器、WebUI 和定时任务继续运行。重启插件通过 `GETDEL` 一次性取出 `Yz:restart`，按记录发送重启通知或恢复关机状态。
- `/exit` HTTP 端点只接受本机请求。

## 4. 消息接入与事件总线

### 4.1 适配器层

适配器位于 `plugins/adapter`，启动时注册到 `Bot.adapter`，由监听器加载器统一 `load()`：

- **OneBotv11**：反向 WebSocket，路径 `/OneBotv11`。好友和群请求保存在对应账号的 `request_list`。适配器检查 `status` 和 `retcode`，确认处理成功后移除申请并由插件发送成功通知。失败或超时的申请保留供重试。
- **QQBot**：基于 `qq-official-bot` 接入 QQ 开放平台，支持 WebSocket 与 Webhook，在适配器内部处理 Markdown、按钮、被动回复等平台差异。
- **GSUIDClient**：作为客户端连接早柚核心，上报消息与元事件、执行核心指令并捕获早柚回包。
- **stdin**：交互式终端输入；默认配置以 `stdin` 作为主人与 Bot 账号，用于无协议端时本地调试。

需要反向 WebSocket 的适配器通过 `Bot.wsf` 注册路径处理器；OneBotv11、QQBot 与 stdin 通过 `Bot.em()` 投递事件，GSUIDClient 监听 Bot 事件并上报核心，不向 Bot 投递事件。平台差异收敛在适配器内部，插件层只面对统一事件对象。

### 4.2 事件归一化

`Bot.em(name, data)` 先调用 `Bot.prepareEvent()` 补齐：

- `bot`、`friend`、`group`、`member` 对象；
- `reply` 发送函数；
- 昵称、群名、发送者信息；
- 适配器 ID 与名称。

事件名支持层级：如 `message.group.normal` 会依次触发 `message.group.normal`、`message.group`、`message`。

`PluginsLoader.dealEvent()` 再派生插件常用字段：

- `e.msg`、`e.img`、`e.video`、`e.audio`、`e.file`；
- `e.atBot`、`e.at`、`e.reply_id`、`e.getReply`；
- `e.isPrivate`、`e.isGroup`、`e.isMaster`；
- `e.logText`、`e.recall`、`e.only_reply_at`、`e.hasAlias`。

### 4.3 事件分发

`lib/events/*` 是宿主级监听器：

- `message`、`notice`、`request` 交给 `PluginsLoader.deal(e)`；
- `connect` 登记 Bot 账号，按账号通过 `SET NX EX` 设置冷却，写入成功时向主人发送上线欢迎消息。
- `online` 为一次性启动完成监听，同时是 HTTP/WS 鉴权放行的信号。

`Bot` 同时是 EventEmitter 与**多账号服务定位器**：

- 维护 `bots` 映射与 `uin` 账号数组；`Bot.uin` 转为字符串或 JSON 时代表选出的账号：为空时为空串，1–2 个取最后一个，更多时从第一个之后随机取一个并缓存 60 秒。
- 访问 `Bot.xxx` 时优先取宿主实例属性或方法，其次取 `util` 方法，再取 `bots` 映射中的同名账号，最后回退到某个 Bot 账号上的同名属性。
- `Bot.pickFriend`、`Bot.pickGroup`、`Bot.pickMember` 负责跨账号路由。

## 5. 插件运行时

### 5.1 发现与加载

`lib/plugins/loader.js` 扫描 `plugins/`：

- 目录下存在 `index.js`：整个目录作为一个模块导入，模块导出的每个插件类都注册，**不参与热更新**。
- 目录下没有 `index.js`：该目录顶层每个 `.js` 文件分别作为插件加载，并由 chokidar 监听；子目录如 `agent/` 不会被当作插件。
- 模块导出 `apps` 时，以其内容作为插件集合。

加载单个插件时：

1. 构造第一个实例执行 `init()` 并收集 `task`，返回 `"return"` 则跳过该插件。
2. 构造第二个实例作为处理实例保存到优先级表。
3. 编译 `rule.reg` 为正则，登记 `handler`。
4. 全部插件加载完成后统一注册定时任务，按 `priority` 升序排序。

插件处理实例会随事件反复创建，因此**构造函数应保持轻量**，真正的 I/O 放到 `init()` 或按需执行。

### 5.2 插件模型

插件是 `lib/plugins/plugin.js` 的子类，核心字段：

- `name`、`dsc`：功能名与描述；群级 enable/disable 按 `name` 匹配。
- `event`：监听事件，默认 `message`。
- `priority`：数字越小越先执行。
- `rule`：命令规则数组，元素包含 `reg`、`fnc` 以及可选的 `event`、`permission`、`log`。
- `task`：定时任务数组，元素包含 cron 表达式与回调函数，由 `node-schedule` 注册。
- `handler`：跨插件钩子声明。
- `accept(e)`：规则匹配前的预处理钩子。
- `init()`：加载期初始化。

### 5.3 单条消息的调度流程

`PluginsLoader.deal(e)` 的职责链：

1. 统计接收消息。
2. 黑白名单检查。
3. 禁言、冷却与重复消息节流检查。
4. `dealEvent()` 派生插件字段。
5. 按 `only_reply_at` 设置冷却，包装 `e.reply`，处理引用、@ 与撤回并统计发送量。
6. 初始化 `e.runtime`。
7. 按事件类型与群级 enable/disable 过滤插件。
8. 执行各插件的 `getContext()` 会话钩子：返回 `"continue"` 交给下一插件，其他返回值视为已处理并结束调度。
9. 检查 `only_reply_at`：`onlyReplyAt` 为 0 或未配置别名时放行；否则仅 @ 消息、别名消息以及模式 2 下的主人消息进入规则阶段。非 @ 的群消息能否进入兜底插件取决于这一步，AIGC 群旁听也依赖该前提。
10. 标准化游戏前缀：星铁前缀改为 `#星铁` 并设 `e.game = "sr"`，绝区零前缀改为 `#绝区零` 并设 `e.game = "zzz"`。
11. 依次执行 `accept(e)`：返回 `"return"` 终止整条事件；返回其他真值停止后续 accept，继续规则匹配。
12. 按优先级遍历规则：先匹配事件，再匹配正则，权限通过后执行处理方法。
13. 处理方法显式返回 `false` 表示未消费，继续尝试后续规则或插件；其他返回值包括 `undefined` 表示消费该事件。规则匹配但权限不足或处理函数抛错时也按已消费处理并结束遍历。

### 5.4 权限、上下文与 Handler

- `permission` 支持 `master`、`owner`、`admin`、`all`；规范写法为 `master`，兼容 `bot_owner`，在处理方法执行前检查。失败时回复无权限并按已消费处理。
- 插件上下文通过 `setContext`、`getContext`、`awaitContext`、`finish` 维护，按插件名、Bot 账号、用户或群和方法名独立计时。`awaitContext` 收到回复时返回新事件，被覆盖、超时或手动结束时返回 `false`。结束时清除定时器并移除空容器。
- `lib/plugins/handler.js` 是跨插件钩子注册表：按 key 分组、按优先级执行；处理函数可通过调用 `reject` 让后续处理器继续接管。典型用途是让游戏插件接管验证码、请求错误等宿主事件。

### 5.5 Runtime 与全局变量

`lib/plugins/runtime.js` 为每条事件构建 `e.runtime`：

- `uid`、`user`、`hasCk`；
- `getMysInfo`、`getMysApi`、`createMysApi`；
- `render(plugin, path, data, cfg)`；
- `handler` 代理；
- `cfg`、`gsCfg`、`common`、`puppeteer`、`MysInfo`、`NoteUser`、`MysUser` 等便捷引用。

模块加载时尝试导入 genshin 的模型与 miao 的 `Version`，缺失时降级：`Runtime.init` 仅创建实例并跳过用户与缓存加载。

宿主启动时设置以下全局变量，插件应直接使用而不是 import：

`Bot`、`logger`、`redis`、`segment`、`plugin`、`Renderer`。

### 5.6 热更新边界

- 无 `index.js` 的插件目录：顶层 `.js` 在启动、新增和热更新时按路径与内容摘要导入。重复保存和回退复用已有模块，不同源码版本的 ESM 缓存随进程退出释放。修改时只替换插件定义，保留已有初始化状态、handler 和定时任务。新增文件在 `online` 后加载，删除文件时关闭监听并移除插件定义。
- 有 `index.js` 的插件目录、`lib/`、`renderers/`：需要重启。
- YAML 配置文件有监听与缓存刷新，但构造或初始化时已经捕获到内存的值不会自动刷新。

## 6. 配置系统

### 6.1 双层 YAML

- `config/default_config/*.yaml`：随宿主发布的默认值。
- `config/config/*.yaml`：运行时用户配置；启动时从默认值补齐缺失文件，不进入版本库。

`lib/config/config.js` 提供：

- `cfg.getConfig(name)` 读取用户配置，`cfg.getAllCfg(name)` 将默认层与用户层浅合并，普通配置名也可直接通过 `cfg.<name>` 访问合并结果；
- 读取时监听文件变化，缓存失效后重新加载，`cfg.reloadConfig(name)` 可主动失效；
- `cfg.setConfig(name, key, value)` 写入用户层；
- `getGroup(bot_id, group_id)` 按 `default → bot:default → group → bot:group` 叠加群配置。

### 6.2 配置域

| 配置域 | 内容 |
| --- | --- |
| `other` | 主人账号、黑白名单、私聊策略、加好友与入群策略、自动退群 |
| `server` | HTTP/WS 端口、URL、鉴权、HTTPS |
| `bot` | 日志等级、插件加载超时、文件监听、消息统计、数据保留期、定时更新与重启等 |
| `group` | 群级冷却、@ 与别名策略、功能启停 |
| `renderer` | 浏览器并发与回收、Playwright 与 HTTP 渲染参数 |
| `aigc` | 模型、对话、身份标识、记忆、知识库、搜索、语音、技能、MCP、后台任务、系统提示词 |
| `db` | SQLite 文件路径与日志 |
| `gsuid`、`qqbot`、`maint_task` | 对应适配器与维护任务配置 |

### 6.3 WebUI

WebUI 位于 `lib/webui`，与主服务共用 Express，挂载在 `/yunzai` 并兼容 `/aigc_yunzai`：

- 主人发送 `#登录` 获取一次性密钥，通过 `/yunzai/api/login` 换取会话 Cookie；除登录与状态探测接口外，管理 API 需要会话。
- 运行概览按所选日期和机器人汇总 Token。切换日期或机器人时保留原有图表，最新请求成功后重播统计数值和图表动画。普通刷新使用轻微淡入，系统启用减少动态效果时直接展示结果。缓存命中率取命中量除以总输入量，可查看各通道的每日趋势、未命中量以及用户和群聊的用量前十。
- 任务中心通过 `/api/tasks` 查看当前前台请求、异步子代理、活跃后台任务和最近 100 条已结束的后台任务。前台请求和异步子代理的运行视图只读进程内状态。普通前台请求与异步子代理可单独取消，后台任务按状态支持暂停、追加、继续或取消，服务端用原任务的会话执行操作。定时任务通过 `/api/schedules` 查看、修改和删除。
- 会话和记忆归属在进入或刷新页面时读取完整目录，按最近更新时间倒序排列。浏览器滚动接近列表末尾时分批创建后续条目，会话搜索覆盖整个目录。
- 智能体管理只读取选中会话的窗口、摘要和历史。切换会话和翻阅消息时通过 `detail=1` 单独查询该会话，清理时校验会话状态和最新消息。上下文与完整历史打开时定位到最新消息，向上滚动接近顶部时自动补入更早的消息，每批 30 条，保持当前阅读位置。`before` 游标由轮号和窗口序号或历史消息 ID 组成。用户气泡在右，助手气泡在左。压缩摘要、思考过程和工具调用默认收起。会话页通过 `thinking=1` 读取已保存的思考文本，签名和加密回放内容留在库内。同轮连续的思考、中间输出和工具调用归入对应回复，按调用 ID 配对工具输入与结果。批次从工具结果开始时，补查同轮对应的调用参数，读到前一批后合并交界处的助手气泡。
- 模型测试使用已保存的对话模型，手动发送固定文本、空工具定义或临时色块并显示结果与耗时。技能页提供目录与正文预览，允许编辑已有的用户技能。
- MCP 页列出各服务的注册工具，支持单服务重连。点击工具时校验服务配置版本和注册来源，从本地注册表读取完整描述与输入参数 JSON Schema，在工具列表下方按纯文本展示，零宽字符和双向文本控制符以 Unicode 转义显示。查看定义不会调用工具。
- 浏览器用 URL 片段保存当前页面和配置名。任务页在前台可见时自动刷新，编辑和确认期间暂停刷新。
- 侧栏左下角的电源菜单通过 `/yunzai/api/power` 查询和控制机器人，提供开机、重启和关机。重启请求先返回受理结果，再调用 `Bot.restart()`。页面自动重连并核对进程启动时间。
- 实时日志页通过 `/yunzai/api/logs` 订阅 SSE。`lib/webui/logs.js` 接收 log4js 实际输出的日志，去掉终端控制符，密钥等字段沿用上游输出。进程内保留最近 500 条日志，单条正文最多保留 4096 个字符。发送前复查会话，断线后按进程和序号补发缓存。浏览器可多选日志等级、搜索、暂停显示或清屏，筛选只影响页面。普通日志的输出等级由 `bot.log_level` 控制。
- 核心配置表单以 `config/default_config/*.yaml` 的字段和顺序为准。普通配置段逐层取用户已有的值，缺失字段显示默认值。列表和自定义 JSON 整体取值。群聊按机器人和群号保留单独设置，只列出实际覆盖的字段。`core-configs.js` 提供标签、选项和校验提示。
- 表单保存按当前字段范围校验。默认配置移除的字段保留在用户 YAML 中，可通过原文模式查看和修改。读取表单不写文件。宿主运行时按顶层浅合并，表单保存时只补齐本次编辑的顶层段落内缺失的默认值。
- 没有默认文件的宿主配置直接展示用户字段。`config/*.yaml`、插件目录的 `config.yaml` 与 `config/**.yaml`、`data/*/config/**.yaml` 以通用字段或原文方式管理，插件配置合并默认值并保留自定义字段。
- 标准表单由 `lib/webui/public/app.js` 生成，`config-navigator.js` 管理 AIGC 分类、字段搜索和修改核对。搜索只索引标题、键名和说明，筛选沿用同一份表单与未保存的编辑。未列入分类的新字段仍在“全部”中显示。
- Miao 帮助和主题脚本在短生命周期的 Node 工作线程中按文件路径执行，支持相对导入。脚本应导出可跨线程传递的配置数据，不能依赖宿主进程的全局对象。普通读取按路径和内容摘要复用当前结果，删除或改名的路径在扫描时清理。每次保存帮助源码都独立校验，成功后原子写入。
- WebUI 保存 YAML 时按文件串行操作并校验页面读取的版本。写入同目录的独占临时文件后原子替换，失败时保留原文件，成功后让核心配置缓存与配置发现失效。主库路径和方言在表单和原文接口均为只读。进程内跨文件保留最近 20 次变更前的非空 YAML 原文，单份上限 20 万字符，重启清空。历史差异预览随滚动分批计算并展示完整的变更行，载入历史草稿后另行保存。
- 同时提供仪表盘、知识库管理、记忆便签与故事管理、miao 帮助主题管理。记忆归属按机器人、用户或群合并便签、近期摘录和故事的分组统计，接口显式指定 `limit` 时支持游标分页。选中归属的便签和故事按需自动追加，每批 50 条，保留已编辑的便签。会话消息、便签和故事续读失败时保留已有内容，在原位置提供重试按钮。故事原文按需在对应条目内展开。记忆页可设个人便签是否对提及者公开、查看修订与故事关联、测试召回。测试默认只使用本地检索，勾选后才使用配置的向量与重排模型。

## 7. 存储层

### 7.1 统一 SQLite

主库默认 `data/db/data.db`，同时承载：

- 插件与 sequelize 表；
- Redis 兼容层表；
- AIGC 对话历史与上下文表；
- AIGC 记忆故事、长期便签与记忆元数据表；
- AIGC 定时任务、后台任务与附件表；
- 消息与 token 统计键。

首次读取 `cfg.db` 时确定主库路径与方言，修改这两项需重启。宿主、Redis 兼容层与内置 AI 通过 `lib/db.js` 按文件绝对路径共享同步写连接。Sequelize 通过 `lib/modules/sqlite3` 访问同一个 SQLite 文件，每个包装实例独占连接并负责关闭，异步事务只影响本连接。文件写连接使用 WAL 和 50 毫秒的锁等待时间，写锁冲突时向调用方报告错误。

### 7.2 Redis 兼容层

`lib/config/redis.js` 创建并管理 `lib/redis/index.js` 的同步存储实例，供宿主通过 `hostRedis()` 访问 0 号库。WebUI 会话和登录密钥、开关机、冷却、统计与清理均使用该实例。`global.redis` 是连接到同一存储的插件客户端。插件的选库、事务、观察和订阅状态与宿主操作隔离。宿主退出时关闭插件客户端和存储，停止后台清扫。独立按路径创建的客户端在最后一个连接关闭时释放存储，文件库的共享 SQLite 连接由宿主管理。

插件按 node-redis v4 方式调用，普通命令返回 Promise，支持 `await`、`.then()` 和 `.catch()`。命令名忽略大小写，未实现的方法为 `undefined`，插件可用 `typeof` 或可选链检测能力。插件连接关闭后拒绝后续命令，显式 `connect()` 可重新连接。多个插件共用 `global.redis` 的连接状态，需要跨异步操作使用 `WATCH`、原始 `MULTI`、选库或订阅时，使用独立连接可避免相互干扰。

- `sendCommand(["HGETALL", key])` 和 `multi().addCommand([...])` 支持已登记的数据命令，按 Redis 原始回复返回扁平数组、整数标记和字符串分数。对应的高级方法返回对象、布尔值和数字。未知原始命令会报错。兼容范围以进程内插件调用为准。没有 TCP 服务、Lua 脚本、Streams、Geo、HyperLogLog、集群或复制功能。
- 键、字段、成员、列表元素和字符串支持 Buffer。可按 UTF-8 表示的值存为 TEXT，其他字节存为 BLOB。读取默认按 UTF-8 解码，可用 `await redis.get(redis.commandOptions({ returnBuffers: true }), key)` 取回原始字节。需要保留二进制字段名时使用 `sendCommand(["HGETALL", key], { returnBuffers: true })`，高级方法的对象属性名会转换为字符串。
- `duplicate({ database, name })` 创建独立客户端，须先 `await client.connect()`。客户端有各自的连接 ID、名称、逻辑库、游标、订阅和事务状态，支持 `connect`、`ready`、`end` 事件。`executeIsolated(fn)` 在回调结束后关闭临时客户端。
- `SELECT` 在 0 至 15 号逻辑库之间切换。0 号库沿用现有 Redis 表，其他库按需在同一 SQLite 文件中建立带库编号的表。`COPY` 支持跨库和替换目标，`MOVE` 仅向不存在同名键的其他库移动。两者都保留键与哈希字段的期限。`FLUSHDB` 仅清理当前库，`FLUSHALL` 只清理各逻辑库的 Redis 表。插件表和 AI 表不参与清库。
- `INFO` 报告兼容版本、SQLite 存储引擎和本进程的状态。`CONFIG GET` 提供部分运行参数，`CONFIG SET` 支持进程内的空闲连接超时 `timeout`。`SAVE` 和 `BGSAVE` 对文件库执行或安排 SQLite WAL 检查点，不生成 RDB。
- string、hash、zset、set、list 共用键空间。类型不匹配抛出 `WRONGTYPE`。`EXISTS` 按传入次数计数，`DEL` 和 `UNLINK` 同步删除并按实际删除的键去重计数。`DBSIZE` 统计未过期的不同键。`RENAME` 可覆盖任意类型的目标键，`RENAMENX` 仅在目标键不存在时生效，重命名保留源键的到期时间。
- `SET` 支持选项对象、散写参数和单个数字秒数。选项名忽略大小写，支持 `NX`、`XX`、`GET`、`KEEPTTL`、`EX`、`PX`、`EXAT` 和 `PXAT`，未知或冲突选项抛错。普通覆盖清除旧过期时间，同类型直接更新字符串，跨类型清理旧值。
- `GETDEL`、`GETSET`、`GETEX` 在读取字符串时分别执行删除、替换或过期时间调整。`MGET` 按输入顺序返回，缺失、过期和非字符串键对应 `null`。`MSET`、`MSETNX` 和 `HSET` 接受对象、Map、键值数组或多组散写参数。`MSETNX` 仅在所有键都不存在时写入整批数据。
- `APPEND`、`STRLEN`、`HSTRLEN` 按字节计长。`GETRANGE`、`SETRANGE` 按字节取闭区间或覆盖内容，越过原串尾部写入时补零。`INCRBY`、`DECRBY`、`HINCRBY` 按有符号 64 位整数保存。全局客户端按 node-redis v4 返回 Number，超出安全整数范围时可用 `GET` 或 `HGET` 读取精确字符串。底层客户端对超出安全整数范围的结果返回 BigInt。`INCRBYFLOAT`、`HINCRBYFLOAT` 参照 Windows Redis 7 的双精度结果返回小数字符串。
- 位图与字符串共享字节，`GETBIT` 和 `SETBIT` 从最高位开始编号。`BITCOUNT` 和 `BITPOS` 支持按字节或位指定区间。`BITOP` 支持与、或、异或和取反。`BITFIELD` 与 `BITFIELD_RO` 支持跨字节位段，写操作可选溢出策略。`LCS` 按字节返回最长公共子序列、长度或匹配区间。
- 读取时判断过期，后台分批清扫。过期命令支持秒、毫秒、绝对时间和 `NX`、`XX`、`GT`、`LT` 条件，过期时间必须为整数。`PERSIST` 取消过期，删除最后一个成员时清除过期时间。
- 首次打开旧库时为 `redis_hash` 增加可空的 `expires_at` 字段和部分索引，原数据没有字段期限。`hExpire(key, fields, seconds, mode)` 等方法逐字段返回结果，支持相对时间、绝对时间、毫秒版本、剩余期限查询与 `hPersist`。`HSET` 覆盖字段时清除字段期限，数值累加保留期限。最后一个字段过期后可复用键名。
- 列表支持条件追加、按支点插入、按值定位、负索引读写、截取、按值删除和两端批量弹出。`LMOVE`、`RPOPLPUSH` 可跨列表移动或原地旋转。集合支持交并差及其结果写回、交集计数、成员移动、批量判断和随机弹出。`SRANDMEMBER` 的数量为负数时允许重复抽取。
- `ZADD` 支持条件更新、`CH` 和 `INCR`。有序集合可按排名、分数或同分成员的字典范围查询和删除，支持倒序、范围分页和从两端批量弹出。分数范围默认包含两端，数字前加 `(` 表示排除该端点。字典范围用 `[` 包含端点，用 `(` 排除端点，用 `-` 和 `+` 表示无界。`ZMSCORE` 按输入顺序返回分数，缺失成员对应 `null`。
- 有序集合支持带分数排名、随机抽取、交并差、交集计数与区间写回。交并集支持权重和聚合方式，普通集合参与时成员分数为 1。`SORT` 支持外部权重、字段查询、分页及写回，`SORT_RO` 只读。
- 列表和有序集合可用 `LMPOP`、`ZMPOP` 从多个键中选择首个可用键。阻塞弹出和阻塞移动在进程内排队，等待期间不占用 SQLite 写锁，生产者提交后按登记顺序唤醒。超时返回 `null`，断开连接或取消请求会移除等待项。事务内只尝试一次。
- 同一主库的客户端共用进程内发布订阅，频道跨逻辑库。`subscribe` 和 `pSubscribe` 的监听器接收消息和频道。原始事务中的订阅随事务执行或丢弃。取消订阅和断线会清理监听器。订阅模式下普通数据命令、批次执行和迭代器读取下一页都会报错。
- `SCAN` 按 SQLite 键顺序跨表分页，支持 `TYPE` 过滤。`HSCAN`、`SSCAN`、`ZSCAN` 按字段名或成员名分页。`HSCAN NOVALUES` 仅返回字段名。各扫描命令支持 `MATCH` 与 `COUNT`，单页可为空。文本前缀按索引先读 TEXT 区间，页内还有余量时再读 BLOB 区间。全局客户端返回数字游标，原始命令返回十进制字符串，零表示结束。每个客户端保留最近 1024 个非零游标的位置。长时间遍历可用对应的异步迭代器，直接按名称续读，逐项返回结果，页间让出事件循环。
- `WATCH` 借助共享 SQLite 连接的临时触发器跟踪指定库和键，能识别写回原值、过期和 `FLUSHDB` / `FLUSHALL`。观察范围限于当前连接上的写入。`UNWATCH`、事务结束、丢弃和断开连接会解除观察。冲突时 `multi().exec()` 抛出 `WatchError`，原始 `MULTI` 配合 `EXEC` 返回 `null`。
- `multi()` 和 `pipeline()` 立即返回队列，`discard()` 清空待执行命令。`exec()` 和 `execAsPipeline()` 返回 Promise。插件客户端的 `multi().exec()` 对入队错误返回 `EXECABORT`。`pipeline().exec()` 和 `execAsPipeline()` 继续执行其他命令，并保留连接的 `WATCH` 状态。执行期的单条命令失败时，成功命令仍提交，插件可通过异常的 `replies` 和 `errorIndexes` 检查全部结果与错误下标。纯 `HGETALL` 批次合并查询，遇到类型错误时逐键定位。
- 宿主消息统计和 Token 写入使用 `hostRedis().multi()` 提交底层 SQLite 事务，任一命令出错整批回滚。旧库首次打开时在事务中更新有序集合排名索引，按成员原始字节排列同分记录。
- 每条消息的同类消息段先合并次数，再按统计键执行 `INCRBY`。每条消息的统计和每次模型调用的用量各自按批提交。`lib/common/usage-stats.js` 为 WebUI 和状态面板批量读取消息计数。WebUI 与 Token 看板按天扫描用量哈希，每批最多读取 256 个键。群聊看板共用一次扫描，分别汇总当前用户和当前群的记录。

### 7.3 AIGC 数据

- `aigc_message` 保存按轮追加的完整对话历史，按 Bot 与真实用户跨私聊和群聊共享，消息 payload 保留来源会话，超期由保留期清理；`aigc_context` 保存当前实际发送给模型的上下文窗口与摘要，可被整体重写。
- `aigc_group_context` 按 Bot 账号和群号隔离，每行保存一轮群内 @ 或旁听的完整消息序列，供本群旁听使用。
- `aigc_memory_story` 保存按天按话题切分的故事，包含时间段、大意、重要性、原文与向量状态，支持全文检索与向量检索；`aigc_memory_note` 保存用户与群的长期便签；`aigc_memory_meta` 保存清除时间点、按天墓碑与向量签名。
- `aigc_memory_recent` 保存短期续聊摘录，`aigc_memory_event` 保存故事话题与来源，`aigc_memory_link` 保存故事关系，`aigc_memory_batch` 缓存多批故事整理的已完成批次输出，失败重试时复用并在整日写入后清除。
- `aigc_schedule` 保存定时任务，`reply_json` 保存一次性任务的通知批次和待发送分段，`last_error` 保存最近一次异常说明。
- `aigc_worker_task` 保存后台任务的上下文、状态、token 与投递结果；`aigc_attachment` 保存会话附件索引；`aigc_worker_attachment` 关联任务与可用原件或成品顺序，不存媒体二进制。
- `aigc:token:*` 与 `Yz:count:*` 是用量与消息统计键，按保留期清理。

### 7.4 知识库独立库

知识库使用独立 SQLite 文件 `data/aigc/knowledge/kb.db`，避免污染对话记忆库：

- `kb`、`kb_document`、`kb_chunk`、`kb_meta` 保存元数据与分块；
- 长词使用 FTS5 trigram 全文索引，索引不可用或查询失败时回退到 LIKE。2 字短词直接用 LIKE。
- 启用 embedding 时使用 `sqlite-vec` 存向量；
- 文档解析、分块、向量化与写入在串行任务队列中执行，WebUI 可轮询进度。

### 7.5 文件状态

- `data/aigc/chat`：下载或转码后的媒体缓存，供历史与附件引用。
- `data/aigc/tmp`：媒体处理的临时文件。
- `data/aigc/tts`：TTS 合成的音频文件。
- `data/sticker`：模型可发送的表情包，文件名与所在目录名都参与表情名匹配。
- `data/skills`：用户技能目录；`data/stdin`：stdin 适配器发送文件时的落盘目录。
- `temp/html`：渲染模板 HTML；`temp/ViewData`：调试渲染数据；`temp/tool-output`：工具大输出落盘。
- `logs/`：命令日志与错误日志。
- `data/` 与 `temp/` 整体是运行时状态，不进入宿主版本库。

## 8. 渲染子系统

### 8.1 渲染器抽象

`lib/renderer/Renderer.js` 定义渲染器基类：

- `id`、`type`、`render`；
- `dealTpl()` 用 art-template 渲染模板并写入 `temp/html`；
- 模板文件变更监听；
- 具体后端在构造参数中用 `render` 指定入口方法，Playwright 入口输出图片 Buffer 或图片数组。

`lib/renderer/loader.js` 扫描 `renderers/*/index.js`，加载所有渲染后端；默认使用 `playwright`。

### 8.2 浏览器单例

`lib/renderer/browser.js` 是进程级 Chromium 单例：

- 所有任务经 `browser.runTask()` 进入统一并发队列；
- 并发上限、任务计数重启与空闲回收由 `renderer.yaml` 的 `browser` 段控制；
- `newSessionContext()` 为多步操作创建独立上下文。按任务次数触发的重启等到最后一个此类上下文关闭后执行，空闲回收仍按配置生效。
- `getBrowser()` 在任务上下文外会直接抛错，防止绕过队列；
- 任务回调内再次 `runTask()` 会直接执行，避免自锁。

任何插件或子系统都不得自行启动 Chromium，必须复用该单例。

### 8.3 Playwright 渲染流水线

`renderers/playwright` 的流程：

1. 从浏览器单例获取实例，用 art-template 渲染 HTML 到 `temp/html`；
2. 创建独立 context 与 page，加载页面并按配置注入全局样式；
3. 定位目标容器，等待字体与图片解码，再按容器尺寸调整视口；
4. 截图，支持 PNG、JPEG、WebP；非 PNG 在 WebP 单边超限时降级 JPEG，长图可切片；
5. 关闭 context。

### 8.4 独立渲染服务

`renderers/server` 提供可选的独立 HTTP 渲染服务，默认关闭；启用时默认监听 `127.0.0.1:1134`：

- 接收 HTML 或 URL、选择器、视口、格式等参数；
- 同样走浏览器单例队列；
- 返回图片二进制；
- 供非 Yunzai 生态项目复用渲染能力。

### 8.5 插件侧入口与调试

插件通常通过 `e.runtime.render()` 或插件基类 `renderImg()` 走 miao 渲染：

- 自动计算插件资源路径、miao 资源路径、布局路径与模板路径；
- 截图经 `lib/puppeteer/puppeteer.js` 的 `screenshot`/`screenshots` 调用默认 Playwright 渲染器的 `render`，并包装为 `segment.image` 消息段；
- 默认发送图片；`retType: "base64"` 不自动发送，返回图片消息段；`retType: "msgId"` 发送后返回发送结果；
- 宿主运行时硬编码 `plugins/miao-plugin/resources` 作为布局与资源根，标准渲染路径与 miao-plugin 强耦合。

调试流程：`node . dev` 会把 `e.runtime.render` 的渲染数据写入 `temp/ViewData/`。

## 9. AIGC 智能体子系统

### 9.1 分层总览

```
适配器消息 / 注入消息 / 定时任务
              │
              ▼
       感知层：trigger / turn-input / media-resolver / system-prompt
              │
              ▼
       编排层：request-scheduler → dialogue → tool-loop / context-window
              │                    │
              │                    ├─► tools：内置 / 插件 / MCP
              │                    ├─► skills
              │                    ├─► memory
              │                    └─► knowledge
              ▼
       模型层：provider，适配器 gemini / openai / anthropic / responses
              │
              ▼
       输出层：reply-format / reply-sender / TTS / turn-trace
              │
              ▼
       持久化：SQLite 与本地文件
```

`lib/ai_core/index.js` 是组装点，导出 `provider`、`memory`、`tools`、`mcp`、`skills`、`pluginAssets`、`knowledge`、`voice`、`dialogue`、`worker`、`schedule`、`requestScheduler`、`config`、`AigcError`、`injectMessage` 等，并整体挂到 `Bot.aigc`。

### 9.2 触发与感知

AIGC 入口是 `plugins/system/aigc.js`：

- 它是优先级最低的插件，带 catch-all 规则，因此只处理前面插件都没有消费的消息；
- 提供 `#开启aigc`、`#关闭aigc`、`#结束对话`、`#结束全部对话`、`#我的记忆`、`#群记忆`、`#(删除|清除|清理)[全部]记忆` 等管理命令；
- 裸 @ 是否进入对话由 `reply_on_bare_at` 控制。

`perception/trigger.js` 负责门控：

- 全局开关与私聊开关，私聊开关关闭时主人不受限；
- 非注入私聊仅允许真好友；
- QQ 黑名单与群白名单；
- 群内 @bot 触发，并中止该群进行中的旁听请求；
- 群旁听由关键词、概率或可选的引用触发（`proactive_group_chat.reply_to_bot` 默认关闭，开启后只认同群本 Bot 的引用）；已有请求进行中或上一条请求刚结束时保持静默；
- 前缀过滤；注入消息绕过 @、旁听与前缀过滤，但仍受开关、黑名单与群白名单等检查；
- 旁听本轮以 `<ambient_notice>` 提示模型判断是否接话。语音白名单只看群环境。关闭 `group_history_enable`、群记录获取失败或过滤后没有可用消息时跳过旁听，普通群内 @ 仍可继续。

感知层把平台消息转成“一个 turn”：

- `perception/group-topic.js` 在普通群聊中通过 `e.getReply()` 获取单层引用，核对群号、消息编号与可用的 Bot 标识，超时或不匹配时保留编号。OneBot 复用适配器入站时的原文，插件使用的 `sub_type: "reply"` 补图不作为群内当前发言的媒体。引用缺群号时仅采用当前群历史中编号和发送者都匹配的记录，明确跨群时拒绝。引用原文在本轮环境中标为不可信数据，引用媒体跟在当前消息的同类型媒体之后，按当前会话登记。话题提示从已有群历史提取回复链、词语重合与短追问线索，不增加模型调用。旁听不加载引用原件，不能操作定时任务。
- 文本重建：@、表情、图片、文件、合并转发等转换为可读文本；
- 媒体解析：图片、视频、音频、文件下载、转码、缓存、内联编码或路径引用；
- 系统提示词：人格、技能目录与系统策略；工具按配置直接挂载为函数定义，能力型提示按实际挂载生成；
- 前台保留配置中的人格原文，角色风格由配置控制。宿主只声明数据信任、宿主标签、记忆说明与附件引用等必要边界，不注入子代理与后台协作提示或技能协议。是否有权限仍以宿主的执行检查为准。
- AI 可见的身份标识统一读取 `aigc.owner_label`，默认 `bot_owner`；用于当前发言人、被 @ 用户角色、历史消息身份，以及工具描述、工具结果与权限错误提示。该标识仅用于区分账号与工具权限，不预设主从关系，称呼与相处方式以人设为准。
- 每轮运行时上下文依次包含有效便签、相关记忆与知识、必要的任务状态、工作区和权限、聊天记录、会话身份及时间。普通聊天隐藏中断等历史任务，用户追问时再提供。工作区提示限实际挂载工作区工具的主人。旁听不展示个人便签、工作区和个人权限，只保留按群环境判断的语音限制。
- 群聊和私聊环境上下文始终携带 `<chat_context>` 会话信息；环境上下文由 `aigc.group_history_enable` `aigc.private_history_enable` 控制。
- 检索与近期话题摘录会排除引用编号和对 Bot 的 @，消息正文原样保留。

### 9.3 单轮对话编排

`core/dialogue.js` 负责一轮从输入到输出的完整流程：

1. 请求调度：同一用户已有请求时合并、排队或打断，必要时交给当前请求追加处理；
2. 准备系统提示词与技能选择；非旁听轮等待上一轮压缩屏障，再读取历史、实际上下文与摘要；
3. 构建运行时上下文，旁听确认有可用的群聊记录后读取本群窗口。逐条解析媒体、登记附件并生成用户消息。
4. 进入工具循环，非旁听轮每次模型请求前按窗口阈值压缩。
5. 按触发方式写入个人会话或群窗口，个人会话启动受屏障保护的轮末压缩。工具已经执行但后续模型失败、被拦截或本轮异常时也落盘已执行的工具记录，避免重试重复产生副作用。
6. 可选转发本轮过程轨迹，解析并发送回复，支持文本、语音、表情包、分条与引用；同一用户的回复按轮次进入发送队列，分段全部成功才视为投递成功。

### 9.4 请求调度与打断

`core/request-scheduler.js` 按 `self_id:user_id` 维护进行中的请求：

- `plan()` 按阶段决定新输入去向：无进行中请求则开始，旁听遇进行中请求忽略；准备与模型阶段可打断当前请求并同步交接未完成输入；非旁听请求在工具执行、压缩或追加预处理期间只追加消息；落盘期间、用户输入与系统注入相遇、跨群或群私切换的任意输入，以及需要单独投递的群聊提醒或带附件结果需要排队等待。
- 排队者在调度权释放后重新判断；合并的注入消息等待本轮完成后获取投递结果；下一轮读取历史前还要等待上一轮异步压缩完成。
- 落盘完成后释放请求调度权，下一轮可以立即开始推理；同一用户的回复发送按进入队列的顺序串行执行，工具直接发送、插件命令发送与失败提示也进入该队列，上一轮发送未完成时后续轮次不会插队。
- 群内最近一次请求结束时间用于旁听静默期，写入时清理超过 10 分钟的记录，最多保留 1000 个群。只有排队输入持有中止标记。中止会使当前批次的标记永久失效，覆盖仍在预转码的输入。最后一个等待者离场时释放对应标记。
- `#结束对话` 中止该用户请求；群内出现 @bot 时中止该群旁听请求；`#结束全部对话` 中止所有请求。

### 9.5 工具循环与上下文压缩

`core/tool-loop.js` 是 Agent 的核心循环：

- 调模型；返回 `tool_calls` 时同批执行并按调用顺序回传。工作区写入与同一浏览器的操作各自串行，其余工具并发。一次回复调用多个工具只计一轮，返回文本则结束本轮。
- 有最大思考轮次上限，用尽后额外执行一次强制纯文本回复，与普通请求共用压缩、用量统计与输出清洗。
- 首批工具的最后一条结果附带头轮状态栏，提示可并行调用多个工具；前台、旁听和后台从剩余 10 轮开始提示，子代理从剩余 5 轮开始提示，达到阈值后每批工具的最后一条结果都附带轮次状态栏。剩余 0 轮时提示结束工具调用并给出最终回复，不再附带并行提示。
- 发给 API 的请求副本、写入实际上下文的 `localPending` 与供本轮总结和历史落盘的 `fullPending` 分开维护；上下文压缩只改写 `localPending`，`fullPending` 保留原始工具链。
- 工具轮附带的中间文本照常写入上下文与完整历史，但不对外发送；开启过程轨迹时作为“中间输出”列出。
- 工具结果可携带文本、图片、音频、视频与文件路径；大输出可截断或落盘；工具调用组可压缩成摘要并保留最近部分。
- 个人会话、后台和子代理分别按 `aigc.front_context_window_k`、`aigc.worker.context_window_k` 和 `aigc.subagents[].context_window_k` 触发压缩，单位为千 token，0 关闭压缩。历史压缩优先保留最近约 1/10 的轮次，至少 3 轮、最多 10 轮。旁听的历史和本轮工具过程均跳过压缩。
- 每次模型请求前检查窗口。本轮工具摘要会合并紧邻的上一份工具摘要，保留附件索引和当前轮次提示。前台还会在轮末异步检查压缩，通过屏障保护下一轮读取。后台结束时直接保存快照和 token 数，续聊时在模型请求前按需压缩。子代理的窗口随本次执行结束而释放。
- 同一循环被前台、子代理与后台任务复用，通过 `toolPolicy` 限制可用工具，并把压缩摘要随结果返回供后台续聊。

模块分工：

- `core/tool-loop.js` 编排模型请求、插话、工具批次、状态栏与轮末快照。
- `core/tool-batch.js` 执行同批工具并按调用顺序返回结果，写入工作区的工具串行执行，其余工具并发；单项参数、执行或序列化错误只影响该次调用；每批工具绑定发起时的会话，工具执行期间到达的插话从下一批起生效。
- `core/context-window.js` 管理单次循环的模型上下文、用量基线、请求前与轮末压缩及摘要写回，完整历史独立保留；`core/tool-compaction.js` 提供 token 估算、阈值判断、工具组选择与轮次保留策略。
- `core/summary-prompt.js` 分开生成前台会话、工具批次、后台交接和子代理的压缩提示。前台历史用第二人称回顾共同经历，“你”指角色本人，“对方”指当前用户，单独区分其他群成员。保留互动、玩笑、更正和约定，不推断亲密度或权限。每日故事仍用第三人称。压缩输入只选正文、时间、来源会话、媒体概况与必要工具记录。
- `llm/message-builders.js` 在请求副本中附加运行环境、摘要与缓存标记。前台历史摘要转义后以 `<conversation_memory>` 追加在静态系统提示末尾，只作可更正的回忆。Anthropic 将静态提示和回忆分成两个文本块，系统缓存断点保留在静态块。任务交接摘要 `<context_summary>` 仍在首条 user 开头，工具摘要保留在工具组原位。
- 四种协议通过 `llm/provider-utils.js` 组装前台最新发言，依次为动态环境、正文及媒体，当前轮正文不带时间前缀。历史回放去掉动态环境，个人窗口附分钟级时间与会话前缀，群窗口中的 @ 发言附时间和发言人，旁听输入为 `[时间][系统•旁听]`。系统提示和工具目录独立于动态环境。
- 请求副本用 Symbol 携带运行环境、历史摘要和工具状态栏。写入 SQLite 或后台任务快照时同样过滤临时字段。后台任务的运行环境在任务内保持不变，动态进度与失败提示由本轮最后一条工具结果的状态栏追加，避免改写旧消息破坏请求前缀缓存。历史压缩结果仍单独保存，本轮工具摘要仍可作为上下文消息保留。

### 9.6 记忆体系

记忆按五层组织。个人会话上下文和个人记忆按真实用户 ID 保存，跨私聊与群聊共享。群窗口和群便签按群号保存。各类数据均按 Bot 账号隔离。调度键按 Bot 和真实用户串行化，跨群或群私切换的输入排队而不互相交接。

1. **工作记忆** 使用 `aigc_message` 完整历史和 `aigc_context` 当前窗口与压缩摘要，按真实用户跨私聊与群聊共享。
2. **近期记忆** 在长期记忆开启时，非旁听、非注入的前台轮成功落盘后记录交互主题、进展与待办摘录，取最近 6 条、最长 72 小时。短追问只补最近话题，明确的回忆请求仅补充相关摘录，昨天的概览按自然日检索。语气词、纯情绪回应和主动结束话题的短句不触发自动检索，也不挤占近期摘录。注入和旁听不使用个人续聊线索。普通短句跳过故事检索；常规召回最多 3 条，深度回忆最多 6 条，深度回忆与 `memory_search` 会附带关联故事。
3. **情景记忆** 每日按完整轮次分批整理，单轮超长再分段，多批输出缓存可供重试，整日原子写入。保存时间、大意、重要性、原文快照、来源行和话题。关键词、向量检索与重排限定当前用户，`memory_read` 仅允许当前用户的故事原文。故事可跨日关联，关系包括延续、更新、解决、冲突和相关。
4. **语义记忆** 使用长期便签保存偏好、事实、待办等，记录来源、可信权重、过期时间、可选事实键与最近 10 个修订。工具和手动维护的事实受保护，夜间提炼只修改版本未变的推断便签。个人便签按用户保存在私聊和群聊中通用注入，WebUI 可设为公开给提及者，群内 @ 他人只读取公开便签。修改正文默认收回公开。召回次数不提高可信权重。
5. **群体记忆** 群成员均可维护本群便签，后台任务不能写入；群便签只在当前群语境注入，不跨群共享。

落盘与恢复：

- 非旁听前台轮在同一 SQLite 事务中落盘完整历史，并追加实际上下文。缺少窗口时按最近 10 个实际存在的轮号播种上下文，普通轮复用序列化结果，压缩后整体重写实际上下文。
- 个人历史的每条助手消息用 `aigc_message.response_tokens` 保存该次模型返回的总量，优先取 `total_tokens`，其次取输入和输出之和，缺失时留空。实际窗口末行的 `aigc_context.context_tokens` 保存最近一次响应的窗口用量或本地估算，轮末压缩时随新窗口写入重新估算的值，过期裁剪会使旧基线失效。重启后会话页和下一轮压缩判断直接读取窗口末行。缺少基线时，页面仅按已保存的消息与摘要估算，模型请求前再计入系统提示、工具定义和运行时上下文。
- 群内 @ 使用个人会话，同时把本轮 `fullPending` 写入群窗口。旁听只读写群窗口，用户消息存为 `[系统•旁听]`，静默回复 `[NO_REPLY]` 也占一轮。私聊和注入消息仅进个人会话。
- 群窗口保留中间输出、模型返回的过程字段、工具调用及完整工具结果文本，媒体沿用附件引用。按写入顺序追加，满 40 轮时在同一事务内裁去前 30 轮，保留最近 10 轮再继续追加，两次裁剪之间复用历史前缀。
- 群窗口按消息记录生成模型的来源标识。旁听的适配器、配置名、模型名和服务地址均匹配时，按协议回放过程字段、原始响应项和签名。来源缺失或不匹配时只回放通用正文、工具调用与结果，原记录保持完整。
- 上下文追加通过保存点隔离。失败时在历史事务内用 `aigc_context.needs_rebuild` 标记旧窗口失效，清空 token 基线，提交后分批清除失效的非摘要消息。下一次读取即使经过重启，也会保留摘要并按最近 10 轮重建。历史写入失败时释放压缩屏障并清零 token 基线。

记忆清理：

- `#结束对话` 清空该用户的个人对话窗口与历史，取消当前会话的异步子代理并清理该会话的后台任务和附件索引，保留共享群窗口。`#结束全部对话` 清理所有会话和群窗口。两者都保留近期摘录供显式续聊。
- 会话清理等待已登记的压缩完成，后续个人对话等待清理结束再读取窗口。分批清空时限定行号上界，清理孤立窗口前逐批复查历史。过期裁剪按整轮判断，仅在存在完整过期轮次时清除对应窗口的摘要与 token 基线。
- `#(删除|清除|清理)记忆` 清理当前用户的近期摘录、分批整理缓存、故事、关联、墓碑与个人便签并记录清除时间点。带 `全部` 需主人权限，清理全部用户的这些记忆与个人便签。清除记忆保留群便签、后台任务、附件索引和异步子代理。
- 定时任务按保留期清理对话历史与实际上下文、消息与 token 统计、过期后台任务与附件索引；后台任务记录保留期可由 `worker.retention_days` 覆盖，附件索引清理使用 `bot.context_retention_days`。
- 批量删除每批限制行数并在批间让出事件循环；单会话按索引分批删除；过期历史先收集到临时轮次表再分批删除，过期上下文按会话与轮次分批清理；全量故事清理先移除 FTS 与触发器再分批删除，清理期间检索回退 LIKE。
- WebUI 删除故事时在事务内清理关联关系、按来源行清理关联的近期摘录与续聊线索、让来源为该故事的便签过期；删除某天最后一个故事时写入按天墓碑，夜间任务跳过该天，清除记忆时一并移除墓碑。

旁听模式不注入发送者个人画像，并过滤黑名单用户的群聊记录与群窗口中对应的整轮消息。群窗口按 `bot.context_retention_days` 整轮过期。

### 9.7 工具系统

`tools/tool-registry.js` 是全局工具注册中心。工具定义包含 `name`、`description`、`parameters`、`execute`、`permission`、`enabled`、`source`、`requiresSession`、`requiresWorker`、`capabilities` 等字段。

- **配置直挂**：前台、子代理与后台可见的显式工具分别由 `aigc.front_tools`、`aigc.subagents[].tools`、`aigc.worker.tools` 选择，选中的工具直接导出为函数定义。`skill`、`subagent`、`worker_task` 不参与选择，由各自身份的配置按需自动挂载，配置项中的同名条目一律忽略；后台工具还固定追加 `worker_finish`、`request_input` 与 `update_plan`。
- **挂载即提示**：`mountedTools()` 与实际函数定义共用同一可见性判断，汇总工具名、能力与会话标记；`tools/prompt-hints.js` 按能力生成提示，前台、子代理与后台共用，未挂载的工具不产生对应提示。
- **触发方式不改结构**：系统提示词与工具函数定义只由配置与挂载集合决定，旁听、注入与普通前台轮保持一致以复用缓存前缀；触发差异由工具执行层拦截。
- **来源与后台边界**：后台任务及其子代理均拒绝插件和会话工具。后台子代理按自身工具清单挂载无状态工具，不要求父任务也勾选；技能仍由子代理自己的清单决定。
- **操作顺序**：带 `workspace_write` 能力的工具由批次执行器按顺序调用，`browser` 在工具内部按页面操作顺序排队。两条队列互相独立。
- `requiresSession` 标记依赖当前会话对象的工具，例如媒体、互动、群管理、记忆、用户信息、拉黑、定时任务与插件命令；这些工具不会下发给后台，执行层也会拒绝，WebUI 后台工具列表隐藏。
- `requiresWorker` 标记仅后台任务可用的工具，当前为 `worker_finish`、`request_input` 与 `update_plan`；前台与子代理的挂载集合直接过滤，执行层也会拒绝。
- 工具执行上下文由 `tool-context.js` 注入配置、数据库与记忆、LLM、工具、调度、技能、Redis、日志、Bot、附件与注入器等服务，工具通过上下文获取依赖而不是各自持有全局状态。

内置工具按能力分组：

- 文件系统：`read`、`write`、`edit`、`glob`、`grep`；`read` 按行分页读取文本与已授权的文件附件，Office、OpenDocument、RTF 与文字版 PDF 提取为 Markdown。
- Shell：按平台注册 `pwsh` 或 `bash`，仅 bot_owner 可执行；
- 网页检索与操作包括 `web_search`、`web_fetch` 和 `browser`。
- 媒体工具 `media` 依赖会话，负责加载、阅读与发送，`load` 读取文件时额外返回前 30 行且最多 8000 字符的正文预览，其余内容以省略提示代替。`media_load` 负责加载媒体供模型理解，后台还可用它登记普通文件。
- 表情包：`sticker_list` 列出 `data/sticker` 中的表情文件，支持关键词筛选；
- Agent 元能力：技能加载、子代理调用、插件命令、记忆检索与原文回查、记忆更新、知识库检索、定时任务；
- 后台任务：`worker_task` 派发、追加、暂停、续聊、查询与取消，`update_plan` 维护任务步骤与核对依据，`worker_finish` 结束任务，`request_input` 向用户提问并挂起；
- 宿主操作：用户信息、互动、拉黑、群成员管理、群名片、群公告、消息撤回；
- MCP：外部服务器工具。

`browser` 通过 `browser.runTask()` 使用共享 Chromium。每次 `runToolLoop` 通过 `toolState` 创建本次循环的浏览器会话，同一循环内保留页面和登录状态。正常结束的前台会话与主循环派发的同步子代理会话在循环结束后保留 15 分钟，按会话与子代理名续用，最多缓存 8 份；显式 `close`、会话归属变化、暂停、取消、异常退出与清理会话都会关闭页面，其余身份在循环结束时关闭。

- `open` 打开公网 HTTP(S) 页面，返回带元素编号的可访问性快照。用最新的 `ref` 点击、悬停、填写、按键或选择选项，支持滚动、等待文本、后退、列出与切换标签页。`snapshot` 支持按偏移量续读，`screenshot` 返回视口 PNG，沿用工具媒体与附件登记流程。
- 浏览器上下文离线运行，公网资源由宿主逐次检查地址并转发，禁止内网、WebSocket 与 Service Worker。网页自行发起的下载会被取消，`download` 动作只接收当前点击触发的首个下载并登记为附件；`upload` 可从当前会话已授权附件或具备 `read` 权限时的 `temp/` 文件读取字节后提交。每个上下文最多 8 个标签页，单项资源上限 10 MB。
- `browser` 的公网页面始终启用广告过滤。`tools/browser-adblock.js` 按发起站点、资源类型与例外规则拦截广告和追踪请求，保留主文档导航。每份文档启动时注入内置脚本，隐藏广告位并清理动态广告弹窗。主页面快照和截图前按订阅匹配隐藏选择器，禁止执行订阅脚本。
- EasyList、EasyList China 和 EasyPrivacy 缓存在 `data/aigc/browser/`。首次打开公网浏览器时按需加载，缓存满一天后在新建公网上下文时检查更新。订阅更新失败时沿用缓存与内置规则。本地预览、`web_fetch` 和其他渲染任务不加载这些规则。
- 具备 `read` 权限时可用 `open.file_path` 预览 `temp/` 下的 HTML。预览只提供入口目录内的静态资源，禁止联网。场景实现 `window.render(t)` 时可用 `screenshot.time` 按秒定位并截图。

`plugin_command` 以当前用户身份复制事件执行插件命令，复用正常规则匹配与权限检查，跳过冷却与消息统计；插件文本回复拦截给模型，图片等非文本内容正常发送，其中图片转为模型可读内容回传；同时上报 GSUID 并按 `msg_id` 限时等待早柚回包；本地执行超时后返回已产生内容，无内容时提示仍在执行；该命令跳过 AIGC 兜底避免递归。

权限与边界：

- 前台及其子代理的 `pwsh`、`bash`、`write`、`edit` 和 `browser` 仅 bot_owner 可执行。后台作为内部执行器按 `worker.tools` 配置执行，不继承会话权限。
- 非 bot_owner 只能读取和搜索允许目录内的内容，目录包括 `data/aigc/chat`、`data/aigc/tmp`、`temp`、`skills`、`data/skills`、`logs`、`plugins/miao-plugin/resources` 与插件技能目录。
- 路径解析拒绝越界与直接操作项目根目录；写入使用文件锁与原子替换；工具参数由各工具自行校验。
- 工具结果统一规范化，媒体字段与文本分离。

### 9.8 技能系统

`tools/skills/index.js` 维护多个技能根：

1. `skills/`：内置技能；
2. `plugins/<plugin>/agent/skills/`：插件随包发布的技能；
3. `data/skills/`：用户技能。

同名技能按 用户 > 插件 > 内置 覆盖。技能由 `SKILL.md` 与可选 YAML frontmatter 组成，支持 `name`、`description`、可选 `tools` 或 `allowed-tools`；缺失字段回退目录名、正文首行与空工具列表。

- 前台、子代理与后台技能分别由 `aigc.front_skills`、对应子代理的 `skills`、`aigc.worker.skills` 选择；未配置时对应侧不注入技能目录，也不会挂载 `skill` 工具。
- 提示词中的技能目录统一按名称排序，不区分来源；技能是操作说明，不是工具，调用方式由 `skill` 工具描述说明。
- 模型通过 `skill` 工具加载配置中选中的技能正文与文件树，前台、子代理与后台各按自己的列表拒绝越界加载。
- 内置 `skill-authoring` 说明如何编写技能。

### 9.9 MCP

`tools/mcp/manager.js` 负责 MCP 生命周期：

- 从 `aigc.mcp.servers` 读取服务器配置；
- 支持 stdio、Streamable HTTP 与 SSE；
- 使用官方 MCP SDK Client 连接，处理超时、版本协商与工具列表变更通知；
- 工具名做清理、长度限制并加 `mcp_<server>_` 前缀，注册到全局工具注册中心，来源标记为 `mcp:<server>`；
- 工具列表变更时自动同步。连接断开时注销该服务的工具，手动重连按当前配置建立新连接，同步时忽略旧连接返回的列表。关闭管理器时注销全部 MCP 工具。
- 工具在配置选中后直接挂载，前台与后台都可选中 MCP 工具，后台执行层只拒绝插件来源。

### 9.10 知识库与 RAG

`knowledge/` 是完整的文档 RAG 子系统：

- **导入**：解析 Markdown、纯文本、HTML、Office、OpenDocument、RTF、文字版 PDF 与 URL，文档由 `media/office.js` 按需加载 Xberg 并统一转为 Markdown，扫描件不做 OCR；分块、向量化、事务写入，任务串行执行。
- **检索**：稠密向量加稀疏全文，稀疏检索由 FTS5 trigram 与 2 字短词 LIKE 组成；分数归一化后加权融合，RRF 作为次级排序；候选可经重排后取 Top-M。
- **模式**：`auto` 不挂载 `kb_search`，在符合条件的普通前台轮自动检索并注入上下文；`tool` 仅通过 `kb_search` 工具检索。
- **Embedding**：复用 `aigc.embeddings` 与 `aigc.models` 配置，支持 Gemini 与 OpenAI 适配器，具备批处理、重试、多 Key 轮询与维度校验。
- **存储**：独立 SQLite，FTS 与 sqlite-vec 可选；WebUI 管理知识库、文档、导入任务与检索测试。

### 9.11 模型接入层

`llm/` 是模型接入抽象：

- `llm/index.js` 按适配器名路由，支持 `gemini`、`openai`、`anthropic`、`responses`。
- 适配器实现统一 `chat()` 契约：输入消息与工具定义，输出文本、工具调用、推理内容、finishReason、usage 与安全拦截标记。
- `model-config.js` 解析 `aigc.models`：模型条目提供 base_url、API Key、模型名、输出上限、重试次数等；选择点与全局配置可覆盖 `model_config`、`adapter`、输出上限与重试次数。
- `api-keys.js` 支持多 Key 按通道轮询；`retry.js` 处理可重试错误；`network-proxy.js` 按模型配置与全局代理注入请求代理；`sdk-client.js` 创建 OpenAI 与 Anthropic SDK 客户端。
- `message-builders.js` 提供各适配器共用的请求组装、缓存断点、状态栏与文件路径提示以及输出清洗；各适配器自行转换消息与工具调用格式。
- `token-usage.js` 通过 AsyncLocalStorage 绑定当前事件，按日期、Bot、调用通道、用户与群累加输入、输出与缓存命中；旁听轮不归属触发用户，记为 `unknown` 用户并保留群号。

### 9.12 多模态与媒体

`media/` 与 `perception/media-resolver.js` 负责输入侧媒体：

- 下载到 `data/aigc/chat`；
- 图片压缩、缩放与长图切段；动画 GIF 均匀抽帧；视频压缩、抽帧与内嵌字幕提取；
- 语音 silk 解码与转码；
- 文件落盘并登记附件，`read` 按行分页阅读正文，`media` 的 `load` 附带前 30 行、最多 8000 字符的正文预览；Office、OpenDocument、RTF 与文字版 PDF 由 `media/office.js` 按需加载 Xberg 转为 Markdown，默认关闭 OCR、缓存、归档递归与向量化，扫描件不做 OCR；
- 失败位置保留占位符，不阻塞整轮。

`llm/media-capabilities.js` 按适配器默认值与模型配置 `media` 决定原生媒体能力。不支持的能力在配置了 `aigc.multimodal` 时由识别模型转为文本，否则保留占位。音频先经 `aigc.transcription` 的转写模型转文本，失败或为空时再交多模态识别模型；视频在未开启原生视频但开启原生图像时先提取字幕，有字幕再抽帧，字幕与帧都成功时交给主模型，否则由识别模型总结整个视频，识别不可用时退回抽帧、字幕或占位。

#### 跨 Agent 传递附件

- `media/attachments.js` 把用户消息与工具结果中的原件登记到当前会话，图片、视频、音频、文件的 ID 分别以 `img_`、`vid_`、`aud_`、`file_` 开头。长图切片与 GIF 帧共用一个原件 ID；MCP 工具仅返回内联图片或音频时由宿主缓存登记。
- `worker_task` 的 start、append、resume 与 `subagent` 可传入有序的 `attachments` ID 列表，宿主核对机器人、用户与群聊归属后加载；后台还需校验任务授权。仅在执行时按多模态管线生成预览，文档提供原件路径与授权 ID，后台可用 `read` 读取正文或另存成品。
- 后台通过 `media_load` 加载本地生成的图片、视频、音频并取得附件 ID。表格、报告等普通文件指定 `type=file`，每次登记一个工作区内的非空文件，上限 20 MB。宿主缓存文件快照，返回受会话和任务授权限制的 `file_` 附件 ID。
- `worker_finish` 在 done 时通过 `attachments` 按顺序选择交付结果。前台从 `<agent_task>` 的 `<attachments>` 或 `worker_task status` 取得成品 ID，依次调用 `media` 发送。连续图片可合并发送，其他附件逐个发送。
- 成品通知单独排队，所有指定附件都发送成功才确认投递；续聊保留任务已有授权并清空上轮交付清单。
- 上下文压缩保留最近一批附件 ID；结束对话清除对应任务与附件索引；附件索引过期清理跟随 `bot.context_retention_days` 并跳过仍有关联任务的附件，任务记录按后台任务保留期清理；清理索引不删除共享的媒体缓存文件。
- 附件授权约束附件解析、媒体工具与 `read` 读取附件 ID 或缓存路径；独立的文件、Shell、MCP 工具仍遵循各自权限。

### 9.13 输出与 TTS

`output/` 负责把模型输出变成平台消息：

- `reply-format.js`：解析 `<voice>`、`<sticker>` 并按出现顺序混排，标签只允许并列，不能嵌套；清除模型复述的系统保留标签；`toMessageSegments` 将 @ 名称或 QQ 与 `[表情名]` 转为消息段；代码块不做自动分条；`[NO_REPLY]` 由对话与工具层判定静默。
- `reply-sender.js`：文本直发，语音走 TTS，不可用或失败时降级文本，表情包按名称从 `data/sticker` 匹配图片发送，未匹配时随机发送一个已有表情包，目录为空才降级 `[表情名]` 文本；处理引用策略、分条发送与段间间隔，返回整体发送结果，区分全部成功、部分发送与未发送。
- `voice.js` 与 `tts/`：多服务商 TTS 注册表，按 `aigc.voice` 选择服务商并合成，支持群与用户白名单及可用性判断。
- `turn-trace.js`：开启 `aigc.show_thinking` 时仅普通前台轮发送的“本轮过程”合并转发，包含思考、工具调用与结果、中间输出，不重复最终正文。

### 9.14 定时任务与消息注入

`schedule/` 把定时任务持久化到 SQLite：

- 支持一次性 `at` 与 cron，校验表达式与时间。修改定时任务保留编号和原接收会话，先准备新计时器，写入成功后替换旧计时器。WebUI 修改与删除时校验当前版本和执行状态，等待补发或已有失败次数的一次性任务禁止修改。
- 触发时通过 `injectMessage` 合成一条带 `[定时任务]` 前缀的用户消息，走触发与对话流程。同一会话内允许合并的定时任务、后台结果和通用注入共享最终投递回执。定时任务开始发送或执行可能改变外部状态的操作后，后续注入单独排队。
- 一次性任务在执行写操作、异步派发、调用无法确认只读的工具或直接发送前，先在数据库中停止原指令的自动重试。同步子代理按实际调用判断。工具已成功发送且最终回复为 `[NO_REPLY]` 时按投递成功结算。操作可能已生效又没有可补发的回复时，保留失败记录供核对。
- 一次性任务发送最终回复前保存全部分段，每成功发送一段就移除该段。失败或重启后只补发剩余分段，跳过模型与工具执行。合并的通知共用一个批次，补发一次后逐条结算。
- 生成失败且只执行了只读操作、平台明确拒发且没有其他操作生效、通知分段发送失败时，均推迟 10 分钟重试。一次性任务累计失败 3 次后保留记录并停止自动执行，成功后删除。cron 任务每次独立执行，失败只记录日志并等待下次触发。
- 按所有者与总量限制数量。启动时删除首次执行已过期 24 小时的一次性任务，其他已到期任务在启动后 5 秒补跑。重试和待补发通知不受 24 小时限制。Bot 离线时一次性任务推迟 10 分钟重试，cron 任务跳过本次。
- 注入来源决定合成 user 消息的外层标签：`schedule` 用 `<schedule_task>`，`agent` 用 `<agent_task>`，其他用 `<injected_message>`。外层标签、`<notice>` 与 `<attachments>` 由宿主生成，`<payload>` 中和后作为数据；行为提示写在 `<notice>` 中，不写入状态栏。

`injectMessage` 是公开的注入原语：插件、定时任务、子代理与后台 Agent 都可以向指定用户或群注入合成消息，并返回是否接受与投递结果。

### 9.15 插件 Agent 资产

插件可以随包提供 Agent 能力：

- `plugins/<plugin>/agent/tools/*.js`：可选工具，每个文件默认导出一个工具对象，加载时校验工具名、描述、参数 schema 与权限，单个文件失败只记录错误；注册到全局工具注册中心，来源为 `plugin:<name>`。工具名不能以 `mcp_` 开头，也不能使用保留名 `skill`、`subagent`、`plugin_command`、`worker_task`、`worker_finish`、`request_input`、`update_plan`；冲突按 用户/MCP > 插件 > 内置 覆盖。
- `plugins/<plugin>/agent/skills/<name>/SKILL.md`：作为插件技能根注册，覆盖顺序同技能系统。
- 插件工具在 WebUI 中勾选后直接挂载为函数定义；插件技能可分配给前台或后台，提示词中与其他技能统一展示。
- 资产的统一扫描时机见启动序列，插件不需要自己操作全局注册表。

### 9.16 后台任务

`lib/ai_core/worker/` 是独立的后台执行器，与前台、子代理共用 provider、工具循环与技能：

- `store.js`：主库 `aigc_worker_task` 表保存任务说明、消息上下文、压缩摘要、token、轮次、状态与投递结果；附件关联保存在附件表。
- `manager.js` 按会话创建与排队任务，按 `worker.max_concurrent` 与 `worker.max_per_user` 限制并发，支持 start、append、pause、resume、status、cancel、超时、取消、启动恢复与结果注入。每轮工具结束后落盘，任务结束时在同一事务内提交最终快照、成品清单和任务状态，再通知前台。进程重启后将 `queued`/`running` 状态标记为 `interrupted`，可续聊。投递回执按任务 ID、指令轮次 `turns`、任务状态与待投递状态匹配，迟到回执不会覆盖续聊后的投递结果。
- `prompt.js`：生成稳定的后台系统提示词，包含执行角色、环境信息、执行规则、输出协议、可选技能与数据信任策略。任务说明与能力提示通过首条 user 的 `<task_runtime>` 注入；每批工具后的计划、工具回执、失败提示与时间作为 `<task_runtime>` 追加在本批最后一条工具结果上，不改写已有消息，以保持请求前缀稳定并命中缓存。工作区提示只在后台实际挂载相应工具时出现，不携带前台人格、语音与聊天格式。
- `progress.js`：复杂任务使用 `update_plan` 提交完整计划。`progress_json` 保存步骤、轮次和工具回执，独立于对话压缩。前台可见当前步骤和进度，status 可查完整计划、最近 40 条回执及步骤引用的旧回执。工具回执只证明工具执行情况，主观结果需提供核对依据。后台 write/edit 落盘后回读校验，Shell 非零退出或超时记为失败，媒体加载与网页抓取失败也以工具错误返回。
- `append` 可携带附件，按顺序将补充写入 `pending_json`。模型生成与上下文压缩的模型请求中只中止当前请求，工具执行期间等整批完成，补充合入快照时事务内清除待处理项。暂停中的任务不占用执行槽位，不主动发完成通知。暂停请求在安全点生效，`progress.pause_requested` 表示仍在等待，进入 `paused` 后可直接 resume。暂停状态与未处理补充可跨重启保留。
- 更新计划、请求输入和结束任务必须各自单独调用。混合批次整批拒绝。未完成或跳过的步骤、最近一批工具失败会阻止提交 done。失败标记跨暂停、续聊保留，只有后续普通工具整批成功才解除，更新计划不改变该标记。普通文本和轮次耗尽的简报均记为 incomplete，空回复或静默仍记为失败。

任务状态为 `queued`、`running`、`paused`、`need_input`、`done`、`incomplete`、`failed`、`cancelled`、`interrupted`。后台通过 `worker_finish` 交付 `done`、`incomplete` 或 `failed`，通过 `request_input` 进入 `need_input`；工具调用在挂起前始终闭环，resume 追加一条 user 消息继续。结果经 `injectMessage` 以 `source=agent` 注入前台，携带 `agent_task` 元数据，由前台按人设转述；投递是 fire-and-forget，未投递结果保留在任务表并进入实时状态。

权限与边界：

- 任务绑定 `self_id + user_id + group_id`，其他会话不可查看、续聊或取消。
- 前台派发、续聊、查询或取消默认仅 bot_owner 可用；`worker.allow_others` 开启后其他用户也可使用。后台执行不继承会话权限，始终以内部执行器身份运行。
- 工具策略在 `ToolRegistry.execute` 强制执行；函数定义过滤只影响模型可见性；后台执行层拒绝插件工具，MCP 工具由 `aigc.worker.tools` 选中后可用。
- 后台合成事件包含会话标识与内部执行器身份，以及由群号推导的 `isGroup`、`isPrivate`、`message_type`，不继承群、好友、成员或 `reply`。后台通过 `media_load` 读取图片、视频与音频或登记普通文件。后台可以同步调用分配给自己的子代理，不能再派发后台任务。
- 前台工具由 `aigc.front_tools` 选择，默认配置包含 `media`、`schedule_task`、`memory_update`；有效子代理、前台技能与后台任务开关分别自动挂载 `subagent`、`skill`、`worker_task`。`worker_task` 的说明概括后台作为独立执行智能体的工作范围，并说明它按自身配置使用工具、技能与子代理，便于仅持有轻量工具的前台正确派发。仅 bot_owner 且前台挂载带 `workspace` 能力的工具时才注入 `<workspace_context>`。旁听与 agent 结果注入轮由工具执行层拦截 `worker_task` 并返回提示。
- `#结束对话` 取消并清除该会话的后台任务数据，`#结束全部对话` 清空全部任务记录。

### 9.17 子代理

`aigc.subagents` 中每项需有唯一 `name` 和非空 `prompt`。`description` 说明用途，`tools` 与 `skills` 选择能力。`model_config`、`adapter` 留空跟随主对话配置。`max_turns` 默认 15，`timeout_ms` 默认 180000，计时包括技能加载、附件处理和压缩。

- `scope` 可选 `front`（仅前台，缺省）、`worker`（仅后台任务）、`all`（双方）。未知值不启用。仓库默认配置 `subagents` 为空。
- 仅有可用子代理时自动挂载 `subagent`。工具描述和名称枚举按调用方生成，执行时复查分配。子代理不能再调用 `subagent`、`worker_task` 或后台生命周期工具。
- `context_window_k` 默认 700。子代理复用工具循环的请求前压缩，仅在内存中保留本次任务和工具摘要，不读写父会话或后台任务的上下文和 token 基线。工具结果的轮次后缀随原消息保留，压缩后由工具摘要携带被压缩部分最后一轮的后缀，后续请求可复用这段前缀。
- 前台调用继承当前会话，默认同步等待。`background: true` 时前台立即返回 `task_id`，正常会话可沿用 `task_id` 向运行中的任务追加要求与附件，运行中的任务列入运行时上下文并随 `#结束对话` 取消；旁听轮不能派发异步任务，注入与旁听轮不能追加。异步任务全局最多同时运行 8 个，单会话最多 3 个，超出时拒绝派发。完成后经 `injectMessage` 以 `source=agent` 注入当前对话，群聊结果自动 @ 发起人，不写入后台任务表。
- 后台调用始终同步等待，继承父任务的合成事件、取消信号和附件授权，不共享终态。成品 ID 由完整工具记录提取并随结果传回，父任务压缩后仍可通过 `worker_finish` 交付。仅父任务负责提问和最终投递。

## 10. 插件生态与耦合关系

### 10.1 宿主插件

宿主版本库内的插件：

- `plugins/adapter`：平台适配器。
- `plugins/system`：设置主人与验证、状态统计、Token 看板、AIGC 入口与记忆命令、WebUI 登录、好友与邀请、私聊限制、自动退群、撤回、代发言、Bot 上下线等。
  - 私聊消息受限时，`disablePrivate.js` 按用户通过 `SET NX EX` 设置 10 秒冷却，同一冷却期只提示一次。
  - `#状态` 为主人生成运行总览，与 WebUI 共用 `lib/common/system-info.js` 的资源采样。`#统计` 支持主人按日期、机器人、用户、群和消息类型查询收发明细，`#状态 详情` 保留账号在线时长和插件加载耗时。普通用户只可查询自己和当前群的消息统计。
- `plugins/other`：更新、重启、维护任务、版本、发送日志。

`plugins/example` 为示例插件，未列入 `.gitignore` 白名单，不随宿主版本库发布。

### 10.2 独立插件

以下目录是独立的 git 仓库，由宿主作为普通插件加载，但不受宿主版本库管理：

- `plugins/miao-plugin`：原神、星铁、鸣潮、绝区零的查询、面板、评分、伤害计算、图鉴、抽卡、帮助。
- `plugins/genshin`：米游社账号与 UID 绑定、签到、体力、抽卡记录、深渊、兑换码、新闻推送、队伍伤害等。
- 其他独立插件目录同样以普通插件方式加载。

### 10.3 关键耦合点

宿主与游戏插件是**源码级耦合**，不是纯插件接口：

- `package.json` 的 import map 把 `#miao`、`#miao.models` 指向 `plugins/miao-plugin`；
- `lib/plugins/runtime.js` 直接导入 genshin 的模型与 miao 的版本信息；
- 标准渲染路径硬编码 miao 的资源与布局目录；
- miao-plugin 与 genshin 是独立仓库，修改前先阅读各自目录内的说明与现有代码。

因此移动、重命名或替换这些目录会破坏宿主运行时，不能当作普通可选插件处理。

### 10.4 更新机制

- `#更新` 对宿主或指定插件、`#全部更新` 对宿主与全部插件执行 `git pull`，另提供 `#更新日志`；宿主更新前先 checkout `package.json`，强制模式先 `git reset --hard <远端分支>` 再 `git pull --rebase`；更新输出涉及 `package.json` 时运行 `pnpm install`，有更新时重启。
- 维护任务在 `maint_task.enable` 开启后按 `cron` 对配置的 `git_paths` 执行 `git fetch --all` 与 `git reset --hard @{u}`，清理 `clean_paths` 中超过 `clean_min_age_days` 的文件，`mihomo.enable` 开启时更新代理订阅并重启服务。
- 插件目录中的未提交修改可能被覆盖，编辑前要确认工作区状态。

## 11. 关键数据流

| 场景 | 链路 |
| --- | --- |
| 普通消息 | 适配器 → `Bot.em` → `lib/events/message` → `PluginsLoader.deal` → 字段派生与过滤 → `accept` → 规则匹配 → 处理方法 → `e.reply` → 适配器 |
| AIGC 对话 | 消息或注入 → `evaluateTrigger` → `dialogue.run` → 请求调度 → 系统提示词与历史/上下文 → 媒体预处理 → provider.chat 与工具循环 → 落盘与轮末压缩 → reply-format / reply-sender，可选 TTS 与过程轨迹 |
| 渲染 | 插件 → `e.runtime.render` → art-template 写入 `temp/html` → `browser.runTask` → Playwright context/page 截图 → `e.reply` |
| 配置写入 | WebUI → `saveConfig` 或 `saveRaw` 原子写 YAML → 核心配置缓存与配置发现失效 → 监听器或下次读取重新加载；构造期捕获的值需重启 |
| 定时注入 | node-schedule → `aigc_schedule` 任务 → `injectMessage` → 合成事件 → `evaluateTrigger` → `dialogue.run` |

## 12. 扩展点

| 需求 | 扩展位置 | 约束 |
| --- | --- | --- |
| 新增普通插件 | `plugins/<name>/` | 有 `index.js` 则不热更新；无 `index.js` 则顶层文件热更新，子目录不视为插件 |
| 新增适配器 | `plugins/adapter/*.js` | 注册到 `Bot.adapter`，由监听器加载器调用 `load()`，通过 `Bot.em` 投递统一事件 |
| 新增渲染器 | `renderers/<id>/index.js` | 导出返回渲染器实例的函数；提供 `render` 入口方法，必须复用 `browser.runTask()` |
| 新增 LLM 适配器 | `lib/ai_core/llm/<name>/adapter.js` 与 `llm/index.js` | 实现统一 `chat()` 契约，补充消息转换与媒体能力声明 |
| 新增 Embedding 适配器 | `lib/ai_core/embeddings/` | 实现 `embed()`，在 `embeddings/index.js` 的适配器表注册 |
| 新增内置工具 | `lib/ai_core/tools/builtin/*.js` 与 `tools/index.js` | 副作用注册，声明 schema、权限、媒体字段与会话或后台标记；可用范围由 `front_tools`、`worker.tools` 与子代理 `tools` 选择，自动挂载与生命周期工具由工具策略处理，执行策略在 `ToolRegistry.execute` 校验 |
| 新增插件工具 | `plugins/<plugin>/agent/tools/*.js` | 默认导出工具对象，来源 `plugin:<name>`；冲突按 用户/MCP > 插件 > 内置 覆盖，保留名不可覆盖 |
| 新增技能 | `skills/<name>/SKILL.md`、`plugins/<plugin>/agent/skills/` 或 `data/skills/` | 遵循 frontmatter 规范；同名按 用户 > 插件 > 内置 覆盖 |
| 新增 TTS 服务商 | `lib/ai_core/output/tts/providers/` | 实现 `defaults`、`ready`、`tts`，在 `tts/index.js` 注册；配置 `name` 即服务商标识 |
| 新增语音转写服务商 | `lib/ai_core/transcription/providers/` | 实现 `defaults`、`transcribe`，按需声明 `requiresKey`，在 `transcription/index.js` 注册；配置在 `aigc.transcription.models`，`name` 为标识 |
| 新增 MCP Server | `aigc.mcp.servers` | 支持 stdio、http、sse；工具自动注册为 `mcp_<server>_*` |
| 新增知识库文档解析 | `lib/ai_core/knowledge/parse.js` | 输出统一 `{ text, title, markdown, mime }`；URL 抓取走 `parseUrl` |
| 新增 WebUI 核心配置 | `config/default_config/*.yaml` 与 `lib/webui/core-configs.js` | 在默认 YAML 添加字段即可显示，按需补充中文标签、选项和校验提示 |

## 13. 架构约束与不变量

- **单进程、ESM、无构建**：所有模块由 Node 运行时直接加载，不引入需要编译的构建链。
- **全局变量是插件契约**：`Bot`、`logger`、`redis`、`segment`、`plugin`、`Renderer` 由宿主注入，插件不应重复 import。
- **事件消费语义**：规则匹配即消费，处理函数必须显式返回 `false` 才能放行；`accept` 返回 `"return"` 终止整条事件。
- **存储统一 SQLite**：没有外部 Redis，`global.redis` 是兼容层，未实现命令需补在 `lib/redis/`。
- **浏览器单例**：禁止直接启动 Chromium，所有渲染必须经过 `browser.runTask()` 并自行关闭 context。
- **宿主与游戏插件源码耦合**：miao 与 genshin 的目录、import map、资源路径和模型导入是硬依赖。
- **更新会覆盖工作区**：更新命令、强制更新与维护任务可能执行 `git reset --hard`，插件目录中的未提交修改有丢失风险。
- **AI 权限边界**。前台及其子代理的 Shell、`write`、`edit` 和 `browser` 仅 bot_owner 可用，非 bot_owner 只能读取和搜索允许目录。后台任务派发默认仅 bot_owner，`worker.allow_others` 可放开。后台作为内部执行器不继承会话权限，按 `worker.tools` 执行。工具结果与历史消息按不可信数据处理。
- **工具策略是执行边界**：配置项与函数定义只影响可见性；`ToolRegistry.execute` 必须按当前 `toolPolicy`、工具来源与会话或后台标记拒绝未授权工具。
- **能力型提示跟随挂载**：提示词按 `mountedTools()` 的工具与能力生成，与实际函数定义使用同一可见性判断；未挂载工具不产生对应提示。
- **后台任务不污染主会话**：worker 使用独立的 memory adapter 与 `messages_json`；任务绑定创建会话；结果投递不阻塞前台调度。
- **提示词注入边界**：技能正文是操作说明，工具描述是调用契约；工具结果、群聊历史、记忆与知识片段只作数据；用户正文、历史消息、长期记忆与知识片段中的系统保留标签在注入前中和；系统注入消息的外层标签由宿主生成且可信，`<payload>` 中和后仍按不可信数据处理。
- **平台差异收敛在适配器**：插件层只使用统一事件字段，不依赖各协议端的原始结构。
- **中文与格式**：注释、日志、回复、技能与插件文档使用中文；代码风格遵循仓库 Prettier 配置。
- **架构变更同步文档**：AIGC 工作区提示会指引挂载工作区工具的模型阅读本文件作为项目架构说明；新增子系统、改变启动顺序、插件契约或 AI 数据流时，应同步更新本文件。

## 14. 运行与验证入口

最小验证路径：

```sh
node .                                  # 启动宿主
node . dev                              # 启动并将渲染数据写入 temp/ViewData
pnpm test                               # 全量测试
node --test --test-force-exit test/ai_core/tool-registry.test.js   # 单文件测试
```

- 全量测试命令为 `node --test --test-force-exit "test/**/*.test.js"`；`--test-force-exit` 用于避免配置监听器阻止测试进程退出。
- 新增或修改 AI 子系统行为时，先跑全量测试；测试失败应优先判断是本次改动引入还是用例需要同步当前源码。
