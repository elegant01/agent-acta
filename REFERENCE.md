# AgentActa —— 本地 AI agent 请求日志面板

聚合多款 AI agent 的本地日志，在浏览器里查看每一「轮次/请求」的耗时、token、缓存、上下文占用与工具调用明细。
本地常驻服务 + SSE 实时推送，无外部依赖、无上报。

## 安装

### 发给别人 / 长期部署：发压缩包（推荐）

```bash
# 打包方（源码目录里；版本号取自 package.json 的 version，发版前先 bump）
mkdir -p ../dist                      # ⚠️ 必须先建：npm pack --pack-destination 不会自动建目录，
                                         #    缺了它报的是 ENOENT: open ...tgz，看不出是目录不存在
npm pack --pack-destination ../dist   # → dist/agent-acta-<版本>.tgz（约 0.68MB）
node test/pack-smoke.mjs               # 冒烟：解包→隔离环境跑起来→逐个接口与 vendor 资源探一遍
# 想连口径一起验（冒烟只看「包里有没有」）：解包后把 R6_SRC 指过去
#   tar -xzf ../dist/agent-acta-<版本>.tgz -C /tmp/al && \
#   R6_SRC=/tmp/al/package/agent-acta-server.mjs node test/r6-verify.mjs

# 接收方（只要有 node，不需要 git、不需要网络、不需要源码目录）
npm i -g agent-acta-<版本>.tgz    # 装完多一个命令 agentacta
agentacta --install-hooks                # 把「会话启动自动拉起」写进你的 agent 配置
agentacta --open                         # 起服务并打开页面
```

> **`npm pack` 之后跑一下 `pack-smoke.mjs`**（在仓库根）：`node --check` 查的是源码目录，
> 跟包里那两份不是一回事 —— 少一个 `vendor/` 文件、页面内联脚本被压坏，只有装出来才会暴露。
> 它用隔离 `USERPROFILE` + junction 指向真实 `~/.claude/projects`，扫真数据但只读，跑完自动清理。

包内含服务、页面、`vendor/` 静态资源与 `package.json`，无 `.git`、无 `node_modules`。
`npm i -g <tgz>` 装出来是**真拷贝**——重新打包后要重装一次；`private: true` 只挡 `npm publish`，不挡 `npm pack`。

`--install-hooks` 干的事：读改写 `~/.atomcode/hooks.json`（atomcode）与 `~/.claude/settings.json`（claude code），
**保留原有内容，只加自己那一条**；重复跑无副作用（幂等）；改动前把原文件备份成 `<文件名>.bak`；
目标文件 JSON 解析失败就整体放弃、一个字都不改；没检测到的 agent（目录不存在）自动跳过。
加 `--dry` 只预览不写，`--agent atomcode` 可只装一个；反悔就 `agentacta --uninstall-hooks`。

### 自己用 / 要改源码

```bash
npm i -g <本目录>     # 从本地目录装 = 软链（等价 npm link），不留副本、改源码即时生效
```

- 不用 npm 也行：把本目录拷到任意位置，跑一次 `node <目录>/agent-acta-server.mjs --ensure`，
  浏览器打开 <http://127.0.0.1:14570>（加 `--open` 顺手开页面）。

### 命令一览

| 命令 | 作用 |
|---|---|
| `agentacta` | 前台常驻（服务本体） |
| `agentacta --ensure` | 确保在跑的是**本版**服务：同版就幂等退出，是旧版则自动重启（hook 里调的就是它） |
| `agentacta --open` | 起服务并打开浏览器 |
| `agentacta --client` | 起桌面悬浮卡片（无边框置顶小窗：今日/累计 token + 最新卡片流，点小球收成水球）。首次执行会把 Electron 运行时（~100MB）装进 `~/.agent-acta/widget-runtime/`（默认走 npmmirror，`ELECTRON_MIRROR` 可覆盖），装一次之后只是启动；重复执行只是聚焦已有窗口。关闭：悬停卡片顶栏/水球右上角露出的 `✕` |
| `agentacta --stop` | 停掉在跑的服务（先走 `/api/shutdown` 优雅关闭并落盘索引，拿不到响应才按 pid 强杀；没在跑则直接退出） |
| `agentacta --install-hooks [--dry] [--agent atomcode,claude]` | 把 hook 写进 atomcode / claude 的配置 |
| `agentacta --uninstall-hooks` | 移除上面写入的 hook |
| `agentacta --where` | 打印自身安装路径 + 两段可直接抄的 hook 命令 |
| `agentacta --version`（`-v`） | 打印版本号 + 服务脚本指纹（就是 `--where` 里那行「版本/指纹」，用来判断端口上跑的是不是这一版） |
| `agentacta --help`（`-h`） | 打印用法（内容取的就是服务脚本开头的注释，不存在两份会各改各的用法） |

> **参数写错了会报错，不会默默起服务**：认不出来的参数（含 typo，如 `--versoin`）走 stderr 报错并以退出码 `2` 结束。
> 以前它们被静默忽略，所有开关落空就落到默认分支＝前台常驻起服务 —— 只想查个版本，结果占住了端口和终端。
>
> **改完服务端代码 / 升级到新版，重启一步到位**：直接 `agentacta --ensure`（或 `--open`）。
> 它会比对端口上那个服务自报的代码指纹，不一致就优雅停掉再拉起来 —— 不用再手工 `--stop` 再等端口释放。
>
> 为什么必须有这一步：升级包换掉的是**磁盘上的文件**，换不掉**已经在跑的进程**；
> 而服务是从磁盘现读 `agent-acta-page.html` 的，于是会变成**页面是新的、接口是旧的** ——
> 新接口一律 404（页面报 `统计失败：Unexpected token 'o', "not found" is not valid JSON`），
> 新接入的 agent 也扫不到、手动加也加不上。三个症状一个根因。
>
> 直接跑 `agentacta`（前台常驻）撞上端口被占时，若版本不同它会**明说**是哪一版在跑，不再静默退出。
> 页面侧也有一条常驻红条说同一件事，并给出该敲的命令。

### 想让它自动常驻

**不需要任何常驻脚本**：`--ensure` 幂等，挂在**你常用 agent 自己的 hook** 上，用哪个 agent 就由它把服务带起来。

```bash
agentacta --install-hooks        # 一条命令写完（先 --dry 可预览）
```

想手工写就照下面抄。实测冷启动 0.4s、热启动 0.1s（幂等），不会拖慢会话。

**atomcode** —— `~/.atomcode/hooks.json`：

```json
{
  "hooks": {
    "agent-acta": {
      "event": "session_start",
      "command": "node <本目录>/agent-acta-server.mjs --ensure",
      "timeout_ms": 15000
    }
  }
}
```

⚠️ atomcode 的 hook 命令**不经过 shell**，引号会被当成路径的一部分、含空格的路径无解——所以这里**不要加引号**，
本目录路径里也别有空格。改完可用 `atomcode hooks list` 确认已加载，`atomcode hooks test agent-acta` 实跑一次。

**claude code** —— `~/.claude/settings.json`（走 shell，引号是安全的）：

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "node \"<本目录>/agent-acta-server.mjs\" --ensure", "timeout": 15 } ] }
    ]
  }
}
```

其它支持 hook 的 agent 同理加一行；一个都没有的话，`agentacta --open` 手动起也一样。

> **别做成 atomcode 插件**：实测 atomcode **不会加载已安装插件里的 hook**（只装插件时 `atomcode hooks list` 是 0 个，
> 跑完会话服务也没被拉起），`marketplace add/install/trust` 这一套在"自动拉起"上没有作用。

服务是纯旁路只读——只按已知路径读各 agent 写的本地日志，不注入、不改配置、不上报。

> 需要机器上有 `node`（`node -v` 能跑即可）。服务与页面都在本目录内，配置与索引写在用户目录，换目录不会冲掉你的配置。

## 使用

- 打开 <http://127.0.0.1:14570>（`agentacta --open` 会替你起服务并打开）
- 右上角状态徽标 = SSE 实时连接状态；**点它可以调刷新频率**（1s / 2s / 3s 默认 / 5s / 10s / 不实时更新）
- 徽标旁「空闲自停」下拉：页面全关且没有新日志超过 30 分钟 / 2 小时 / 6 小时后，服务自己退出（默认关）
- 可用 **Agent / 项目 / 时间范围 / 状态 / 关键词**筛选；点任意卡片展开用户输入、AI 输出、执行链路、LLM 调用明细与工具调用
  - 三个长列表（工具调用 / LLM 调用明细 / 执行链路）**默认只露前几条**，够长时下面给「展开全部 N 个（还有 M 个）」/「收起」。
    实测单轮最多 81 个工具调用，全铺开有 19,318px（约 19 屏）——所以默认就是收着的。
  - **「LLM 调用明细」每一行说明这次调用干了什么**：序号前的蓝点 = 这次调用有正文（点开是「本次输出」）；
    模型名后的灰标记 = 这次调用发起的工具（`Bash×2` = 同一次响应里并行调了两个 Bash，完整列表在悬停提示里）。
    两个标记都没有的行 = 那次调用只回了工具调用、一个字的正文都没说 —— 正常，产物在下面的「工具调用」块里
    （实测一轮 114 次调用里 107 次是这样）。
    逐次正文目前只有 **claude / codebuddy / workbuddy / gemini** 解析得出来，其余 agent 不显示「本次输出」；
    单条超 800 字先截断，点「查看完整内容」按 `full=1` 重取。
  - 详情末尾有吸底的「收起」按钮：滚到再深也点得到，点了折叠卡片并把卡片滚回视野
    （实测滚到 9,659px 深处时，卡片头已在视野上方 9,081px，靠点卡片头是收不掉的）。
  - **点侧栏 agent、选项目、选时间范围 = 把窗口收窄到它**（服务端只取该范围内的最近 N 条），
    所以停更很久的 agent 点进去也能立刻看到它自己的日志，不会因为「全局最近 2000 条里没有它」而空着。
  - 「项目」下拉按**归一化后的项目**分组：同一个项目被各家 agent 写成 `F:\centos\next-admin` / `f:\centos\next-admin` / `f-centos-next-admin`
    （cursor 只有 slug）时并成一项，标签写「（N 种写法）」、悬停可看全部写法。**卡片上显示的仍是原始写法**，不会被改写。
- 侧边栏每个 agent 旁的开关可临时禁用（只停止扫描并隐藏条目，**不删配置**）
- 开关右边常显的 `✕` = 移除该 agent 配置（**同样不动本地日志文件**，鼠标移上去变红）。
  只有「有配置」的 agent 才有这个键；手动添加的入口是 Agent 标题右侧的 `+`
- 鼠标悬停「Token」标签旁的问号可看输入/输出/缓存/合计明细
- **时间范围**：全部时间 / 今天 / 近 7 天 / 近 30 天（按**本地自然日**算，近 7 天 = 今天 + 前 6 天）
- **按会话浏览**（侧栏第 2 项，与「请求日志」并列的**独立视图**）：以 session 为单位看完整的多轮演进，而不是散落的单轮卡片。
  左侧是会话列表（标题 / agent / 项目 / 轮数 / token / 耗时 / 相对时间，可搜索、可换排序），右侧是该会话的汇总与逐轮轨迹；
  **跟随左侧 agent / 项目 / 时间范围筛选**（同一个筛选集，不会出现「侧栏选了项目、会话列表却没跟着收窄」）。
  - 会话级汇总：轮数 / 累计 token（输入·输出·缓存）/ 总耗时 / 起止时间 / 涉及模型。数据来自 `GET /api/sessions` + `/api/session`，
    **服务端算**（页面手里只有最多 5000 条的窗口，客户端分组会漏会话、汇总会偏）。
  - 点开某一轮：**dsh** 会画出**真实时间轴** —— 每一步的等待（TTFT）、流式解码段、每次工具的真实耗时，
    横轴按真实时间比例（**不给任何段画等宽**）；顶部的会话总览条按同一套比例画段，点击可定位到对应轮次并高亮。
    概览条**不支持滚轮缩放/拖动**（这是既有决策，见 `agent-log-next-steps.md`）。
  - **逐事件时间线目前有 dsh 和 zcode**（dsh 的解析器把逐事件留成一条流：`step` 边界、`stream[]` 流式起止、工具起止；zcode 则由 `model_usage`/`tool_usage` 表的真实起止时间直接生成）。
    ⚠️ 别写成「只有 dsh 的日志带时间戳」—— **claude / codebuddy / gemini 的日志里都有逐行时间戳，而且解析器已经拿它算出了
    每次 LLM 调用的真实耗时**（实测 15/15、5/5、1/1 有非零 `dur`），只是**算完没留成流**。缺的是「留成流」，不是「时间」。
    codex / kimi 才是真的拿不到（逐次 `dur` 恒为 0）。实测见 `agent-log-next-steps.md` §30.9。
    别的 agent 打开会看到一条说明，轮次退回「LLM 调用明细 + 工具调用」两块渲染、时间列显示 `—`，
    **不假装有时间轴**。界面据 `/api/sessions` 的 `hasTimeline` 判断，页面**不硬编码 agent 名单**。
  - 失败/被中断的调用（没有 `stream[]`）画成**细占位条 + `?`**，不编造时长。
  - 卡片页脚的 session 链接仍然打开原来的会话时间线弹层（那是「一轮一行」的旧视图，两者并存）。
- **用量统计**（工具栏那个折线图标）：按天聚合 token 与耗时，跟随当前的 agent / 项目 / 时间范围
  - 顶部四格 = 输入（不含缓存）/ 输出 / 缓存命中 / 合计，**合计 = 三者之和**（自洽，不会出现「合计 < 输入」）
  - 图上的柱子一天一根（宽度上限 48px，所以「今天」就只有一根柱子，不会拉成整条色块），悬停看当天明细；「输入 + 输出 / 含缓存」可切换 —— 缓存通常占 95% 以上，
    默认这档能直接看出「实打实」的部分；**两档的纵轴各自归一，别跨档比柱高**
  - 下面的表格就是同一份数据（可滚动），也是无障碍上的「表格视图」
  - ⚠ **耗时不是工作时长**：它是各轮「首条记录 → 末条记录」时间差之和，挂机/隔夜的轮会把一整天算爆
    （本机实测有单轮 63 小时）。某天最长单轮超过当天总耗时一半（且当天合计 ≥ 1 小时）时会打 ⚠，那种天别当工作量看
  - **按模型**（同一对话框下半部分）：每个模型一行，条形长度 = 它占合计 token 的**绝对**比例（不是按第一名归一，
    所以「某个模型占七成」直接看得出来），分段仍是输入/输出/缓存；右侧给出合计、占比、条数，悬停看各字段原始值与用到它的 agent
    - 同一个模型被不同 agent 写成两种大小写（`Deepseek-V4-Flash` / `deepseek-v4-flash`）按**小写**并成一行，
      显示名取条目最多的那个写法；**大小写之外一个字都不动** —— 去空格/连字符能并掉 `hy4 preview`/`hy4-preview`，
      但同一条规则也会并掉 `gpt-5.4`/`gpt-54`，宁可少并也不并错
    - 没有模型记录的条目（只剩 `logs.json` 的老 gemini 会话、读不到 Cursor IDE 会话库的 cursor 转录等）单列一行，**不混进任何模型**：
      它们 token 恒为 0，只占条数。这样「各模型 + 无模型 = 合计」永远对得上账
    - 极少数轮次会挂多个模型（本机 20/4718）—— 这些轮的 token 全部归给**第一个**模型，条数在下方说明里写出来（不静默挑一个）
  - 统计**不受右上角「条/页」影响**：算的是当前筛选下的全部条目。所以它显示的条数常大于列表标题那行 —— 那是设计如此
    （不然换个档位数字就变，没法信）。列表标题在范围内条目超过窗口时也会明说「该范围内共 N 条，只显示最近 M 条」

## 支持的日志格式

支持 agent 与各格式的字段口径、解析边界、踩坑记录（dsh 的 zstd 多帧、cursor 从 `state.vscdb` 取模型名、
atomcode 要开 datalog 才有逐次明细、kimi 三份日志根、trae 的 SQLCipher 库等）完整说明见 **LOGFORMATS.md**。

- **内置**（开箱即读，不需要配置）：`atomcode`（`~/.atomcode/sessions`）、`codebuddy`（`~/.codebuddy/projects`）、`workbuddy`（`~/.workbuddy/projects`）
- **自动发现**：服务启动与每轮扫描时对 `claude / codex / cursor / trae / qoder / opencode / gemini / copilot / windsurf / codearts / kimi / dsh / zcode / doubao / hermes / minimax`
  在 `~/.<name>`、`%APPDATA%\<name>`、Application Support/<name>、`~/.config/<name>` 等位置自动嗅探，命中即注册（`source:auto`），目录消失自动摘除。
  注意 **zcode 是例外形态**：它的会话不在目录里，而在 SQLite 库 `~/.zcode/cli/db/db.sqlite`（只读）——所以「ZCode 聊了几轮、这里却扫不到」在 1.8.4 起不再发生
  **opencode 也是例外形态**：会话全在 `~/.local/share/opencode/opencode.db`（**明文** SQLite + WAL，**不需要密钥**），
  按内容认库（`session`/`message`/`part` + `event`/`event_sequence` 五张表齐才算），手工添加填 `opencode.db` 文件或数据根都认——
  注意它与 ZCode 的库都有 `session`/`message`/`part`，服务靠「事件投影两张表」把两者分开，不会互相抢库
  **trae 同样是例外形态**：优先读它的 SQLCipher 库 `%APPDATA%\Trae CN\ModularData\ai-agent\database.db`（完整会话记录，**要配 `traeKey`**），
  读不了时自动回退 `renderer.log` 骨架——密钥从哪来见下面「Trae 的 SQLCipher 库」一节
  **Copilot 也有独立落盘格式**：`~/.copilot/ide/*.lock` 只是 VS Code/MCP 通信锁；真正的会话正文在 `~/.copilot/session-state/<sessionId>/events.jsonl`，同根 `session-store.db` 的 `assistant_usage_events` 补 token、耗时与模型用量。服务会自动识别 `copilot`；用量库暂时不可读时仍保留正文卡片。
  **doubao 也是例外形态**：Windows 上会话不在 `~/.doubaowork`（那条约定不存在），而在 `%LOCALAPPDATA%\DoubaoWork\User Data\Default\.doubaowork\agent_mode\workspace\.sessions\<会话 id>\agents\<agent id>\system\trajectory.jsonl`；
  自动发现走这条真路径，手工填 `DoubaoWork 应用根 / User Data / Default / .doubaowork / agent_mode / workspace` 任意一层都认（沿已知目录名下探 + 首行 role 字段内容判据双保险）；转录里没有时间戳与 token/模型，时间取自同目录 `assignment.md`，见 LOGFORMATS.md 的 doubao 一节。
  **hermes 也是例外形态**：会话全在 SQLite 库 `state.db`（Win=`%LOCALAPPDATA%\hermes`、mac/Linux=`~/.hermes`，`HERMES_HOME` 指到哪认到哪，只读打开），
  按页头 + `sessions`/`messages`/`session_model_usage` 三张表验明正身；但它**没有逐轮 token**（DB 只有会话聚合），
  真实用量从同目录 `logs/agent.log` 的 `API call #N` 行按轮窗口配对 —— 日志滚掉时该轮退回 0 token，口径见 LOGFORMATS.md 的 hermes 一节。
   **minimax 也是例外形态**：会话在 `~/.minimax/v2/sessions/YYYY/MM/DD/<…-session_<id>>/messages.jsonl`（`v2/sessions` 要下探四层才到会话目录），
   usage/model/stopReason 全在消息行的 `message` 里；token 口径是 `tin = input` 直接取（input 不含 cache），ctx 分母取同目录 `llm-call.json` 的 `maxTokens`，见 LOGFORMATS.md 的 minimax 一节。
- **手动添加**：侧栏 Agent 标题右侧 `+`，填名字（留空路径自动探测）或直接指定 `sessions` / `projects` / `traces` 目录
- 目录在但格式没认出来 → 用 `GET /api/diagnose`（侧栏「环境诊断」）逐条看原因

## Trae 的 SQLCipher 库

Trae CN 把 AI 会话的完整记录写在 `%APPDATA%\Trae CN\ModularData\ai-agent\database.db`，这是**真 SQLCipher 加密库**
（SQLCipher 4.5.7，AES-256；口径见 `LOGFORMATS.md` 的 traedb 一节）。AgentActa 读它需要配置里给一把钥匙（`traeKey`），
这一节讲清：为什么这把钥匙必须手动搞到、怎么搞。

**为什么不能自动**：这把钥匙是**整机安装级**的（本机实测：`ai-agent` 与 `ai-chat` 两个库、跨 2025-08 → 2026-09
是同一把），只存在于 **Trae 运行时的进程内存**里——磁盘上任何文件都不落（数据目录 2953 个文件 × 6 种编码全扫，
0 命中），也不是 machineid / 机器码派生出来的（769 组派生组合试过，0 命中）。它是 32 字节**随机** key（不是口令），
**没有口令材料可爆破，也不能从库文件反推**——拿到它的唯一办法是从 Trae 进程内存里取。

**怎么拿（每台机器做一次）**：包里带了 `tools/grab-trae-key.ps1`，在 Trae 开着的情况下运行：

```bash
powershell -ExecutionPolicy Bypass -File tools/grab-trae-key.ps1
```

1. 脚本先以普通权限把 Trae 的所有进程扫一遍（约 20 秒）；
2. Trae 的关键宿主进程带反调试组件、对普通权限进程拒绝内存读取（实测 `OpenProcess(VM_READ)` 报 err=5），
   扫不到会自动**以管理员身份重来**（弹一次 UAC）；
3. 扫描期间建议在 Trae 里**随便发一条 AI 消息**（或重启 Trae），触发它打开数据库——只要它开过一次库，
   `PRAGMA key = "x'…'"` 的整条字符串会在进程堆里驻留数小时（实测），内存扫描直接可捞；
4. 抓到后脚本会把 key 打印出来并**复制到剪贴板**。

**填进配置**：`~/.agent-acta/config.json` 的 trae 条目补一个字段（示例路径按需改名）：

```json
"trae": {
  "kind": "traedb",
  "sessions": "C:\\Users\\<你>\\AppData\\Roaming\\Trae CN\\ModularData\\ai-agent\\database.db",
  "traeKey": "<64 位十六进制>",
  "source": "auto"
}
```

不想提权、或暂时不配也不影响用：AgentActa 自动回退读 `renderer.log`（轮次 / 用户输入 / 工具 / 状态 / 轮级耗时都在，
**但没有 token、没有 AI 正文、没有逐次调用明细**），诊断页会写「SQLCipher 库认出来了，但读不出来」并指到本节。填对后下一轮扫描自动换成完整数据。

> key 是**每台机器各自一把**：分发给同事时，每人都要在自己机器上跑一次上面的脚本——
> 别人机器上的 key 解不开你的库，反之亦然。同机抓到一次即可长期使用；将来若 Trae 升级换代
> 导致诊断页变回「密钥不对」，重跑一次脚本即可。

## 服务端 HTTP API

```
GET  /                     页面
GET  /widget               桌面小卡片页：今日/累计 token 汇总 + 最新卡片流（SSE 实时刷新）。
                           桌面挂件用法：msedge --app=http://127.0.0.1:14570/widget
                           再用 PowerToys Always On Top（Win+Ctrl+T）置顶即成桌面卡片。
                           注意：卡片开着 = 有 SSE 连接，空闲自停不会触发（这正是挂件想要的行为）
GET  /vendor/<file>        静态资源（本地化，无 CDN）；品牌图标在 /vendor/svg/ 下，支持一层以上子目录
GET  /api/ping             存活探测
GET  /api/agents           列出 agent 配置
GET  /api/diagnose         环境诊断：每个候选 agent 每条候选路径的探测结果与未识别原因
POST /api/agents           {name, path?} 添加
DELETE /api/agents?name=   移除该 agent（任何 agent 都可移除，只删配置不动本地日志；v2 配置不会把它再加回来）
POST /api/agents/toggle    {name, enabled} 启用/禁用
GET  /api/snapshot?limit   快照 {seq,total,shown,rangeTotal,scanMs,agents{名字:条数},projects{名字:条数},entries[]}
                           ?scan=1 先扫一轮再返回；?agent=名字 / ?project=归一化key / ?range=today|7d|30d
                           把「最近 limit 条」收窄到该 agent / 该项目的所有写法 / 该时间范围的内部（可叠加）
                           （agents/projects 计数仍是全量，不随窗口缩水；project 的 key 见服务端 SHARED_JS
                             的 projNorm —— R12 起它是唯一实现，GET / 时注入页面，页面无本地副本；
                             rangeTotal = 过滤后（切窗口前）的条数，可能大于 entries.length）
                           注：range 传的是**符号**不是时间戳，边界由服务端每次请求现算 ——
                           标签页挂过午夜后「今天」跟着走，页面显示的范围与服务端过滤的范围永远一致
GET  /api/daily            按自然日聚合 {label, from, to, daysCapped, days[{day,count,tin,tout,tcache,
                           total,dur,maxDur,calls,tools,agents{}}], totals{}}
                           参数同 snapshot 的 ?agent= / ?project= / ?range=（同样可叠加），
                           但**不吃 limit**：算的是整个筛选集 —— 聚合口径不能跟着「条/页」档位变。
                           没有日志的自然日补 0（柱状图 x 轴必须连续）；
                           total 一律现算 = tin+tout+tcache（保证四个数自洽）；
                           totals.maxDur 是「这些天里最长的那一轮」，不是求和
GET  /api/models           按模型聚合 {models[{key,label,names[],count,tin,tout,tcache,total,dur,
                           calls,tools,credits,agents{}}], totals{}, noModel, noModelTotal, multi}
                           参数与 /api/daily 完全一致（同样可叠加、同样不吃 limit），排序按合计 token 降序。
                           key = 模型名小写（归一只有小写这一步），label = 组内最多的写法，names = 全部写法；
                           Σ(models.count) + noModel == totals.count，Σ(models.total) == totals.total，
                           且 totals 与 /api/daily 的 totals 逐字段相等（同一屏里两个「共 N 条」不能对不上）
GET  /api/entry?id=&full=1 详情（full=1 返回未截断内容）
                           **dsh 的返回里多一个 events[]**：本轮按真实时间顺序的事件流
                           [{k:'user'|'sys'|'step'|'llm'|'call'|'result'|'end', t, …}]。
                           · llm 段把一次调用拆成 ttft（排队 + prefill 等待）与 dur（流式解码），
                             两者都取自 dsh 原生的 stream[] 时间戳；
                           · call / result 的 i 是**指向同响应里 tools[] 的下标**，不是正文副本
                             （否则内存翻倍，且 full=1 时会出现「事件里截断、tools 里完整」两份真相）；
                           · result.dur = 该次工具的真实耗时；sys 只记 len 不记正文（系统提示不入内存）。
                           失败调用（assistant/attempt）常常没有 stream[]，ttft/dur 都是 0 —— 页面画占位。
                           **非 dsh 没有 events 字段**，页面必须 v-if 兜底。
                           口径与验收见 AGENTLOG-HISTORY.md §30（原 agent-log-r6-trajectory-task.md 已并入归档）
GET  /api/session?key=&agent=&project=
                           单个会话的聚合 + 正序轮次。**实测返回字段**（别按直觉猜，这里踩过一次）：
                           {ok, session, count, tin, tout, tcache, dur, calls, tools,
                            agents{}, projects{}, from, to, models[], entries[]}
                           · session = 回显的会话键；agents / projects 是**计数表**（{名字: 条数}）；
                           · **calls / tools 在这里是数字**（会话内合计），跟 /api/entry 里的同名
                             字段（那是**数组**）不是一个东西 —— 同一个名字两种类型，写代码时注意；
                           · **没有 `total`**（只有 tin/tout/tcache 三项，要合计得自己加），
                             也**没有 `hasTimeline`**（那是 /api/sessions 才有）与顶层 agent / project；
                           · `to` = **最后一轮的起点**（= max(轮.time)），不是会话结束时间 ——
                             所以 `to - from` ≠ `dur`（dur 是各轮耗时之和）；
                           · entries 按时间**正序**，元素 {id,time,dur,status,preview,agent,project,
                             tin,tout,tcache,models,calls,tools}，**没有轮号字段**，轮号用下标。
                           agent / project 是**可选**收窄参数：都不传 = 只按 session 匹配（老行为，
                           页面的会话时间线弹层走的就是它）；传了才能精确命中重名的 session。
                           ⚠️ session 值跨 agent、跨 project 都**不保证唯一**（claude/buddy 用文件名、
                           codex/dsh/kimi/gemini/cursor 用 sessionId、atomcode 用 .meta 里的标题），
                           所以传 project 时要传**归一化后的 key**（projNorm / projKey，与页面项目下拉同口径）。
GET  /api/sessions?agent=&project=&range=&from=&to=&limit=
                           **会话列表 + 会话级汇总**（页面「按会话浏览」用的就是它）
                           {ok,range,count,capped,sessions[{key,agent,project,projectKey,name,turns,
                           tin,tout,tcache,total,dur,calls,tools,from,to,status,models[],hasTimeline}]}
                           · 参数与 /api/daily 完全一致（可叠加），同样**不吃「条/页」窗口** ——
                             会话级汇总必须覆盖整个筛选集，否则会和逐轮累加对不上账；
                           · 聚合键 = **agent + projKey(project) + session**。三者缺一都不行：
                             只用 session 会把不同 agent、乃至同一 agent 下不同项目的同名会话并成一个
                             （atomcode 的 session 取的是标题，本机实测会重名），
                             不过 projKey 会把 F:\x / f:\x / cursor 的 slug 误拆成三行；
                           · 排序按 to 降序（最近活跃在前）；limit 默认 200、上限 2000，超了给 capped:1；
                           · hasTimeline = 该会话的轮次有没有逐事件时间线，**目前 dsh / zcode / traedb 为 true**。
                             页面据它决定画时间轴还是走「无逐事件时间」的兜底渲染 ——
                             这样页面**不需要硬编码 agent 名单**，将来别的 agent 补上 events 也自动生效。
GET  /api/events           SSE：hello / update / remove / agents / settings / resync / scanning + 每 25s 心跳
                           hello 里带 scanning:{done,total,agent}（连上来时首扫还没跑完才有，否则为 null）
                           scanning {phase:'start'|'progress'|'done',done,total,agent}：首扫进度，
                           只推给已连接的 SSE 客户端、不进 dirty（漏了不影响正确性，hello 会补当前状态）
GET  /api/settings         当前设置 {scanMs, choices, idleExitMs, idleChoices}
POST /api/settings         {scanMs} 调整扫描节奏（0/1000/2000/3000/5000/10000，0=不实时更新；落盘并广播）
                           {idleExitMs} 调整空闲自停（0/1800000/7200000/21600000）
GET  /api/ctxwindows       上下文窗口表 {windows:[{name,value,builtin,user,off}], unknown:[{model,n}]}
                           这张表只服务于 claude 卡片的进度条**分母**：别的 agent 自带窗口字段，
                           claude 的转录里没有（请求体不落盘），只能按模型名查表。
                           unknown = 日志里出现过、表里查不到的模型，页面据此列「待填」。
POST /api/ctxwindows       {windows:[{name,value}]} **整表替换**用户条目；value<=0 = 停用该条
                           （内置默认也能这样关掉）；与内置默认同值的条目不落盘。
                           保存后就地重算已有条目的 ctx 并广播，无需重扫/重启。
POST /api/shutdown         优雅关闭（落盘索引后退出；--stop 用的就是它，同源校验）
GET  /api/version          {version, build, pid}；build = 服务脚本内容的 SHA1 前 12 位。
                           --ensure 用它判断「端口上跑的是不是我这版」，页面用它判断「我这张页面配不配得上服务」。
                           刻意**不走 whenReady**：首扫阻塞事件循环时，ensure 恰恰要尽快拿到答案
```

## 数据与配置

> **数据目录 2.0.0 起在 `~/.agent-acta/`。**沿革：最早在 `~/.atomcode/agent-log/`（那时它还只是个
> 「看 atomcode 逐次 token」的小工具，名字顺着宿主的窝叫）→ 1.9.0 搬到 `~/.agent-log/`（跟
> `~/.claude` / `~/.codex` 同一层规则）→ 2.0.0 随改名落到 `~/.agent-acta/`。
> **升级不用手工操作**：下次启动服务时自动搬一次（配置、索引、pid 一起过去），**两条老位置都认**，
> 跨代升级（从没装过 1.9.0 的机器）也一步到位；旧位置各留一张 `<老目录名>-MOVED.txt` 说明。
> 若新位置里已经有真配置，则一切照旧、不再搬；搬迁只在「新位置还没有真配置」时发生。

- 配置：`~/.agent-acta/config.json`（v3，含扫描节奏 `scanMs`）
  - 老版本（v1/v2）会自动升级到 v3；v2 里 codebuddy/workbuddy 若仍是出厂默认的 trace 预设，
    且本机存在 `~/.codebuddy/projects`，会被就地改成 `projects` 解析；**自己改过路径的一律不动**。
  - `sessionsExtra`（可选，数组）：**额外的同格式日志根**。一个 agent 默认只有一个 `sessions`，
    但 kimi 有两份（CLI 的 `~/.kimi-code` 与桌面版内嵌的那份 home，可能分在两个盘），
    只认一个就等于静默丢一半数据。这一项由服务端每轮自动发现时重算并写回，
    桌面版卸载/挪盘后会自动摘掉，**不用手改**。
  - `ctxWindows`（可选）：上下文窗口表，模型名或前缀 -> 容量。一般不用手改——
    页面侧栏「上下文窗口」就是它的编辑器（含「日志里出现过但没填」的模型清单）。
    **这张表只服务 claude 与 kimi**：这两个的日志里**没有**窗口容量字段（claude 的死在网关侧，
    kimi 的 `wire.jsonl` 只记用量），只能按模型名查表；查不到就只显示占用、不画进度条。
    其余 agent 的窗口来自各自源头（atomcode 的 `.meta`、cursor 的 `composerData`），不由这张表决定。
  - `traeKey`（可选）：Trae CN 的 SQLCipher 库密钥（64 位十六进制）。**不配也能用**——trae 自动回退
    `renderer.log` 骨架；配置后才读库（有完整用户输入与逐调用明细）。获取办法见「Trae 的 SQLCipher 库」一节。
- 索引：`~/.agent-acta/index/<kind>.json`（按格式分片，仅存带增量偏移的状态）
  - 每份索引带 `rev`，与解析器版本不符时该项整体丢弃、下次冷读一遍——改了统计口径又不想让页面报旧数字时用它。
- 端口：`AGENT_LOG_PORT` 环境变量可覆盖，默认 `14570`
- pid 文件：`~/.agent-acta/server-<端口>.pid`（`--stop` 的兜底线索；判活仍以端口为准，
  被强杀过的进程留下的陈旧文件不会误导它）
- **空闲自停**：右上角「空闲自停」下拉可选 30 分钟 / 2 小时 / 6 小时（默认关）。
  条件是**页面全关（无 SSE 连接）且这段时间没有任何新日志**——正在跑会话就会一直续期。
  自停只是退出进程，配置与索引都在，下次开会话会被 hook 的 `--ensure` 重新拉起。
  临时调试可用 `AGENT_LOG_IDLE_MS=60000` 覆盖阈值（不落盘）

## 常见问题

**页面打不开 / 一直「重连中…」**
先 `curl http://127.0.0.1:14570/api/ping`。无响应说明服务没起来：跑一次 `agentacta --ensure`
（没走 npm 就 `node <本目录>/agent-acta-server.mjs --ensure`）；
仍不行多半是 `node` 不在 PATH（`node -v` 确认）。

> **刷新时先看到一个会呼吸的绿方块 +「正在加载 AgentActa…」是正常的**：那是页面在等 `vendor/` 下的
> vue / element-plus 加载完（本机一闪而过）。**超过 8 秒**它会定格成灰色方块、文字变红写着
> 「页面没加载起来 —— …（多半是 /vendor 下的脚本没取到）」——真看到这句就按 F12 看控制台的 404，
> 再刷一次通常就好。（这段占位只存在于 Vue 挂载之前，挂载完自动消失。）

> **首扫期间页面不再「重连中…」**：服务一监听端口就先放行就绪闸门（旧索引数据立刻可查），
> 首扫拆成一小片一小片跑、每片之间让出事件循环，进度通过 SSE 的 `scanning` 事件推给页面。
> 所以首屏立刻就有内容，右上角显示**「扫描中 N/M（当前 agent）」**，扫完自动变成「实时更新 · Ns」；
> 列表一时为空时写的是「正在扫描…（N/M）」，不是「暂无匹配的请求记录」。
> 本机实测（约 4700 条）：从端口监听到页面连上 SSE ≈0.15~0.2s、看到首批数据 ≈0.2s，
> 首扫整轮 ≈4.2s、热启动（有索引）≈0.9s。慢只影响「N/M 走到头」的时间，不影响能不能看、能不能点。

**codex 的「用户输入」那一栏一直是空的**
已经修了（1.8.2 起）：Codex Desktop 的较新会话把用户输入写在 `event_msg` / `item_completed` 里，
而不是老的 `event_msg` / `user_message`，早先只认后者。**两版 `cli_version` 相同也可能是不同写法**，
所以是按事件形状认、不按版本号认，两种形态并存。看到这个症状先确认服务是新版；
仍是空的就把那份 rollout 发给开发（判断口径见 `LOGFORMATS.md` 的 codex 一节）。
注意这类会话里**轮次、token、耗时、AI 输出都是正常的**，只有用户输入这一格塌了，别误判成整条记录坏了。

**某个 agent 一直是 0 条**
打开侧栏「环境诊断」（或 `curl http://127.0.0.1:14570/api/diagnose`）：它逐个列出每个候选 agent 的每条候选路径，
以及没认出来时该目录里长什么样。三种判定要分清——**已接入**是正常；**目录在但未识别**说明日志就在本机、
只是还没写解析器（照着它给出的路径补一个）；**已由 xxx 接入**是同一份目录被另一个 agent 接了，不是故障。

**trae 看不到 token / AI 正文 / 逐次调用**
这是回退态：库没读到（没配 `traeKey`、密钥不对、或库正在被重写），服务退回了 `renderer.log`（只有事件骨架）。
诊断页会写明原因；按「Trae 的 SQLCipher 库」一节抓一次密钥（每台机器各自一把），配好后 trae 立刻读库、卡片变完整。

**侧栏写着有几十条，点进去却是空的 / 「都早于当前加载的窗口」**
以前会这样，现在不会了：**窗口跟着你选的东西走**——「2000 条/页」在选中某个 agent 或某个项目时，
指的是**它自己的最近 2000 条**，而不是「全局最近 2000 条里属于它的那些」。
所以停更的 agent（比如停在 8 月的 gemini）、只留旧日志的项目照样点进去就有内容。清空筛选（或点侧栏「全部」）即恢复全局窗口。

> 老日志「整组落在窗口外」的那种提示已经彻底删掉了——列表为空 = 真的没有，不再有第二种含义。
> 选 agent 与选项目可以叠加（两个都选 = 同时满足）。

**项目下拉里出现了「（N 种写法）」**
不是脏数据：同一个项目的路径被不同 agent 写成了不同样子（大小写盘符、盘符与分隔符退化成 `-` 的 slug），
下拉按「去掉所有非字母数字后是否相同」把它们并成了一项，显示名取**条目最多**的那个写法，鼠标悬停可看全部写法。
点这一项 = 选中该项目的**所有写法**。卡片页脚的路径仍是各家写进去的原样，方便排查。

**重启后要不要全量重扫**
不会。带增量偏移的格式（atomcode/claude/codex/codearts/codebuddy/workbuddy）会把偏移持久化，重启只读新增部分。
gemini 与 cursor 例外：它们按 `{mtime,size}` 签名判断要不要重解析（没变就跳过整个目录）。
gemini 是整文件重写、没有偏移语义；cursor 是追加式但「后到的 assistant 行会挂到当前那一轮上」，
用增量偏移极易把最后几轮算重，而单份转录只有几十 KB，整份重读更可靠。

**atomcode 的卡片写着「N 次 LLM」，点开却没有调用明细**
正常，不是坏了：那份逐次账在 **datalog** 里，而它**默认关闭**（`~/.atomcode/config.toml` 的 `[datalog]`，
键是 `enabled` 和 `dir`；本机实测这个 `dir` 可以是别的盘）。没开、或者这一轮早于开启时间，
都只有轮级汇总——详情里会直接写一行说明是哪种。面板不去改你的配置：想开自己开，
开完**只对新轮生效**（旧的不会补写）。

**codebuddy 某一轮的 token 比它自己记的少**
个别轮次里 `turn-metrics.tokenDelta` 会大于该轮所有已落盘调用的用量之和（全量抽样约 62/431 轮）——
大概是有些调用没写进会话文件。面板报的是**可核对的逐次调用之和**，`turn-metrics` 只用来取轮级耗时。

**验 hook 时 `atomcode hooks test agent-acta | grep …` 卡住不返回**
不是 hook 卡了，是**管道卡了**：服务子进程是 `detached` 被拉起来的，它会把 hook 进程 stdout 管道的写端一直攥着，
于是任何等 EOF 的消费者（`| grep`、`| tail`、命令替换）都要等到服务退出为止——而服务默认是**永不退出**的（空闲自停需手动开）。
把 hook 输出**重定向到文件**再看即可，本机实测 0.8s 返回、`Duration 357ms / SUCCESS`：

```bash
atomcode hooks test agent-acta > /tmp/hook.txt 2>&1; grep -E "Duration|Status" /tmp/hook.txt
```

真正要看的是「服务有没有被拉起来」，直接跑 hook 那条命令再探端口最实在：

```bash
agentacta --stop && node <本目录>/agent-acta-server.mjs --ensure && curl http://127.0.0.1:14570/api/ping
```

**端口被占**
服务自身检测到 `EADDRINUSE` 会静默退出（幂等），不会起两个实例。

**想把它停掉**
`agentacta --stop`。服务本身没有常驻控制通道，这是唯一的停止入口：先 POST `/api/shutdown`
（会落盘索引再退，本机实测 ~0.3s），老版本实例没有这个接口，才退化为按监听 pid 强杀（约 5s）。
不想手动停就开「空闲自停」，或干脆让它挂着——它只读文件，不占 CPU。

> ⚠️ 实测补齐：`/api/shutdown` **不保证进程立刻退干净**。曾出现 4 个残留进程继续占着端口，
> 下一次启动时被它们挡下（日志写「端口 X 上的服务是另一版…本次未启动」）并**连到旧实例**——
> 而旧实例跑的是旧代码，于是「新接口 404、新字段 undefined」全都冒出来，排查时很容易得出相反结论。
> 判断端口上到底跑的是哪一版，一律以 `agentacta --where` / `GET /api/version` 的 `build` 指纹为准。

**改了源码，刷新页面却没变化**
先确认「端口上跑的到底是哪一份」——`agentacta --where` 打印的是 **`agentacta` 这条命令**会用哪一份，
而服务也可能是被 hook 直接拉起的**源码**那份（本机就是这样：`~/.claude/settings.json` 里的 hook 是
`node "F:/centos/AgentActa/agent-acta/agent-acta-server.mjs" --ensure`，
服务脚本内容一变就把在跑的重启成源码版）。判据取进程命令行，或比对 `GET /api/version` 的 `build`
与两份脚本各自的 SHA1。

服务只从**自己脚本所在的目录**读 `agent-acta-page.html`、`page/`（页面拆出的 `style.css` 与各 `*.js`，2026-09-21 R25 批 0 起）和 `vendor/`，所以「服务跑哪份，页面就是哪份」。
反过来：**改页面（含 `page/` 下的文件）只要刷新浏览器**（都是每个请求现读、`no-store`），**改服务端才需要重启**。
⚠️ 只改了 `page/` 下的文件时 `build` 指纹**不变**（BUILD 只哈希服务脚本），页面顶部不会立刻报版本不一致；
新开的标签页会拿到新文件，**开着的旧标签页等 SSE 重连时才会出现「页面文件更新过…刷新一下即可」的红条**（比对的是第二枚指纹 `pageBuild`）。

⚠️ 两个容易踩的坑：
- `agentacta` 这个 npm shim 指向**全局安装副本**（`%APPDATA%\npm\node_modules\agent-acta\`，真拷贝）。
  端口上跑的若是源码那份，**单独执行 `agentacta --ensure` 会把服务换成旧副本**（版本号可能一样，
  `build` 指纹不同，于是「新接口 404、新字段 undefined」一起冒出来）。要重启就统一走源码：
  `node <源码目录>/agent-acta-server.mjs --ensure`；或先 `agentacta --stop`，再用同一条源码命令起来。
- 想让全局装成软链、改完即时生效：`npm i -g <源码目录>`（等价 `npm link`，不留副本）；
  发版给别人则用 `npm pack --pack-destination ../dist` + `npm i -g ./../dist/<新包>.tgz`
  （落点固定在**仓库外**的同级 `../dist` —— `test/pack-smoke.mjs` 找的就是那里，`.gitignore` 也把
  仓库内的 `dist/` 挡了；别在仓库里打包。装的时候那个路径**必须带 `./`**，否则 npm 把它当 git 地址去 ssh 拉）。

**「按会话浏览」里有的会话没有时间轴**
正常，不是解析漏了 —— 但**原因不是「这些 agent 的日志里没有时间戳」**（早先这么写过，是错的）：
claude / codebuddy / gemini 的日志里**就有**逐行时间戳，解析器也**已经**拿它算出了每次 LLM 调用的真实耗时，
只是**算完没留成一条事件流**。逐事件流水目前只有 dsh / zcode / trae 的解析器做了保留：dsh 的原始事件流里本来就有
`step/start|end`、`assistant/message.stream[]` 的逐块时间戳、`tool/call` → `tool/result` 的起止；
zcode 则是 `model_usage` / `tool_usage` 表里本来就记着每次调用的真实起止（含 TTFT）；
trae 走库里的开轮/收轮与 `timing`（工具真实起止），但 llm 事件源头没有流式分段，dur 恒 0。
其余 agent 的会话在详情顶部会有一条说明，轮次退回「LLM 调用明细 + 工具调用」两块渲染
（**codex / kimi 连逐次调用耗时都拿不到**，时间列才显示 `—`）。判断依据是 `/api/sessions` 返回的
`hasTimeline`（服务端算的，本质是一份**能力名单** `EVENT_AGENTS`），页面不硬编码 agent 名单 ——
将来别的 agent 补上 `events` 会自动生效（页面另有一道自纠正：真加载到 `events` 就不显示那条说明）。

**想用 chrome-devtools MCP 量页面 DOM / 点控件，但连不上浏览器**
先确认浏览器那边开着**远程调试服务**：Chrome 地址栏进 `chrome://inspect/#remote-debugging`，
把里面的 remote debugging server 打开（Chrome 144+ 才有这个开关；`chrome-devtools-mcp --autoConnect` 依赖它）。
只给 Chrome 加 `--remote-debugging-port` 启动参数**不是**这个开关，是两回事。
没开时 MCP 的 `new_page` / `evaluate_script` 会连不上，而页面本身是好的——
`curl http://127.0.0.1:14570/` 能拿到 HTML 就说明服务侧没问题。
