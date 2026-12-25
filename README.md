# AgentActa

[English](./README.en.md) | 中文

**[产品主页](https://elegant01.github.io/agent-acta/) · [安装与使用文档](https://elegant01.github.io/agent-acta/docs.html) · [GitHub](https://github.com/elegant01/agent-acta) · [npm](https://www.npmjs.com/package/@yxzpro/agent-acta)**

本地 AI Agent 请求日志面板。把散落在各处的会话日志整理到一个实时面板，查看每轮耗时、Token、缓存、上下文与工具调用。

- **32 家 Agent，一个视图**：自动发现本机已有日志，按请求或会话浏览。
- **从数字看到过程**：全文搜索、用量统计、慢请求与工具失败分析；可导出筛选结果或单轮复现包。
- **本地运行，日志不上传**：只读解析已有日志；不需要云端账号，也不接管 Agent 配置。
- **多种使用方式**：浏览器面板、桌面悬浮卡片、MCP Server，以及可选的 DSH 插件。

## 安装并启动

需要 Node.js **22.5 或更高版本**。Windows 是主要验证平台。

```bash
npm i -g @yxzpro/agent-acta
agentacta --open
```

服务默认只在本机 `127.0.0.1:14570` 提供页面。支持的 Agent 会自动发现，通常无需额外配置。

包名必须带 `@yxzpro/`；安装后的命令仍是 `agentacta`。若 npm 镜像未同步，可指定官方源：

```bash
npm i -g @yxzpro/agent-acta --registry=https://registry.npmjs.org/
```

## 你可以用它做什么

- 在请求日志中展开用户输入、AI 输出、模型调用、执行链路和工具调用。
- 按 Agent、项目、时间与状态筛选；按会话查看多轮演进，在源头提供关系时跳转父子 Agent。
- 输入文字即时筛选当前列表；按回车搜索全库历史正文，不限于已加载的卡片。
- 按日期或模型汇总用量，分析 P50/P95、慢请求、缓存命中率和工具失败画像。
- 导出 JSON、CSV、Excel，或打包单轮复现材料；按 Agent 开关历史归档。

各 Agent 可提供的字段不同。Token、时间戳、缓存和工具失败等解析边界见 [日志格式文档](LOGFORMATS.md)。

## 两项特色能力

- **Trae 密钥解析**：可读取 Trae 本机受 SQLCipher 保护的会话数据库，解析通常不可直接读取的会话正文与用量。数据库密钥与机器绑定，需要按[参考手册中的步骤](REFERENCE.md)在本机获取并配置；不会把密钥上传。
- **Cursor Token 采集**：Cursor 转录本身不包含逐轮 Token。可在面板的 Cursor 行主动安装其 `stop` 钩子，在本机采集每轮输入、输出与缓存用量，再关联回请求卡片。安装会改动 Cursor 钩子配置，会先备份；不需要时可从同一入口卸载，不会覆盖已有钩子。

这两项不是默认静默启用：Trae 需要本机密钥，Cursor 需要用户主动安装钩子。

## 集成方式

- **MCP Server**：通过 `agentacta-mcp` 向 Claude、Cursor、Qoder 等 MCP 客户端开放七个只读查询工具。配置步骤见[使用文档](https://elegant01.github.io/agent-acta/docs.html#mcp)。
- **DSH 插件**：在 DeepSeek Harness 中使用同一块面板，见[安装说明](https://elegant01.github.io/agent-acta/docs.html#dsh)。
- **桌面悬浮卡片**：执行 `agentacta --client`，显示今日与累计 Token 及最新请求。

## 数据与隐私

AgentActa 读取各 Agent 已写入磁盘的日志，在本机保存自己的配置、索引和可选归档（默认位于 `~/.agent-acta/`）。运行面板不会上传日志内容。导出复现包或问题材料前，请自行检查其中是否包含敏感文本。

默认端口是 `14570`，可用环境变量 `AGENT_LOG_PORT` 覆盖。改端口及配置目录等完整说明见 [REFERENCE.md](REFERENCE.md)。

## 支持范围与平台

当前接入 32 家：AtomCode、CodeBuddy、WorkBuddy、Claude Code、Codex、Cursor、Trae、Qoder、OpenCode、Gemini、GitHub Copilot、Windsurf / Devin、CodeArts、Kimi、DSH、ZCode、Doubao、Hermes、MiniMax、MimoCode、Kilo、OpenClaw、Comate、Cline、Pi、Qwen、Crush、Droid、Goose、OpenHands、Command Code。Windsurf / Devin 为同一产品改名前后的口径，合并计数。

Windows 是主要验证平台。macOS、Linux 与鸿蒙 PC 的代码路径和回归测试已就位，但尚未在真机端到端验证；换平台前请先读 [REFERENCE.md 的跨平台说明](REFERENCE.md)。

## 常用排障

- 页面打不开：访问 `http://127.0.0.1:14570/api/ping` 检查服务；无响应时运行 `agentacta --ensure`。
- 升级后接口 404 或页面显示旧数据：运行 `agentacta --ensure`，让运行中的进程切换到当前安装版本。
- 某个 Agent 没有记录：先确认它已在本机产生会话，再查看页面里的「环境诊断」。
- 不确定从哪查起：运行 `agentacta --doctor`。它只读检查环境，并输出可粘贴的排障报告。

更多安装步骤、页面操作与常见问题见[使用文档](https://elegant01.github.io/agent-acta/docs.html)；HTTP API、配置和完整排障见 [REFERENCE.md](REFERENCE.md)。问题反馈请到 [GitHub Issues](https://github.com/elegant01/agent-acta/issues)。

## 开发者

```bash
node test/selftest.mjs
npm pack --pack-destination ../dist
node test/pack-smoke.mjs
```

回归脚本及分组说明见 `test/`；公开产品信息与版本发布说明见[官网](https://elegant01.github.io/agent-acta/)。
