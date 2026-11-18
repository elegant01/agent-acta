# 交接：I11 做成 DSH 插件 —— 2026-09-29 晚状态

> 换新窗口**先读这一份就够**。宿主侧事实的逐条出处都在 `DSH-PLUGIN-PLAN.md` §8，**别再翻 asar、别再重跑探针取证**。
> 分工：claude 侧 = 本仓库的服务/CLI/守卫；DSH 侧（写这份的）= 插件壳与装载实测。

## 一、进度一句话

claude 侧 **Step 0/1/2 + 两次补丁全部完成并验绿**；插件侧 **批 2/3/4 全部落地**（`80d4f1f` 起，已随 `v2.14.2` 推上远端）。
`selftest --cli` 现在 **43 项全绿**（09-30 加了插件那两份验收：`plugin-delivery-test` / `plugin-hosted-test`）。
**A 分支已在真 DSH 上端到端验通**（侧栏图标在、点开出说明页、`cliProbe` 真打到了 14570）；
**hosted 分支离线端到端也验通了**（隔离端口 + 临时数据目录驱动 `apply()`，六类成立），但它原来那条 302 被真宿主跨源拦死，
已改成**入口同源递 HTML + `/api/agent-acta/asset?p=…` 中转静态**（PLAN §8.6 第七轮；注册数 108 → 109 → 让出 `/` 后回 **108**）。
中途那次 **not found** 的原因是 A 分支注册的是
`/api/agent-acta-panel` 而客户端 iframe 指向 `/api/agent-acta/entry`（两边各写各的）—— 已抽成 `ENTRY_PATH` 单一来源。
**真宿主两条都验通了**：A 分支（侧栏图标 + 说明页 + `cliProbe` 真打到 14570）与 hosted 分支
（09-30 用户回报「有了 显示了」—— `--stop` → 退出 DSH → 重开 → 点图标 = 真 Vue3 面板在 iframe 里渲染）。
**发版与留痕都做完了**（tag `v2.14.2` 已推、全局与常驻都换到 2.14.2、ideas/history 三处留痕齐）。
**「插件市场」这条 09-30 已取证**（PLAN §8.9）：宿主**没有**市场功能面，市场是第三方生态（`dshmarket` 插件 + `awesome-dsh-plugin.com/plugins.json`，4392 条）。
目录里 4392 条**全是 npm 包名或 `github:` 简写、没有一条 `git+https`** ⇒ 要进市场得先发 npm（动 `private:true` 与 `license:UNLICENSED`）再提 PR；
而 `git+https://github.com/elegant01/agent-acta.git#v2.14.2` 与 `file:<tgz>` 两条实测装通，**不进市场也分得出去**。
⚠ 别为「让用户看到市场」去 `dsh plugin allow-version` —— `dshmarket@1.66.3` 与本机 runtime `0.2.0-rc.1` peerDeps 不兼容，是宿主自己拦的。

**已做完的**：README / REFERENCE 的插件两节（`5f9f560`）；许可改 **MIT**（去 `private`、补 `LICENSE`、加 `repository`/`author`）；工装源目录 `.dsh-probe/` 已删；**包名换成 `@yxzpro/agent-acta`**（裸名被 npm 相似性规则拒，占名的 `agentacta` 是别人 2026-02 就发的同类项目、无从申诉）⇒ 随 **v2.14.4** 发出，本机 profile 也已迁到新名。
**只剩两件，都在用户手里**：① 发 npm：
```
cd /f/centos/agentLog/agent-acta && npm publish --access public --registry=https://registry.npmjs.org/
```
（2FA 已开、`npm whoami` 通；发布时它会弹浏览器认 security key。发完 `npm view @yxzpro/agent-acta` 能核，再往 `github.com/awesome-dsh-plugin/awesome-dsh-plugin` 提 `data/plugins/*.yml` PR 进那个社区目录 —— 但它条目 `url` 清一色 GitHub，我们已经迁到 GitHub，**这一步能不能过没验过**）；
② Qoder 的 MCP 钉版：现在指 `#v2.14.3`，`/mcp reload` 已生效过一次；要不要跟到 `#v2.14.4` 随你（改名不影响 CLI 与 URL，纯版本号对齐）。

## 二、账（先对这张表，别把东西弄丢）

| 项 | 状态 |
|---|---|
| 推与 tag | **09-30 已推**：`main` → `a2de274`（远端 hooks PASSED），轻量 tag **`v2.14.2`** 已推 ⇒ 别人可以 `dsh plugin --profile desktop add "git+https://github.com/elegant01/agent-acta.git#v2.14.2"`（匿名 `ls-remote` + 空目录 `npm install` 都实测过）。此后新增的文档笔仍只提不推，数以 `git rev-list --count @{u}..HEAD` 为准 |
| 未提交的改动 | 交接类文档每更新一次就会再产生一笔，**以 `git status` 为准**，别看这里写的（代码与守卫提交完就是干净的） |
| DSH profile 里现在装着 | **包名已迁到 `@yxzpro/agent-acta`**（09-30）：`dependencies` / `dsh.profile.bundles` / `node_modules/@yxzpro/agent-acta` 三处同步，装的是 `~/.dsh/yxzpro-agent-acta-2.14.4.tgz` 解出来那份；旧名 `node_modules/agent-acta` 已删（删前先 import 新的、数出 108 条注册才动手）。探针包早已卸载 ⇒ 现在 profile 里 6 个 bundle、**没有手抄漂移** |
| 回滚 profile | `cp ~/.dsh/profiles/desktop/package.json.bak-scope-1790749033074 package.json`（迁包名前一刻的原样留档）；更早两次是 `package.json.bak-probe-off-1790743593755`（卸探针前）与 `...-1790743575121`。另有 4 个 `cordis.patch.yml.bak-*`，时间戳全是 **09-28** —— 不是我这几轮留的（像 provider/codearts 那路），删前先问 |
| `../dist` | 最新是 **`yxzpro-agent-acta-2.14.4.tgz`**（作用域包的 tgz 文件名会去掉 `@`、把 `/` 换成 `-`）：127 文件 / 1,229,536 B / sha1 见 history 的 I11 专节，`pack-smoke --tgz` 全绿。旁边留着 2.13.4–2.14.3 五个旧名发布件，合计 **6 个 / 6.9MB**（要瘦身说一声，别自己删发布件） |
| 全局与线上 | 全局 = **`@yxzpro/agent-acta@2.14.4`**（从 registry.npmjs.org 装的线上件；⚠ 先 `npm rm -g agent-acta` 才装得进作用域名那份 —— 旧名的 `agentacta` bin 链接会撞 `EEXIST`）。常驻 **2.14.4 / build `ff8795728c46` / pid 22396**，跑的是全局那份。**源树与 tag 已到 2.14.5（代理版）**，常驻要再 `agentacta --ensure` 一次才跟上 |
| ⚠ 常驻会**无声死** | 09-30 换班后不到一小时进程就没了：`--status` 说端口空闲、`~/.agent-acta/stdout.log` 是 09-18 的 0 字节文件 —— 因为 `spawnServer()` 用 `stdio: 'ignore'`（`agent-acta-server.mjs:505`），**崩了不留任何日志**。查这类事只能靠 `--status` + `wmic process`，别以为有日志可翻；修它 = spawn 的 stdio 换成数据目录里的滚动日志（独立一条，本次未做） |
| ~~说明页版本烘死在装载那一刻~~ | **已随 B 消失**：现在每次请求现判、直接把 CLI 的面板原样递进来，面板上不再有「插件版本号」这类会过期的字段（PLAN §8.8 有改判记录） |
| ~~双跑中~~ | 已结束：09-30 用户重启 DSH 后，入口答的是 A 分支说明页（200 / 855 B），hosted 没起；宿主自己的 `/` 回到 **401**（认证兜底没被我们抢，`exact /` 那条让位生效） |
| 常驻服务 | 09-30 用户点头后**已换班**（见上一行「全局与线上」）。平时仍守那条纪律：**没人能自己 `--stop`/`--ensure`**，那是停他在用的面板 |

## 三、下一步（顺序 + 每步的判据）

1. ~~**装载验**~~ **✅ 09-30 已通过**：侧栏图标在、点开出的是 A 分支说明页，且页面里回填的 `2.14.1 / a5e72be2c16c`
   跟 `curl 127.0.0.1:14570/api/version` 一致 ⇒ `cliProbe` 在真环境命中。证据在 PLAN §8.6 第六轮。
2. ~~**hosted 验**~~ **✅ 09-30 真宿主验通**（用户回报「有了 显示了」：`--stop` → 退出 DSH → 重开 → 点图标 = 真 Vue3 面板在 iframe 里）。
   过程里坏过两次，都记在 PLAN §8.6 第七轮：① 302 跨源被拦 ⇒ 改**入口同源递 HTML + `/api/agent-acta/asset?p=…` 中转静态**；
   ② **注册 `exact /` 顶掉宿主的认证兜底**（壳启动那一句 `GET /?token=` 要换 303 + set-cookie，被我们的 200 抢走）
   ⇒ DSH 每次开机 authentication failed。`'/'` 已进 `HOSTED_DENY`（注册数 109 → **108**），`test/plugin-hosted-test.mjs` 里有专门一条守它。
   ⚠ 顺序仍有讲究：`cliProbe()` 只在 `apply()` 里跑**一次**，走 A 还是 hosted 是**插件装载那一刻定死的**
   ⇒ 只 `--stop` 不重开 DSH，面板会停在说明页不动（不是 bug）。要按：`--stop` → 彻底退出 DSH → 重开 → 点图标。
   ~~装进 profile 的那份是手抄的~~ **09-30 已换装成真发布件**（`node_modules/agent-acta` 由 `~/.dsh/agent-acta-2.14.2.tgz` 解包而来，dep 也指过去）⇒ 现在 profile == 发布件 == 源树 == tag，不再有「比包新」的漂移。
3. ~~**收尾**~~ **✅ 09-30 做完探针那半**：`@local/agent-acta-probe` 从 `dependencies`/`bundles`/`node_modules` 三处都清了；`~/.dsh/agent-acta-2.14.1.tgz` 删掉（与 `../dist` 重复）。
   **还留着两样**：① 工装源目录 `F:\centos\agentLog\.dsh-probe\`（PLAN §8.7 指着它当证据，要删说一声）；② profile 里 6 个 `.bak`（见第二节那行，4 个不是我留的）。
   ⚠ **这一切要彻底重启 DSH 才生效** —— 现在内存里还是带探针的旧装配。
4. ~~**发版**~~ **✅ 09-30 做完**：2.14.2 → pack（126 文件 / sha1 `00a0bbec234b3d67de074185db484ac331f20cb8`）→ `pack-smoke --tgz` 全绿 → `npm i -g` → 换班（pid 28188）→ tag `v2.14.2` + `main` 已推。
   **只剩这一条**：Qoder 的 MCP 钉版号还写 `#v2.14.1`，改成 `#v2.14.2` 后要 `/mcp reload` 才生效（那是用户的 Qoder 配置，我没动）。
5. ~~**落地留痕**~~ **✅ 09-30 已写**：`agent-log-ideas.md` I11 标题打 ✅ + 落地实况 + §6 第 9 条划掉 + 版本头 **v1.37**；`history.md` 有 I11 归档专节（含发版段与「别人怎么装」）；PLAN §8.2 分批表盖章。

## 四、别重犯（今天全部踩过一遍，出处给在括号里）

- ⚠⚠ **绝不能往宿主注册 `exact /`**：宿主把认证兜底挂在 `/`（壳启动拿 `GET /?token=` 换 303 + set-cookie），而 exact 优先于兜底
  ⇒ 我们一挂，那一问就由面板 HTML 200 应答（无 cookie），**DSH 每次开机 authentication failed**（09-30 实测）。
  `'/'` 已在 `HOSTED_DENY` 里，`test/plugin-hosted-test.mjs` 有一条直接断言注册表里没有 `exact /`。
  入口递 HTML 不靠它 —— `deliver()` 是在自己那条 `/api/agent-acta/entry` 里临时改 `req.url='/'` 借 core 的路由。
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
  ⚠ 更正先前写下的「hosted 分支不许驱动 apply()」：禁令的真正内容是**别在用户的数据目录上起第二个索引写者**。
  把 `USERPROFILE`/`HOME`/`APPDATA`/`HERMES_HOME` 全换进 `mkdtemp` + `AGENT_LOG_PORT` 挪开，就可以端到端驱动（`test/plugin-hosted-test.mjs` 是这一份）。
- **EXTRA 那几条要在 passthrough 循环里先 `continue` 再单独挂**：`hostedRouteSpecs()` 已含它们，
  而重复 `(kind,path)` 在宿主里是 throw + **先注册的赢** ⇒ 真 handler 永远轮不到，症状只是「面板空白/404」，不报错。
  守卫读的是纯函数、**看不见 handler 的差别**，所以这一面归 `plugin-hosted-test.mjs`。
- **`/page/*`、`/vendor/*` 在浏览器侧 404 不是注册坏了**：exact 注册没问题（curl 宿主 http 口 200），是 `dsh-app://app` 只代理 `/api/*`。
  ⇒ 光改入口不够，引用必须搬进 `/api` 命名空间（现在由 `ASSET_PATH?p=…` 中转 + 递送时改写引号后面那一处）。
  注册总数因此 108 → 109，再因让出 `/` 回到 **108**；守卫 [5] 的应等数现算，所以它自动跟着绿。
- **`apply()` 必须 `return ctx.inject(…)`**：不然 `await apply()` 只是「发起了」装配，测试对着空注册表**静默空跑**（我第一版 hosted 测试就是这么红了 [1] 才发现的）。
- **两路会话互相贴汇报时，先 `cmp` 文件再记账**：09-30 对方汇报了三条「已修」，源树与 profile 安装件逐字节比对后**一条都不存在**。
  结论方向可以采纳（iframe 空白是真的），「已落地」必须自己验。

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
