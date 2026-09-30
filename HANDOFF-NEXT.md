# 交接：I11 做成 DSH 插件 —— 2026-09-29 晚状态

> 换新窗口**先读这一份就够**。宿主侧事实的逐条出处都在 `DSH-PLUGIN-PLAN.md` §8，**别再翻 asar、别再重跑探针取证**。
> 分工：claude 侧 = 本仓库的服务/CLI/守卫；DSH 侧（写这份的）= 插件壳与装载实测。

## 一、进度一句话

claude 侧 **Step 0/1/2 + 两次补丁全部完成并验绿**（`selftest` 41 项全绿）；插件侧 **批 2/3 已落盘但未提交**、
**批 4 已装进 DSH profile 并实测过一轮**：侧栏图标**出来了**、点进去**曾经 not found** —— 原因是 A 分支注册的是
`/api/agent-acta-panel` 而客户端 iframe 指向 `/api/agent-acta/entry`（两边各写各的）。已抽成 `plugin/plugin.mjs`
导出的 `ENTRY_PATH` 单一来源，两个分支都用它，修复也已手工同步进 profile（**下次重新 pack 才会自然带上，别再手工覆盖**）。

## 二、账（先对这张表，别把东西弄丢）

| 项 | 状态 |
|---|---|
| 未推的提交 | `main` **ahead 7**：`6063fcd` `e367e10` `a6d077b` `d752690` `40f2d3d` `33319eb` `fa5d668`（claude 提完没推） |
| 未提交的改动 | 4 个：`plugin/plugin.mjs`（**新增，未 tracked**，批 2 服务端壳 + 这次的 `ENTRY_PATH` 修复）· `plugin/client.js`（iframe 地址改指 `ENTRY_PATH`）· `package.json`（`exports` / `files:"plugin/"` / `dsh.*`）· `HANDOFF-NEXT.md`（本文件）。`DSH-PLUGIN-PLAN.md` 与 `test/routes.expected.json` **已随 `40f2d3d` 提交掉了**，别以为还欠着 |
| DSH profile 里现在装着 | `agent-acta` 3.64MB（正式件，解包自 `npm pack`）+ `@local/agent-acta-probe` 0.03MB（诊断用，可清）；tgz 留在 `~/.dsh/agent-acta-2.14.1.tgz`。**注意**：修好「not found」的 `plugin/plugin.mjs`、`plugin/client.js` 是我**手抄进 profile** 的（`node_modules/agent-acta/plugin/`），所以 profile 那份比包里的其它文件新 —— 下次重打 `npm pack` 会覆盖掉，别把它当成「已安装的就是正确版本」的依据 |
| 回滚 profile | `cp ~/.dsh/profiles/desktop/package.json.bak-plugin-1790676550327 package.json` + `rm -rf node_modules/agent-acta ~/.dsh/agent-acta-2.14.1.tgz` |
| `../dist` | 最新是 **Step 1 之前**打的 `agent-acta-2.14.1.tgz` ⇒ `pack-smoke` 不带 `--tgz` 会验到旧包、假绿。下一个发布号建议 **2.14.2** |
| 常驻服务 | 14570 上跑的是 build **`a5e72be2c16c`**（pid 4000，`pageBuild afefc1204f5d`），当前源树算出来是 `ff8795728c46` ⇒ **它比代码旧，我没动过它，也别去换班**（见第五节） |

## 三、下一步（顺序 + 每步的判据）

1. **装载验**（需要用户：彻底退出 DSH 再启动，进程全没才算）—— **图标那半已过**，这次只看点开的内容
   判据：点开「AgentActa」出现**说明页**（暂定 A 分支，因为 14570 在跑），不再是 `not found`；说明页里要指到 `agentacta --stop` 的处置。
   还看到 not found ⇒ 先 curl 宿主端口（动态，读 `webServer.port`，今天=19387）`/api/agent-acta/entry`：
   401 `unauthorized` = **路由没注册**（A 分支没跑到 / 插件没加载）；200 = 注册在、是 iframe/origin 那一侧的问题。
   侧栏没图标 ⇒ 回看 `dsh.client.inject` 与 `load({id})` 的 id 是否等于包名。
2. **hosted 验**（要用户暂时 `agentacta --stop`，**谁都不能自己停那个服务**）—— 三件至今没验到：
   ① `dsh-app://app` 页面里的 iframe 被 **302 跳到 http origin** 会不会被 CSP 挡（`/api/agent-acta/entry` 那条）；
   ② 108 条注册里有没有跟宿主撞名的（逐条 try 过，最坏是个别 404 而非插件不加载）；
   ③ SSE 与写操作在新 Origin 闸下的实际表现。
3. **收尾**：清探针（连同 `@local/...` 的 deps/bundles）、清多余 `.bak`、把 §8.7 那份「一次性工装」撤掉。
4. **发版**（归用户按）：2.14.2 → pack → `pack-smoke --tgz` → `npm i -g` → 换班 → tag `v2.14.2` → 改 Qoder 钉版号 `#v2.14.2` → `/mcp reload`。
5. **落地留痕**（跑通之后才写）：`agent-log-ideas.md` 的 I11 标题打 ✅ + §6 划掉 + `history.md` 建专节。现在**先不写**。

## 四、别重犯（今天全部踩过一遍，出处给在括号里）

- `prefix` 路由在宿主上**不生效**（注册不报错、请求根本不进 handler）⇒ 静态文件必须逐条 `exact`（PLAN §8.6）
- 静态清单**必须递归**：`vendor/` 是 60 个（含 `vendor/svg` 54 个图标），总数 **78**；先前记成 24/52 都是不递归害的
- 宿主前端是 `dsh-app://app`，**只把 `/api/*` 代理到 webServer** ⇒ 面板 HTML 得从 `/api/…` 递（PLAN §8.6）
- `sidebar.panellist` **没有 `icon` 参数**（注册的组件本身就是图标）；`main` 用 `key` 且须等于那个 `id`（不是 `entryKey`）（§8.4）
- 客户端模块 `load({ id })` 的 **id 必须等于包名**；同 id 重复注册会抛；可 `require` 的只有种子表九个模块（§8.4）
- `dsh.client.inject` **必须列出声明那两个 slot 的宿主包**（`dsh-client-ui-sidebar` / `dsh-client-ui-layout`），否则图标不出现 —— 今天「没有 AC 探针」就是这个
- **别靠驱动 `apply()` 数注册**：那会真起 hosted 服务、在用户机器上多出第二个索引写者 ⇒ 用导出的纯函数 `hostedRouteSpecs()`
- 全局 `console.log` monkey-patch 已拆（它会把**宿主**的日志也改道）；新门在 `test/lib/import-side-effects.mjs`
  —— 顺带教训：`mcp-test` 那条「stdout 纯净」在这套 fixture 下曾是**空判据**，判据要能自己证明非空
- ~~profile 的 `package.json` 现在带 BOM（宿主重写的），写回时保留~~ **这条已被下面那条推翻**：宿主读不回带 BOM 的文件，写回去必须不写 BOM
- Git Bash 里 `tar` 吃绝对 Windows 路径会把 `C:` 当远程主机（要 `--force-local` + 相对路径 + `cwd`）；
  node 不认 `/c/Users/...` 这种路径；`execSync` 走 cmd，里面没有 `du`/`find`/`wc`
- **改活文档别拿标题行/相邻行当编辑锚点**（今天连犯五次，每次都是把锚点那行吃掉 —— 包括刚才写这条纪律时又犯了一次）
- **profile 的 `package.json` 绝对不能带 BOM** —— 宿主 `readProfileManifest`（`dsh-app-boot/lib/index.js:835`）直接 `JSON.parse`，
  带 BOM 会让**整个 DSH 启动崩**（实测留下 `crash-…-host.log`：`DesktopHostFatalError: Unexpected token '﻿'`）。
  我 09-29 18:2x 按「宿主产出带 BOM」照抄保留了一次，直接把人家一次启动搞崩了 —— 读的时候要剥，**写回去必须不写**。
- **两支共用同一条入口路径**：`ENTRY_PATH = '/api/agent-acta/entry'`。第一版 A 分支挂的是 `/api/agent-acta-panel`，
  而 `client.js` 的 iframe 指 entry ⇒ 落到宿主 `/api` 闸上答 `unauthorized`/`not found`（用户看到的就是这个）。
  改完 A 分支只注册一条、且就是那条入口（已用假 ctx 驱动 A 分支验过；**hosted 分支不许这么驱动**，会真起第二个索引写者）。
- **入口那条在 hosted 分支要 `continue` 掉**：`hostedRouteSpecs()` 里已经含它（`HOSTED_EXTRA`），循环若照着逐条 `passthrough` 注册，
  core 没这条路由 ⇒ 答 404；而后面那条 302 因为「重复 (kind,path) = throw + 先注册的赢」永远挂不上 —— 表面看像"A 分支修好了"，
  等 `--stop` 之后会**再坏一次**。路径集合两边都是 108 条，守卫照旧对账，但**守卫看不见 handler 的差别**（它读纯函数，不读 apply）。

## 五、红线（用户定的，别越）

- **不许动 14570**：`--stop` / `--ensure` 都是停他在用的面板，验证一律走隔离端口 + 临时 profile（见记忆 `server-reload-after-parser-edits`）
- 保持**只读本地 + stdio + 127.0.0.1**：不加网络出口、不做服务器中转/多人汇总（已被否，见 `local-only-no-relay`）
- Vue3 **面板本体零重写**；`widget/*` 不管；iframe 形态定 **乙**（不注入宿主主题，丙 记待办，PLAN §8.5）
- **发布归用户**，我只写进仓库；`private:true` 现在不用去
- 文件面切分：插件侧不碰 `agent-acta-server.mjs`；`package.json` 按字段分边（claude 管 `files`，插件侧管 `exports`/`dsh.*`）
- 禁 `npx` / `tsc`（AGENTS.md）；验证 = `node --check` + curl + 浏览器 MCP 量 DOM（不截图）
- 双载体：暂定 **A**（PLAN §8.8，问三次没答就按 A 做，实现成开关便于改判）

## 六、还挂着的小事

- Qoder 的 `agent_acta` MCP（钉 `#v2.14.1` 那份 npx）**这轮掉线未查**；跟 DSH 无关，别混在一起查
- 探针包与它的 `probe-evidence.json` 还在 profile / `.dsh-probe/`，验完一起清
- `claude-step.md` 与本文的「谁做什么」措辞已随提交更新，下一个窗口**不用再给 claude 开提示词**，除非它自己那条链被改动

## 七、读什么

- 宿主事实与分批：`DSH-PLUGIN-PLAN.md` §8（§8.5 面板形态定案 · §8.6 实测结论 · §8.7 装载方法 · §8.8 双载体）
- 服务侧改造与守卫：`claude-step.md`（§0.5 是给两边的切分与会签接口）
- 路由与静态资源账：`test/routes.expected.json`（33 条 API + 78 个静态文件，含 `probe` / `hosted` / `assets`）
- 参考插件（本机已装，形状照它）：`~/.dsh/profiles/desktop/node_modules/dsh-codebuddy-cli/`
