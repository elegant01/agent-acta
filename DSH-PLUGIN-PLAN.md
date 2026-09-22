# AgentActa 插件化改造方案（做成 DSH 插件）

> 结论先行：**可以做成 DSH 插件，但这是一次"独立 HTTP 应用 → 宿主内插件"的架构改造，不是改个包名就能装。**
> 本文档记录调研结论、改造路径、代价与决策点。先看「结论」「风险与门槛」两节即可。
>
> **2026 更新**：已通过真实第三方插件 `dsh-codebuddy-cli`（GitHub）验证 DSH 插件标准骨架与
> **HTTP 路由托管方式（`ctx.webServer.register`）**。此前结论里"UI 挂载/路由托管是最大未知"这一条
> 已基本确认可行，见 §4、§7。
>
> **2026-09-22 门禁复核**：宿主提供插件全局面板入口 —— **面板可见性成立、价值「高」确立**。
> 但"UI 走独立面板页"的假设被修正为"插件注册中心栏面板 + iframe 垫片壳"（§3.2 硬约束 2、§7.0）。
> 同时「老入口零改动」修正为「**行为不变** + 一次评审过的 `startCore` 抽取」，守卫由内容指纹改行为冒烟 + 路由表一致性（§6）。
> 评审意见与门禁核验记录见 `DSH-PLUGIN-REVIEW.md`。

---

## 1. 你问我答：到底是什么

你说的"做成 DSH 的插件"，目标已确认为**完整插件化改造**（不是内嵌 webview、不是换打开方式）。

> **硬性承诺（钉进本方案，不可破坏）：**
> 改造只**新增**插件入口这一层壳，**绝对不改动**老 CLI 入口 `agent-acta-server.mjs`
> 及其支撑的每个命令（`agentacta` / `--ensure` / `--open` / `--client` / `--stop` / `--status` 等）、
> 每个 HTTP 路由（`/api/*`、`/page/*`、`/vendor/*`）与每个页面文件（Vue3 面板）。
> 老命令通过回归测试持续守卫——任何改动若破坏它们，测试即红灯，不并入主分支。
> 详见 §3.2「两条硬约束」与 §6「验收守卫」。

- **DSH 插件 = 标准 Cordis 插件**。DeepSeek Harness（`@deepseek-ai/dsh`）整套就是基于 Koishi 系
  `@deepseek-ai/cordis` 插件架构组装（`resources\app\package.json` 里 `@deepseek-ai/dsh-*` 全是 Cordis 插件）。
  插件是**一个 npm 包**，`main` 导出一个接受 `ctx` 的加载函数，被宿主加载进 DSH 进程。
- DSH 有成熟的**社区插件市场**（`dsh-community-market` + `dshmarket`），合法来源只有两类：
  **npm 包**或 **GitHub 仓库 + commit**（`node_modules\dsh-community-market\lib\contracts\identity.js`），
  市场给出的安装提示形如 `dsh plugin add --save-exact <包名>@<版本>`。
- 所以"做成插件"落地路径 = **把 agent-acta 改造成一个定义良好、可安装的 Cordis/npm 插件包**。

---

## 2. 现状差距（agent-acta 现在是什么，缺什么）

读了 `agent-acta-server.mjs`（3378 行单文件）与 `package.json`：

| 维度 | 现在 | 插件需要 | 差距 |
|---|---|---|---|
| 形态 | 独立全职工 HTTP 服务（自建 `http` server、自管理扫描循环与生命周期） | Cordis 插件：`main` 导出 `(ctx)=>void`，挂 `ctx.onReady`/`ctx.ondispose` | **大**：要重接生命周期 |
| 入口 | `#!/usr/bin/env node` CLI + 一堆自定义 flag | `main` 导出函数，走 DSH 宿主 | **重写入口** |
| 数据/端口 | 独占 `127.0.0.1:14570` | 由宿主托管路由/端口 | 需确认 DSH 宿主是否提供 web 路由挂载 |
| UI | 自持 `agent-acta-page.html` + SSE 独立端点 | 需挂进 DSH UI（桌面端） | **最大的未知**，见 §4 |
| 打包 | `package.json` `private:true`，`files` 只含运行文件 | 合法可安装包（`main`/`exports`/非私有/依赖收编） | 中 |

**好消息**：价值主体——`parsers/`（19 家 agent 解析器）、`archive.mjs`、SSE 推送逻辑、页面文件——是**纯逻辑/纯静态**，
基本可整体搬迁，与宿主无关。改造核心在"外层壳"：入口、生命周期、依赖收编、UI 挂载。

---

## 3. 改造路径（建议分四步）

### 3.0 边界决策：插件要保哪种能力范围？
- **方案 A（推荐起点）**：插件版 = **只读旁路服务**，复用现有 parsers + archive，起一个宿主内 HTTP 端点服务，UI 保持自渲染或走宿主代理。
- **方案 B（完整拥抱）**：把 dsh 等各家的解析直接整合进 DSH 自己的会话体系，与 DSH 原生 token/上下文统计打通。工作量大，跨版本维护成本高。

先做 A，A 失败/不满足再评估 B。

### 3.1 工程化改造为可打包 npm 包
- `package.json`：去 `private`、加 `main`/`exports`、收编 `dependencies`、`files` 纳入所需文件；名字改为 scoped 插件名（如 `@<你>/agent-acta-dsh`）。
- 外部库检查：agent-acta 依赖越少越好；确认 `engines.node` 与 DSH 宿主（`^22.19 || >=24`）兼容。

### 3.2 生命周期对接（核心改动集于一处）+ 硬约束

**改造总原则：只新增插件壳这一层，老路径行为不变。**

> **ⓘ 2026-09-22 门禁复核**：本方案的「UI 挂载」与「老入口零改动」两处此前写法有误，业经评审（`DSH-PLUGIN-REVIEW.md`）与宿主源码复核修正，改动集中在本节与 §5/§6 —— 详见 §7.2 修正对照。

- **硬约束 1 —— 老 CLI 入口与命令「行为不变」（2026-09-22 由「零改动/字节不变」修正）**：
  `agent-acta-server.mjs` 及其全部 CLI 处理与 `agentacta` / `--ensure` / `--open` / `--client` / `--stop` / `--status` / `--archive` / `--doctor`
  等命令的**对外行为**一律不变。但**「内容指纹不变」不是正确的不变量**——`agent-acta-server.mjs` 是顶层直接起服务的
  （顶层读 `process.argv`/env、顶层 `http.createServer` + `server.listen`，见 `:81/:135/:2328/:3521`），
  插件壳一旦 `import` 它就会在 DSH 进程里再起一个 14570 服务 / 撞 EADDRINUSE 走 `process.exit` / 用宿主 argv 跑 CLI 分发。
  **改法**：明确允许一次评审过的抽取提交 —— 把「起服务/监听端口」抽成 `core.mjs` 的 `startCore(opts)`，
  `agent-acta-server.mjs` 退化为薄入口调用它（行为保持型重构，不破坏老命令）。守卫对应改「行为冒烟 + 路由表一致性」，见 §6。
- **硬约束 2 —— Vue3 面板「本体零重写」+ 插件含最小客户端垫片（2026-09-22 修正）**：
  `agent-acta-page.html`、`page/*.js`、`widget/*`、`vendor/*` 以及 `/api/*`、`/page/*`、`/vendor/*` 的路由逻辑**保留原样**。
  （说明：agent-acta 面板是 **Vue3 运行时 + Element Plus** 的独立页面，非工程化 Vue3、非 React。
  宿主**没有**「打开一个任意 URL」的 API，面板必须由插件**自己注册并渲染** → 插件包需新增一个**最小客户端（React）垫片**：
  `sidebar.panellist` + `main` keyed 各注册一条，面板组件就是一个 `<iframe src="/page/agent-acta-page.html">` 的壳
  （同源，`/api/*` 与 SSE 原样可用）。所以「**面板本体零重写**」成立，但「**整个插件零 React**」不成立、UI 工作量≠0。）
- **主决策（2026-09-22 从 §3.2 内部矛盾上提，必须先定，因为 §5/§6 估算都依赖它）**——
  「抽 `startCore()` 双方共用」vs「最小改动、插件壳重复少量装配代码、老入口不动」**必须二选一，不是并列**：
  - **方案甲（推荐，评审支持）**：抽 `startCore(opts)`，老 CLI 与插件壳**各自调用**；一次评审过的抽取提交，守卫用「行为冒烟 + 路由表一致性」。
    治本，避免「必然腐烂的 fork」，但需要一次重构老入口风险动作，老命令必须靠冒烟守住。
  - **方案乙（最小改动）**：不动 `agent-acta-server.mjs`，插件壳另写装配代码，复用 `parsers/`、`archive.mjs` 与页面/静态托管。
    表面上「老入口零改动」，但**装配层不是薄壳**（请求分派、SSE 扇出、扫描循环、归档定时、空闲自停、pid/版本仲裁都要重写），
    且 `agent-acta-server.mjs` 一旦 import 仍有上述 argv/EADDRINUSE 问题 → **方案乙不成立**，除非走「宿主拦截」另一条思路（见 §3.4b）。
  - **结论选甲**。因此需要**一次评审过的 `startCore` 抽取**。

- 端口/宿主路由：插件走 `webServer.register`（已证可行），老 CLI 继续自占 14570，二者互不干扰。见「双载体争用」§3.3 补充。

### 3.3 配置与数据
- `~/.agent-acta/`（config/index/archive）可保留原样，插件读取同一份，兼容旧数据。
- DSH 的插件配置走 Cordis schema（`Config`），可把 `port`、`enabled rests` 等暴露为插件配置项。
- **双载体争用（2026-09-22 补）**：老 CLI 服务开着 + DSH 又装插件 → 同一份 `~/.agent-acta/` 被两个进程同时扫日志/写归档。
  必须**写死一条规则**：插件启动时探 14570 / 读 pid 文件，发现老服务在跑则**只挂代理路由、不自己起扫描与归档**（幂等合并不足以成为答案）。

### 3.4 分发与安装
- 二选一：
  - **私有/本地安装**：把包发到 npm（或自建源），用 `dsh plugin add` 安装；
  - **走社区市场**：接 `dsh-community-market` 的 catalog 源（需一个 `https://…/v1/plugins` HTTPS 端点 + catalog 清单）。
- **需先确认**：当前桌面 Beta 版 host 是否开放"本地路径/离线安装"入口（否则只能走 npm/市场）。见 §6。

---

## 4. 最大的未知与风险（诚实告知，已部分缓解）

1. **路由托管 / HTTP 端点**（原风险最高）→ **已确认可行**：真实插件 `dsh-codebuddy-cli` 用
   `ctx.webServer.register({ kind: 'exact', path, handler })` 向 DSH 宿主**注册同源 HTTP 路由**（见 §7），
   宿主负责监听与安全闸（loopback 校验）；插件不再自占 14570 端口。agent-acta 的
   扫描循环、内存索引、SSE 广播、archive 定时任务都可在这个宿主进程内跑，只把"起 http server"
   换成"挂到 `webServer`"。**SSE 是否走 `webServer` 的同一通道、还是需额外确认支持**——这是剩下要核实的点。
2. **UI 面板挂载（2026-09-22 复核修正）**：宿主**提供**插件专用全局面板入口
   （`sidebar.panellist` + `main` keyed slot + `ctx.layout.selectPanel`，见 §7.1），**但不提供「打开任意 URL / 新 Tab」API**。
   agent-acta 现有 UI 是独立 HTML 页 + 自带页内交互，不 React：**正确做法**是插件注册一个中心栏面板，
   面板组件是一个 `<iframe src="/page/agent-acta-page.html">` 的壳（同源，`/api/*` 与 SSE 原样可用）。
   因此「把整个面板搬进 DSH UI」无需把 15 个页面组件重写成 React，但**要新增一个最小客户端（React）垫片 + 一套客户端构建步骤**，
   UI 工作量≠0，见 §3.2 硬约束 2 与 §5。
3. **版本演进成本**：Cordis/DSH 接口若变，插件要跟着升（目标即 0.1.2+ / 0.1.5+ 两代宿主，与 `dsh-codebuddy-cli` 相同）；agent-acta 自己 19 家解析器的 PARSER_REV 约定保持独立，互不牵连（相对安全）。
4. **维护归属**：插件化后 2.7.0 老的单体命令（`agentacta --open` 等）与插件版并存会产生双代码路径，需要定"谁为主"。
5. **`/api/shutdown` 与 `/api/client` 的载体风险（2026-09-22 评审补，原方案未提）**：`/api/shutdown` 调 `shutdown()`（原义=退出进程，
   `:2336-2342`）若被原样搬进宿主，同源面板一次误触就会**把用户的 DSH 杀掉**；`/api/client` 在宿主进程内 `spawn` 指向 `PORT` 的
   Electron 壳（`:2345-2353`、`runClient()` 在 `:3038`，env 传 `AGENT_LOG_PORT`），宿主下要么诡异地用、要么直接坏。
   这类「本进程独占端口 + 可随时退出」的生命周期语义在宿主内**整体不成立**（`checkIdle` 空闲自停、pid 文件、EADDRINUSE 版本仲裁、
    `/api/version` build 指纹仲裁同理）——必须在装配层载体适配与安全闸重做，不是"零改动"。
6. **分发决策（2026-09-22 补）**：`package.json` 现在 `private:true`、`license: UNLICENSED`、`engines.node >=22.5`。
   要变可安装包需确认：愿意 npm 公开发布（本项目是内部工具）还是 GitHub pin-commit 安装（市场契约要 pin 40 位 commit，
   每次更新走一次 commit/tag 流程，见 §7.6）。
7. **客户端构建步骤（2026-09-22 门禁补）**：本项目是零构建纯 `.mjs`，无 `build` 脚本、无 devDependencies；`main` 建议直接用纯 ESM `.mjs`
   （别为了抄范本引入 tsc/tsup），但客户端垫片是 React 组件、不能裸 `.mjs` 喂给宿主 → 需**新增一套客户端构建链**，纯新增工程负担。

---

## 5. 工作量与大致收敛域（估，2026-09-22 门禁复核修正）

> ⚠️ 下列估值为**粗略量级**，且区分「**最小验证**（跑通读数据）」与「**可交付**（能装进 DSH 正常用）」两档。
> 此前的「~1 个开发日」容易被读成可交付承诺，实际上那是**最小验证**的估。

- **最小验证（跑通读数据）**：抽出 `startCore` + 用 `webServer` 挂现有 `/api/*` 读数据 + 一个 iframe 垫片壳：
  **中，~1 个开发日量级**。复用现有 parsers/archive，路由挂载已验证可行。
- **可交付（真能装进 DSH 正常用）**：在最小验证之上还要补齐——生命周期语义重设计（`/api/shutdown`/`/api/client`/`checkIdle`/pid 适配与安全闸）、
  双载体争用规则、全部 24 条 `/api/*` 逐条 exact 注册 + `/page/*` + `/vendor/*` prefix + SSE 扇出、客户端 React 垫片 + 一套客户端构建链、
  打包分发决策（npm 公开 vs GitHub pin-commit）、验收守卫改造：
  **中–高**。不是「跑通读数据」而已。
- **UI**（2026-09-22 修正）：保留 Vue3 独立面板，**面板本体零重写**——但**不是**「UI 工作量≈0」。
  需在插件里把 `/page/*`、`/vendor/*`、`agent-acta-page.html` 以 **`prefix` 各一条**挂到宿主 `webServer`、`/api/*`+SSE 挂好，
  **外加一个最小客户端（React）垫片**（`sidebar.panellist` + `main` keyed 注册 + `<iframe>` 壳）与一套客户端构建步骤。

---

## 6. 下一步行动与验收守卫
1. **（✅ 已核实 / 2026）** `ctx.webServer.register` **完全支持 SSE 流式响应**：
   - 宿主 HTTP 服务器 = 原生 `node:http` `createServer`，`route.handler(req,res)` 直接持有响应所有权（`dsh-host-webserver\lib\index.js`），不拦截不改写流；gzip 中间件显式排除 `text/event-stream`；README 写明「SSE 均保持不变」。
   - **官方范本**：DSH 自带插件 `@deepseek-ai/dsh-client-hmr` 就在 `webServer` 上开 SSE 通道
     （`/plugins/events`，`res.writeHead(200, {'content-type':'text/event-stream', ...})` + `connections` 集合持续 `res.write`）——
     与 agent-acta `/api/events` SSE 完全同构。后者可直接照搬。
   - 结论：agent-acta 的 `/api/*` 与 `/api/events`（SSE）都能直接挂到宿主 `webServer`，不再自占 14570 端口。
2. **（✅ 已核实 / 2026）桌面安装入口**：`dsh plugin --profile desktop add <npm 包 或 github:owner/repo>`（Web/Desktop 同机制），GitHub 与 npm 均可，无需自建市场。
3. **（✅ 已核实 / 2026-09-22 门禁）面板可见性**：宿主提供插件全局面板入口（`sidebar.panellist` + `main` keyed slot + `ctx.layout.selectPanel`），
   **面板可见性成立、价值「高」确立**。但宿主**不提供「打开任意 URL」API** → 选「插件注册中心栏面板 + 面板组件为 iframe 承载 `/page/agent-acta-page.html`」。
   → 需新增最小客户端（React）垫片 + 一套客户端构建步骤（见 §3.2 硬约束 2、§4、§5）。
4. **验收守卫（保证老命令「行为不变」的落地机制，2026-09-22 由「字节指纹」修正）**——每轮构建/合并前必跑：
   - `node test/pack-smoke.mjs`（已有的打包冒烟，覆盖老服务能起、各 API 通）。
   - 新增 `test/legacy-cli-guard.mjs`：**不再用内容指纹**（会把唯一正确做法——抽 `startCore`——标红），改两条真能防事的断言：
     a) 老命令冒烟：`agent-acta-server.mjs` `--ensure / --status / --open / --client（占位）` + 既有 `pack-smoke.mjs` 全绿；
     b) **路由表一致性**：插件注册的路由集合 ≡ `core.mjs` 导出的路由集合，逐条比对（比指纹更能防「插件悄悄少挂一个 API」）。
   - 老 CLI 冒烟通过 = 老命令行为未变；测试红灯 = 禁止并主分支，回退本次改动。
5. **按决策出实施单**（遵守 §3.2 两条硬约束），再动手。

---

## 7. 参考实例：dsh-codebuddy-cli 插件骨架（已从 GitHub 核验）

> **ⓘ 门禁复核（2026-09-22）**：DSH 宿主确实提供了一个**专门给插件用的全局面板入口**，但形态**不是**本方案早先假设的「打开独立面板页 / 新 Tab」，
> 而是「插件自己注册一个中心栏面板组件」。这决定了本节 §7.5 及 §3.2/§4.2/§5 对 UI 的写法都要修正。详见下方 §7.0。

### 7.0 门禁复核：插件面板可见性（2026-09-22 已执行，结论「通过」）

**问题**：插件载体下用户怎么在 DSH 里看到面板？（评审致命点 A）

**结论：✅ 通过。** 宿主提供插件专用全局面板入口，价值「高」确立。证据：

- 官方文档 `dsh-client-ui-sidebar/README.zh.md`「全局面板入口」明说这是插件的扩展点：插件在 root 作用域的
  `sidebar.panellist` list 注册图标组件（`id`/`order`/`label`），同一个 `id` 寻址布局中 root 作用域 `main` keyed slot 的组件。
- `dsh-client-ui-sidebar/lib/client.js`：侧栏面板列表从 `ctx.slots.entriesOfSlot("sidebar.panellist")` 动态派生，**无硬编码**；
  点行 `ctx.layout.selectPanel(id)` 切面板。
- `dsh-client-ui-layout/lib/client.js`：中间栏 `renderSlot("main", {}, { entryKey: activePanelId })` 按 `key` 渲染对应面板。
- `dsh-client-ui-conversation/lib/client.js`：官方插件即用 `slots.inject("main", … register({ key: 'conversation' }, …))` 注册 keyed 面板。

**与本方案硬约束 2 的关系（这是门禁带出的新问题）**：宿主**没有**「打开一个任意 URL」的 API → 「插件只迁服务端、DSH 打开独立面板页」不成立。
插件包必须新增一个**客户端半包**：`sidebar.panellist` + `main` keyed 各注册一条 + 一个图标/面板组件（面板本体就是一个
`<iframe src="/page/agent-acta-page.html">` 的壳，同源复用 `/api/*` 与 SSE）→ 需新增一套客户端构建步骤。
故硬约束 2 已改写为「**面板本体零重写（iframe 承载）；插件额外含一个最小客户端垫片**」（§3.2）。

**顺带证实的路由语义（可直接写进装配层）**：
- `prefix` kind 支持 → `/page/*`、`/vendor/*` 各注册一条前缀即可，不必给 52 个 vendor 文件逐个注册。
- `/api/*` 要**逐条注册 `exact`**，不要注册 `/api` 前缀 —— 重复的 `(kind, path)` 会 **throw**，注册失败会让插件整个加载不起来。
- 匹配序是「exact 表 → 最长前缀 → fallback」；SPA 兜底席位网红 `registerFallback` 由 `dsh-host-frontend-static` 持有，
  → 插件路由稳定优先于 DSH 自己的前端 SPA，不存在被 SPA 吞掉的风险。
- api-gateway 只用 `registerUpgrade` 占 `/api/remote.mux`（WebSocket），**没有**注册任何 `/api` HTTP 路由 → 现有 24 条路由路径不与宿主冲突。
  这类「本进程独占端口 + 可随时退出」等生命周期语义需要重设计（§3.3 双载体争用 / §4 风险 5 / §5）。

真实第三方插件 [fu827707013/dsh-codebuddy-cli](https://github.com/fu827707013/dsh-codebuddy-cli)
(MIT)，v0.2.1，面向 DSH 0.1.2+ / 0.1.5 两代宿主。这是 agent-acta 改造的直接范本：

### 7.1 package.json 关键字段
- `engines.node: "^22.19.0 || >=24.0.0"`（与宿主对齐）；`type: module`；`main`/`types`/`exports`。
- **`dsh.bundle.patch: "./cordis.patch.yml"`**：把插件已存在的行插入宿主 profile 的 bundle 层。
- **`dsh.client.inject`**：列出插件浏览器端依赖的 DSH 客户端包（`dsh-client-ui-settings-plugins`、`dsh-client-ui-conversation` 等）；`dsh.client.external` 声明不打包的依赖；`dsh.client.platform: "web"`。
- **`peerDependencies`** 列宿主服务包（`@deepseek-ai/cordis`、`dsh-llm`、`dsh-host-webserver`、`dsh-settings` 等）+ 自己用的运行时（react）。

### 7.2 cordis.patch.yml（把插件注册进宿主层）
```yaml
- insert:
    - id: llm-codebuddy-cli
      name: dsh-codebuddy-cli
```

### 7.3 服务端入口 src/index.ts（`apply(ctx, config)`）
- `export const name` / `export const inject = ['llm']`（声明依赖的宿主服务）。
- `Config` 用 `@deepseek-ai/schemastery` 定义插件配置项。
- `apply(ctx, config)` 内：
  - `ctx.inject(['webServer'], webCtx => registerXxxStatusRoute(webCtx, deps))` —— 挂 HTTP 路由（**可选，headless 无浏览器也不崩**）。
  - `ctx.inject(['settings'], ...)` —— 挂设置卡片，暴露可编辑配置。
  - `ctx.effect(() => () => { disposed })` —— 生命周期清理。
  - 注册 provider / 服务走 `ctx.llm.registerAdapter(...)` 等宿主 service。

### 7.4 路由托管 src/web-status.ts
```ts
ctx.webServer.register({ kind: 'exact', path: '/api/xxx', handler: (req,res)=>... })
```
- 宿主统一监听；插件只注册**同源 loopback** 路由，并做 `hostIsLoopback/originIsLoopback` 安全闸。
- 这就是 agent-acta 现有 `GET /api/*`、`/api/events`(SSE) 可直接对接的宿主口。
- 状态/列表接口用 UTF-8 JSON；写操作校验 origin + content-type。

### 7.5 浏览器端 src/client/index.tsx（React 组件挂 slot）
- `export const name` / `export const inject = ['slots','locale']`。
- `ctx.slots.inject('settings.plugin.item', () => ctx.slots.register({...}, XxxCard))`。
- `ctx.slots.inject('conversation.composer.dock', ...)` 往输入区分条/统计条挂 UI。
- 整段套 try/catch：slot API 破坏时降级为 `console.error`，不拖垮 DSH 加载。
- **agent-acta 现有页面是纯 HTML+SSE，非 React** —— 但宿主不提供「打开任意 URL」API，
  面板必须**插件自己注册渲染**（见 §3.2 硬约束 2、§7 门禁复核）：面板组件做成一个 `<iframe src="/page/agent-acta-page.html">` 的壳
  （同源，`/api/*` 与 SSE 原样可用），外面套几十行最小 React 垫片（`sidebar.panellist` + `main` keyed），而非把页面搬进宿主。

### 7.6 安装命令（README 证实）
```sh
dsh plugin --profile web add github:fu827707013/dsh-codebuddy-cli
dsh plugin --profile desktop add <包名>
```
- GitHub 安装 = `github:owner/repo`（市场契约要求 pin commit，见 `identity.js`）；npm 安装 = 直接包名。
- 这确认了「本地/离线安装 vs 市场」的答案：**GitHub 与 npm 都可装**，无需自建市场 catalog。

---

## 变更记录
- 2026 首次成文：确认"可做成、需改造、UI 挂载待调研"。
- 2026 更新：核验 `dsh-codebuddy-cli` 实例，确认插件标准骨架 + `webServer` 路由托管可行；UI 用独立页+SSE 的低成本退路成立；安装走 `dsh plugin add`（GitHub/npm）。
- 2026 二次核验：确认 `ctx.webServer.register` **完全支持 SSE**（官方 `dsh-client-hmr` 即为 webServer 上的 SSE 通道范本）；桌面安装入口确认走 `dsh plugin add`。两个"待核实"点均已闭环。
- 2026 决策固化：UI 保留 **Vue3 独立面板**，零 React 重写（§3.2 硬约束 2）；插件只迁服务端为宿主 webServer 托管。
- 2026 承诺固化：新增 **§3.2 两条硬约束**（老 CLI 入口/命令零改动、Vue3 面板与静态资源零改动）与 **§6 验收守卫**（`test/legacy-cli-guard.mjs` + 既有 `pack-smoke.mjs`，内容指纹 + CLI 冒烟），确保 `agentacta --client/--open` 及全部老命令完全不变。
- 2026-09-22 门禁复核修正（依据 `DSH-PLUGIN-REVIEW.md` §7）：宿主提供插件全局面板入口，但**不提供「打开任意 URL」API** →
  面板须插件自己注册渲染（`sidebar.panellist` + `main` keyed + iframe 垫片壳）。据此改写 §3.2 硬约束（①「零改动/字节不变」→「行为不变」+ 允许抽 `startCore`；②「插件只迁服务端」→「面板本体零重写 + 插件含最小客户端垫片」）、
  §3.3 加双载体争用规则、§4 加 `/api/shutdown`/`/api/client` 载体风险与分发决策 + 客户端构建步骤、§5 成本改中–高并区分最小验证/可交付、
  §6 验收守卫由「内容指纹」改「行为冒烟 + 路由表一致性」、新增 §7.0 门禁复核、§7.5 更新面板垫片写法。