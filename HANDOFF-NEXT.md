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

以下都属 Step 3 插件壳骨架、不依赖 `startCore` 抽取，可并行先搭，等抽取完成后做最后对接。**这是新窗口最可能接手的工作**：

1. **插件壳骨架（服务端）**：`ctx.webServer.register` 挂路由 ——
   - `/api/*`：**逐条 `exact`**（勿注册 `/api` 前缀，重复 `(kind,path)` 会 throw 导致插件无法加载）
   - `/page/*`、`/vendor/*`：各注册**一条 `prefix`**
   - SSE `/api/events`（照官方 `dsh-client-hmr` 范本）
   - 纯 ESM `.mjs` 入口，**不引入 tsc/tsup**
2. **客户端垫片（最小 React 包）**：`sidebar.panellist` 注册一条 + `main` keyed 注册一条 + `<iframe src="/page/agent-acta-page.html">` 的壳（同源，`/api/*` 与 SSE 原样可用）。需新增一套客户端构建链。
3. **生命周期语义重设计**（最难部分）：`/api/shutdown`（原义=退出进程）、`/api/client`（spawn Electron 壳）、`checkIdle`、pid、EADDRINUSE/版本仲裁 ——「本进程独占端口 + 可随时退出」前提在宿主内不成立，需载体适配 + 安全闸，否则一次误触会用掉用户 DSH。
4. **双载体争用规则**：插件启动探 14570/pid，老服务在跑则只挂代理路由、不自己起扫描/归档。
5. **分发决策**：npm 公开 vs GitHub pin-commit（`private:true`/`license:UNLICENSED` 需去掉）。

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
- 宿主源码位置：`E:\DSH Desktop\DSH Desktop Beta\resources\app\node_modules\@deepseek-ai\dsh-*`
- 项目文档纪律（AGENTS.md）：不读 `AGENTLOG-HISTORY.md`；ideas 用 I 号、需求用 R 号；落地需立项 + 需求文档 + 验收