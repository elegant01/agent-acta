# AgentLog —— 本地 AI agent 请求日志面板

聚合多款 AI agent 的本地日志，在浏览器里查看每一「轮次/请求」的耗时、token、缓存、上下文占用与工具调用明细。
本地常驻服务 + SSE 实时推送，无外部依赖、无上报。

## 安装

### 发给别人 / 长期部署：发压缩包（推荐）

```bash
# 打包方（源码目录里；版本号取自 package.json 的 version）
npm pack --pack-destination dist        # → dist/agent-log-viewer-<版本>.tgz（约 0.5MB / 47 个文件）

# 接收方（只要有 node，不需要 git、不需要网络、不需要源码目录）
npm i -g agent-log-viewer-<版本>.tgz    # 装完多一个命令 agentlog
agentlog --install-hooks                # 把「会话启动自动拉起」写进你的 agent 配置
agentlog --open                         # 起服务并打开页面
```

包内含服务、页面、`vendor/` 静态资源与 `package.json`，无 `.git`、无 `node_modules`。
`npm i -g <tgz>` 装出来是**真拷贝**——重新打包后要重装一次；`private: true` 只挡 `npm publish`，不挡 `npm pack`。

`--install-hooks` 干的事：读改写 `~/.atomcode/hooks.json`（atomcode）与 `~/.claude/settings.json`（claude code），
**保留原有内容，只加自己那一条**；重复跑无副作用（幂等）；改动前把原文件备份成 `<文件名>.bak`；
目标文件 JSON 解析失败就整体放弃、一个字都不改；没检测到的 agent（目录不存在）自动跳过。
加 `--dry` 只预览不写，`--agent atomcode` 可只装一个；反悔就 `agentlog --uninstall-hooks`。

### 自己用 / 要改源码

```bash
npm i -g <本目录>     # 从本地目录装 = 软链（等价 npm link），不留副本、改源码即时生效
```

- 不用 npm 也行：把本目录拷到任意位置，跑一次 `node <目录>/agent-log-server.mjs --ensure`，
  浏览器打开 <http://127.0.0.1:14570>（加 `--open` 顺手开页面）。

### 命令一览

| 命令 | 作用 |
|---|---|
| `agentlog` | 前台常驻（服务本体） |
| `agentlog --ensure` | 确保服务在跑，已在跑就幂等退出（hook 里调的就是它） |
| `agentlog --open` | 起服务并打开浏览器 |
| `agentlog --stop` | 停掉在跑的服务（先走 `/api/shutdown` 优雅关闭并落盘索引，拿不到响应才按 pid 强杀；没在跑则直接退出） |
| `agentlog --install-hooks [--dry] [--agent atomcode,claude]` | 把 hook 写进 atomcode / claude 的配置 |
| `agentlog --uninstall-hooks` | 移除上面写入的 hook |
| `agentlog --where` | 打印自身安装路径 + 两段可直接抄的 hook 命令 |

### 想让它自动常驻

**不需要任何常驻脚本**：`--ensure` 幂等，挂在**你常用 agent 自己的 hook** 上，用哪个 agent 就由它把服务带起来。

```bash
agentlog --install-hooks        # 一条命令写完（先 --dry 可预览）
```

想手工写就照下面抄。实测冷启动 0.4s、热启动 0.1s（幂等），不会拖慢会话。

**atomcode** —— `~/.atomcode/hooks.json`：

```json
{
  "hooks": {
    "agent-log": {
      "event": "session_start",
      "command": "node <本目录>/agent-log-server.mjs --ensure",
      "timeout_ms": 15000
    }
  }
}
```

⚠️ atomcode 的 hook 命令**不经过 shell**，引号会被当成路径的一部分、含空格的路径无解——所以这里**不要加引号**，
本目录路径里也别有空格。改完可用 `atomcode hooks list` 确认已加载，`atomcode hooks test agent-log` 实跑一次。

**claude code** —— `~/.claude/settings.json`（走 shell，引号是安全的）：

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "node \"<本目录>/agent-log-server.mjs\" --ensure", "timeout": 15 } ] }
    ]
  }
}
```

其它支持 hook 的 agent 同理加一行；一个都没有的话，`agentlog --open` 手动起也一样。

> **别做成 atomcode 插件**：实测 atomcode **不会加载已安装插件里的 hook**（只装插件时 `atomcode hooks list` 是 0 个，
> 跑完会话服务也没被拉起），`marketplace add/install/trust` 这一套在"自动拉起"上没有作用。

服务是纯旁路只读——只按已知路径读各 agent 写的本地日志，不注入、不改配置、不上报。

> 需要机器上有 `node`（`node -v` 能跑即可）。服务与页面都在本目录内，配置与索引写在用户目录，换目录不会冲掉你的配置。

## 使用

- 打开 <http://127.0.0.1:14570>（`agentlog --open` 会替你起服务并打开）
- 右上角状态徽标 = SSE 实时连接状态；**点它可以调刷新频率**（1s / 2s / 3s 默认 / 5s / 10s / 不实时更新）
- 徽标旁「空闲自停」下拉：页面全关且没有新日志超过 30 分钟 / 2 小时 / 6 小时后，服务自己退出（默认关）
- 可用 Agent / 项目 / 状态 / 关键词筛选；点任意卡片展开用户输入、AI 输出、执行链路、LLM 调用明细与工具调用
- 侧边栏每个 agent 旁的开关可临时禁用（只停止扫描并隐藏条目，**不删配置**）
- 鼠标悬停「Token」标签旁的问号可看输入/输出/缓存/合计明细

## 支持的日志格式

| agent | 日志位置 | 结构 | 粒度 | 耗时 | token |
|---|---|---|---|---|---|
| atomcode | `~/.atomcode/sessions` | `<hash>/<uuid>.meta` + `.jsonl` | 轮 | ✅ 轮级 | ✅ 轮级汇总 |
| claude | `~/.claude/projects/<slug>/*.jsonl` | 每消息一行 | 轮（按 user 消息聚合） | ⚠️ 相邻时间戳推算 | ✅ 逐请求累加 |
| codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 事件流 | 轮（task_started 分界） | ✅ 时间戳差值 | ✅ 逐次调用 |
| codearts | `%APPDATA%/codearts-agent/User/logs` | 文本日志 | 轮 | ✅ | ✅ |
| codebuddy / workbuddy | `~/.codebuddy/projects`、`~/.workbuddy/projects` | `<slug>/<会话 id>.jsonl`，每事件一行 | 轮（按 user 消息聚合） | ✅ 轮级 `durationMs` | ✅ 逐次调用累加（含缓存） |
| trace（其它走 span 的 agent） | `<base>/sessions` + `<base>/traces` | span 模型 | 每次 Agent workflow | ✅ 现成 duration | ✅ modelInfo 汇总 |

> codebuddy / workbuddy 优先按上表的 `projects/` 解析（能拿到真实 prompt、模型、token 与工具明细）；
> 只有当该目录不存在时才回退到 `sessions/ + traces/` 的 trace 解析——后者只有「Agent workflow」外壳，token 恒为 0，读起来像没意义的一堆行。

**内置**（开箱即读，不需要配置）：`atomcode`（`~/.atomcode/sessions`）、`codebuddy`（`~/.codebuddy/projects`）、`workbuddy`（`~/.workbuddy/projects`）。

**自动发现**：服务启动与每轮扫描时，会对 `claude / codex / cursor / trae / qoder / opencode / gemini / copilot / windsurf`
在 `~/.<name>`、`%APPDATA%\<name>`、`Application Support/<name>`、`~/.config/<name>` 等位置自动嗅探，
命中即注册（`source:auto`）；对应目录消失时自动摘除，不报错。

手动添加：侧栏 Agent 标题右侧 `+`，填名字（留空路径自动探测）或直接指定 `sessions` / `projects` / `traces` 目录。

## 服务端 HTTP API

```
GET  /                     页面
GET  /vendor/<file>        静态资源（本地化，无 CDN）
GET  /api/ping             存活探测
GET  /api/agents           列出 agent 配置
POST /api/agents           {name, path?} 添加
DELETE /api/agents?name=   移除该 agent（任何 agent 都可移除，只删配置不动本地日志；v2 配置不会把它再加回来）
POST /api/agents/toggle    {name, enabled} 启用/禁用
GET  /api/snapshot?limit   快照 {seq,total,shown,scanMs,agents{名字:条数},projects{名字:条数},entries[]}（?scan=1 先扫一轮再返回）
GET  /api/entry?id=&full=1 详情（full=1 返回未截断内容）
GET  /api/events           SSE：hello / update / remove / agents / settings / resync + 每 25s 心跳
GET  /api/settings         当前设置 {scanMs, choices, idleExitMs, idleChoices}
POST /api/settings         {scanMs} 调整扫描节奏（0/1000/2000/3000/5000/10000，0=不实时更新；落盘并广播）
                           {idleExitMs} 调整空闲自停（0/1800000/7200000/21600000）
POST /api/shutdown         优雅关闭（落盘索引后退出；--stop 用的就是它，同源校验）
```

## 数据与配置

- 配置：`~/.atomcode/agent-log/agent-log-config.json`（v3，含扫描节奏 `scanMs`）
  - 老版本（v1/v2）会自动升级到 v3；v2 里 codebuddy/workbuddy 若仍是出厂默认的 trace 预设，
    且本机存在 `~/.codebuddy/projects`，会被就地改成 `projects` 解析；**自己改过路径的一律不动**。
- 索引：`~/.atomcode/agent-log/index/<kind>.json`（按格式分片，仅存带增量偏移的状态）
  - 每份索引带 `rev`，与解析器版本不符时该项整体丢弃、下次冷读一遍——改了统计口径又不想让页面报旧数字时用它。
- 端口：`AGENT_LOG_PORT` 环境变量可覆盖，默认 `14570`
- pid 文件：`~/.atomcode/agent-log/server-<端口>.pid`（`--stop` 的兜底线索；判活仍以端口为准，
  被强杀过的进程留下的陈旧文件不会误导它）
- **空闲自停**：右上角「空闲自停」下拉可选 30 分钟 / 2 小时 / 6 小时（默认关）。
  条件是**页面全关（无 SSE 连接）且这段时间没有任何新日志**——正在跑会话就会一直续期。
  自停只是退出进程，配置与索引都在，下次开会话会被 hook 的 `--ensure` 重新拉起。
  临时调试可用 `AGENT_LOG_IDLE_MS=60000` 覆盖阈值（不落盘）

## 常见问题

**页面打不开 / 一直「重连中…」**
先 `curl http://127.0.0.1:14570/api/ping`。无响应说明服务没起来：跑一次 `agentlog --ensure`
（没走 npm 就 `node <本目录>/agent-log-server.mjs --ensure`）；
仍不行多半是 `node` 不在 PATH（`node -v` 确认）。

> 首屏数据要等一次冷启动全扫（trace 格式只能全量重读）；本机实测热启动 ~0.6s 出条目、
> 全量重扫 ~1.7s，期间页面保持「重连中…」是正常的，服务端口早已监听，hook 不会因此超时。

**某个 agent 一直是 0 条**
侧栏悬停该 agent 看提示里的路径是否存在、格式判定是否符合上表；路径不对可用 `+` 重新手动指定，或直接删掉让自动发现重跑。

**重启后要不要全量重扫**
不会。带增量偏移的格式（atomcode/claude/codex/codearts/codebuddy/workbuddy）会把偏移持久化，重启只读新增部分。

**codebuddy 某一轮的 token 比它自己记的少**
个别轮次里 `turn-metrics.tokenDelta` 会大于该轮所有已落盘调用的用量之和（全量抽样约 62/431 轮）——
大概是有些调用没写进会话文件。面板报的是**可核对的逐次调用之和**，`turn-metrics` 只用来取轮级耗时。

**端口被占**
服务自身检测到 `EADDRINUSE` 会静默退出（幂等），不会起两个实例。

**想把它停掉**
`agentlog --stop`。服务本身没有常驻控制通道，这是唯一的停止入口：先 POST `/api/shutdown`
（会落盘索引再退，本机实测 ~0.3s），老版本实例没有这个接口，才退化为按监听 pid 强杀（约 5s）。
不想手动停就开「空闲自停」，或干脆让它挂着——它只读文件，不占 CPU。
