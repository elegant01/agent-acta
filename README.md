# AgentActa

本地 AI agent 请求日志面板：聚合多款 AI agent 写在磁盘上的会话日志，在浏览器里查看每一「轮次/请求」的耗时、token、缓存命中、上下文占用与工具调用明细。

- 本地常驻服务 + SSE 实时推送，**无外部依赖、无网络上报、纯只读旁路**（不注入、不改各 agent 的配置）
- 一个页面看 19 家 agent：atomcode / codebuddy / workbuddy / claude / codex / cursor / trae / qoder / opencode / gemini / copilot / windsurf / codearts / kimi / dsh / zcode / doubao / hermes / minimax
- 另有桌面悬浮卡片（Electron 小窗）：今日/累计 token + 最新卡片流

要求：机器上有 `node`（`node -v` 可用即可，`>=22.5`）。Windows 为主要验证平台。

完整口径、原理与排障详解见 **[REFERENCE.md](REFERENCE.md)**；各 agent 日志格式的字段口径与解析边界见 **[LOGFORMATS.md](LOGFORMATS.md)**。

## 安装与快速上手

### 拿到的是压缩包（tgz）

```bash
npm i -g agent-acta-<版本>.tgz   # 装完多出命令 agentacta
agentacta --install-hooks          # 可选：会话启动时自动拉起服务
agentacta --open                   # 起服务并打开 http://127.0.0.1:14570
```

### 拿到的是源码目录

```bash
npm i -g <本目录>                                # 软链安装，改源码即时生效
node <本目录>/agent-acta-server.mjs --ensure     # 或者不装 npm，直接一条命令起服务
```

然后浏览器打开 <http://127.0.0.1:14570>。支持的服务已自动发现，无需配置。

## 命令一览

| 命令 | 作用 |
|---|---|
| `agentacta` | 前台常驻（服务本体） |
| `agentacta --ensure` | 确保端口上跑的是**本版**服务：同版幂等退出，旧版自动重启（hook 调的就是它） |
| `agentacta --open` | 起服务并打开浏览器 |
| `agentacta --client` | 起桌面悬浮卡片（首次执行会装 ~100MB Electron 运行时到 `~/.agent-acta/widget-runtime/`） |
| `agentacta --stop` | 停止服务（先优雅关闭并落盘索引，拿不到响应才按 pid 强杀） |
| `agentacta --status` | 查状态：服务在不在跑、端口上那版与本地包是否一致、悬浮卡片开着没（退出码 0 一致 / 1 不一致或问不出 / 2 没在跑） |
| `agentacta --doctor` | 自检并输出一段**可粘贴的病历**：配置能不能解析、配置指向的目录还在不在、索引片有没有损坏或口径对不上、端口上跑的是不是这一版、页面文件齐不齐、归档现在多大（退出码 0 无失败 / 1 有失败）。**只读**，不改数据也不改配置 |
| `agentacta --install-hooks [--dry] [--agent atomcode,claude]` | 把「会话启动自动拉起」写进 atomcode / claude 的配置（幂等，改前自动备份） |
| `agentacta --uninstall-hooks` | 移除上面写入的 hook |
| `agentacta --where` | 打印自身安装路径 + 可直接抄的 hook 命令 |
| `agentacta --archive` | 归档一次：把「已结束、且早于今天」的日志条目连详情快照冻进 `~/.agent-acta/archive/`（有些 agent 自己删日志，不冻就永久没了）。服务在跑时也会每天自动归档；这条是手动补跑/排查用的 |
| `agentacta --archive --list` | 只看归档清单，不做归档 |
| `agentacta --archive --dry` | 只报要写什么、不落盘（可配 `--list`） |
| `agentacta-mcp` | 以 **MCP server** 身份跑（stdio）：给 Claude / Cursor / Qoder 这类客户端当只读工具用，见下节 |
| `agentacta --version` / `-v` | 版本号 + 服务脚本指纹（判断端口上跑的是不是这一版） |
| `agentacta --help` / `-h` | 用法 |

未知参数会报错并以退出码 `2` 结束，不会默默起服务。

**改完服务端代码后**：`agentacta --ensure` 一步到位（比对代码指纹，不一致就停旧拉新）。改页面只需刷新浏览器。

## 当 MCP server 用（让 agent 自己查日志）

`agentacta-mcp` 是随包发的第二个命令，把本机日志以 MCP 工具的形式开放给客户端；它是**独立进程、直读**日志与索引，**不连 14570、不写任何文件**，所以常驻服务在不在跑都能用（首次握手后要全量扫一遍本机日志，约 2s，期间不打日志）。

配置片段（把路径换成本机实际装的那份，`agentacta --where` 可查）：

```json
{ "mcpServers": { "agent-acta": { "command": "node", "args": ["<安装目录>/mcp-server.mjs"] } } }
```

| 工具 | 干什么 |
|---|---|
| `overview` | 有哪些 agent、各多少条、索引新旧 |
| `search_entries` | 按 agent/项目/时间范围列轮次（时间倒序，默认 50 条） |
| `get_entry` | 按条目 id 取全文（提问、输出、工具调用、LLM 明细） |
| `list_sessions` | 按会话聚合：几轮、多少 token、跨多久 |
| `usage_stats` | `by=day` 逐日 / `by=model` 按模型的汇总 |
| `slowest_turns` | 最慢的 N 轮 + p50/p95 |

工具口径与页面/HTTP API 同源（同一批聚合函数），不另算一套。完整说明与逐客户端配置在 REFERENCE 的「作为 MCP server 接入」。

## 页面用法速查

打开 <http://127.0.0.1:14570>：

- **筛选**：Agent / 项目 / 时间范围（今天 / 近 7 天 / 近 30 天，按本地自然日）/ 状态 / 关键词
- **卡片**：点任意卡片展开用户输入、AI 输出、执行链路、LLM 调用明细与工具调用
- **右上角状态徽标** = SSE 连接状态，点它可调刷新频率；旁边下拉可开「空闲自停」（30 分钟 / 2 小时 / 6 小时，默认关）
- **按会话浏览**（侧栏第 2 项）：以 session 为单位看完整多轮演进；dsh / zcode / trae 的会话带真实时间轴
- **用量统计**（工具栏折线图标）：按天聚合 token 与耗时 + 按模型聚合，跟随当前筛选
- **历史归档**（侧栏第 4 项）：浏览 `~/.agent-acta/archive/` 里被冻结的历史条目 —— 产品自己删日志（如 CodeArts 只留约 30 天）后，这里还打得开当时的用户输入 / AI 输出 / 工具与调用明细。**只读旁路**，不跟随左侧筛选；左下还有一排**归档开关**（每个 agent 一个，不想留的关掉即可）
- **磁盘占用**（侧栏第 6 项）：按 agent 列「日志目录 / 归档 / 索引片」各占多少、谁最大，清理前先看清构成（`~/.agent-acta` 顶层逐项列出，含 widget 那份 Electron 运行时）。**只统计、不删除**；遍历带预算，走不完会明标「统计到一半」而不是给个看似完整的假数
- 侧栏每个 agent 旁的开关 = 临时禁用（不删配置）；`✕` = 移除该 agent 配置（不动本地日志文件）；`+` = 手动添加
- 桌面挂件（不用 Electron 的轻量玩法）：
  `msedge --app=http://127.0.0.1:14570/widget`，再用 PowerToys 置顶

## 数据与配置

- 配置：`~/.agent-acta/config.json`（老位置 `~/.agent-log/`、`~/.atomcode/agent-log/` 启动时自动搬迁）
- 索引：`~/.agent-acta/index/<kind>.json`（增量偏移持久化，重启不全量重扫）
- 归档：`~/.agent-acta/archive/<agent>/<YYYY-MM-DD>.jsonl` + `manifest.json`（条目级冻结，默认永久保留）
  - 每个 agent **可单独开关**：在「历史归档」弹层左下直接点（写 `config.json` 的 `archive.skip`，即改即生效，不用重启）；
    手改配置也行：`"archive": { "skip": ["cursor"] }`。**只停未来的归档，已冻好的文件保留**
  - 同段还能配 `enabled`（关自动轮）、`maxDays` / `maxMB`（限量，只删整天文件）。详见 REFERENCE「历史归档」
- 端口：默认 `14570`，环境变量 `AGENT_LOG_PORT` 可覆盖
- pid 文件：`~/.agent-acta/server-<端口>.pid`

## 服务端 HTTP API

| 端点 | 作用 |
|---|---|
| `GET /` | 页面 |
| `GET /widget` | 桌面小卡片页（SSE 实时刷新） |
| `GET /api/ping` | 存活探测 |
| `GET /api/version` | `{version, build, pid}`，build = 服务脚本内容指纹 |
| `GET /api/agents` · `POST /api/agents` · `DELETE /api/agents?name=` · `POST /api/agents/toggle` | agent 配置的增删改查 |
| `GET /api/diagnose` | 环境诊断：每个候选 agent 每条候选路径的探测结果与未识别原因 |
| `GET /api/usage?force=1` | 磁盘占用：按 agent 的日志/归档大小 + 索引片 + `~/.agent-acta` 顶层构成（结果缓存 60s，`force=1` 绕开） |
| `GET /api/snapshot?limit&agent=&project=&range=&scan=1` | 条目快照（列表主数据） |
| `GET /api/daily` | 按自然日聚合 token/耗时（不吃 limit，算整个筛选集） |
| `GET /api/models` | 按模型聚合（参数同上） |
| `GET /api/entry?id=&full=1` | 单轮详情（dsh/zcode/traedb 额外返回逐事件 `events[]`） |
| `GET /api/sessions` · `GET /api/session?key=` | 会话列表与会话详情（「按会话浏览」） |
| `GET /api/events` | SSE：hello / update / remove / agents / settings / resync / scanning |
| `GET /api/settings` · `POST /api/settings` | 扫描节奏 / 空闲自停 |
| `GET /api/ctxwindows` · `POST /api/ctxwindows` | 上下文窗口表（claude/kimi 进度条分母） |
| `GET /api/archive/index` | 归档清单：`{root, days[], agents[], totals, skip[], configAgents[]}`（`skip` / `configAgents` 供「归档开关」列表用） |
| `POST /api/archive/skip` | 逐个 agent 开关归档：`{agent, skip}` → 改 `config.archive.skip`，即改即生效 |
| `GET /api/archive/entries?agent&day&q&limit&offset` | 归档条目列表（**不含**详情，只给 `hasDetail` 标记） |
| `GET /api/archive/entry?agent&day&id` | 单条冻结的详情快照（没了返回 404） |
| `POST /api/shutdown` | 优雅关闭（落盘索引后退出） |

各端点的字段细节与口径见 [REFERENCE.md](REFERENCE.md)「服务端 HTTP API」。

## 打包分发（开发者）

```bash
mkdir -p ../dist
npm pack --pack-destination ../dist   # → dist/agent-acta-<版本>.tgz（发版前先 bump package.json 的 version）
node test/pack-smoke.mjs              # 冒烟：解包→隔离环境跑起来→逐个接口探一遍
```

回归/验收脚本在 `test/`（带 fixture，可重复运行）。

## 常见问题速查

- **不知道从哪查起**：`agentacta --doctor` —— 一次列出配置 / 目录 / 索引 / 端口版本 / 页面文件 / 归档的现状，把整段贴出来即可（**只读**，不改任何东西）
- **页面打不开 / 一直「重连中…」**：`curl http://127.0.0.1:14570/api/ping`；无响应跑 `agentacta --ensure`
- **升级/改码后新接口 404**：端口上是旧版服务，`agentacta --ensure` 重启（判据：`GET /api/version` 的 `build` 指纹；`--doctor` 会直接把这条报成 `[fail]`）
- **某个 agent 一直是 0 条**：看侧栏「环境诊断」或 `GET /api/diagnose`
- **trae 看不到 token / AI 正文**：SQLCipher 库需要一把机器各自的密钥，用 `tools/grab-trae-key.ps1` 抓取后填 `traeKey`——步骤见 [REFERENCE.md](REFERENCE.md)「Trae 的 SQLCipher 库」
- 更多排障（codex 用户输入为空、atomcode datalog、hook 验证卡管道、改源码不生效等）见 [REFERENCE.md](REFERENCE.md)「常见问题」
