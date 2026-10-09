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
  ⚠ **这条 2026-09-29 被真宿主实测推翻两处**：① prefix 注册不报错，但请求根本不进 handler（404、0 字节）；
  ② 那句「52 个 vendor 文件」是错的 —— 实际 `vendor/` **6 个** + `page/` 18 个 = **24 个**（我照着它推算过「68 条」，一并作废），
  清单已落 `test/routes.expected.json` 的 `assets` 段。
  ⚠③ 还有个更容易踩的点：非 `/api` 的 exact 在 **http 口上能通**（curl 实测 200），但从宿主页面里**不通** ——
  `dsh-app://app` 只把 `/api/*` 代理到 webServer。所以那 24 个静态文件必须挂进 `/api/…` 命名空间，
  并在递 HTML 时把 `/page/`、`/vendor/` 的引用前缀改掉；iframe 第一次黑屏就是这个原因（探针实测 `requests` 全空）。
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

## 8. 实施单（2026-09-29 宿主 asar 取证后）

> 取证方式：按 offset 直读 `E:\DeepSeek Harness\resources\app.asar`（未落盘任何临时文件）。归档根是 `dsh/`，
> 下文出处写作 `asar!dsh/node_modules/@deepseek-ai/<包>/<文件>:行`。四条待核点全部有出处，**没有一条是推测**。

### 8.0 本节推翻的四条原写法（修正对照，原文按快照留在原位、就地标注）

| 原写法 | 位置 | 现在的事实 |
|---|---|---|
| 「React 组件不能用裸 `.mjs` 直接喂给宿主 → 需**新增一套客户端构建链**，纯新增工程负担」 | §4.7、§5 UI 段、§6.3、REVIEW §216/§225/§366 | **不成立，免构建**。宿主的 `dsh-client-modules` 把插件 client **原样拼接**成普通 `<script>`（`asar!…/dsh-client-modules/lib/index.js:330` `buildComboScript` 只做字符串拼接；`:204` combo URL `??<id>/client.js`；`:479` 以 `kind:"script"` 注入，**不是 ESM**）。`react`/`react-dom`/`@deepseek-ai/cordis`/`dsh-client-*` 由 shell 侧 `staticModules` 浏览器模块表提供（`asar!…/dsh-web-frontend/dist/assets/index-Q6zc2uHV.js` @624231），插件用 `window.__ModuleLoader__.load({ id: 包名, factory(require){ const React = require('react'); … } })` 取用；官方模板就是手写纯 `.js` + `React.createElement`、**无 JSX**（`asar!…/dsh-agent-preset/skills/cordis-plugin-development/templates/decoration/client.js:1-22`）。⇒ §3.2 硬约束 2 里「整个插件零 React 不成立」仍成立（垫片是 React 组件），但**「要一套构建步骤」不成立**：垫片按模板手写 `.js`，`id` **必须等于包名**。 |
| 「需先确认桌面版是否开放本地路径/离线安装入口」（§3.4） | §3.4、§6.2 | **有本地入口**：`dsh plugin` 的参数**逐字转发给 pnpm**（`asar!…/dsh/lib/bin.js:115-116`），install-spec 认四态 `path`/`tarball`/`git`/`registry`（`…/dsh-plugin-manager/lib/types/install-spec.js:57-86`），其中 `path` 态**直读该目录的 `package.json`、不走网络**（`…/lib/index.js:317-321`，⚠ `:64` **拒相对路径**）。⇒ 用法 `dsh plugin --profile desktop add link:<绝对目录>` 或 `file:<绝对路径>/x.tgz`；**开发期自测不需要发包**。落盘位置 `C:\Users\4399\.dsh\profiles\desktop\{package.json,cordis.patch.yml,node_modules}`（profile 根 = `$DSH_HOME ?? ~/.dsh`，`…/dsh-app-boot/lib/index.js:524-526`）。 |
| 「`/api/*` 逐条 exact 注册即可，不与宿主冲突」 | §7.0 末、§3.2 | 路径**原样可达**（分派用原始 `req.url` pathname，不加前缀不改写，`…/dsh-host-webserver/lib/index.js:232`；匹配序 exact→最长前缀，`:323-332`）—— 这半边成立。但**`/api` 已被宿主以 `prefix` 占用**（`…/dsh-client-connection/lib/index.js:830-843`），且那条 prefix 带 **Host/Origin 信任闸**（`:205-218`）。我们注册的 exact 会**先于它命中 ⇒ 绕过宿主那道闸**，所以**同源/loopback 校验必须插件自己做**（现有 `badOrigin()` 正是这一步，见 §8.2 批 1）。 |
| 「路由回收要自写 `ctx.ondispose`」 | §3.2 做法 | `webServer.register` **返回 disposer**（`…/dsh-host-webserver/lib/index.js:177-184`；重复 `(kind,path)` 抛错）。宿主惯例是 `ctx.effect(() => ctx.webServer.register(...))` 自动回收（官方 `…/dsh-client-hmr/lib/index.js:140-143`）⇒ 照此写，别自己攒 unregister。 |

补一条现状：宿主内建 **Node 24.18.1** / Electron 44（`resources/runtime/versions.json`、`resources/version`），我们 `engines >=22.5` 无冲突；
且宿主侧**没有任何 `engines` 校验**（`@deepseek-ai/*/lib/index.js` grep `engines`/`nodeVersion` 零命中），但 `peerDependencies` 会按宿主版本做 semver 校验（`…/dsh-app-boot/lib/index.js:286-311`），不合规则要走 `dsh plugin allow-version <pkg@ver> --dsh-version <ver> --accept-risk`（`…/dsh/lib/plugin-DkYIj96-.js:27,43,77`）—— **peer 清单要照实装插件的口径写**（cordis `^4` + 若干 `dsh-*` + react `^18.2.0`）。

`package.json` 必需字段（按加载器读取点）：`type:"module"`、`exports["."]`、`exports["./client"]`（缺则 `…/dsh-client-modules/lib/index.js:719` **抛错**）、
`exports["./package.json"]`、`exports["./cordis.patch.yml"]`、`dsh.bundle.patch`（由 `…/dsh-app-boot/lib/index.js:491-497` 消费，字符串或数组）、
`dsh.client.platform` **必填**（`:65`），`inject`/`external`/`immediately` 可选（`:66-68`）。

### 8.1 载体模式：加第三种 `HOSTED`，不要复用 `LIB`

现在 `agent-acta-server.mjs` 只有一个开关 `LIB = !sameModule(process.argv[1], SELF_MODULE)`（`:140`），
它是**只读库模式**（MCP 用）：`saveHook` 变空函数（`:1482`）、`initSearch` 带 `readOnly`（`:2213`）、
`runCli()` 整体不跑（`:4896`）⇒ 连 `server.listen`（`:4871`）都不会发生。

插件要的是**第三种模式**：`HOSTED` = **写路径全开**（扫描循环、`saveIndex`、SSE 广播、归档定时、搜索增量），
但**这四样必须关**：① 自己 `listen` 端口；② pid 文件与 `EADDRINUSE` 版本仲裁；③ `checkIdle` 空闲自停（`:3476`、`:3485`）；
④ 会退出进程的两个路由 `/api/shutdown`、`/api/client`（§4.5 的载体风险）。

⇒ 直接 `import` 老文件走 `LIB` 是**错的**（会得到一个只读、不扫描落盘的服务），另写一套装配代码也是错的（§3.2 已判方案乙不成立）。
正确做法是把模式判据从布尔 `LIB` 改成三态 `MODE ∈ {cli, lib, hosted}`，`hosted` 与 `lib` 共用「不 listen / 不跑 CLI」那一支，
与 `cli` 共用「落盘 / 扫描 / 广播」那一支。**这一步是本条唯一动到老入口的重构**，行为保持，靠批 0 的守卫兜。

### 8.2 分批（每批单独可验、批 0 是批 1 的护栏）

> ⚠ **2026-09-30 状态**：批 0–4 **全部落地并真宿主验通**（批 0/1 = claude 侧 Step 0/1/2；批 2/3/4 = 插件侧，提交从 `80d4f1f` 起）。
> 下面这份分批表是**当时的计划快照**，里面 `/page/*` 用 prefix、「24 条路由」、客户端「一套构建链」等写法后来被实测推翻 ——
> 以 §8.0 与 §8.6 六/七轮为准，**别照本节重做一遍**。归档叙述见 `../../history.md` 的 I11 专节。

- **批 0（护栏，先写）**：`test/legacy-cli-guard.mjs` —— 按 §6.4 的两条断言落地（老命令冒烟 + 路由表一致性），
  并把**路由清单从 handler 里抽成可导出的常量数组**（这样「插件少挂一条 API」当场红）。现在 3511 行的 handler 里是 24 条硬编码 `if (u.pathname === …)`，
  没有表 ⇒ 先建表，这是路由一致性能成立的前提。**本批不改任何行为。**
- **批 1（重构）**：`handle(req,res)` 命名化（`http.createServer(handle)`）+ `MODE==='hosted'` 三态 + 导出 `LIBRO.handle` / 路由表。
  验证：`node --check` + `agentacta --ensure` 换班 + curl 逐条打 24 路由 + 批 0 全绿。
- **批 2（服务端壳）**：`plugin.mjs`（`export const name/inject`、`Config`、`apply(ctx)` 内 `ctx.effect(() => ctx.webServer.register(…))` 逐条挂 `/api/*` exact + `/page/*`、`/vendor/*` prefix + SSE `/api/events`），
  并把 `badOrigin()` 变成注册层的一环（宿主闸被我们绕过，见 §8.0 第三行）。
- **批 3（客户端垫片）**：`client.js` 手写、无 JSX，`__ModuleLoader__.load({id:<包名>, factory})` 里 `sidebar.panellist` + `main` keyed 各注一条，面板组件 = `<iframe src="/page/agent-acta-page.html">`；整段 try/catch 降级（slot API 变了不能拖垮宿主）。
- **批 4（打包与双载体）**：`package.json` 字段按 §8.0 末清单补齐 + `cordis.patch.yml` + `files`；
  双载体规则落一条（插件起 hosted 前探 14570/pid，老 CLI 服务在跑时的行为要定：**A 拒起并面板提示** / **B 只挂代理路由** —— 待用户定，见 §8.8）。
  验证走 `dsh plugin --profile desktop add link:<目录>` 本地装，`npm pack` 只是发布前的预演。

**验收口径**：批 0–1 完全在本机可验（老命令 + curl + 守卫）。批 2–4 要真在 DSH 里看面板 —— 本地 `link:` 安装已确认可行，
所以**不需要先发版**，但 DSH 桌面版得由用户启动一次（我们是无头 agent，起不了它的 Electron 窗口去点侧栏；这一步要么用户配合，要么我用 `dsh` CLI 验路由层挂载、面板 DOM 留给用户）。

### 8.4 官方插件开发模板取证（2026-09-29 二批，逐字抄自 asar）

出处根：`app.asar!dsh/node_modules/@deepseek-ai/`。skill 在 `dsh-agent-preset/skills/cordis-plugin-development/`
（`SKILL.md` + `references/{host-plugin,mcp-bundle,practices,ui-plugin,verification}.md` + `templates/{decoration,mcp}/`），
**`templates/` 下只有 `decoration` 与 `mcp` 两个，没有面板模板** —— 面板注册的权威形状在运行时 slot 目录里
（`dsh-cordis-client-runner/lib/client.js:5059-5104` 的 `sidebar.panellist` 条目、`:3879-3914` 的 `main` 条目）。

**① 免构建确证**（§8.0 第一行的出处原文）：`templates/decoration/client.js` 全文就是
`window.__ModuleLoader__.load({ id: '@local/my-decoration', factory(require){ const React = require('react'); const h = React.createElement; … } })` ——
手写 `.js`、无 JSX、无打包；`ui-plugin.md:9`：「The browser artifact registers a lazy factory whose **id equals the package name**. React comes from the browser module table」。
配套 `package.json` 里 **`private: true` 是官方模板自带的** ⇒ 「去 private」只是 npm 发布要管的事，本地 `link:` 装载不需要。

**② 面板注册的正确形状（本文 §7.0 / §7.5 原先写错的两处按此更正）**：
- `sidebar.panellist`（list / root 作用域）注册参数只有 **`name` / `id`（必填）/ `order` / `label`**（`label` 可以是 `() => string`，会每次投影重读，所以本地化不用重注册）+ 可选 `locale`。
  ⚠ **没有 `icon` 参数** —— 注册的**组件本身就是那颗图标**，宿主按 `{ size, active }` 两个 props 调它（实测 214 处 `slots.register` 里 `icon:` 只出现在别的 slot 里）。
  我们原先写的「注册一条图标组件」形状没错，但**别去传 `icon`**。
- `main`（keyed / root 作用域）注册参数是 **`key`（必填）**，且 **`key` 必须等于上面 panellist 的 `id`**（catalog 原话：「Each list id addresses the matching main panel」）。
  ⚠ **§7.0 里那句「`renderSlot('main', …, { entryKey: activePanelId })`」用错了字段** —— `entryKey` 是 keyed slot 的 `renderSlot` 第三参，属于别的 slot（如 `sidebar.right.tab.*`），
  `main` 侧只有 `key`，切面板靠 `ctx.layout.selectPanel(id)`（`dsh-client-ui-layout/README.md:32`；实现 `lib/client.js:462-470`：**未注册的 id 会 throw**，选面板前先确认自己注册成功了）。
  `conversation` 是保留 key，别占。
- 两种写法都在跑：官方 example 用箭头 `() => ctx.slots.register({name:'main',key}, Comp)`；宿主自己（plugin-manager / conversation）用 **生成器 `function* () { yield ctx.slots.register(…) }`**。插件用箭头形式即可。
- 可 `require` 的模块 = shell 硬编码的种子表九个：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、
  `dsh-client-store`、`dsh-client-ui-slots`、`dsh-client-ui-primitives`、`dsh-client-ui-dockkit`（`dsh-web-frontend/dist/assets/index-*.js` @624231）。
  别的运行时 import 要显式进 `dsh.client.external`；**`dsh.client.inject` 只排激活顺序、不能当模块用**（`practices.md:35` 明令不要 `require` 任何宿主 UI 包，要控件就自己抄一份并改类名前缀）。
- 重复 `load({id})` 会抛（`dsh-client-modules/lib/client.js:569-577`）⇒ 一个 id 只能注册一次，热重载由宿主 invalidate。
- 副作用纪律（`ui-plugin.md` 同段）：factory 必须无副作用；样式/定时器/监听都要在 `apply` 里用 `ctx.effect`/`ctx.on` 并返回清理。

**③ ⚠️ 顶到方案命门的一条官方表述（原文逐字）** —— `references/practices.md:33`：
> Render plugin pages as React components in a slot. **Do not serve an HTML page from the Host and embed it in an iframe**: an iframe document does not receive the host's theme tokens, light/dark switching, or `ctx.locale`.

即本方案 §3.2 硬约束 2 / §7.0 / HANDOFF §三.2 选的 **iframe 垫片壳，是官方插件开发指南明确不建议的形态**。
诚实分级：这不是「跑不通」——同源 `fetch('/api/*')` 与 SSE 都正常（§8.0 已证宿主不改写路径），**代价是三项外观/上下文能力**：
宿主主题 token（`--dsw-alias-*`）、明暗切换、`ctx.locale`。而 agent-acta 面板本来自带一套深色玻璃皮（悬浮卡片/面板配色已定案、不跟宿主主题），
文案也一直是中文内建、不吃宿主 locale ⇒ 这三项**对我们恰好都不太痛**，但「不痛」是现状巧合，不是官方认可的豁免。
⇒ 决策与缓解方案记在 §8.5，**不默认沿用 iframe**：这条要用户点头。

### 8.5 iframe 形态的取舍 —— ✅ 已定案：**乙**（2026-09-29 用户认可，见本节末）

> **定案说明**：第五轮实测后我改推 乙（理由见 §8.6「丙 的收益不自动成立」），用户回「我认为认」⇒
> **v1 = 乙：iframe 原样、面板保持自家深色皮、不做主题注入**。丙-lite/full 留作待办（通路已验通，随时可接）。
> 下面这张表按当时的三条选项留着，作决策轨迹，别当待决项再读一遍。

| 选项 | 内容 | 代价 |
|---|---|---|
| **甲** | 照官方说的做：面板改成宿主 slot 里的 React 组件 | **违背硬约束 2「面板本体零重写」**，`page/` 16 个组件 + Element Plus + Vue3 运行时全要重写 —— 不是本条剩下的那点工作量，是另一个项目 |
| **乙 ✅** | iframe 原样（官方不建议，接受不跟宿主主题/locale） | 官方文档里我们是个反面例子；宿主将来若改 UI 规则可能直接拦；面板明暗不会跟 DSH 切 |
| **丙** | iframe + **同源注入主题**：垫片在 `onload` 里从父文档 `getComputedStyle` 读 `--dsw-alias-*` 当前值，写进 iframe 的 `:root`，并订阅宿主明暗变化重注入（同源，读写都行得通） | 几十行、纯新增；仍是 iframe，但把 §8.4③ 三条代价里的**两条**（主题 token + 明暗）实质消掉，只剩 `ctx.locale` 一条不痛 |

**我推荐 丙**：它保留硬约束 2（面板零重写），又把官方那条理由的主要痛处补上，成本远小于甲。
> ⚠ **这条推荐已被 §8.6 的第五轮实测改判（同日）**：通路确实成立（104 个 token 能取能注），但**面板不消费这些变量 ⇒ 视觉零变化**，
> 要见效得改 `style.css` 的颜色来源并补一套 light 变体 —— 那是动定案过的深色皮。v1 改推 **乙**，丙-lite/full 记待办。下面的表按原文留着作决策轨迹。
但乙/丙都属「官方文档不建议的形态」，要不要冒这个长期风险归你定 —— 这是产品取向，不是工程判断。
（⚠ 本表用 **甲/乙/丙**，与 §8.8 双载体那档的 **A/B** 是两个独立决定，别混读。）

---

### 8.6 探针三轮实测结论（2026-09-29，真宿主 DSH 0.1.7-rc.2 上跑出来的，非推断）

探针：`@local/agent-acta-probe`（仓库外 `F:\centos\agentLog\.dsh-probe\`），装载过程见 §8.7。
证据落盘 `.../node_modules/@local/agent-acta-probe/probe-evidence.json`（服务端观测 + 浏览器 beacon 累加）。

**✅ 成立的**

| 结论 | 实测数据 |
|---|---|
| `exact` 路由真可达，且**不限 `/api` 命名空间** | curl `http://127.0.0.1:19387/agent-acta-probe/index.html` → **200 + 我们的 handler 记到了** |
| 我们注册的 exact **确实绕过宿主 `/api` 闸** | 同一口上宿主自己的 `/api/version` → **401**，我们的 `/api/agent-acta-probe` → **200**（§8.0 第三行由推断升级为实测） |
| 面板 slot 两个注册形状都成立 | `client.js` 三条 beacon 齐：`client env` / `panellist registered` / `main panel registered`，零异常 |
| **iframe 能和宿主同源** | 页面走 `/api/agent-acta-probe/page.html` 递出后：`sameOrigin: true`、`parent_readable: true`、`parent_title: "DeepSeek Harness"`、iframe 内 `fetch('/api/agent-acta-probe')` → **200** |
| 宿主端口**可以程序化拿到** | `web.webServer` 上 `port = 19387`（另有 `listenedPort`/`exact`/`prefixes`/`fallback`/`gzip`/`upgrades`/`indexTaps`）⇒ 需要绝对 URL 时有正当来源，别写死 3080（**实测端口每次动态**） |
| 明暗切换的观测点找到了 | `html` 上是 `data-ds-theme-source=system` + `style` 里的 `color-scheme: light`（**不是 class**）⇒ 注入监听该盯 `attributeFilter: ['data-ds-theme-source','style','data-platform']` |

**❌ 被推翻的**

- **`prefix` 注册不生效。** 注册时不报错、`routesRegistered` 里有它，但 `GET /agent-acta-probe/anything` → **404 且 0 字节、handler 完全没记录**（连我们自己的 404 正文都不是）。
  ⇒ §8.0 第三行「`prefix` kind 支持 → `/page/*`、`/vendor/*` 各注册一条即可」**作废**，那条是从归档里读静态类型定义推断的，没考虑宿主另有静态资源接管顺序。
  ⇒ 批 2 的形态变：**18 个 `/page/*` + 6 个 `/vendor/*`（合计 24 个，2.0MB）没法一条 prefix 带过**。两条出路：
  ① 逐条 `exact` 注册（现算 68 条，要启动时枚举文件，新文件得重启才生效）；
  ② **一条 exact 资产路由 + query 传文件名**（如 `/api/agent-acta/assets?p=page/shared.js`），服务端按现有 `/page/`、`/vendor/` 分支里那套 `path.resolve` + 前缀校验防逃逸。
  ② 更稳，但 HTML 里的 `script/link` 引用要改写 —— 好在递 HTML 本来就是服务端模板活（页面已有 `__AGENT_LOG_SHARED__` 注入机制），**仍属「面板本体零重写」的边界内**，不是把组件搬进 React。
- **`/api/*` 之外的路径在 `dsh-app://` 协议下不可达**（iframe 第一次黑屏的根因）：宿主前端是 `dsh-app://app/`，相对路径里只有 `/api/*` 被代理到 webServer，别的路径当宿主静态资源处理。⇒ 面板 HTML 必须从 `/api/…` 递出（本轮已验通）。

**✅ 第四、五轮补上的（09-29 同日，探针 round 4/5）**

- **SSE 通，且相对 URL 就够**：`sse_rel` 与 `sse_abs`（绝对 `http://127.0.0.1:19387`）都是 `open: true` + 收到消息，服务端 `sse.delivered: 4`、`requests` 里两条 `sse-open` 都在。
  ⇒ 第三轮那句「相对 EventSource 不发请求」是**我探针脚本的时序假象**（没 await 就收尾），不是宿主限制。面板实时推送**不需要降级成轮询**。
- **宿主端口可程序化拿到**：`web.webServer.port === web.webServer.listenedPort === 19387`（每次启动动态，别写死 3080）。需要绝对 URL 时有正当来源。
- **丙 的取值通路成立**（round 5）：`names: 104`，声明值 `declaredNonEmpty: 104`，宿主真实元素计算值 `fromElementNonEmpty: 104`（试了 28 个候选元素），`var()` 展开后 `stillUnresolved: 0`，注入后 `verify` 拿到 `#fff` / `#0f1115` / `#0000001a`。
  - ⚠ 第三轮 117 个名字是**正则从 `cssText` 抠的**；第四轮我改成遍历 `r.style` 取名字 ⇒ `names: 0`，把后续三条取值全带空。**Chrome 不通过 `for (const p of style)` 吐自定义属性**，别走那条。
  - 取值的**主源用「宿主真实元素的计算样式」**（最可靠，拿到的是最终解析值），`cssText` 正则作辅（能拿到声明原文但要自己展开 `var()`）。
  - **克隆样式表没用**：路 D 把父文档 141 个 `<style>`/`<link>` 全克隆进 iframe 后，`dNative` 仍全空 ⇒ 必须显式「枚举 → 取值 → `setProperty`」，别指望克隆。
  - 明暗的驱动属性：宿主 `html` 上是 `data-platform`、`data-ds-theme-source`（本机值 `system`）⇒ 镜像这两个属性 + `MutationObserver({attributeFilter:['data-ds-theme-source','style','data-platform']})`。

**⚠️ 但 丙 的收益不自动成立（这条改变了 §8.5 的推荐）**

面板**不消费 `--dsw-alias-*`** —— 探针页会变白是因为脚本显式写了 `background: var(--dsw-alias-bg-base)`（`bodyBgNow: rgb(255,255,255)`）。
agent-acta 面板用的是自家深色配色（悬浮卡片/面板的深色玻璃皮是 2026-09-21 定案的），注入 104 个变量进去**视觉零变化**。
⇒ 于是 §8.5 的 甲/乙/丙 要重切成三档，成本与收益重新对齐：

| 档 | 内容 | 真实成本 | 真实收益 |
|---|---|---|---|
| **乙**（v1 推荐） | 面板保持自家深色皮，不做注入 | 0 | 无（也不欠）——官方那条警告里的「不跟主题」对我们本就不是目标 |
| **丙-lite** | 做注入层 + 镜像 `data-ds-theme-source` 等属性 | 几十行，通路已实测 | **暂时为 0**（面板不引用变量就没变化），只是铺路 |
| **丙-full** | 丙-lite + 把 `style.css` 的颜色来源改成宿主变量，并补一套 light 变体 | 不是重写组件，但要动配色体系 + 定案过的深色皮要重新过 | 面板真跟宿主明暗 |

**推荐 v1 走 乙、丙-lite/full 记成待办**：没有 light 变体时铺注入层等于修了条没车跑的轨。
（这条与 2026-09-21「悬浮卡片/水球保持深色玻璃皮、白底方案已被否」是同一件事的两端 —— 用户本来就否过白底，别在插件里绕道把它请回来。）

**✅ 第六轮：正式插件（不是探针）在真宿主上端到端通了（2026-09-30，A 分支）**

- 侧栏图标出现 → 点开 → iframe 里**渲染出 A 分支的说明页**（自家深色配色正常，没空白、没被 CSP 挡）。
  这是「HTML 从 `/api/…` 递进 iframe」这条在**交付件**上成立，不再只有探针背书。
- `cliProbe()` 真打到了常驻服务并回填：面板显示 `版本 2.14.1 / 指纹 a5e72be2c16c`，与 `curl 127.0.0.1:14570/api/version` 一字不差 ⇒ **双载体探测在真环境命中**，不是只有单测里桩过。
- 顺带定位到「not found」根因（两支入口路径各写各的，见 HANDOFF §四）；`ENTRY_PATH` 已收成单一来源。
- **仍然没验到的三件**：hosted 分支那条 `302 → http://127.0.0.1:<动态口>` 会不会被父文档 CSP 挡（iframe 从 `dsh-app://` 跳到 http origin，跟本轮这条同源递 HTML 不是同一件事）；
  108 条注册里与宿主撞名的；写操作与 SSE 在新 Origin 闸下的实际表现。这三件都要用户暂时 `agentacta --stop` 才能开。

**⚠ 第七轮（09-30）：302 那一支真的坏了，修法已落源树（下面这段取代上面那条「未验」**

用户 `--stop` 后重启 DSH，回报「图标点了但 iframe 空白」。先记一件账：**另一路会话的汇报不可用** ——
它写的三条「已修」（入口直接递 HTML / 加 CSP meta / 静态资源注册已修好）在本机任何文件上都不存在：
源树 HEAD 就是 `5350350` 且工作区干净，`core/service.mjs`、`plugin/*`、`package.json` 与 profile 里那份安装件逐字节一致，
全项目搜不到 `Content-Security-Policy` 字样，`hostedRouteSpecs()` 仍是 108 条（不是它说的 31 条）。

它的诊断里有一条**方向错**，而且比空白更要紧：`/page/*`、`/vendor/*` 在浏览器侧 404 **不是注册问题**
（上一轮 curl 宿主 http 口就是 200，这条 §8.6 已经记过）。根因还是 `dsh-app://app` 只代理 `/api/*`
⇒ **只改入口不够**，页面里那 23 处绝对引用必须一起搬进 `/api` 命名空间。

落地形态（只动 `plugin/plugin.mjs`，core 一行没碰）：

| 项 | 内容 |
|---|---|
| 入口 | `ENTRY_PATH` 不再 302，由它**同源递面板 HTML**：借 core 的 `/` 路由发，插件不复制第二套模板注入 |
| 资产 | 新增 `ASSET_PATH = /api/agent-acta/asset?p=page/x.js`，把 `?p=` 翻译回 `/page/…`、`/vendor/…` 后仍交 core 的 `routePageFile`/`routeVendor`（防穿越、MIME、no-store 只有一份） |
| 改写 | 递送时把**紧跟引号**的 `/page/`、`/vendor/` 换成资产形式。只认引号后面那一处，所以注释与报错文案里的路径字样不动，而 `page/shared.js:234` 那种 `'/vendor/svg/' + name` 运行时拼接**照样覆盖** |
| 注册 | `HOSTED_EXTRA` 那几条在 passthrough 循环里先 `continue` 再单独挂 —— 重复 `(kind,path)` 是 throw + **先注册的赢**，晚一步永远轮不到（302 那次就是这么坏的） |
| apply() | 改成 `return ctx.inject(…)`：否则 await 不到注册挂完，测试会对着空注册表**静默空跑** |

条数 108 → **109**（+1 条 `ASSET_PATH`），然后 **降回 108** —— 见下面那条 `'/'`。守卫 [5] 的应等数是**现算**的（`ROUTES − DENY + EXTRA + 静态`），所以它跟着动、一个字没改。

**⚠⚠ 插件绝不能注册 `exact /`（09-30 实测：这条会让 DSH 每次开机起不来）**
宿主的认证兜底位在 `/` 上挂 `authorizeIndex`（`dsh-host-frontend-static`）—— 壳启动时拿 `GET /?token=…` 换 **303 + set-cookie** 才算认证过。
而 **exact 优先于兜底位** ⇒ 插件一把 `/` 挂成 exact，那一问就由面板 HTML 200 应答（没有 cookie），壳直接判 `Desktop Host authentication failed`。
⇒ `'/'` 已进 `HOSTED_DENY`（core 的路由表照旧留着它，CLI 那支还要用）。**入口递 HTML 不依赖注册 `/`**：
`deliver()` 是在插件自己那条 `/api/agent-acta/entry` 里临时改 `req.url='/'` 借 core 的路由，宿主注册表里没有 `/`。
旁证（现在还能自己打）：`curl http://127.0.0.1:19387/` → **401 `dsh web authentication required`**，那就是宿主的兜底在工作。

新增两份验收（接进 selftest 的 `cli` 组）：
- `test/plugin-delivery-test.mjs`（静态、不起服务）：改写覆盖率、改写产物可达、svg 改写是 no-op、白名单挡穿越。
- `test/plugin-hosted-test.mjs`（**隔离端口 14631 + mkdtemp 数据目录**才驱动 `apply()`）：108 条注册、**`exact /` 必须不在表里**、
  入口 200 且非 302、资产与品牌图标真取到、400 那一圈、Origin 闸按**写操作**验（外来 403 / dsh-app 与无 Origin 放行）、不写 pid、effect 收尾撤干净。

**✅ 真宿主已验通（09-30，用户回报「有了 显示了」）**：`--stop` → 彻底退出 DSH → 重开 → 点图标 = 真 Vue3 面板在 iframe 里渲染，
同源递 HTML + `?p=` 中转这条路成立。上面「未验三件」全部答完（CSP/302 那件的答案是：302 这条路本来就不可用，改掉即可）。

---

### 8.7 探针插件怎么装载的（一次性，不是交付物）

> ✅ **2026-09-30 已卸载**：profile 的 `dependencies` 与 `dsh.profile.bundles` 里 `@local/agent-acta-probe` 都删了、
> `node_modules/@local/` 整个没了。同一次顺手把 `agent-acta` 的 dep 从「2.14.1 那份 + 手抄文件」换成**真发布件**
> `file:C:/Users/4399/.dsh/agent-acta-2.14.2.tgz`（先解到暂存目录核过 plugin/core 五个关键文件再换装，旧的那份改名留档、验过才删）。
> 写 profile 走 node、`JSON.stringify` 无 BOM（读的时候剥、写回去绝不写），改完 parse 一遍。**生效要彻底重启 DSH**。

包在**仓库外**：`F:\centos\agentLog\.dsh-probe\`（`package.json` / `index.js` / `client.js` / `cordis.patch.yml` / `install.cjs`），
不 `import` 本仓库任何文件、不读 `~/.agent-acta` —— 它只回答宿主侧的四个未知项，验完整个体就弃。
> ⚠ **09-30 已删**（用户点头后清的，59KB，连同那批 asar 读取脚本一起）。读法本身没丢：按 offset 定位读 asar 的做法写在
> 记忆 `dsh-host-plugin-facts` 与本节下面的记录里，要再取证按那段重写脚本即可，**别再当「目录还在」**
> （下面提到的 `probe-evidence.json` / `install.cjs` 都随目录一起没了，结论已全部落在 §8.6）。
（⚠ 它自己会往 `~/.dsh/profiles/desktop` 写：当时备份为 `package.json.bak-probe-1790652193615`，
回滚 = `cp` 回那份 + 删 `node_modules/@local`，`install.cjs` 末行会打印这条命令。
⚠ **09-30 复核：那份备份已经不在 profile 目录里了**（宿主 boot 失败时会自己重写 `bundles`，老备份也在那类流程里被换掉），
现在的回滚参照是 `package.json.bak-probe-off-1790743593755`（卸载探针前一刻的原样留档，含当时的 BOM 状态）。）

装载做法（照 profile 里已装的 `dsh-codebuddy-cli` 抄的形）：profile `package.json` 的 `dependencies` 加 `"@local/agent-acta-probe": "file:F:/centos/agentLog/.dsh-probe"`、
`dsh.profile.bundles` 追加同名，**包体实拷贝**进 `node_modules/@local/agent-acta-probe/`；
**没动 profile 的 `cordis.patch.yml`** —— 已装插件在那份里没有 `insert` 条目，说明注册是由插件自带的 `dsh.bundle.patch` 完成的。
⚠ 一个未证点：宿主启动时若自己跑一次 pnpm 解析，实拷贝可能被剪掉（`file:` 那条 spec 是为此兜底）；真出现就是探针静默不加载，别误判成「面板入口没了」。

它要回答的四件事，答案都落在 `F:\centos\agentLog\.dsh-probe\probe-evidence.json`（服务端观测 + 浏览器 `POST /api/agent-acta-probe/beacon` 回传合并）：

| 字段 | 验什么 | 不通的话影响哪批 |
|---|---|---|
| `routesRegistered` / `registerErrors` | `exact` + `prefix` 能否注册、重复 `(kind,path)` 是否真抛 | 批 2（24→33 条逐条挂） |
| `requests[].sameOrigin` 与 `origin`/`host` | 我们那条 `/api/…` exact 是不是真绕过了宿主 `dsh-client-connection` 的 prefix 闸 | 批 2 的安全闸要不要自带 |
| `sse_ok` / `sse.delivered` | SSE 能否穿过宿主 webServer（`/api/events` 的前例） | 批 2 的实时推送 |
| `parent_readable` / `alias_total` / `injected_total` / `parent_html_attrs` | **丙 方案的命门**：同源 iframe 能不能枚举并复制父文档的 `--dsw-alias-*`、明暗切换挂在 html 的哪个属性上（决定 MutationObserver 的 `attributeFilter` 怎么写） | 批 3（垫片形态） |

另外 `client.js` 里两条 `beacon({step:'panellist registered'})` / `({step:'main panel registered'})`
验的是 §8.4② 那两个注册形状在真宿主上成立不成立 —— 若抛，`{step:'… FAILED', msg}` 会带原因回来，
比读代码猜强。**这一步需要用户启动一次 DSH 桌面版并点侧栏那颗「AC探针」**，无头进程看不到面板。

---

### 8.8 开工前还缺的决定：双载体同跑时选 A 还是 B

> 编号流水：本条原为 §8.3，因多次插入 §8.4–§8.7 顺延到 8.8。
> 过程中它的标题行被「拿标题行当编辑锚点、替换时忘了带回去」这个手法误删过三次（正文始终未丢）——
> 同一条纪律写给后来人：**要往某节前插内容，锚点取那一节正文的首行，别取它的标题行。**

**双载体同跑时插件的行为选 A 还是 B**（§8.2 批 4）（§8.2 批 4）：A = 探到 14570 在跑就拒绝起 hosted、面板如实提示「CLI 服务在跑，请 `agentacta --stop`」；
B = 不扫盘、把路由代理到 14570 那个进程。A 十几行、B 要引一条转发通路（且 `/api/events` SSE 代理是另一坨）。
**方案里 §3.3 写死的「只挂代理路由」= B**，但 §8.0 第二行新证实的本地安装入口让 A 的代价可以接受 —— 我倾向 **A（v1）**，
把 B 留作后续；这与 §3.3 那句写死的规则冲突，需要你点头才算改判。
> **2026-09-29 处理**：这条问了三次没答 ⇒ **按 A 实现，标「暂定 A、可推翻」**，不再挡批 4。
> 推翻的代价很小：A/B 只差 `plugin.mjs` 里启动分支那一段（A 拒起 + 面板如实提示；B 要另做 `/api/events` 的 SSE 代理），
> 所以把它做成一个开关而不是一处重构 —— 谁改判都不伤另一边的代码。

**⚠ 2026-09-30 改判成 B（代理转发），A 已删**：A 装好当天用户原话「**体验巨差**」，三条都指向同一个根因 ——
常驻服务才是常态，于是 A 分支永远只给一页说教；那页还把版本号烘死在装载那一刻（线上已 2.14.4、面板写 2.14.2）；
而给出的处置（`agentacta --stop` + 重启整个 DSH）比看日志本身贵得多。
B 的形状：入口/资产/API **每次请求现判**（环回探测约 1ms，结果缓存 2s）—— CLI 在跑就把它的面板原样递进来（本机仍然只有一个扫描器），
没在跑才由插件起 hosted；上游递出来的 HTML/JS/CSS 走同一个 `rewriteRefs`（否则代理过来的面板在 iframe 里照样白屏）；
SSE 用流式透传（缓冲整条流就等于把实时推送做成轮询）；POST 的 body 要转出去，写操作才有效；转的时候把 `host` 换成上游、
剔掉 hop-by-hop 与 `content-length`。**CLI 中途退了不自动接手**，而是给一个按钮走 `/api/agent-acta/takeover` ——
自动起就可能和「用户又把 CLI 起回来」撞成两个写者，那个决定该由人负责。
注册数 108 → **109**（多 `TAKEOVER_PATH` 一条）。验收在 `test/plugin-hosted-test.mjs` 的 [6]（假上游 + 9 条断言：透传 / 改写 / content-length 不残留 /
POST body / host 换掉 / SSE 流式 / 上游没了回 502），另用真 14570 实弹验过一遍：面板 HTML 134,158 B、裸引用 0、改写 23、SSE 首块 10ms。

> **⚠ 2026-10-09 二次改判：接手不再要人点**。用户原话「打开的时候就不要显示什么 需要由插件内接管，然后还有点启动什么的」。
> 上面那句「那个决定该由人负责」站不住：装载那一刻做的本来就是同一件事（探不到 CLI 就 `start({mode:'hosted'})`），
> 只是时点不同 —— 拦在按钮上换来的是一次点击和一页说明，而它出现的时机恰恰是用户最不想被打断的时候。
> 现在 `api`/`entry`/`asset` 三支每支现判：hosted 已起 → 直接用；CLI 在跑 → 代理；两边都没有 → `startHosted()` 再接着用
> （用在途 promise 收口，SSE 重连 + 快照轮询 + 资产一起撞进来也只 start 一次）。`TAKEOVER_PAGE` 与 `TAKEOVER_PATH` 都删了 ⇒
> 注册数 **109 → 108**。代价照旧存在且这次不再由人把关：接手后 `local` 一直是 true，把 CLI 起回来也不换回代理，两个写者那扇门要重启 DSH 才关。
> 时序验收新增 `test/plugin-takeover-test.mjs`（隔离端口 14637；载体模式是模块级单例，同进程拿不到第二次 apply() 的时序，所以必须另开进程）。
> 同批：顶栏「悬浮卡片」那颗按钮在宿主里不渲染了（`/api/client` 本来就没注册，点了只剩报错）—— 入口 src 带 `?dsh=1`，
> `page/topbar.js` 的 setup 读 `location.search` 得 `isDsh`，按钮挂 `v-if="!isDsh"`；浏览器两支实测：带参 `.top-right` 只剩两条 dropdown、不带参按钮照旧在。

### 8.9 「插件市场」这条到底存不存在（2026-09-30 取证）

用户的分发判据是「丢进插件市场，别人装得到才算」，而市场此前**没人取证过**。结论：**宿主没有市场，市场是第三方生态；走市场的实际门槛是 npm 包名，不是 git URL。**

**① 宿主侧没有市场功能面（实测，不是推断）**

- asar 全文（121,348,951 B，含目录头）搜 `dshmarket` / `dsh-market` / `plugin-market` ⇒ **0 命中**；`marketplace` 15 次全落在 `@octokit/webhooks`、`typebox` 这类第三方 README 里，`@deepseek-ai/*` 零命中。
- `@deepseek-ai/dsh-plugin-manager/lib/index.js:1189` 的 `PluginManager` 服务面只有 `listPlugins` / `listBundles` / `registries` / `inspect` / `installBundle` / `removeBundle` / `setBundleEnabled` / `setPluginEnabled` / `listVersionExemptions` / `setVersionExemption` —— **没有 search / catalog / browse / publish / submit**。
- `dsh plugin` 的自定义子命令只有 `allow-version` / `revoke-version` / `version-exemptions`，其余逐字转发 pnpm（`dsh/lib/plugin-BGnVfe_D.js` 的 `versionCommand`）。
- 官方 skill（`dsh-agent-preset/skills/cordis-plugin-development/`，13 个文件）搜 market / registry / publish / submit / 上架 ⇒ 0 命中。
- UI 的 Plugins 页只有两组：**Official**（= 随安装内置的 bundle，本地枚举，不是远程列表）与 **Installed**（`dsh-client-ui-plugin-manager/lib/client.js:1852` 的 `officialTitle`）。

**② 市场在第三方**：`dshmarket`（视觉市场，「browse, search, and one-click install community plugins」，repo `github.com/dsh-market/dsh-market`）+ 列表源 `https://awesome-dsh-plugin.com/plugins.json`（另有 `updates.json` / `readmes.json`）。
上架方式 = 往 `github.com/awesome-dsh-plugin/awesome-dsh-plugin` 的 `data/plugins/*.yml` 提 PR（一次最多 3 条）。门槛：仓库存在 >1 天、`package.json` 声明 `dsh.bundle`、加 `dsh-plugin` topic、描述与代码一致；**无人工审核、无账号**，只有自动能力扫描（`capabilities` / `capabilityRedLines` / `capabilityCheckedAt`）。

**③ 磁盘旁证**（我复核过，非只看汇报）：profile 下 `.dsh-market/`（`discovery-compatibility-v1.json` 123KB、`state.json` 里 `region: china`、`log.ndjson`）与 `.plugin-manager/logs/operation-*/pnpm.log`（12 个目录，其中两个提到 `dshmarket`）⇒ 这台机器上确实有人装过市场插件、并留下了兼容性缓存。

**④ ⚠ 现在这台宿主装不上那个市场插件**（原文抄自 `operation-9vVzvi/pnpm.log`）：
`dsh: installation rejected: Plugin dshmarket@1.66.3 is incompatible with dsh 0.2.0-rc.1: peerDependencies {"@deepseek-ai/dsh-settings":"^0.1.0-rc.7 || ^0.1.1-rc.2 || ^0.1.2-alpha.2"}`，且 `node_modules` 里现在没有它（已回滚）。
两条出路：等它出兼容 `0.2.0-rc.1` 的版本；或 `dsh plugin allow-version` 显式吃风险。**不建议后者** —— 为了一个浏览界面去绕宿主自己竖的版本/能力闸，不值得。

**⑤ 官方认的 registry 与 git 源**：`dsh-plugin-manager/lib/types/registry.js:10-12` 写死 `https://registry.npmjs.org/` 与 `https://registry.npmmirror.com/`（UI 并行 ping 两源择一）；git 源不限站点（`lib/types/install-spec.js` 的 `HOSTED_REPOSITORY_URL`）⇒ 我们 AtomGit 的 `git+https` 合法，且已实测装通（见 §8.7 末与 history 的 I11 专节）。

**⑥ 目录本体我也下来了自己数**（`https://awesome-dsh-plugin.com/plugins.json`，4,789,011 B；`name=awesome-dsh-plugin`、`updated=2026-09-29`、`count=4392`、23 个 category）：

| 形态 | 条数 |
|---|---|
| `install` 用 **npm 包名** | 2264 |
| `install` 用 **`github:owner/repo` 缩写** | 1903（另有 225 条 npm 为空但 install 不是 github: 简写） |
| `install` 用 **`git+https://…` 全形式** | **0** |
| 提到 atomgit 的条目 | 1（`dsh-atomgit`，装法仍是 `github:xiongjiamu/dsh-atomgit`） |
| 我们（agent-acta / elegant001） | 0 条 —— 尚未收录 |

**对分发的结论**：走这个市场 = 往那个仓库提 PR，而目录里 4392 条**全部**是 npm 或 GitHub 简写，**没有一条 git+https 的先例**。
所以现实顺序是：**先发 npm（要动 `private:true` 与 `license:UNLICENSED`）→ 提 PR**；想只用 AtomGit 的 git URL 上架，是没有先例的一条，
能不能过它那套自动能力扫描（3996 条带 `capabilities` / `capabilityRedLines`）无人验过。
**不分发市场也已经在通**：`git+https://atomgit.com/elegant001/agent-acta.git#v2.14.2` 与 `file:<tgz>` 两条都实测装通过，别人拿到命令就能装。
⚠ 顺带一条别踩的：市场那个浏览插件（`dshmarket`）在 `dsh 0.2.0-rc.1` 上**装不上**（peerDeps 不兼容），别为了让用户「看到市场」去 `allow-version` 绕闸。

**09-30 实测收尾：真去发 npm 时，裸名被拒**
`PUT registry.npmjs.org/agent-acta` → `403 Package name too similar to existing package agentacta`。查了占名的是**别人的同类项目**（Miraj Chokshi 的 `agentacta`，2026-02 首发、MIT、有 GitHub 仓库），
**不是抢注、无从申诉** ⇒ 按 npm 自己的建议改用作用域名 **`@yxzpro/agent-acta`**（随 `v2.14.4`）。
只动「必须等于包名」的四处：`package.json`、`plugin/plugin.mjs` 的 `name`、`plugin/client.js` 的 `load({id})`、`plugin/cordis.patch.yml` 的 `name`；
CLI 命令 `agentacta`、面板 key、`/api/agent-acta/*` 这些 URL、MCP 的 `serverInfo.name` **一律不变**（npm 包名与 bin 名是两回事）。
本机 profile 也已迁到新名（`node_modules/@yxzpro/agent-acta` + `bundles`/`deps` 同步，删旧之前先 `import` 装进去那份、数出 108 条注册才动手）。
教训：`test/plugin-delivery-test.mjs` 原来把 `'agent-acta'` **写死在断言里** —— 改名那天它会**假绿**（正则匹配不到就当过），已改成从 `package.json` 现取。

**09-30 已发 npm + 社区目录那条的硬门槛**：`@yxzpro/agent-acta@2.14.4` 发布成功（`npm publish --access public --registry=https://registry.npmjs.org/`，2FA 走 security key）。
发出后 **npm 读取有传播延迟**：头两次 `npm view` 仍 404，约一分钟后匿名 `GET` 包文档才 200 —— 别看到 404 就当没发上。镜像之间也不同步：实测腾讯云镜像已能回源，**npmmirror 当时仍 404**（宿主 `PluginManager` 会并行 ping 这两源择一，见上面 ⑤）。
社区目录那条我把源码翻了：仓库 `awesome-dsh-plugin/awesome-dsh-plugin` 的条目放在 **`data/plugins/<GitHub owner>__<GitHub repo>.yml`**（1000 个文件，双下划线分隔），字段是 `url` / `name: owner/repo` / `category` / `description{zh,en}`，再二选一给 **`npm`** 或 **`tarball`（GitHub Release 的 .tgz 直链）**。
⇒ **它的身份模型整个建在 GitHub 上**（连文件名都是 `owner__repo`），只有 AtomGit 仓库的话这条**结构上过不去**，除非先建一个 GitHub 镜像仓库。这是结论不是待办：要进市场就得接受镜像仓库，否则维持已实测通的两种装法（npm 包名 / git URL）。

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