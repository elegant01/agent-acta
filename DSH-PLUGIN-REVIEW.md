# AgentActa 插件化方案（I11 / DSH-PLUGIN-PLAN.md）评审意见

> 评审对象：`agent-log-ideas.md` 的 **I11 插件化：把 agent-acta 做成 DSH 插件**（v1.5 新增）
> 及其支撑文档 `DSH-PLUGIN-PLAN.md`（2026 决策固化版）。
> 评审日期：2026-09-22。评审方式：逐条对照 `agent-acta-server.mjs`（3543 行）、`package.json`、
> `archive.mjs`、`page/`、`vendor/` 实际代码核验，不采信方案中的口径转述。
>
> **评审结论：不通过，打回重写。** 方向成立、部分调研有真实进展（见 §1 先肯定），
> 但现版本把整条候选里**最难的两件事写成了「零成本」**，其中一件直接决定这条候选的价值是 0 还是满分。
> 建议按 §5 的动作重做后再立项。
>
> ⚠️ **2026-09-22 当日更新**：§2 致命点 A 的**门禁已执行，结论为「通过」** ——
> 宿主提供了面向插件的独立面板入口，I11 价值成立。但它**不是**方案假定的那种形态，
> 且**要求插件新增一个客户端（React）包**，与现「插件只迁服务端」的硬约束 2 直接冲突。**详见 §7。**
> 致命点 B（老入口矛盾）不受影响，仍然成立。

---

## 0. 一句话现状

|  | 方案的说法 | 核验后的事实 |
|---|---|---|
| SSE 托管 | 已核验可行 | ✅ 采信（官方 `dsh-client-hmr` 即范本），这条没问题 |
| 安装入口 | 已核验 `dsh plugin add` | ✅ 采信 |
| UI 挂载 | 已「决策」为独立面板页，成本≈0 | ⚠️ **口子确实存在（§7 已复核），但不是「打开 URL」而是「插件注册面板」→ 要写客户端包**，成本≠0 |
| 老入口零改动 | 硬约束，插件 `import` 同一套核心 | ❌ **技术上不成立**，见 §2 致命点 B |
| 装配层复用量 | 「核心复用」 | ❌ 不复用的是最难的一半，见 §3 |
| 成本 | 中（~1 开发日） | ❌ 实际为中–高，见 §4 |
| 价值 | 高（差异化） | ✅ **维持「高」**（门禁已过，见 §7） |

---

## 1. 先肯定：哪些确实做对了

不打算全盘否定，以下几条是真实的进展，重写时应保留：

1. **边界决策选对了**。不做 React 重写、保留 Vue3 独立面板（`DSH-PLUGIN-PLAN.md` §3.2 硬约束 2）
   是正确取舍。为了接一个生态把 15 个页面组件重写成 React，性价比完全不成比例。
   这个决定本身没问题。**但要注意两点**：一是它当时被当成了**验证结果**（当时尚未验证，见 §2-A）；
   二是复核后发现面板是「插件注册 + 自己渲染」，所以**垫片那几十行 React 躲不掉**（见 §7.3）——
   「面板本体零重写」成立，「整个插件零 React」不成立。
2. **两个「待核实」点确实闭环了**，且证据标准是对的（拿官方插件当范本，而不是拿文档措辞当证据）：
   `ctx.webServer.register` 支持 SSE（PLAN §7 引自 `dsh-host-webserver/lib/index.js` 与 `dsh-client-hmr`）、
   `dsh plugin --profile desktop add <npm|github:…>`（PLAN §7.6）。
   **这套取证方法在 §7 的门禁复核里再次奏效** —— 应当继续作为本项目的默认取证标准。
3. **价值主体判断正确**：`parsers/`（19 家）、`archive.mjs`、页面文件确实是纯逻辑/纯静态、与宿主无关，
   可整体搬迁。这个判断经得起核验。
4. `dsh-codebuddy-cli` 这个范本选得好，`apply(ctx)` / `inject` / `ctx.effect` 的骨架抄得是对的。

---

## 2. 两个致命点（不解决就不用谈后面）

> **执行状态**：A 已于 2026-09-22 完成门禁复核 —— **口子存在，但形态与假设不同**（见 §7）；
> B **仍然成立，是本次打回的主要理由**。

### 致命点 A：插件载体下，用户**怎么看到面板**？——这条没验证

`DSH-PLUGIN-PLAN.md` §6 把「UI 走 React 重写搬进 DSH 面板，还是宿主内跑 API + 打开独立面板页」
列为「遗留唯一决策」，随后用 §3.2 硬约束 2 把它**决策**掉了：

> 「既已确认保留 Vue3 独立面板（§3.2 硬约束 2）→ 选『宿主内跑 API + DSH 打开独立面板页』。」

**但「选择了低成本路线」不等于「验证了低成本路线可行」。** 通读方案，所有已核验的范本走的都是另一条路：

- §7.5 `dsh-codebuddy-cli` → `ctx.slots.inject('settings.plugin.item', …)`，React 组件塞进宿主 slot
- §4.2 官方 `dsh-client-hmr` → 宿主 UI 内的组件

**整份方案没有任何一条证据表明 DSH 提供「打开一个任意同源 HTML 页 / 新 Tab / 独立面板」的口子。**
§4.2 那句「由 DSH 以『打开面板 / 新 Tab』方式访问 —— 仍满足……」**是断言，不是核验结果**，
却被 §6.3 当作已解决事项收尾了。

如果这个口子不存在，插件载体的真实使用体验是：

```
用户在浏览器里打开  http://127.0.0.1:<DSH宿主端口>/page/...
```

也就是 —— **跟今天的 `agentacta --open`（打开 14570）没有任何体验差别，而且更差**：
面板绑死在 DSH 进程活着的时候，DSH 一关面板就没了；反而今天独立起服务还更稳。

**I11 的全部差异化价值就押在这一条上。**分不清「插件在 DSH 里」
和「插件起了个服务、用户碰巧用浏览器访问它」的话，这条候选不值得做。

> **动作**：在动手写 `src/plugin.ts` 之前，用与 SSE 同等的取证标准（翻宿主 bundle 或找官方插件）
> 回答：宿主有没有 `openExternal` / `createTab` / 独立 panel 类 API？有没有哪个官方/第三方插件
> 干过「打开独立页面」这件事？
> **查不到 → I11 价值从「高」降为「低」，直接降级出池，后续章节全部不用做。**
>
> ✅ **2026-09-22 当日已执行 —— 结论「通过」，但形态与方案假设不同，见 §7。**

### 致命点 B：「老入口零改动」这个硬约束，方向反了

方案的硬约束 1（`DSH-PLUGIN-PLAN.md:17-21, 66-68`）要求
`agent-acta-server.mjs` **内容指纹不变**，同时要求插件壳「`import` 同一套核心」。

**这两件事不能同时成立。**`agent-acta-server.mjs` 是顶层直接起服务的：

| 事实 | 位置 |
|---|---|
| `const ARGV = process.argv.slice(2)` —— 模块顶层无条件读宿主进程的 argv | `agent-acta-server.mjs:81` |
| `const PORT = Number(process.env.AGENT_LOG_PORT \|\| 14570)` —— 顶层读 env | `agent-acta-server.mjs:135` |
| `const server = http.createServer(...)` —— 顶层建 server | `agent-acta-server.mjs:2328` |
| `server.listen(PORT, '127.0.0.1', ...)` —— **顶层无条件 listen** | `agent-acta-server.mjs:3521` |

**没有 `import.meta.main` 守卫、没有导出的 `startCore()`。**
插件壳一旦 `import` 这个文件，结果是在 DSH 进程里：

1. 再起一个 14570 服务（或撞 EADDRINUSE 走到 `process.exit(0)` 分支，见 `:3519` 附近）；
2. 用 **DSH 宿主的 argv** 去跑 agent-acta 的 CLI 分发（§7.3 那种 `apply(ctx)` 写法根本没法和它共存）。

于是只剩方案 §3.2 自己写的那条退路 ——**插件壳另写一份装配代码**。
而「装配代码」根本不是薄壳，见 §3。

**更严重的是，这个不变量本身选错了。**
`DSH-PLUGIN-PLAN.md:129` 的守卫 `test/legacy-cli-guard.mjs` 要求
`agent-acta-server.mjs` / 页面 / `page/*` / `widget/*` / `vendor/*` 的**内容指纹不变，任何改动即红灯**。

- 每次修 bug、每次落一个 R 号功能，都**必须写两遍**（`agent-acta-server.mjs` 一遍、插件壳一遍）；
- 而守卫恰好把**唯一正确的做法**（抽 `startCore()` 双方共用）标成红灯。

结论：**插件载体从第一天起就是一个必然腐烂的 fork。**
本项目 2.5.10 → 2.5.13 四版在一个短周期内连续提交，迭代频率不低，这个腐坏会来得很快。

> **动作**：把不变量从「**字节不变**」改成「**行为不变**」——
> 1. **明确允许一次显式评审过的抽取提交**：把「起服务 / 生命周期」抽成
>    `core.mjs` 的 `startCore(opts)`，`agent-acta-server.mjs` 退化为薄入口调用它。
>    这是行为保持型重构，不是破坏老命令。
> 2. 守卫改写成两条**真能防住事的**断言：
>    - 老命令冒烟（`--ensure` / `--status` / `--open`）+ 既有 `test/pack-smoke.mjs` 全绿；
>    - **路由表一致性**：插件注册的路由集合 ≡ `core.mjs` 导出的路由集合，逐条比对
>      （这比内容指纹更能防住「插件悄悄少挂一个 API」这类真事故）。

---

## 3. 「核心复用」的表述掩盖了真正的工作量

I11 与方案 §2/§5 都把工作量描述为「核心复用 parsers + archive，主要工作在插件壳」。
**这句话没错，但它把最难的一半略过了。**

`parsers/`（19 家）与 `archive.mjs` 本来就是**纯逻辑**，是这个仓库里最好搬的部分。
真正不复用、要重写的是「装配层」——即 3543 行单文件里除去 parsers 之后的全部：

| 组件 | 位置 | 能否复用 |
|---|---|---|
| 请求分派体（24 条 API 路由 + SSE 端点） | `:2328` – 约 `:2710` | ❌ 要重新包成 `webServer.register` |
| SSE 客户端集合 + 中途接入 hello 快照 | `:2004`、`:2706` | ❌ |
| 自续期扫描循环（含「用一次性定时器自续期而非 setInterval」的排队设计） | `:2734` 注释处、`:2763` | ❌ |
| 归档定时任务 / `autoArchiveTick` | `:1637`–`:1660` | ❌ |
| 空闲自停 `checkIdle` | `:2293`、`:3542` | ❌ 见 §3.2 |
| pid 文件 / EADDRINUSE 版本仲裁 / 索引周期落盘 | `:3521` 附近、`:2763` | ❌ |
| **最大工作量：生命周期语义重新设计** | —— | ❌ 见 §3.2 |

**方案 §5 估的「~1 个开发日」指的是「跑通读数据」的最小验证，不是可交付状态**，
但在需求池里会被当成承诺读。建议在 I11 条目里显式区分「最小验证」与「可交付」。

### 3.1 `/api/shutdown` 会把用户的 DSH 杀掉

这不是理论风险，是现成的代码：

```js
// agent-acta-server.mjs:2336-2342
if (u.pathname === '/api/shutdown') {
  // --stop 的优雅通道：先把响应写回 socket，再落盘索引退出
  if (req.method !== 'POST') { … 405 … }
  if (badOrigin(req)) { … 403 … }
  res.end('{"ok":true}');
  setTimeout(() => shutdown('收到 /api/shutdown'), 50);   // ← shutdown() 是退出进程
}
```

`shutdown()` 定义在 `:2275`，语义就是**结束本进程**。

硬约束 2（`DSH-PLUGIN-PLAN.md:70`）说「`/api/*` 路由**一律不动**」
→ 这个端点被原样搬进宿主进程 → 同源面板上的一次误触、或任何打到该路由的页面脚本，
**就能杀掉用户的 DSH**。

`/api/client`（`:2345-2353`）同类：它在宿主进程里 `spawn` 一个指向 `PORT` 的 Electron 壳
（`runClient()` 在 `:3038`，env 里还传 `AGENT_LOG_PORT`）。插件载体下 `PORT` 是 DSH 的端口 ——
要么诡异地能用，要么直接坏掉，但**绝不是「零改动」**。

### 3.2 生命周期语义整体不成立，方案对此一字未提

`/api/shutdown`、`/api/client`、`checkIdle` 空闲自停、pid 文件、EADDRINUSE 版本仲裁、
`/api/version` 的 build 指纹仲裁（"端口上是另一版…本次未启动"）——
**这一整类逻辑的共同前提是「本进程独占一个端口、且可以随时退出」。宿主内插件不满足这个前提。**

方案从 §2 到 §7，**没有任何一节讨论这件事**。这是范围评估里最大的黑洞。

### 3.3 两个载体同时跑 = 两个扫描器 + 两个归档写者

老 CLI 服务开着、DSH 又装了插件 → 同一份 `~/.agent-acta/` 被两个进程同时：

- 扫日志（`scanAll`）
- 跑 `archiveRun` 写同一天的归档文件

方案 §4.4 只把「双代码路径」当成**维护归属**问题（「需要定谁为主」，`:106`），
**没当成运行时争用问题**。归档虽然设计成幂等合并，但两个进程并发写同一日期文件仍需一个明确答案。

> **动作**：写死一条规则，例如「插件启动时探 14570 / 读 pid 文件，发现老服务在跑则只挂代理路由、
> 不自己起扫描与归档」。这是必须的，不能留给实现时临场决定。

---

## 4. 成本与价值重估

### 4.1 成本：中 → **中–高**

把上面核出来的实际范围加进去（原估只覆盖了打勾项）：

- ✅ 打包为可安装包（`private:true`、`license: UNLICENSED` 要去掉；`engines` 与本机对齐）
- ✅ 插件壳 `apply(ctx)` + `webServer.register`（24 条 API + SSE + `/page/*` + `/vendor/*`）
- ❌ **装配层重写**（路由 / 调度 / SSE 扇出 / 生命周期重新设计，因为「退出进程」语义不再成立）
- ❌ `/api/shutdown`、`/api/client`、`checkIdle`、pid 的载体适配与安全闸重做
- ❌ 双载体争用规则与实现
- ❌ **客户端半包 + 客户端构建步骤**：面板入口必须由插件自己注册（§7.3），
  至少要写 `sidebar.panellist` + `main` 两处注册与一个 `<iframe>` 垫片组件，
  并给零构建的现状**新增一套客户端构建链**（React 组件不能用裸 `.mjs` 直接喂给宿主）
- ❌ 打包分发决策：npm 公开发布（本项目是内部工具，需确认是否愿意公开）vs GitHub 安装
  （市场契约要求 pin commit，每次更新要走一次 commit/tag 流程）
- ❌ **构建步骤的去留**：本项目现在是**零构建、纯 `.mjs`**，而方案抄的是参考插件的 `src/plugin.ts`。
  §7 复核后要分两半看：
  - **服务端半包**：建议直接写纯 ESM `.mjs` 的 `main`，别为了抄范本引入 tsc/tsup
    （顺带能确认宿主是否接受 `.mjs` 入口）；
  - **客户端半包**：React 组件**躲不掉**（§7.3），这一半的构建链是纯新增负担，无法省。
- ❌ 与 `--client` 悬浮卡片（Electron 壳、`~/.agent-acta/widget-runtime` 懒装）的关系未定义

### 4.2 价值：门禁通过，**维持「高」**

I11 自陈「多一种聚合入口」（`agent-log-ideas.md:91`）。本项目**已有三条入口**：
独立 CLI、独立网页面板、桌面悬浮卡片。DSH 插件是**第四条**，且只对**已经在用 DSH 的**场景有意义
—— 这一点存疑，需要用户自己确认是不是真需求。

就**能力本身**而言，✅ **§2-A 的门禁已复核通过（§7）**：插件能在 DSH 左侧栏拿到一个自己的入口、
在中间栏占据一整块面板，这确实是「多一条聚合入口」，不是「换个浏览器标签」。
**所以价值维持「高」。**

不过请注意「高」和「优先做」是两回事：I11 是**架构改造大项、与 §6 那些功能待办正交**，
用户的 DSH 使用强度才是决定它排第几的真正变量 —— 这一点评审无法代答。

---

## 5. 打回后要求补齐的动作

按顺序，前一步不通过不做下一步：

1. ~~**（30 分钟，门禁）** 取证 DSH 宿主是否提供「打开独立面板页 / 新 Tab」的 API。~~
   ✅ **2026-09-22 已执行，结论「通过」—— 宿主提供面向插件的全局面板入口，见 §7。**
   I11 保留，价值维持「高」。**但带出一个新问题**：面板必须由插件自己注册渲染，
   因此插件要新增客户端包，硬约束 2 需改写（§7.3）。
2. **（决策）** 把 `DSH-PLUGIN-PLAN.md` §3.2 内部的自相矛盾挑明并二选一。
   该节既说「抽成 `startCore()` 供老 CLI 与插件壳**各自调用**」（`:74-75`），
   又说「**优先最小改动**…宁可重复少量装配代码，也不改动老入口内部结构」（`:76-78`）。
   **这不是两个可选项的并列，是必须二选一的主决策**，却被埋在文档第三节。
   应该提到文档最前面（§3 之前），因为 §4/§5/§6 的全部估算都依赖它。
3. **（重写 I11 条目）** 至少补上：装配层不复用这一事实、`/api/shutdown` 与生命周期语义冲突、
   双载体争用规则、TS 构建步骤的去留、成本改「中–高」。
   **新增两条（来自 §7 复核）**：插件含客户端半包 + 客户端构建步骤（§7.3）；
   硬约束 2 改写为「面板本体零重写（iframe 承载），插件含最小客户端垫片」。
4. **（改守卫）** 按 §2-B 把 `test/legacy-cli-guard.mjs` 的不变量从字节指纹改成
   「行为冒烟 + 路由表一致性」，并明确允许一次抽取提交。**否则这个守卫本身会成为最大的技术债。**
5. **（再立项）** 以上齐备后按 `agent-log-ideas.md` 的流程立 R 号推进。

---

## 6. 文档层面的问题（顺手修）

1. **`agent-log-ideas.md:125` 与 `:126` 是一字不差的重复行**（两个「7. I11 插件化（DSH 插件）」），删一条。
2. **I11 的硬约束把 `widget/*` 列进了零重写清单**（`agent-log-ideas.md:88`），
   但同文件 §5（`:112`）和 I11 自己的约束行（`:92`）都声明悬浮卡片方向已剔除。
   列进冻结守卫本身没问题，但读起来像是要保它 —— 建议加半句说明，例如
   「`widget/*` 一并冻结，但插件载体不负责唤起悬浮卡片」。
3. **`DSH-PLUGIN-PLAN.md` §5 的「~1 个开发日」容易被当成承诺读**，
   建议显式标注为「跑通读数据的最小验证」，与「可交付」分开写。

---

## 7. 门禁复核结果（2026-09-22 当日执行）

**问题**：插件载体下，用户怎么在 DSH 里看到面板？（§2 致命点 A）

**结论：✅ 通过。宿主提供了**专门给插件用的**全局面板入口。**

### 7.1 证据链

**① 官方文档明说了这是插件的扩展点**
`node_modules/@deepseek-ai/dsh-client-ui-sidebar/README.zh.md`「全局面板入口」一节：

> 插件在 root 作用域的 `sidebar.panellist` list 中注册图标组件，提供 `id`、可选 `order`，
> 以及字符串或随语言变化的 `label`。**同一个 id 寻址布局中 root 作用域 `main` keyed slot 的组件**；
> 选择不存在的主面板条目会抛错，并保留当前选中态。……**默认组合不注册示例面板。**

**② 侧边栏的面板列表是从 slot 注册表动态派生的，没有任何硬编码**
`dsh-client-ui-sidebar/lib/client.js`：

```js
const syncPanels = () => {
  const next = ctx.slots.entriesOfSlot("sidebar.panellist").map(({ options }) => ({
    id: options.id,
    order: options.order ?? 0,
    label: resolveSlotLabel(options.label) ?? id,
  })).sort((a, b) => a.order - b.order);
  …
};
ctx.effect(() => ctx.slots.subscribe("sidebar.panellist", syncPanels), "ui-sidebar: panel entries");
```

**③ 点行即切面板，走宿主 `layout` 服务**

```js
function PanelRow({ id, label, wide, usePanelInfo, selectPanel, renderSlot }) {
  const active = usePanelInfo((info) => info.activePanelId === id);   // ← 选中态按 id 比对
  return <button onClick={() => { selectPanel(id); }} …>
}
// 装配处：
selectPanel: (id) => { ctx.layout.selectPanel(id); },
```

**④ 中间栏按 `key` 渲染对应面板**
`dsh-client-ui-layout/lib/client.js`：

```js
function MainPanel({ usePanelInfo, renderSlot }) {
  return renderSlot("main", {}, { entryKey: usePanelInfo((info) => info.activePanelId) ?? "conversation" });
}
// 布局控制器枚举所有已注册面板：
new LayoutController(instance.actions,
  (id) => ctx.slots.entries("main").some((entry) => entry.options.key === id));
```

**⑤ `main` slot 是 keyed 注册表，官方插件即如此注册**
`dsh-client-ui-conversation/lib/client.js`：

```js
slots.inject("main", function* () {
  yield slots.register({
    name: "main",
    key: "conversation",
    children: { "main.conversation": { kind: "single", scope: "session-maybe" } }
  }, ConversationPanel);
```

### 7.2 对前面的评审结论的修正

| 章节 | 原判断 | 复核后 |
|---|---|---|
| §2-A 面板可见性 | 未验证，查不到就出池 | ✅ **存在且是插件扩展点**，价值成立 |
| §4.2 价值 | 条件成立才高 | ✅ **条件成立，维持「高」** |
| 面板形态 | 「DSH 打开独立面板页」 | ❌ 宿主**不提供**「打开任意 URL」的 API；改为**插件注册一个中心栏面板**，面板内容由插件自己渲染 |
| §4.1 成本 | 未含客户端包 | ⚠️ **要加一个客户端（React）包**，见下 |

### 7.3 但它和硬约束 2 冲突（这是本次复核带出的新问题）

方案 §3.2 硬约束 2 与 §5 声称：

> 「UI 侧工作量≈0 —— 只需在插件里把 `/page/*`、`/vendor/*` 与 `/api/*`+SSE 挂到宿主 `webServer`，
> DSH 打开独立面板页即可。」
> 「Vue3 面板…零重写、不迁 React；插件只迁移服务端为宿主 webServer 托管。」

**这两句现在都不成立。** 宿主没有「打开一个 URL」的口子，面板必须由插件**自己注册并渲染**。
也就是说插件包必须新增一个**客户端半包**：

1. `sidebar.panellist` 注册一条 —— `{ id: 'agent-acta', order, label }` + 一个图标组件；
2. `main` keyed 注册一条 —— `{ name:'main', key:'agent-acta' }` + 面板组件；
3. `package.json` 加 `dsh.client.inject` / `dsh.client.platform` / 客户端入口（对照 §7.1 的范本）；
4. **为此引入客户端构建步骤** —— 本项目现在是零构建纯 `.mjs`（见附录），这一条是纯新增的工程负担。

**好消息**：面板组件可以只是一个 `<iframe src="/page/agent-acta-page.html">` 的壳（同源，
`/api/*` 与 SSE 都能正常用），所以「**Vue3 面板零重写**」这条**仍然成立**——
只是外面要套一个几十行的 React 垫片，而不是「零界面代码」。

> **动作**：把硬约束 2 从「插件只迁移服务端」改为
> 「**面板本体零重写（iframe 承载）；插件额外含一个最小客户端垫片**」，
> 并在成本里显式计入客户端包 + 构建步骤。别让「UI 工作量≈0」这句继续误导后续估算。

### 7.4 顺带证实的路由语义（可直接写进方案）

`dsh-host-webserver/lib/index.js`：

```js
/** Longest-prefix-wins over the prefix table after an exact-table miss. */
match(pathname) {
  const exact = this.exact.get(pathname);
  if (exact !== void 0) return exact;
  let best;
  for (const [prefix, route] of this.prefixes) { … prefix.length > best.path.length … }
  return best;
}
register(route) {
  const table = route.kind === "exact" ? this.exact : this.prefixes;
  if (table.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
  …
}
```

由此得到三条对本项目**直接可用**的结论：

1. **`prefix` kind 是支持的**（原方案只验证了 `exact`）。所以 `/page/*`、`/vendor/*`
   **各注册一条前缀即可**，不必给 52 个 vendor 文件逐个注册。原方案 §4/§5 没提这一点。
2. **`/api/*` 要逐条注册 `exact`，不要注册 `/api` 前缀** —— 重复的 `(kind, path)` 会 **throw**
   （「collision is a misconfiguration」），注册失败会让插件整个加载不起来。
3. **匹配顺序是「exact 表 → 最长前缀 → fallback」**，而 SPA 兜底席位
   （`ctx.webServer.registerFallback`）由 `dsh-host-frontend-static` 持有 ——
   所以 plugin 路由稳定优先于 DSH 自己的前端 SPA，**不存在被 SPA 吞掉的风险**。
4. 另外确认：DSH 的 api-gateway 只用 `registerUpgrade` 占了 `/api/remote.mux`（WebSocket），
   **没有**注册任何 `/api` 的 HTTP 路由 → 现有 24 条路由路径不与宿主冲突。

---

## 附：本次评审的核验记录

| 结论 | 依据 |
|---|---|
| 服务文件顶层无条件 `listen`、读 `process.argv` / env，无 `startCore` 可导出 | `agent-acta-server.mjs:81`、`:135`、`:2328`、`:3521` |
| `/api/shutdown` 语义为退出进程 | `:2336-2342` 调 `shutdown()`（定义 `:2275`） |
| `/api/client` 在宿主进程内 `spawn` Electron 壳 | `:2345-2353` 调 `runClient()`（定义 `:3038`） |
| 路由/SSE 分派集中在单文件 | 请求分派体 `:2328` – 约 `:2710`；`/api/events` SSE 在 `:2706` |
| 扫描循环、归档定时、空闲自停均在服务文件内 | `:2734`、`:1637-1660`、`:2293`/`:3542` |
| 包当前不可安装 | `package.json`：`private: true`、`license: UNLICENSED`、`engines.node >=22.5` |
| 零构建纯 ESM | `package.json` 无 `build` 脚本、无 devDependencies；全部 `.mjs` |
| 仓库与迭代频率 | `git remote` = atomgit.com/elegant001/agent-acta；近期提交 2.5.10 → 2.5.13 |

§7 门禁复核（2026-09-22 当日，宿主 `E:\DSH Desktop\DSH Desktop Beta\resources\app`）：

| 结论 | 依据 |
|---|---|
| 宿主提供面向插件的全局面板入口 | `dsh-client-ui-sidebar/README.zh.md`「全局面板入口」一节 |
| 面板列表由 `sidebar.panellist` slot 动态派生，无硬编码 | `dsh-client-ui-sidebar/lib/client.js` 的 `syncPanels` |
| 点侧栏行切面板走宿主 `layout` 服务 | 同文件 `PanelRow` → `selectPanel(id)` → `ctx.layout.selectPanel(id)` |
| 中间栏按 `main` keyed slot 的 `key` 渲染 | `dsh-client-ui-layout/lib/client.js` 的 `MainPanel` / `LayoutController` |
| `main` keyed 注册的官方写法 | `dsh-client-ui-conversation/lib/client.js` 的 `slots.register({name:'main', key:'conversation'})` |
| `webServer` 支持 `prefix` kind | `dsh-host-webserver/lib/index.js` `register()`：`kind === "exact" ? this.exact : this.prefixes` |
| 匹配顺序 exact → 最长前缀 → fallback | 同文件 `match()` 注释与实现 |
| 重复 `(kind, path)` 注册会 throw | 同文件 `register()`：`throw new Error('webserver: duplicate …')` |
| SPA 兜底席位由 frontend-static 持有，不吞 plugin 路由 | `dsh-host-frontend-static/lib/index.js` 的 `registerFallback` |
| DSH 自身不占用 `/api/*` HTTP 路由 | `dsh-api-gateway/lib/index.js` 只有 `registerUpgrade('/api/remote.mux')` |
| 客户端包必须存在（面板由插件渲染） | 见 §7.3；范本 `dsh-codebuddy-cli` 的 `dsh.client.inject` |
