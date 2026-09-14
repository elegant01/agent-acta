# AgentLog —— 本地 AI agent 请求日志面板

聚合多款 AI agent 的本地日志，在浏览器里查看每一「轮次/请求」的耗时、token、缓存、上下文占用与工具调用明细。
本地常驻服务 + SSE 实时推送，无外部依赖、无上报。

## 安装

### A. 用 npm 装（任何 agent 都能用，推荐）

```
npm i -g <本目录 / 内网 git 地址>     # 装完多一个命令 agentlog
agentlog --open                       # 起服务并打开页面（已在跑则幂等）
```

- 从**本地目录**装 = 软链（等价 `npm link`，不留副本，改源码即时生效）；
  从 **git 地址**装 = 真拷贝，适合发给别人。
- 包是 `private: true` 的本地包，不会误发公共 npm；要发私服/公共 npm 时去掉这行即可。

### B. 不想用 npm（零依赖，拷目录即可）

1. 确认 `node -v` 有输出（无 npm install、无 CDN）；
2. 把本目录拷到任意位置，跑一次 `node <目录>/agent-log-server.mjs --ensure`；
3. 浏览器打开 <http://127.0.0.1:14570>，想顺手开页面就加 `--open`。

### 想让它自动常驻

**不需要任何常驻脚本**：`--ensure` 幂等，挂在**你常用 agent 自己的 hook** 上，用哪个 agent 就由它把服务带起来。
实测冷启动 0.4s、热启动 0.1s（幂等），不会拖慢会话。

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
| trace（codebuddy/workbuddy 等） | `<base>/sessions` + `<base>/traces` | span 模型 | 每次 Agent workflow | ✅ 现成 duration | ✅ modelInfo 汇总 |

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
GET  /api/settings         当前扫描节奏 {scanMs, choices}
POST /api/settings         {scanMs} 调整扫描节奏（0/1000/2000/3000/5000/10000，0=不实时更新；落盘并广播）
```

## 数据与配置

- 配置：`~/.atomcode/agent-log/agent-log-config.json`（v2，含扫描节奏 `scanMs`）
- 索引：`~/.atomcode/agent-log/index/<kind>.json`（按格式分片，仅存带增量偏移的状态）
- 端口：`AGENT_LOG_PORT` 环境变量可覆盖，默认 `14570`

## 常见问题

**页面打不开 / 一直「重连中…」**
先 `curl http://127.0.0.1:14570/api/ping`。无响应说明服务没起来：跑一次 `node <本目录>/agent-log-server.mjs --ensure`；
仍不行多半是 `node` 不在 PATH（`node -v` 确认）。

> 首屏数据要等一次冷启动全扫（trace 格式只能全量重读，本机约 ~8s）；期间页面保持「重连中…」是正常的，
> 服务端口早已监听，hook 不会因此超时。

**某个 agent 一直是 0 条**
侧栏悬停该 agent 看提示里的路径是否存在、格式判定是否符合上表；路径不对可用 `+` 重新手动指定，或直接删掉让自动发现重跑。

**重启后要不要全量重扫**
不会。带增量偏移的格式（atomcode/claude/codex/codearts）会把偏移持久化，重启只读新增部分。

**端口被占**
服务自身检测到 `EADDRINUSE` 会静默退出（幂等），不会起两个实例。
