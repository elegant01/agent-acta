# 交接：AgentActa 做成 DSH 插件的下一步（I11）

> 生成时间：2026-09-22。供换新窗口后续接，新 agent 从本文件 + 下方三个文档入手即可。
> 全程只读/文档工作已完成，未动任何工程代码。面向用户沟通一律简体中文。

## 一、现在到哪了（已完成）

正在做 I11「把 agent-acta 做成 DSH 插件」。评审（`DSH-PLUGIN-REVIEW.md`）判「打回重写」，其中**致命点 A（插件面板怎么被用户看到）的门禁已复核通过**：DSH 宿主提供插件全局面板入口（`sidebar.panellist` + `main` keyed slot + `ctx.layout.selectPanel`），价值定型「高」。但宿主**没有**「打开任意 URL」API → 面板须插件自己注册渲染（iframe 垫片壳）。

**Step 4（文档重写）已全部落地**：
- `agent-log-ideas.md` — I11 条目按门禁结果重写（版本升 v1.7，重复行已删）
- `DSH-PLUGIN-PLAN.md` — §3.2 硬约束改写、主决策上提、成本改中–高、守卫改行为冒烟 + 路由表一致性、新增 §7.0 门禁复核

## 二、尚未做的（评审 §5 剩余步骤）

评审 `DSH-PLUGIN-REVIEW.md` §5 要求按顺序推进，已完成 Step 4 文档重写的主要部分，最关键的工程动作还没做：

| 步骤 | 内容 | 状态 | 谁做 |
|---|---|---|---|
| §5.1 门禁 | 取证宿主面板入口 | ✅ 已通过（§7） | 已完成 |
| §5.2 主决策 | 定「抽 startCore 双方共用」vs「最小改动」 | ✅ 已在 PLAN §3.2 定「方案甲：抽 startCore」 | 已完成 |
| **§5.3 重写 I11 条目** | 补装配层不复用、/api/shutdown 冲突、双载体争用、TS 去留、成本中–高、客户端垫片 | ✅ 已落地 | 已完成 |
| **§5.4 改守卫** | `test/legacy-cli-guard.mjs` 从「内容指纹」改「行为冒烟 + 路由表一致性」，允许一次抽取提交 | ⚠️ **未动工程代码** | claude code（用户环境）/或我 |
| **§5.5 再立项** | 各项齐备后，按 `agent-log-ideas.md` 流程立 R 号 | ⏳ 待前项完成后 | 待定 |

> 用户原分工意向：claude code 接手 Step 0/1/2（守卫 + `startCore` 抽取，纯本仓库、风险集中在测试）；这边（DSH 侧）做 Step 3/4。我无法启动 claude code，需用户在自身环境驱动。

## 三、Step 4 之后我这边还能直接做的（未做、可立即推进，不依赖 claude code）

> **⚠️ 2026-09-29 更新（先读这两处，本节的写法有四处已过期）**
> 宿主 asar 取证结论与分批表：`DSH-PLUGIN-PLAN.md` §8；与 claude 侧的并行切分与接口会签：`claude-step.md` §0.5。
>
> 本节原话「以下都属 Step 3 插件壳骨架、**不依赖 `startCore` 抽取，可并行先搭**」**只对一半**：
> 骨架能搭，但把 `/api/*` 接上真 handler 是硬依赖 —— 要等 claude Step 2 把 `createServer` 里的 handler 提成具名函数
> （`claude-step.md:147` 那句「它是 hosted 模式的门」）。⇒ 两边**按契约并行**，不要互相等：
> 契约 = `core/service.mjs` 导出 `handle(req,res)` + 路由表 + `start(opts)` / `stop(reason)`；
> 路由清单已扫出来落盘 **`test/routes.expected.json`**（33 条 exact + 2 条 prefix，不是本节旧写的「24 条」，
> 每条带 `probe` / `hosted` —— 有 5 条**不能盲打**：两条要用 GET 拿 405 证明在表里、三条 POST 才命中且会改配置、
> 还有一条 GET 就会去弹 UAC 抓密钥）。
>
> 文件面切分（两条会话同写一棵树，这条是纪律）：**插件侧一行不碰 `agent-acta-server.mjs`**；
> `package.json` 按字段分边（claude 加 `files:["core/"]`，插件侧加 `exports` / `dsh.*`）。

1. **插件壳骨架（服务端）**：`ctx.webServer.register` 挂路由 ——
   - `/api/*`：**逐条 `exact`**（勿注册 `/api` 前缀，重复 `(kind,path)` 会 throw 导致插件无法加载）
     ⚠ 另需注意：宿主自己已有一条 `/api` **prefix**（`dsh-client-connection`，带 Host/Origin 信任闸），
     我们注册的 exact 会**先于它命中、绕过那道闸** ⇒ 同源校验必须插件自己做（现成的 `badOrigin()` 正合适）。
   - `/page/*`、`/vendor/*`：各注册**一条 `prefix`**（路径原样可达，宿主不改写 ⇒ 面板里 `fetch('/api/…')` 一行不用改）
   - SSE `/api/events`（照官方 `dsh-client-hmr` 范本）
   - 纯 ESM `.mjs` 入口，**不引入 tsc/tsup**
   - 回收：`webServer.register` **返回 disposer** ⇒ 按官方惯例 `ctx.effect(() => register(...))`，别自写 `ondispose` 攒 unregister
2. **客户端垫片（最小 React 包）**：`sidebar.panellist` 注册一条 + `main` keyed 注册一条 + `<iframe src="/page/agent-acta-page.html">` 的壳（同源，`/api/*` 与 SSE 原样可用）。
   ~~需新增一套客户端构建链。~~ **已推翻：免构建。** 宿主把插件 client **原样字符串拼接**成普通 `<script>`（不是 ESM、不打包），
   `react` / `react-dom` / `cordis` 由 shell 的浏览器模块表 `staticModules` 提供；官方模板就是手写 `.js` + `React.createElement`（**无 JSX**），
   写法 `window.__ModuleLoader__.load({ id: <包名>, factory(require){ const React = require('react'); … } })`，`id` **必须等于包名**。
   ⇒ 全项目继续零构建，本条成本从「中–高」降到「中」（PLAN §8.0 第一行有出处）。
   ⚠⚠ **二批取证（2026-09-29，`PLAN` §8.4/§8.5）两件事必须先看**：
   ① **iframe 这个形态被官方插件开发指南明确不建议** —— `practices.md:33` 原话
   「Do not serve an HTML page from the Host and embed it in an iframe」，理由是 iframe 拿不到宿主主题 token / 明暗切换 / `ctx.locale`
   （不是跑不通，同源数据与 SSE 都正常）。⇒ 三个选项 甲/乙/丙 待用户定，推荐 **丙**（iframe + 同源把 `--dsw-alias-*` 注入进子文档，把两条痛处补掉）。
   ② 本节原先写的注册形状有错：`sidebar.panellist` **没有 `icon` 参数**（注册的组件本身就是图标，宿主喂 `{size, active}`）；
   `main` 用 **`key`** 且必须等于 panellist 的 `id`，**不是 `entryKey`**；可 `require` 的模块只有种子表九个，别的进 `dsh.client.external`；
   重复 `__ModuleLoader__.load({id})` 会抛。
3. **生命周期语义重设计**（最难部分）：`/api/shutdown`（原义=退出进程）、`/api/client`（spawn Electron 壳）、`checkIdle`、pid、EADDRINUSE/版本仲裁 ——「本进程独占端口 + 可随时退出」前提在宿主内不成立，需载体适配 + 安全闸，否则一次误触会用掉用户 DSH。
   ⚠ 2026-09-29 补两件事：① 防「import 就起服务」的闸门**已经有了**（`LIB`，`agent-acta-server.mjs:140` + `:4896`，MCP 靠它跑），
   但 `LIB` 是**只读**（不落盘、不扫描、不挂定时器），hosted 要写盘 ⇒ 真正要做的动作是把布尔 `LIB` 扩成三态 `MODE`，
   这一刀**归 claude 侧**（`claude-step.md` §5 已预留：`shutdown()` 拆 `stop(reason)` + 退出策略注入、hosted 不挂 `checkIdle`）；
   ② v1 直接**不挂**那四条危险路由（`routes.expected.json` 里 `hosted:"no"`：`/api/shutdown`、`/api/client`、`/api/trae/capture-key`、`/widget`）。
4. **双载体争用规则**：插件启动探 14570/pid，老服务在跑则只挂代理路由、不自己起扫描/归档。
   ⚠ 这条「只挂代理路由」= 方案 B，**尚未定案**。PLAN §8.8 给了 A/B 两档（A＝探到在跑就拒起 hosted、面板如实提示先 `--stop`，十几行；
   B＝代理转发，要另做 SSE 代理）。取证之后倾向 **v1 走 A**，等你点头才算改判。
5. **分发决策**：~~npm 公开 vs GitHub pin-commit（`private:true`/`license:UNLICENSED` 需去掉）~~
   **2026-09-29 你已定：发布归你、我只管写进仓库** ⇒ 本条从「待定」移出；工程上不需要为它做任何分支设计。
   另外取证发现 **开发期不用发版**：`dsh plugin` 的参数逐字转发给 pnpm，认 `path` 态、直读目录 `package.json` 不走网络
   ⇒ `dsh plugin --profile desktop add link:<绝对目录>`（只拒相对路径）可本地装载自测，落盘在 `~/.dsh/profiles/desktop/`。

## 四、验收守卫改造（Step 0/1/2，claude code 侧）

- `agent-acta-server.mjs` 顶层无条件 `listen`/读 argv/env（`:81/:135/:2328/:3521`），无 `import.meta.main` 守卫、无导出的 `startCore`。插件 import 它会导致 DSH 进程里再起 14570 / 撞 EADDRINUSE。
- **正确做**：一次评审过的抽取提交 —— 抽 `core.mjs` 的 `startCore(opts)`，`agent-acta-server.mjs` 退化为薄入口（行为保持型重构）。
- 守卫改两条真断言：a) 老命令冒烟（`--ensure/--status/--open/--client 占位` + 既有 `test/pack-smoke.mjs` 全绿）；b) **路由表一致性**（插件注册路由集合 ≡ core 导出的路由集合）。

## 五、硬约束（用户最在意的红线，别碰）

- 老 CLI 命令 `agentacta --client/--open/--ensure/--stop/--status` **行为不变**（不变量是「行为不变」不是「字节不变」；允许一次抽取）
- **Vue3 面板本体零重写**（`agent-acta-page.html`、`page/*`、`vendor/*` 由 iframe 承载，不迁 React）
- `widget/*` 一并不负责、不唤起悬浮卡片
- 保持本地只读旁路，不新增网络出口

## 六、关键参考资料（宿主侧证据，别重复取证）

- 评审全文：`agent-acta/DSH-PLUGIN-REVIEW.md`（含 §7 门禁证拠与 §7.4 路由语义）
- 方案：`agent-acta/DSH-PLUGIN-PLAN.md`（§7.0 门禁复核、§3.2 硬约束、§5 成本、§6 守卫）
- 参考插件：`fu827707013/dsh-codebuddy-cli`（已由此核验插件骨架）
- 宿主源码位置：~~`E:\DSH Desktop\DSH Desktop Beta\resources\app\node_modules\@deepseek-ai\dsh-*`~~
  **2026-09-29 更正**：本机宿主装在 `E:\DeepSeek Harness\`，主代码在 `resources\app.asar`（**不是解开的 `resources\app\`**），
  归档内的根是 `dsh/` ⇒ 证据路径写作 `app.asar!dsh/node_modules/@deepseek-ai/<包>/lib/index.js:行`。
  asar 可直接按 offset 定位读（8 字节头 + JSON 目录 + 首尾相接的文件体），**不需要 asar 命令、也不要用 npx**。
  宿主内建 Node 24.18.1 / Electron 44（`resources\runtime\versions.json`、`resources\version`）。
  插件装载落盘：`C:\Users\4399\.dsh\profiles\desktop\{package.json,cordis.patch.yml,node_modules}`
- 本地装载自测入口：`dsh plugin --profile desktop add link:<绝对目录>` 或 `file:<绝对路径>/x.tgz`（PLAN §8.0 第二行有出处）
- 项目文档纪律（AGENTS.md）：不读 `AGENTLOG-HISTORY.md`；ideas 用 I 号、需求用 R 号；落地需立项 + 需求文档 + 验收