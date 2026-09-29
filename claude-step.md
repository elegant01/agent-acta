# claude-step.md —— agent-acta 服务/CLI 拆分实施单

> 来源：`DSH-PLUGIN-REVIEW.md`（I11 / DSH 插件化评审）§5 的动作 2–4。
> 状态：**待开工**。本文是可直接照着做的实施单，含行号锚点、判据、回滚点。
> 写于 2026-09-22。行号基于当时的 `agent-acta-server.mjs`（3543 行）——动手前请先核对锚点是否漂移。

---

## 0. 为什么做这件事

评审判定 I11（把 agent-acta 做成 DSH 插件）方向成立、价值高，但**打回了方案**，主要理由：

方案的硬约束 1 要求 `agent-acta-server.mjs` **内容指纹不变**，同时要求插件壳「`import` 同一套核心」。
**这两件事不能同时成立**：

- `:81` `const ARGV = process.argv.slice(2)` —— 模块顶层无条件读宿主进程的 argv
- `:3521` `server.listen(PORT, '127.0.0.1', ...)` —— 模块顶层无条件起服务
- 没有 `import.meta.main` 守卫、没有导出的 `startCore()`

插件壳一旦 `import` 它，结果是在 DSH 进程里再起一个 14570 服务 + 拿 DSH 的 argv 跑 agent-acta 的 CLI 分发。

方案自己给的退路是「插件壳另写一份装配代码」，而 `legacy-cli-guard.mjs` 又要求老文件字节指纹不变
—— 两者叠加 = 插件载体从第一天起就是个**必然腐烂的 fork**，而且守卫会把唯一正确的修法标红。

**本次要做的**：把服务侧抽成可被两个载体共用的 `core/service.mjs`，CLI 退化为薄入口。
**判据从「字节不变」改为「行为不变」** —— 这才是能长期守住的约定。

## 0.5 前提更正 + 与插件侧的并行切分（2026-09-29，DSH 侧写的）

> 本文写于 2026-09-22，当时 `agent-acta-server.mjs` 是 3543 行；现在 **4922 行**，中间落地了 MCP server（R31）。
> 下面两条是**前提级**的过期，不更正就会照着旧结论去做一件已经不需要做的事。§2 那三个 `import.meta.url` 风险与 Step 0 的守卫**全部仍然成立**。

### 更正 1：§0 的「import 事故」已经被 `LIB` 门防住了

§0 说「插件壳一旦 `import` 它，结果是在 DSH 进程里再起一个 14570 服务 + 拿 DSH 的 argv 跑 CLI 分发」——
那是当时的事实。现在文件里已经有一道按「是不是入口」判的门：

- `:140` `const LIB = !sameModule(path.resolve(process.argv[1] || ''), SELF_MODULE)`
- `:4896` `if (!LIB) await runCli();` —— CLI 分发与 `server.listen`（`:4871`，在 `runCli()` 的默认分支里）整条都不跑
- `:162` CLI 参数校验、`:1482` `setSaveHook(LIB ? () => {} : scheduleSave)`、`:2213` `initSearch({ readOnly: LIB })`
- `:4903` `export const LIBRO`（`mcp-server.mjs` 就是靠它跑起来的，`test/mcp-test.mjs` 里还有「跑前跑后整棵树逐字节相同」的只读断言）

⇒ **不要再为「防 import 副作用」去补一道 `import.meta.main` 守卫，那是重复劳动**。
但缺口换了个位置，而且更深：`LIB` 的语义是**只读**（不落盘、不扫描、不挂定时器），而插件要的 `hosted` 模式
**要写盘、要扫、要广播 SSE、要建搜索索引**，同时又**不能 listen、不能写 pid、不能空闲自停、不能退出宿主进程**。
布尔 `LIB` 装不下这第三种组合 ⇒ Step 2 的 `start(opts)` 请把判据改成三态：

```
MODE ∈ { 'cli' | 'lib' | 'hosted' }     // 建议 opts：{ mode, keepAlive, listen, exitPolicy }
```

- `lib`：维持今天的现状（MCP 用它，行为一个字都不能变）
- `hosted`：写路径全开，但 `listen:false`、不写 `PID_FILE`、不挂 `checkIdle`（`:3476` / `:3485`）、`stop(reason)` **不 `process.exit`**
- `cli`：今天默认分支那一整套

这一条与 `DSH-PLUGIN-PLAN.md` §8.1 是同一件事的两种写法，**以实现落在这份实施单里为准**（插件侧照 `start(opts)` 调用，不再另起一套）。

### 更正 2：§3.1 第 5 条「路由清单 24 条」的数不对，而且清单已经生成好了

实测 handler 里是 **33 条 `u.pathname === '…'` 精确判定 + 2 条 `startsWith` 前缀**（`/page/`、`/vendor/`）+ 404 兜底。
清单我已扫出来落盘：**`test/routes.expected.json`**（每条带 `method` / `probe` / `hosted` 三个字段），
守卫直接读它，别再人肉数第二份 —— 两边各数一遍正是「插件悄悄少挂一条 API」的成因。

Step 0 落地时有三件事是这份清单教出来的，写进断言里（都已对代码核过）：

1. **27 条 GET 即达**：逐条打，断言 `statusCode !== 404`（也别是 405）。
2. **2 条要故意用 GET 打**（`/api/shutdown`、`/api/client`）：它们进入分支后才判 `method !== 'POST' → 405`，
   所以 **405 就是「路由在表里」的证据**；真 POST 会把服务停掉 / 起一个 Electron 壳。守卫要是图省事 POST 它们，等于每跑一次测试杀一次服务。
3. **3 条 `POST` 才命中、且真 POST 会改状态**（`/api/archive/skip`、`/api/agents/toggle`、`/api/trae/clear-key`）：
   它们的写法是 `pathname && req.method === 'POST'` 同判 ⇒ **GET 不 405 而是落到 404**，把它当「路由丢了」误报就错了；
   要断言只能 POST，而 POST 就动 `config.json` ⇒ 必须整套在隔离 profile 里打（照 §3.1 引的 `doctor-test.mjs` 手法）。
4. 另有一条 `/api/trae/capture-key` **GET 即达但会真的去抓密钥（可能弹 UAC）** ⇒ 守卫不许打它，改为「断言它出现在抽出来的路由表里」。

⇒ 结论：Step 2 把路由从硬编码 `if` 链抽成**可导出的表**之后，守卫的写法应该是「**表 ≡ `routes.expected.json`**」再叠加可达性抽样，
而不是「对 33 条全打一遍」—— 后者按上面四条分类做不对、还每次都在改用户配置。

### 并行切分（谁动哪些文件；两条会话同写一棵树，边界要写死）

插件侧（DSH 那半）与 claude 侧可并行，前提是**文件面不重叠**，已核对如下：

| 归属 | 独占文件 |
|---|---|
| **claude 侧（本文 Step 0/1/2）** | `agent-acta-server.mjs`、新建 `core/service.mjs`、`test/cli-behavior-guard.mjs`、`test/run-all.mjs`，以及 `package.json` 的 `files:["core/"]` |
| **插件侧（Step 3/4）** | 新建 `plugin.mjs`、`client.js`、`cordis.patch.yml`，以及 `package.json` 的 `exports` / `dsh.*`；**`routes.expected.json` 只读不改** |

- **硬约定：插件侧一行不碰 `agent-acta-server.mjs`**。hosted 模式需要的老入口改动全部以本实施单为准（§5 已经预留了那一格），
  插件侧不重复改 —— 两条会话同时写一个 4922 行文件，就是 2026-09-23 那次「pack 打进去半写服务端」的翻版。
- `package.json` 是唯一交集，按上面切字段；去 `private` / 改 `license` 留到发布前一步（用户自己发），两边都不碰。
- **接口会签就一条**：`core/service.mjs` 导出 `handle(req,res)` + 路由表 + `start(opts)` / `stop(reason)`。
  插件侧批 2 全部依赖这一组签名；先按本节的形状实现，实现完再对接，**不要等对方写完才开始写自己的半边**。

### 更正 3：Step 0 落地时的三处事实订正（2026-09-29，claude 侧写，Step 0 提交）

落地 Step 0 时发现 §3 有几处前提已经不成立，照原样做会做出**第二个清单独占**。以此处为准：

1. **§3.2 的 `test/run-all.mjs` 不新建**。R32 已经落地了 `test/selftest.mjs`：串行跑 `test/*.mjs`、`GROUPS`/`SUITES`
   登记表、超时与 pass/fail/timeout 三态、每条跳过理由、结果落 `~/.agent-acta/selftest.json`（页面「解析器自检」
   读的就是它）。§3.2 的前提「现在没有 scripts，35 个测试得手敲」是 2026-09-22 的旧账。
   更要紧的是 `test/selftest-contract-test.mjs` **强制 `test/` 下每个 `.mjs` 都登记进 `SUITES`** ——
   再写一个 runner 等于两套清单必然漂移，正是 §0.5 更正 2 反对的那件事。
   ⇒ Step 0 改为：把 `test/cli-behavior-guard.mjs` 登记进 `selftest.mjs` 的 `cli` 组（默认跑）。
2. **§3.1 第 5 条的判据要精确到「不是兜底 404」，不是「不是 404」**。handler 最后一行兜底答的是**裸文本**
   `not found`，而路由**自己**答的 404 是 JSON。用「statusCode != 404」会在这两条上假红：`/api/repro`
   （缺 id）与 `/api/archive/entry`（还没归档到这个 key）—— 空 profile 上它们本来就该 404，且那是路由
   自己的分支。守卫另立一条**地基断言**（不存在的路由必须仍是裸文本 404），兜底写法一旦改掉会当场红，
   免得所有「不是兜底 404」判断静默退化成永远为假、整套守卫空转。
3. **`/api/trae/capture-key` 的「真 GET 就触发」与代码不符**：handler 里 `GET` 只回 `traeCaptureState()`，
   `POST` 才 `startTraeCapture()`。守卫仍按红线**不打它**（改为断言它还在源码里），但 `routes.expected.json`
   那条 `reason` 该改（该文件归插件侧只读，claude 侧没动它）。
4. 另记：`--archive` **不属于**「纯查询」——`runArchiveCli` 头三行就是 `migrateDataDir` + `mkdirSync(DATA_DIR)`
   + `loadConfig`，它本来就会建数据目录。§3.1 第 2 条那份零副作用名单只有
   `--help` / `--version` / `-v` / `--where` / `--status` / `--doctor`，混进 `--archive` 会假红。

### 更正 4：Step 1 落地时的五处订正（2026-09-29，claude 侧写，Step 1 提交）

服务侧已搬进 `core/service.mjs`（4003 行），入口剩 1078 行。§2 那三条都按写好的处理了，
但实测**`import.meta.url` 派生值一共有五个**，另两处 §2 没列：

1. **`LIB`（原 `:140`）——比 §2 那三条更阴的一个。** 判据原本是「argv[1] 是不是**本文件**」。搬进 core 后
   本文件成了 `core/service.mjs`，正常跑 CLI 时 argv[1] ≠ 它 ⇒ **LIB 恒为真** ⇒ 服务静默变成只读模式、
   一个字都不落盘，而且**不报错**。改成判「argv[1] 是不是包根下的入口 `agent-acta-server.mjs`」。
2. **`spawnServer()` 里那句 `fileURLToPath(import.meta.url)`（原 `:4338`）**：它 spawn 的是**入口文件本身**。
   跟着搬进 core 就会去 spawn `core/service.mjs`（argv[1] 不是入口 ⇒ LIB 为真 ⇒ 什么都不发生）。
   ⇒ `spawnServer` / `runEnsure` / `runClient` 整串**留在入口**。

另外三处：

3. **`/api/client` → `runClient` 是一条服务侧 → CLI 侧的**反向**依赖**，§4 那张「CLI 几乎只依赖常量 +
   前向查询函数」的 import 表没算到它（`/api/client` 处理器要唤起悬浮卡片）。而 `runClient` 又不能搬（见上条）。
   ⇒ core 加了一个可空钩子 **`setClientSpawner(fn)`**，入口启动时把 `runClient` 注进去。
   **这是 Step 1 里唯一一处不是纯搬家的地方**：只加钩子、没动任何原有分支；没注入时会打一行话说清楚
   而不是静默。Step 2 的 `start(opts)` 可以直接把它收成一个 opts 字段（如 `opts.onClientRequest`）。
4. **`hasRealConfig` / `legacyWithConfig` 归服务侧。** `saveConfig`（原 `:519`）与 `loadConfig`（原 `:697`）
   都要用它们（配置写盘的保险丝），而 core 不能反向 import 入口 ⇒ 这两个小函数随搬家挪进 core。
   它们原先待在「数据目录搬迁」那一段纯属位置巧合。
5. **`ENSURE` 泄漏要先搬对再按 §5 收。** 它原本是入口的 const，而服务代码（SSE 心跳定时器）直接读它；
   搬进 core 后入口那份不在作用域里 ⇒ core 自带一份**同名表达式**，改名 `ENSURE_FLAG` 让它可 grep
   （表达式一个字没改）。Step 2 按 §5 换成 `start({ keepAlive })` 后删掉。
6. **两个测试要跟着改**：`shared-snippet-test.mjs` 与 `page-components-test.mjs` 是**读服务端源码正文**
   做断言的（抠 `SHARED_JS`），搬家后「服务端源码」是两个以上文件。新增 `test/lib/server-src.mjs`
   统一取正文（入口 + `core/*.mjs`），两个测试改调 `serviceSource()` —— 不让每个测试各拼一份文件列表，
   因为漏一半的失败方向是「断言**意外变绿**」。其余 39 个测试不受影响：它们把入口当**可执行文件**跑，
   入口仍然是 CLI 入口。

**BUILD 的范围**（§2 第 3 行）落地为：`agent-acta-server.mjs` + `core/*.mjs`，按文件名排序、名字进哈希。
**不含** `archive.mjs` / `search.mjs` / `mcp-server.mjs` —— 搬家前也只哈希入口一个，本步只补回「因搬家
而变窄」的那部分，不顺手扩面（扩面会让每次改搜索/归档都触发一次换班提示）。

### 更正 5：Step 2 落地时的会签面与十三处订正（2026-09-29，claude 侧写，Step 2 提交）

**这是插件侧唯一需要读的一节**：形状与 §5 的旧写法有出入的地方全在这里，以本节为准。

#### 5.1 四个导出签名（最终形状，插件侧照这个写 plugin.mjs）

```js
import { handle, ROUTES, ROUTE_PREFIXES, start, stop, MODE, MODES } from 'agent-acta/core/service.mjs';

handle(req, res)            // 请求入口。宿主内**只要它**，不要 server 对象
ROUTES                      // 33 条精确路由：[{ path, method, methods, miss, fn }]
ROUTE_PREFIXES              // 2 条前缀路由：[{ path, fn }]（'/vendor/'、'/page/'）
await start(opts)           // opts = { mode, keepAlive, listen, exitPolicy }，返回 { mode, listen, keepAlive }
stop(reason)                // 停服务；退不退出进程由 start 注入的 exitPolicy 决定
MODE / MODES                // 当前载体名 / 合法载体名数组，供宿主自查
```
- **字段没有改名**（与 §5 第 3 条、§0.5 更正 1 写的 `{ mode, keepAlive, listen, exitPolicy }` 一致），
  默认值：`mode='cli'`、`keepAlive=true`、`listen = (mode==='cli')`、`exitPolicy` 按 mode 给
  （cli → `c => process.exit(c)`，其余 → 空函数）。宿主侧**显式传**比依赖默认值好：
  插件至少该写 `{ mode:'hosted', listen:false, keepAlive:true, exitPolicy: () => {} }`。
- `MODE` / `MODES` 是本次多导出的两个名字（自查用，插件可以不 import）。
- `stop()` 对**没 start 过**的进程也安全（它就是日志 + 清理）。

#### 5.2 `migrateDataDir` 没有搬进 `start()`（§5 的 `:3502-3506` 那半句作废）

§5 说 `start()` 承接 `migrateDataDir / mkdir / loadConfig / loadModelDisplayMap`。实测它**只在入口**
（Step 1 搬完就留在那儿了：它要探端口，是「老 CLI 的数据往哪搬」的入口语义）。搬进 core 要连
`portOpen` 一起搬，更要紧的是**宿主里的插件不该替用户搬数据目录** —— 配置搬错是整件事里唯一不可逆的
损失。所以：`migrateDataDir` 留在入口、`start()` 之前 `await`；`start()` 只做
`mkdirSync(DATA_DIR)` + `loadConfig()` + `loadModelDisplayMap(QODER_RUNS_DIR)`。
⇒ **hosted 模式下不搬目录**。已经在跑 CLI 服务的机器上无所谓（早就搬过）；全新机器上先有一次
`agentacta --ensure` 就位即可。这是取舍，不是遗漏。

#### 5.3 定时器登记面 = **全部常驻定时器**，不是 §5 点名的两个

§5 只让登记 `saveIndex` 的 60s 与 `checkIdle` 的 30s。但 hosted 的 `stop(reason)` 语义是「只停循环」——
漏掉扫描自续期 / 归档轮 / 搜索轮任何一个，宿主那边「已经停掉的服务」还在后台扫盘写索引。
所以 core 里加了一张登记表（`timers` + `after/every/cancel/clearTimers`），把
**心跳 / 扫描自续期 / saveIndex / checkIdle / 归档轮 / 搜索轮 / scheduleSave** 全登记进去，
`stop()` 一句 `clearTimers()` 全撤。语义与裸 `setInterval/setTimeout` 逐字相同，只是可撤销。
一次性定时器用 `after()` 自撤登记（否则自续期的 `scanTimer` 会在表里攒句柄）。

#### 5.4 其余十处（按落地顺序）

1. **`ENSURE_FLAG` 已删**。SSE 心跳改由 `start({ keepAlive })` 挂（`startHeartbeat()`，25s 不变）；
   `--ensure` 那个进程根本不调 `start()`，所以「不挂定时器」不用再判旗标。服务侧现在**一个 CLI 旗标都不认**。
2. **退出策略默认空函数**（不是 `process.exit`）：失败方向的选择 —— 宿主忘了传也绝不会关掉 DSH；
   cli 那条路在入口显式传 `c => process.exit(c)`。
3. **写闸有三处**（`saveConfig` / `loadIndex` 的旧索引改名 / `saveIndex`），Step 1 只搬对了后两处的可见性，
   `saveConfig` 与 `loadConfig` 里那两处 `LIB` 在本次一并换成 `MODE === 'lib'`。
   ⚠ 教训：`node --check` 查不出这个（`LIB` 是运行到才 ReferenceError），**下一次再做这类改名，
   必须先把基线文件里这个标识符的**全部**出现处列出来逐条对**，别靠 grep 单个模式。
4. **装配点合并成 `assemble()`**（`initArchive` + `initSearch` + `setSaveHook` 三处一处也不散）。
   模块加载时装一遍（**lib 模式就到这儿为止**，它不经过 `start()`，而这一遍与 Step 1 前逐字一致），
   `start()` 里按新 MODE 再装一遍 —— 不重装的话 hosted 会得到一个「能扫不能存」的服务，而且不报错。
5. **`checkPageAssets()`**：原来写在入口 listen 回调里的页面自检（R12 / R25 批 0）提成具名函数搬进 core，
   仍由 listen 回调调用。hosted 不调（它不 listen，且这不是它的门）。
6. **`--ensure` 那条路不再有模块级心跳**，`runEnsure` 行为不变（它本来就 `process.exit(0)`）。
7. **hosted 会在 `start()` 里主动踢首扫**（`if (!listen) startScanning()`）。常规路径的首扫由
   `/api/ping` 触发，而 hosted 没有自己的端口、没人 ping 它；不主动踢的话「写路径开着但什么都不发生」
   （归档轮 / 搜索轮 / 周期落盘全挂在 `startScanning` 里）。
8. **`server.on('error')` 留在入口**（EADDRINUSE 那段 CLI 话术用了 `probeVersion`）。
   顺序：入口先 `server.on('error', …)` 再 `await start({listen:true})`。`server` 仍然导出。
9. **路由表就是派发表**，不是「声明一份、实现另一份」：`handle()` 遍历 `ROUTES` 找 `path`，命中后按
   `methods` / `miss` 决定放行还是答 405。`miss` 两种取值的来历：
   `'405'` = 原来写作「进分支后再判 `req.method`」（`/api/shutdown`、`/api/client`）；
   `'404'` = 原来写作 `pathname && req.method === 'POST'` 同判（三条 isolated）。
   `/api/agents`、`/api/trae/capture-key`、`/api/cursor-hook`、`/api/settings`、`/api/alert`、
   `/api/ctxwindows`、`/api/repro` 的 `methods` 是 `null`：它们分支在函数体里，**一行没动**（搬进表
   反而会改掉 405 响应头的形状）。前缀路由单独一张 `ROUTE_PREFIXES`，精确路由扫完再扫它。
10. **`test/lib/routes-of.mjs`** 是新文件：用**子进程**把导出的表打成一行 JSON 给守卫读。
    为什么是子进程：core 被 import 时会把 `console.log` 改道 stderr，守卫自己 import 它会让
    自己的 ✓/✗ 全跑 stderr 去。**不在** `test/` 顶层，所以不受 `selftest-contract-test` 的登记表约束。

#### 5.5 守卫新增的 [5] 节（原 [5] 路由可达性顺延为 [6]）

- **表 ≡ `routes.expected.json`**：路径集合全等、逐条 `method` 逐字一致、前缀集合全等，
  外加两条**内部一致性**：对外的 `method` 必须落在实现接受的 `methods` 里；
  `miss` 必须与清单的 `probe` 对得上（`isolated → 404`、`GET:405 → 405`）。
  —— 这就是「源码字符串匹配」的替代品：字符串匹配只能证明「源码里有一行长得像路由」，
  证明不了它真会被派发到（表是 `handle()` 派发用的那一张）。
- **assets 三向对账**：清单每条都在盘上 + `page/` 与 `vendor/` **递归**全集与清单全等 +
  主页引用的每个 `/page/*` 都在清单里（第二向，防漏挂）。**size 字段刻意不比** —— 改一行页面代码
  就红的断言是第二个指纹陷阱（「红三次就没人看」，见 §3.1 的判据说明）。
  **必须递归**：图标在 `vendor/svg/` 下，只看顶层的话它们既不在清单也不在盘列表里 —— 两边一起错、
  断言还绿，正是「检查被削弱」那个形状。清单条数 2026-09-29 由插件侧从 24 扩到 78
  （`vendor` 递归含 54 个图标），见更正 7。
- 非空验证已做（§3.3 的要求）：清单里凭空加一条路由 → 两行红；清单里删一个 vendor 资产 → 两行红；
  盘上多一个 `vendor/svg/*.svg`（顶层列法永远看不见的那种）→ 一行红，且点名到具体文件。

#### 5.6 已知遗留（不在本步范围，交给后续）

- ~~`/vendor/svg/*.svg` 不在 24 条资产白名单里~~ —— **已由插件侧闭环**（2026-09-29 更正 7）：
  白名单扩到 78 条，vendor 递归含 54 个图标。claude 侧只跟着改了对账口径，没动清单内容。
- `mcp-server.mjs:12` 与 `test/selftest.mjs:31` 的注释里还写着「LIB 模式」，指的是现在的 `MODE==='lib'`，
  语义没变、只是名字旧了（`selftest.mjs` 那条已顺手改）。

### 更正 6：Origin 闸 —— 会签面新增一个 opts 字段（2026-09-29，claude 侧，Step 2 补丁单独提交）

**这是 Step 2 之后补的一处，独立提交**。起因：`badOrigin()` 把同源判据硬绑在 `PORT` 上
（`ou.port === String(PORT)`）。CLI 下对，**宿主里错**：面板 iframe 的 Origin 是
`http://127.0.0.1:<宿主端口>` 或 `dsh-app://app`，端口永远不是 14570 ⇒ `badOrigin(req)` 的
**13 处调用点（全部写路径）** 一律 403。症状极具误导性：**面板读得到、任何保存都失败** ——
读路径不查 Origin，所以「连接明明是通的」，排障会往 CORS / 反代 / 权限上找。

#### 6.1 会签面变化（**插件侧注意**）

`start(opts)` 多一个**可选**字段：

```js
start({ mode:'hosted', listen:false, keepAlive:true, exitPolicy:()=>{}, originIsLocal })
//                                                                        ↑ 新增，可选
// originIsLocal: u => boolean   —— u 是 Origin 头解析出的 URL；返回 true = 放行这次写请求
```

- **不传** = 用按 `MODE` 的内置判据（推荐起点：多半不用传）。
- 传**非函数**（含 `null`/`false`）= 回到内置判据。`start()` **每次都会重置**这个判据，
  免得同一进程里两次 `start` 之间串味。
- 另有导出 `setOriginGate(fn)`（同样传函数覆盖 / 传别的即重置），给「不走 `start()` 也想换判据」的场合。
  两个名字是同一件事：`start({ originIsLocal })` 内部就是调它。**别在插件里自己写一套 Origin 判断** ——
  那样 13 处写路径的判据就有了第二份实现。

#### 6.2 三条内置判据（`ORIGIN_GATES`）

```
cli    : 环回主机名(127.0.0.1 / localhost) **且** 端口 === PORT        ← 与搬家前逐字一致，一个字节没动
lib    : 同一个表达式（只读库不经过 HTTP，这条永不会被调用；写法保持一致免得被当成第三种口径）
hosted : dsh-app: 协议  ||  (http:/https: **且** 环回主机名 127.0.0.1 / localhost / [::1]，**端口不限**)
```
「无 Origin」与「Origin 解析不出来」两条**与 MODE 无关**，保持搬家前的原样：无 Origin 一律放行
（curl / 导航请求），解析不出来一律拒。

**闸门没有被改松**：收紧的是「主机名 + 协议」那一维 —— 跨站页面（`evil.example`）、非环回内网 IP
（`10.0.0.5`）在 hosted 下照样 403。变的只是「不再拿端口当同源标识」，因为那个标识在宿主里根本不存在。

#### 6.3 守卫新增 [7]（原 [5]/[6] 的编号不变，[7] 排在最后）

两半边**同时**断言，这是这次补丁的验收口径：

```
cli    · 同源端口放行（反证：闸门不是一律 403）
cli    · 端口不符 403 | 外来主机名 403 | 无 Origin 放行     ← 「老口径没被动过」
hosted · http://127.0.0.1:9999 放行（打补丁前是 403）| dsh-app://app 放行 | 无 Origin 放行
hosted · evil.example 403 | 10.0.0.5 403 | 解析不出的 Origin 403   ← 「闸门没被改松」
hosted · 没写 pid 文件（确认它真是 hosted，不是又起了一个 cli）
```
另新增 **`test/lib/hosted-serve.mjs`**：按插件侧将来要走的同一句 `start({mode:'hosted',listen:false})`
起一个 hosted 实例 + 用 core 导出的 `handle` 伺候请求（这就是宿主 webServer 的用法），守卫打它。
子进程的理由与 `routes-of.mjs` 相同。

**非空验证已做（三类扰动，各红两条）**：把 hosted 判据换回「端口 === PORT」（＝没打这个补丁）→ 放行那两条红；
换成 `() => false`（焊死）→ 同样两条红；换成 `() => true`（改松）→ 「仍然 403」那两条红。
三种扰动下 **cli 那四条始终绿** —— 这正是「两半边」的意义：只测一边看不出闸门是被改松还是被改死。

> 注：「Origin 解析不出来仍然 403」这条在三类扰动下都绿，因为它由 `new URL()` 的 catch 短路，
> 根本不经过判据 —— 这条守的是那个 catch，不是判据本身，写清楚了免得被误读成判据断言。

### 更正 7：assets 段扩到 78 条，claude 侧跟着改三处（2026-09-29，插件侧改清单 / claude 侧改守卫）

**清单是插件侧改的**（`routes.expected.json` 归插件侧；claude 侧一个字没动）：`assets.count`
24 → `{ page:18, vendor:60, total:78, bytesKB:2219 }`，vendor 递归含 `vendor/svg/` 下的 54 个图标；
键格式没变（仍是包根相对路径 `page/x.js` / `vendor/svg/x.svg`，**不是** URL 形式，两边都按它剥前缀）。
理由是 prefix 路由在真宿主上不生效，这 78 个文件只能逐个注册成 exact。

claude 侧跟着改了三处（都在 `test/cli-behavior-guard.mjs` 的 [5]）：

1. **列盘上文件改成递归**（`readdirSync(..., {withFileTypes:true})` 下钻）。原来的顶层写法有个
   静默失效面：图标既不在（旧清单的）可见部分、也不在盘上列表里 —— **两边一起错、断言还绿**，
   正是「检查被削弱」那个形状。现在两向都看得到：清单删一个图标 → `多=svg/xxx.svg` 点名；
   盘上多一个图标 → 同样点名（顶层列法**永远看不见**这一种，这是真正的盲区）。
2. **守图标的那一向只能是「目录递归全集 ≡ 清单」**。主页引用扫描（`src/href` 里的 `/page/*`）
   看不见图标 —— 它们是 `page/shared.js` 运行时拼 `'vendor/svg/' + 名字` 出来的。
   所以引用扫描降为**第二向**（防漏挂组件，比全集更早更准地指出是哪一条），不替代全集对账。
3. **收尾文案的主语改对了**。原来失败一律印「老 CLI 的行为被改动了」，可资产账对不上不代表
   CLI 行为变了（本次红的正是清单与盘上对不上，CLI 那边一个字节没改）。现在按节记账：
   `✗ N 项失败，落在：[5] 路由表一致性`，现场交给每条断言自己的 detail；
   只有契约 / 参数校验那两类红了才叫「老 CLI 行为变了」。

---

## 1. 目标 / 非目标

**目标**

- `agent-acta-server.mjs` 退化为薄 CLI 入口；服务侧搬进 `core/service.mjs`
- 服务侧暴露 `start(opts)` / `stop(reason)`，**老 CLI 行为零变化**
- 新增**行为版**守卫 + 全量测试 runner，替代原方案的字节指纹守卫

**非目标**（本次明确不做，别顺手扩）

- 不闭包化状态、不拆细 `core/*`、不动路由表结构、不动解析口径（`PARSER_REV` 无需 bump）
- 不动 `package.json` 的 `private` / `license` / `engines`（那是插件打包的事）
- 不写 `legacy-cli-guard.mjs` 的字节指纹版（评审已判它方向错误）
- 插件壳与客户端垫片不在本文范围（属 Step 3/4）
- **不用 `tsc` / `npx`**（`AGENTS.md:24` 明令禁止）

---

## 2. 关键风险：三个 `import.meta.url` 派生值

「纯搬家」会**静默**改掉这三个值的含义。这是本次最容易出事的地方。

| 值 | 位置 | 搬家后会变成 | 后果 | 处理 |
|---|---|---|---|---|
| `ROOT` | `:136` | `core/` 而非包根 | `PAGE_FILE`/`PAGE_DIR`/`VENDOR_DIR`/`WIDGET_FILE`（`:155-162`）全派生自它 → **页面与 vendor 全 404** | 搬进 core 时显式取包根：`path.join(dir, '..')`，或由 `start(opts)` 传入 |
| `SELF_PATH` | `:2778` | `core/service.mjs` | `runHooks` 把**这个路径**写进 atomcode（`:2825`）与 claude（`:2837`）的 hook 配置 → **所有用户的 hook 全部指错文件**；`--where`（`:2908`/`:2921`）、`--status`（`:3271`）、`--doctor`（`:3314`）也都会报错路径 | 钉死在 **CLI 入口**上，按同一个包根算法推 |
| `BUILD` | `:179-182` | 只哈希 `core/service.mjs` | 换班护栏瞎掉一半：只改 CLI 壳时指纹不变，「端口上是另一版」（`:3513`）不再报警 | **口径改为哈希整个服务面**（`agent-acta-server.mjs` + 全部 `core/*.mjs`，按文件名排序、名字也进哈希）——照 `pageBuild()`（`:187-194`）现成的做法 |

- 第 3 条是**行为变化**，不是搬家：必须在 Step 1 同一次提交里改掉，否则 `--status`/`--doctor` 报的指纹会静默变得不可信。
- 第 1 条 `pack-smoke.mjs` 能兜住（它逐条探 `/page/`、`/vendor/` 资源）。
- 第 2 条**目前没有任何测试覆盖**（`--where` 的输出形状），所以 Step 0 的守卫必须先把它罩住。

---

## 3. Step 0 —— 行为守卫 + 全量 runner（先立网，再动刀）

### 3.1 新增 `test/cli-behavior-guard.mjs`

- **隔离手法**照抄 `test/doctor-test.mjs:24-50`：覆写 `USERPROFILE` / `HOME` / `APPDATA` / `LOCALAPPDATA` / `HERMES_HOME`
  （HERMES_HOME 是用户级变量，光隔离 HOME 拦不住，`archive-test` 踩过一次）+ `AGENT_LOG_PORT` 挑端口
- **断言风格**照抄 `test/pack-smoke.mjs`：`ok(name, cond, extra)` + `fail` 计数 + `process.exit(fail ? 1 : 0)`

**判据是「退出码 + 输出形状」，不是逐字节输出**。后者会把守卫变成第二个指纹陷阱 —— 任何文案微调都假红，
红了三次之后大家就开始无视它。

断言清单：

1. **CLI 契约**：`--help` / `--version` / `-v` / `--where` / `--status` / `--doctor` / `--archive --list`
   各自断言退出码 + 关键标记：
   - `--help` 必须仍列出 `KNOWN_FLAGS`（`:111`）里的**全部**旗标
   - `--where` 必须打印出真实存在的 CLI 入口路径
   - `--version` 输出必须与 `package.json` 的 version 对得上
2. **零副作用不变量**：`--help` / `--version` 跑完后断言数据目录**没被创建/没被改动**（逐字节比对）、
   没写 pid 文件、没占端口。`:3468` 的注释把这条当承诺写死了：「纯查询，不能有任何副作用」
   —— 一次搬家最容易破坏的恰恰是它
3. **参数校验**：未知旗标 → 退出码 2；`--list` 不配 `--archive` → 退出码 2（`:118-132`）
4. **doctor 只读不变量**：照 `doctor-test.mjs` 的做法，配一份故意留了「`loadConfig` 一定会顺手写掉」的东西
   （v1 老格式 / 缺 rulesHash / 老文件名），跑完逐字节比对，且不许出现 `.bak` / 改名（`:3298` 的两条硬约束）
5. **路由表可达性**：真起服务，对固化的路由清单逐条断言**不是 404**。
   清单存 `test/routes.expected.json`（24 条 `/api/*` + `/` + `/page/*` + `/vendor/*`）
6. **`--where` 路径断言**（对应 §2 第 2 行风险）：断言打印出的路径 `fs.existsSync` 为真、
   且**就是** `agent-acta-server.mjs`

### 3.2 新增 `test/run-all.mjs`

串行跑 `test/*.mjs`，汇总红绿。现在 `package.json` 没有 `scripts`，35 个测试得手敲；
`AGENTS.md` 也没记发布前必跑清单。需标注哪些测试依赖外部环境（sqlite / zstd / 特定 agent 装在机器上）默认跳过。

### 3.3 非空验证（必做）

故意把某个旗标从 `--help` 里删掉、故意把某条路由改成 404，**确认守卫变红**。

> `pack-smoke.mjs` 里反复出现这类注释：「这正是『检查被削弱』最典型的样子：不报错，只是不再拦任何东西」。
> 本项目自己就吃过这个亏 —— 守卫必须当场证明它不是摆设。

---

## 4. Step 1 —— 纯搬家（零逻辑改动）

服务段（约 `:47–2760`）→ `core/service.mjs`；CLI 段（约 `:2772–3543`）+ argv 解析（`:81–131`）留原地。

- 边界**就用文件里现成的 `// ----------------` 分段注释**，不重新划分
- 照 `parsers/` 那次拆分的做法（`:50` 注释：「2026-09-17 从本文件拆出，**纯搬家零逻辑改动**」）——
  同样的手术在本项目做过一次，命名与注释风格跟着它走
- **`import` 面很小**（已核过）：

  | CLI 函数 | 实际依赖 |
  |---|---|
  | `runStatus` | `VERSION` / `BUILD` / `PORT` / `probeVersion` |
  | `runStop` | `PORT` |
  | `runEnsure` | `VERSION` / `BUILD` / `PORT` / `probeVersion` |
  | `runDoctor` | 路径常量 / `PARSER_REV` / `SELF_PATH` / `probeVersion`（刻意不调 `loadConfig`/`loadIndex`，见 `:3298`） |

  → **不需要为 CLI 反向注入服务状态**。这几个命令几乎只依赖「常量 + 前向查询函数」。
- `PARSER_REV` 已在 `parsers/shared.mjs:120`，不受影响
- `package.json` 的 `files` 数组加 `"core/"`（漏了会装不出来；pack-smoke 会红但报得不够直白）
- **同一次提交里改掉 `BUILD` 口径**（见 §2 第 3 行）

---

## 5. Step 2 —— 副作用收口

> **本节已落地，行号与几处判断以 §0.5 更正 5 为准**（那条是落地时写的会签面与订正）。
> 下面这张表保留原样，方便对照「原本打算改哪四处」。

实测只有 4 处（比评审 §3 那张表估的小，以这里为准）：

| 位置 | 现状 | 改法 |
|---|---|---|
| `:1622` `initArchive({...})` | 模块级，import 即装配 | 移进 `start()`。它本来就是**注入式**设计（`archive.mjs` 不反向 import，避免循环依赖），搬迁零摩擦 |
| `:2302` `if (!ENSURE) setInterval(...)` | **服务代码直接读 CLI flag `ENSURE`** —— 唯一真正的泄漏 | 改为 `start({ keepAlive })`；`ENSURE` 只留在 CLI 入口 |
| `:2763` `setInterval(saveIndex, 60000)` | 在 `startScanning()` 内 | 随手启动，已受控，只需登记到 `stop()` 清理 |
| `:3542` `setInterval(checkIdle, 30000)` | 在 `listen` 回调内 | 随 `start()` 走；hosted 模式不挂 |

外加三处必须一起做：

1. **`shutdown()`（`:2275-2290`）拆成 `stop(reason)` + 退出策略注入**
   现在它内部直接 `process.exit(0)`（`:2289`）、删 `PID_FILE`（`:2288`）。
   老 CLI 传「退出进程」，hosted 模式传「只停循环」。
   这正是评审 §3.1 指出的 **`/api/shutdown` 会杀掉宿主 DSH** 的根因
2. **把 `http.createServer(handler)`（`:2328`）里的 handler 提成具名函数** ——
   宿主内插件不要 server 对象，只要 handler。改动很小，但它是 hosted 模式的门
3. **`start(opts)` / `stop()` 的形状**：状态**保持模块级单例，不做闭包化**。
   理由：闭包化会把「搬家」变成「重写」，正是评审反对的大爆炸。单例足够满足插件载体
   （插件与 CLI 天然不同进程）。闭包化列为后续可选，本次不做

**`start()`** 承接现在默认分支里的 `:3502-3506`（`migrateDataDir` / `mkdir` / `loadConfig` / `loadModelDisplayMap`）
与 `:3521-3543`（页面自检 / pid / `checkIdle`）。
**`stop()`** 承接 `shutdown()`。

---

## 6. 验证（每一步都必须跑，缺一步不算过）

1. `node --check agent-acta-server.mjs`（及新文件）
2. `node test/cli-behavior-guard.mjs` —— **Step 1 之前先跑一次，确认它在现网代码上是绿的**（证明它非空）
3. `node test/run-all.mjs` —— 全量回归
4. `node test/pack-smoke.mjs` —— 打包冒烟（覆盖页面 / vendor / 路由是否随包发出，最接近「装出来能不能跑」）
5. 手工：`agentacta --ensure` 起服务 → curl 关键接口 →
   **浏览器 MCP 量 `#app` 子节点数**确认页面没白屏
   （按既有约定：用 MCP 量 DOM，**不截图**；量之前**先 reload**，那个 tab 常缓存旧 HTML）
6. **`--where` 输出路径指向 `agent-acta-server.mjs`**（SELF_PATH 回归，专用断言）
7. **`--doctor` 前后配置与索引逐字节不变**

---

## 7. 回滚点

**Step 1 与 Step 2 各自独立提交、各自可回滚。每步全绿才进下一步。**

不要两步压进同一个提交 —— 那正是评审反对的「大爆炸式重写 3543 行」。

---

## 8. 后续（不在本文范围，供衔接）

- **Step 3（隔壁）**：插件壳 `createService` + hosted 模式 + `sidebar.panellist` / `main` 客户端垫片。
  宿主面板入口已复核通过，证据见 `DSH-PLUGIN-REVIEW.md` §7。
  注意：硬约束 2 需改写为「面板本体零重写（iframe 承载），插件含**最小客户端垫片**」——
  React 那几十行躲不掉，宿主要求面板由插件自己渲染。
- **Step 4（隔壁）**：重写 `agent-log-ideas.md` 的 I11 条目 → 按流程立 R 号。
  条目要补：装配层不复用、`/api/shutdown` 与生命周期语义冲突、双载体争用规则、
  客户端半包 + 构建步骤、成本改「中–高」。
- 顺手修：`agent-log-ideas.md:125` 与 `:126` 是一字不差的重复行，删一条。
