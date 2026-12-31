# AIGC-Yunzai

AIGC-Yunzai 是基于 [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) 改造的 Yunzai 机器人应用端，在保留原有插件模型与事件机制的基础上，内置了 AI Agent 运行时、WebUI 管理面板与 SQLite 统一存储。

- 保留 Yunzai 插件模型、事件分发、权限与配置体系。
- AI Agent：模型可读写工作区、执行命令、操作群与用户、调用插件命令，宿主与插件也可向 Agent 注入消息、注册工具与技能。
- 内置 WebUI、SQLite 与 Playwright 渲染，无需额外部署 Redis/Valkey 或独立管理服务。
- **须知**：数据库结构与原库截然不同，数据不能复用，且没有内置迁移相关逻辑。

项目仅供学习交流使用，严禁用于任何商业用途和非法行为

<details>
<summary>AI Agent 能力</summary>

AI Agent 作为宿主子系统运行，与插件系统并列，可通过 `#开启aigc`、`#关闭aigc` 控制。对话入口包括私聊、群内 @、群聊旁听以及定时任务与外部注入消息。

### 工具与权限

- 内置文件读写、搜索、Shell、联网搜索、网页抓取、媒体、表情包、群管理、插件命令、记忆、知识库与定时任务等工具。
- 主人可执行 Shell 与写入文件；普通用户只能读取允许目录。后台任务以内部执行器身份运行，不继承会话权限。
- 工具定义与执行权限由宿主统一校验，插件工具与 MCP 工具可按配置挂载。

### 记忆与知识库

- 记忆包括工作记忆、近期摘录、每日故事、长期便签与群便签，按机器人隔离并定时整理，支持普通召回与深度回忆。
- 独立知识库支持 Markdown、文本、HTML、Office、OpenDocument、RTF、文字版 PDF 与网页链接；提供全文与向量混合检索，可选重排模型。

### 模型与多模态

- 主对话适配 Gemini、OpenAI、Anthropic 与 Responses 协议，支持多模型配置、多 API Key 轮询、代理、重试与用量统计。
- 图片、视频、音频与文件可下载、转码、抽帧、转写后交给模型，文档可提取为 Markdown 并按行分页阅读；支持语音转写服务商与多种 TTS 服务商。
- 回复支持文本、语音、表情包、引用与自动分条，可选发送本轮思考、工具调用与中间输出轨迹。

### 扩展与自动化

- 技能：内置、插件与用户技能统一管理，通过 `SKILL.md` 加载；插件可在 `agent/tools` 与 `agent/skills` 中提供工具与技能。
- MCP：支持 stdio、Streamable HTTP 与 SSE 方式接入外部工具。
- 子代理：按前台或后台分配独立任务，支持同步执行与前台异步执行。
- 后台任务：异步执行耗时任务，支持暂停、继续、追加、查询与取消，完成后把结果回传当前会话。
- 定时任务与消息注入：持久化定时任务支持一次性与 cron；`injectMessage` 可让插件或子系统向会话注入消息。

### WebUI 管理面板

- 与主服务共用 Express，挂载在 `/yunzai`；主人发送 `#登录` 获取一次性密钥后进入。
- 提供 Token 与用量看板、任务中心、智能体会话管理、模型测试、配置管理、知识库、记忆、miao 帮助主题、实时日志与开关机控制。

### 常用指令

| 指令                          | 说明                                     |
| ----------------------------- | ---------------------------------------- |
| `#开启aigc` / `#关闭aigc`     | 开关 AI 对话                             |
| `#结束对话` / `#结束全部对话` | 清空当前或全部会话上下文                 |
| `#我的记忆` / `#群记忆`       | 查看个人或群记忆                         |
| `#删除记忆` / `#清除全部记忆` | 清理个人或全部长期记忆，带全部需主人权限 |

默认配置见 `config/default_config/aigc.yaml`，完整实现与数据流见 `ARCHITECTURE.md`。

</details>

<details>
<summary>AI Agent 工作流程</summary>

```text
适配器消息 / 注入消息 / 定时任务
                │
                ▼
        触发感知与上下文构建
                │
                ▼
        请求调度与单轮对话编排
                │
                ▼
        工具循环 ←→ 工具 / 技能 / MCP
                │      ←→ 记忆 / 知识库
                ▼
        输出与投递：文本 / 语音 / 表情包 / 分条 / 引用
                │
                ▼
        持久化：SQLite 与本地文件
```

- 启动时先初始化 AI 核心，再加载插件；插件在初始化阶段即可访问 `Bot.aigc`。
- 插件在 `plugins/<plugin>/agent` 下提供的工具与技能，会在插件加载后、消息监听开始前统一注册。
- 同一用户的请求与回复按顺序调度；群内 @ 会中止该群正在进行的旁听请求。
- 后台任务与异步子代理的结果通过消息注入回到当前会话，不直接写入主会话上下文。

完整启动顺序与模块分工见 `ARCHITECTURE.md`。

</details>

<details>
<summary>与上游差异</summary>

AIGC-Yunzai 以 [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) (3.1.3)为基础，主要增加 AI Agent、WebUI 与 SQLite 统一存储，并调整了渲染、协议适配与部分宿主插件。

| 方面     | 详情                                                                                     |
| -------- | ---------------------------------------------------------------------------------------- |
| 定位     | 在 Yunzai 基础上内置 AI Agent 运行时                                                     |
| AI 能力  | 对话、工具调用、记忆、知识库、技能、MCP、多模态、TTS、子代理与后台任务                   |
| 存储     | 以 SQLite 实现 Redis 兼容层，无需外部 Redis；对话、记忆与任务数据统一落库                |
| 管理面板 | 与主服务共用 Express 的 WebUI，挂载 `/yunzai`                                            |
| 渲染     | Playwright 浏览器单例与并发队列，可选独立 HTTP 渲染服务                                  |
| 协议适配 | 内置 OneBotv11、QQBot、GSUIDClient 与 stdin                                              |
| 宿主插件 | 新增 AIGC 入口、WebUI 登录、Token 看板、代发言与维护任务等，移除关键词添加与插件安装命令 |
| 运行环境 | Node.js >= 24.22、FFmpeg 与 Playwright Chromium，无需外部 Redis                          |
| 测试     | 提供 `test/ai_core` 测试，运行 `pnpm test`                                               |

- 插件仍使用 `plugin` 基类、事件监听、规则匹配、权限与上下文接口，miao-plugin、genshin 等插件按原有方式加载。
- 上游的 ComWeChat、GSUIDCore、OPQBot、Milky、Satori 适配器未内置；现有协议端可通过 OneBotv11 接入。
- 需要扩展 Redis 命令时，应直接在 `lib/redis/` 中补充 SQLite 兼容实现。
- 渲染统一经过 Playwright 浏览器单例，插件侧仍通过 `e.runtime.render()` 或 `renderImg()` 使用。

完整差异以源码和 `ARCHITECTURE.md` 为准。

</details>

---

## 安装教程

<details>
<summary>手动安装</summary>

> 环境准备：Windows/Linux/MacOS/Android  
> [Node.js(>=v24.22)](https://nodejs.org), [Git](https://git-scm.com), [FFmpeg](https://ffmpeg.org)

1. Git Clone 项目

```sh
git clone --depth=1 https://github.com/kvcfdd/AIGC-Yunzai.git
```

2. 安装 [pnpm](https://pnpm.io/zh/installation)、依赖以及 Playwright 浏览器

```sh
cd AIGC-Yunzai
npm i -g pnpm
pnpm i
npx playwright install chromium
```

3. 前台运行

| 操作 | 命令          |
| ---- | ------------- |
| 启动 | node .        |
| 停止 | node . stop   |
| 守护 | node . daemon |

4. 使用 [pm2](https://pm2.keymetrics.io) 后台运行

| 操作 | 命令       |
| ---- | ---------- |
| 启动 | pnpm start |
| 停止 | pnpm stop  |
| 日志 | pnpm log   |

5. 开机自启

```sh
pnpm start
pnpm pm2 save
pnpm pm2 startup
```

6. 启动协议端(OneBotv11)，选择反向 WebSocket 配置

```yaml
ws://localhost:2536/OneBotv11
```

7. 设置主人：发送 `#设置主人`，把日志中的验证码发回即可完成设置

</details>

## 使用说明

<details>
<summary>配置 AI 对话与 WebUI</summary>

1. 启动 Bot 后会在 `config/config/` 生成用户配置；在 `config/config/aigc.yaml` 的 `models` 中填写模型与 API Key，也可以启动后在 WebUI 中配置。
2. 主人发送 `#开启aigc` 开启对话。默认支持群内 @ 触发，其他私聊、裸 @ 与群聊旁听可在配置中按需开启。
3. 主人发送 `#登录` 获取一次性密钥，访问 WebUI 的 `/yunzai` 页面管理配置、任务、会话、知识库与记忆。

完整配置说明与数据流见 `ARCHITECTURE.md`。

</details>

---

## 致谢

| Nickname                                                     | Contribution       |
| ------------------------------------------------------------ | ------------------ |
| [Yunzai-Bot](https://gitee.com/le-niao/Yunzai-Bot)           | 乐神的 Yunzai-Bot  |
| [Miao-Yunzai](https://github.com/yoimiya-kokomi/Miao-Yunzai) | 喵喵的 Miao-Yunzai |
| [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai)     | TRSS-Yunzai        |
