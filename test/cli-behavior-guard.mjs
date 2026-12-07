#!/usr/bin/env node
// 老 CLI 的**行为守卫**（I11 / claude-step.md §3.1）。
//
// 为什么要有它：I11 要把服务侧抽进 core/service.mjs，让 CLI 退化成薄入口。搬家这件事本身允许
// （判据已从「字节不变」改成「行为不变」，见 claude-step.md §0），问题在于搬家是**静默**出错的：
// ROOT 一变页面与 vendor 全 404、SELF_PATH 一变所有用户的 hook 指向错文件、BUILD 口径一变
// 「端口上是另一版」不再报警（§2 三条）。这三条里有两条在搬家前**没有任何测试覆盖**，
// 所以本文件是「先立网、再动刀」的那张网。
//
// 守的是七类不变式，题号与下面的节号一一对应，都不是逐字节输出比对：
//   [1] **CLI 契约**：--help / --version / -v / --where / --status / --doctor / --archive --list
//       的退出码 + 关键标记（--help 要列全 KNOWN_FLAGS、--version 要对得上 package.json、--where
//       要打出**真实存在且就是本文件**的路径 —— 后一条是 SELF_PATH 的专用断言）。
//   [2] **零副作用**：纯查询命令跑完，数据目录不能新出现 / 不能被改动（源码 :3468 那句
//       「纯查询，不能有任何副作用」是写死的承诺；一次搬家最容易破坏的恰恰是它）。
//       2026-09-29 追加一类**不在磁盘上**的副作用：import 本包不许动全局 console
//       （原来那行 `console.log = (...a) => console.error(...a)` 会让宿主也少掉全部 info 行），
//       并且 lib 模式下诊断仍得乖乖走 stderr —— 拆补丁不等于把去处也拆了。
//   [3] **参数校验**：未知旗标 → 2；--list 不配 --archive → 2。
//   [4] **--doctor 只读**：跑完配置 / 索引一个字节都不该变。
//   [5] **路由表一致性**（Step 2 新增）：core/service.mjs **导出的路由表** ≡ routes.expected.json，
//       并叠加 assets 清单 ≡ page/ + vendor/ 盘上文件的**三向对账**。
//       为什么不是「源码字符串匹配」：那种写法只能证明「源码里有一行长得像路由」，证明不了它真会被
//       派发到。表是 handle() 派发用的那一张，对账才有意义。
//       **更正（2026-09-29，I11 批 2）**：这里原来写的是「插件壳 register 的也是它这一份」—— 不对。
//       插件注册的是「表 − 它的 DENY + 它自己加的 entry + 78 个静态文件」这一份，跟 core 那张表差着
//       五条。那句想当然的话，正是「插件悄悄少挂一条 API 仍然静默」这个盲区的来源：守住了 core 这半边，
//       插件那半边没人看。所以本节补了第三向（见下方），拿插件导出的纯函数 hostedRouteSpecs() 对数。
//       资产的 size 字段**刻意不比** —— 改一行页面代码就红的那种断言是第二个指纹陷阱。
//       [5] 管「表里有什么」与「插件挂了什么」，[6] 管「表里的东西真的能被访问到」，两边缺一不可。
//   [6] **路由可达性**：真起服务，按 routes.expected.json 逐类打一遍。
//   [7] **Origin 闸**（Step 2 补丁新增）：hosted 放行宿主的 Origin（端口不限）、cli 只认同端口。
//       **两半边必须同时绿** —— 只测一边的话，「闸门被改松」与「闸门被改死」都看不出来。
//
// 为什么不是逐字节输出比对：那会把守卫变成第二个指纹陷阱 —— 任何文案微调都假红，红三次之后
// 大家就开始无视它（pack-smoke.mjs 里反复出现的「检查被削弱」就是这个形状）。
//
// 路由怎么打，**全部按 routes.expected.json 的 probe 字段分三类**，不要自己数第二份清单：
//   GET:200   —— GET 即达，逐条断言 200（少数几条在空 profile 上有正当的非 200 答案，见 EXPECT）
//   GET:405   —— 只有 GET 才安全：405 本身就是「路由在表里」的证据。真 POST 会把服务停掉
//                （/api/shutdown）或起一个 Electron 壳（/api/client）。
//   isolated  —— 只有 POST 才命中，且真 POST 会改状态 ⇒ 必须在隔离 profile 里打。
//                注意它们 GET 会落到 404（写法是 pathname && method 同判），别当成「路由丢了」。
// 2026-09-29 更正：/api/trae/capture-key 原先被豁免，理由写的是「真 GET 就触发抓密钥」—— 那是清单
// 作者记错了，handler 里 GET 只回 traeCaptureState()。现在它归回 GET:200 组**照常打**；危险的是它的
// POST（startTraeCapture → UAC 提权抓密钥），守卫**不碰 POST**。所以本文件豁免数为 0。
//
//   node test/cli-behavior-guard.mjs        （已登记进 test/selftest.mjs 的 cli 组，默认跑）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const TDIR = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(TDIR, '..');            // 包根（page/ vendor/ 那些静态资源相对它定位）
const SERVER = path.join(PKG, 'agent-acta-server.mjs');
const PAGE_HTML = path.join(PKG, 'agent-acta-page.html');
const MANIFEST = path.join(TDIR, 'routes.expected.json');
const PORT = 14622;   // 全 test/ 唯一（selftest runner 串行跑，端口撞了会互相踩）

const src = fs.readFileSync(SERVER, 'utf8');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(TDIR, '..', 'package.json'), 'utf8')).version;

// KNOWN_FLAGS 从源码里抠，不抄第二份 —— 抄的那份一定会和真的漂移（selftest-contract-test.mjs
// 抠 GROUPS/SUITES 是同一个理由）。下面 BASELINE 是「至少要有这些」的下限，用来抓「旗标被删」。
const grabArray = (name) => {
  const m = src.match(new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\];'));
  if (!m) throw new Error('从源码里抠不到 ' + name);
  return [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
};
const KNOWN_FLAGS = grabArray('KNOWN_FLAGS');
const FLAGS_WITH_VALUE = grabArray('FLAGS_WITH_VALUE');
const FLAG_BASELINE = ['--open', '--ensure', '--where', '--stop', '--status', '--doctor', '--install-hooks',
  '--uninstall-hooks', '--dry', '--agent', '--client', '--version', '--help', '-v', '-h', '--archive', '--list',
  '--search-reindex'];

const work = path.join(os.tmpdir(), 'al-cliguard-' + Date.now());
const mkProfile = (name) => { const p = path.join(work, name); fs.mkdirSync(p, { recursive: true }); return p; };
// 隔离手法照抄 doctor-test.mjs:45-50。HERMES_HOME 是**用户级**变量，光隔离 HOME 拦不住 ——
// 漏了就会把真机上的 hermes 库算进这份隔离环境（archive-test 踩过一次）。
const envFor = prof => ({
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: prof, HOME: prof,
  APPDATA: path.join(prof, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(prof, 'AppData', 'Local'),
  HERMES_HOME: path.join(prof, 'hermes-home'),
});
const dataDirOf = prof => path.join(prof, '.agent-acta');
const run = (args, prof, extra = {}) => spawnSync(process.execPath, [SERVER, ...args],
  { env: envFor(prof), encoding: 'utf8', timeout: 120000, windowsHide: true, ...extra });
const out = r => String((r.stdout || '') + (r.stderr || ''));
const has = (r, re) => re.test(out(r));
const line = (r, re) => (out(r).split('\n').find(l => re.test(l)) || '（没有这一行）').trim();
const sha = p => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } catch { return ''; } };

let fail = 0;
// 失败落在哪一节。收尾那句原来一律写「老 CLI 的行为被改动了」，可资产账对不上、Origin 闸松了
// 都不代表 CLI 行为变了 —— 主语写错会把人送去查错地方。所以按节记账，收尾只说「落在哪几类」，
// 现场交给每条断言自己的 detail（缺=/多=、status=…、哪条旗标丢了都在那行里）。
const failedSections = new Set();
let section = '(未分节)';
const ok = (n, c, extra = '') => { if (!c) { fail++; failedSections.add(section); } console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };
const note = (s) => console.log('     ' + s);
const head = (label) => { section = label.split('：')[0]; console.log('\n' + label); };

// 隔离 profile 一：CLI 契约与「纯查询」用（跑完必须仍然没有数据目录）
const pQuery = mkProfile('query');
// 隔离 profile 一·附：--archive 单独一个 —— 它不是纯查询，**本来就会**建数据目录（runArchiveCli
// 头三行是 migrateDataDir + mkdirSync + loadConfig）。混在一起会把 [2] 那条断言变成假红。
const pArchive = mkProfile('archive');
// 隔离 profile 二：路由可达性用（真起服务，配置/索引都落在它里面）
const pLive = mkProfile('live');
// 隔离 profile 三：--doctor 只读证明用（故意埋好 loadConfig 一定会写掉的东西）
const pDoctor = mkProfile('doctor');
const dDoctor = dataDirOf(pDoctor);
fs.mkdirSync(path.join(dDoctor, 'index'), { recursive: true });
const legacyCfg = path.join(dDoctor, 'agent-log-config.json');
const CFG_DOC = path.join(dDoctor, 'config.json');
const IDX_DOC = path.join(dDoctor, 'index', 'codearts.json');
const BAD_IDX = path.join(dDoctor, 'index', 'jsonl.json');
const OLD_IDX = path.join(dDoctor, 'agent-log-index.json');
fs.writeFileSync(CFG_DOC, JSON.stringify({ v: 1, agents: { codearts: { kind: 'codearts', sessions: work, enabled: true, source: 'manual' } } }, null, 2));
fs.writeFileSync(legacyCfg, JSON.stringify({ v: 3, agents: {} }));
fs.writeFileSync(IDX_DOC, JSON.stringify({ v: 2, rev: 2, files: [] }));
fs.writeFileSync(OLD_IDX, JSON.stringify({ v: 2, files: [] }));
// 一片坏索引：体检里唯一会判 [fail] 的配置侧材料（v1 老格式 / 老文件名都只是 warn，退出码不会变）——
// 有了它，「有失败项时退出码 1」这条才是在验东西，而不是在验一个恒为 0 的值。
fs.writeFileSync(BAD_IDX, '{ 这不是 JSON');

let child = null;
// [7] 的 hosted 实例是第二个子进程（走 test/lib/hosted-serve.mjs），收尾时两个都要处理
let hostedChild = null;
const base = 'http://127.0.0.1:' + PORT;
// SSE（/api/events）的响应头立刻到、正文永不结束 —— 读正文会一直等到超时，所以按 content-type 分流，
// 是流就把 body cancel 掉。别把「读不到正文」当成接口坏了。
const probe = async (p, method = 'GET', body = null) => {
  const opt = { method, signal: AbortSignal.timeout(10000) };
  if (body != null) { opt.body = body; opt.headers = { 'Content-Type': 'application/json' }; }
  try {
    const r = await fetch(base + p, opt);
    let text = '';
    if (/text\/event-stream/i.test(r.headers.get('content-type') || '')) { try { await r.body?.cancel(); } catch {} }
    else { try { text = await r.text(); } catch (e) { text = '(读正文失败: ' + e.message + ')'; } }
    return { status: r.status, body: text };
  } catch (e) { return { status: null, body: '(请求失败: ' + e.message + ')' }; }
};
// 404 兜底（handler 最后一行）与「路由自己答的 404」必须分得开：兜底是裸文本 `not found`，
// 路由自己答的是 JSON。这条区别是整个守卫的地基 —— 见 [6] 里对它自己的断言。
const isFallback404 = (r) => r.status === 404 && r.body.trim() === 'not found';

try {
  // ================= [1] CLI 契约 =================
  head('[1] CLI 契约：退出码 + 关键标记');
  const help = run(['--help'], pQuery);
  ok('--help 退出码 0', help.status === 0, 'exit=' + help.status);
  const missingFlags = KNOWN_FLAGS.filter(f => !out(help).includes(f));
  ok('--help 列出 KNOWN_FLAGS 全部 ' + KNOWN_FLAGS.length + ' 个旗标', missingFlags.length === 0,
    missingFlags.length ? '漏: ' + missingFlags.join(' ') : '（列表从源码抠出，不是抄的）');
  const lost = FLAG_BASELINE.filter(f => !KNOWN_FLAGS.includes(f));
  ok('KNOWN_FLAGS 没有少掉基线里的旗标', lost.length === 0, lost.length ? '少: ' + lost.join(' ') : '基线 ' + FLAG_BASELINE.length + ' 个');
  ok('--help 说明了自己是谁', /agent-acta/.test(out(help)) && /用法/.test(out(help)));
  ok('-h 与 --help 等价', run(['-h'], pQuery).status === 0
    && out(run(['-h'], pQuery)).includes('用法'));

  for (const flag of ['--version', '-v']) {
    const r = run([flag], pQuery);
    ok(flag + ' 退出码 0 且版本对得上 package.json', r.status === 0
      && new RegExp('^agent-acta ' + pkgVersion.replace(/\./g, '\\.') + ' \\([0-9a-f]{12}\\)$', 'm').test(out(r)),
      line(r, /^agent-acta /));
  }

  // --where：SELF_PATH 的专用断言（claude-step.md §2 第 2 行风险）。
  // 它打印的路径必须**真实存在**、且**就是 agent-acta-server.mjs** —— 搬进 core/ 之后如果 SELF_PATH
  // 跟着 import.meta.url 走了，这里会打出 core/service.mjs，所有用户的 hook 就全指错了文件。
  const where = run(['--where'], pQuery);
  ok('--where 退出码 0', where.status === 0, 'exit=' + where.status);
  const wherePath = ((out(where).split('\n').find(l => /^server\s*:/.test(l)) || '').split(':').slice(1).join(':')).trim();
  ok('--where 打出了 server 路径', !!wherePath, wherePath || '（没有 server 行）');
  ok('--where 的路径真实存在', !!wherePath && fs.existsSync(wherePath), wherePath);
  ok('--where 的路径就是 agent-acta-server.mjs', !!wherePath && path.basename(wherePath) === 'agent-acta-server.mjs'
    && path.resolve(wherePath).toLowerCase() === path.resolve(SERVER).toLowerCase(), path.basename(wherePath || ''));
  ok('--where 里两段 hook 命令用的是同一个路径',
    (out(where).match(new RegExp(wherePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length >= 3,
    '出现 ' + (out(where).split(wherePath).length - 1) + ' 次');

  // --status：隔离 profile 的端口是空的 ⇒ 退出码 2 是确定答案（0/1 是「有服务在跑」，见源码 :3495 上方口径）
  ok('端口 ' + PORT + ' 前置条件是空的（否则下面那条 --status 断言无意义）',
    await (async () => { try { await fetch(base + '/api/ping', { signal: AbortSignal.timeout(600) }); return false; } catch { return true; } })());
  const status = run(['--status'], pQuery);
  ok('--status 没在跑时退出码 2', status.status === 2, 'exit=' + status.status);
  ok('--status 明说「没在跑」并报端口号', has(status, /没在跑/) && out(status).includes(String(PORT)), line(status, /服务/));
  ok('--status 输出里也带 SELF_PATH', out(status).includes(wherePath), line(status, /本地包/));

  const doctor0 = run(['--doctor'], pQuery);
  ok('--doctor 在还没跑过服务的机器上退出码 0', doctor0.status === 0, 'exit=' + doctor0.status);
  ok('--doctor 头部带 SELF_PATH（同一个回归）', out(doctor0).includes(wherePath), line(doctor0, /本地包/));
  ok('--doctor 末尾给一行体检结论', has(doctor0, /体检结论：/), line(doctor0, /体检结论/));

  const alist = run(['--archive', '--list'], pArchive);
  ok('--archive --list 退出码 0', alist.status === 0, 'exit=' + alist.status);
  ok('--archive --list 空归档时说明「还没有归档」', has(alist, /\[archive\] 还没有归档/), line(alist, /\[archive\]/));

  // ================= [2] 零副作用不变量 =================
  // 源码 :3468 那句「纯查询，不能有任何副作用」是承诺。--archive 不在这一组里：它本来就要搬数据 +
  // 建目录（runArchiveCli 头三行），不是纯查询。
  head('[2] 零副作用：纯查询命令不建数据目录、不改已有文件；import 不动全局 console');
  ok('上面那一批纯查询跑完，隔离 profile 里**没有**出现数据目录',
    !fs.existsSync(dataDirOf(pQuery)), dataDirOf(pQuery));

  // 有数据目录时也不许动它（--help/--version/--where/--status 逐字节比对配置与索引）
  const pNoop = mkProfile('noop');
  const dNoop = dataDirOf(pNoop);
  fs.mkdirSync(path.join(dNoop, 'index'), { recursive: true });
  const cfgNoop = path.join(dNoop, 'config.json');
  const idxNoop = path.join(dNoop, 'index', 'codearts.json');
  fs.writeFileSync(cfgNoop, JSON.stringify({ v: 3, scanMs: 3000, idleExitMs: 0, agents: {} }, null, 2));
  fs.writeFileSync(idxNoop, JSON.stringify({ v: 2, rev: 2, files: [] }));
  const cfgSha = sha(cfgNoop), idxSha = sha(idxNoop);
  for (const f of ['--help', '--version', '-v', '--where', '--status']) run([f], pNoop);
  ok('config.json 逐字节未变', sha(cfgNoop) === cfgSha);
  ok('索引片逐字节未变', sha(idxNoop) === idxSha);
  ok('没写 pid 文件', !fs.readdirSync(dNoop).some(n => /^server-\d+\.pid$/.test(n)),
    fs.readdirSync(dNoop).join(' ') || '(空)');

  // 零副作用还有一类**不在磁盘上**：改全局。core/service.mjs 原来在 lib 模式下有一行
  // `console.log = (...a) => console.error(...a)` —— 改的是**整个进程**的 console 对象。MCP 里没事
  // （独立进程、stdout 是协议通道），但 DSH 插件被加载之后，宿主自己的 console.log 也跟着改道到
  // stderr，宿主的日志采集器因此少掉全部 info 行。那是越界的副作用（我们的代码一个字节没改，
  // 宿主先少了一半日志），2026-09-29 拆掉。这里立一条门防它再回来：
  // 判据是 import **前后是不是同一个函数对象**，而不是「还能不能打印」——
  // 被改道之后的照样能打印，只是去了另一条流，只看输出看不出来。
  const sideRun = spawnSync(process.execPath, [path.join(TDIR, 'lib', 'import-side-effects.mjs')],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let side = null;
  try { side = JSON.parse(String(sideRun.stdout || '').trim().split('\n').pop()); } catch {}
  ok('取得到 import 副作用探针的结果（test/lib/import-side-effects.mjs）', !!side,
    side ? '' : (out(sideRun).slice(-300) || '（子进程没有输出）'));
  if (side) {
    ok('import 本包之后 console.log 仍是原生那个（同一函数对象 + native code + 描述符没被换）',
      side.sameFn && side.consoleLogNative && side.descValueSame, JSON.stringify(side));
    // 拆掉补丁**不等于**诊断没了去处：log() 这个出口得真的把 lib 模式的行送到 stderr。
    // 这条不能只靠 mcp-test 那条「stdout 只有协议行」——它是**空的**：mcp-test 的 fixture 是新数据
    // 目录、没有 index/ 分片，而 core 在 lib 模式下会打的那几行（[index] loaded / [discover]…）
    // 都有前置条件，那一跑里一行都没出（把 log() 改成无条件 console.log 试过，mcp-test 照样全绿）。
    // 所以探针主动喊一声 log()，直接量它落在哪条流上。
    ok('lib 模式下 log() 走 stderr、不碰 stdout（协议通道那条，探针主动喊了一声）',
      side.probe && side.probe.stderr === 1 && side.probe.stdout === 0, JSON.stringify(side.probe));
  }

  // ================= [3] 参数校验 =================
  head('[3] 参数校验：认不出来的参数不能静默变成「起一个前台服务」');
  const typo = run(['--versoin'], pQuery);
  ok('未知旗标退出码 2', typo.status === 2, 'exit=' + typo.status);
  ok('未知旗标点名是哪个参数', has(typo, /不认识的参数：--versoin/), line(typo, /不认识的参数/));
  const lonly = run(['--list'], pQuery);
  ok('--list 不配 --archive 退出码 2', lonly.status === 2, 'exit=' + lonly.status);
  ok('并指路 --archive', has(lonly, /--list 只配合 --archive 用/), line(lonly, /--list/));
  // 吃值的旗标（FLAGS_WITH_VALUE）的值不算未知参数 —— 漏了这条会把 `--agent x` 判成两个未知参数
  const withVal = run(['--agent', 'atomcode', '--version'], pQuery);
  ok('带值旗标（' + FLAGS_WITH_VALUE.join(',') + '）的值不误报', withVal.status === 0, 'exit=' + withVal.status);

  // ================= [4] --doctor 只读不变量 =================
  // doctor-test.mjs 把这条守得很细；这里留一份**紧凑版**，因为搬家（Step 1）动的正是 doctor 依赖的
  // 那批路径常量与 SELF_PATH —— 守卫要能自己独立地喊出来，而不是等另一个脚本红。
  head('[4] --doctor 只读：跑完配置 / 索引一个字节都不该变');
  const before = { cfg: sha(CFG_DOC), legacy: sha(legacyCfg), idx: sha(IDX_DOC), bad: sha(BAD_IDX), old: sha(OLD_IDX) };
  const doc = run(['--doctor'], pDoctor);
  ok('--doctor 有失败项时退出码 1（坏索引片那条是 fail）', doc.status === 1, 'exit=' + doc.status);
  ok('报出坏索引片（而不是静默重扫）', has(doc, /\[fail\] 索引 jsonl：/), line(doc, /\[fail\] 索引/));
  ok('说出配置还是 v1 老格式（但只报不改）', has(doc, /还是 v1 老格式/), line(doc, /v1 老格式/));
  ok('config.json 逐字节未变（没调 loadConfig）', sha(CFG_DOC) === before.cfg);
  ok('老文件名的配置没被改名 / 没被动过', fs.existsSync(legacyCfg) && sha(legacyCfg) === before.legacy);
  ok('索引片逐字节未变（没调 loadIndex）', sha(IDX_DOC) === before.idx);
  ok('坏索引片也逐字节未变（体检不修不删）', sha(BAD_IDX) === before.bad);
  ok('旧单文件索引没被改名成 .bak',
    fs.existsSync(OLD_IDX) && sha(OLD_IDX) === before.old && !fs.existsSync(OLD_IDX + '.bak'));
  ok('没留下任何 .bak', !fs.readdirSync(dDoctor).concat(fs.readdirSync(path.join(dDoctor, 'index'))).some(n => n.endsWith('.bak')));

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

  // ================= [5] 路由表 ≡ 清单；资产清单 ≡ 盘上文件 =================
  // Step 2 把 handler 里的 if 链抽成了 core/service.mjs 的 ROUTES / ROUTE_PREFIXES。
  // 从那以后这里**不再从源码里匹配字符串**（那只能证明「源码里有一行长得像路由」，证明不了
  // 它真的会被派发到），而是拿**导出的表**跟固化清单逐条对账 —— 表就是 handle() 派发给谁的那一张。
  // 抽表前这里没有这一节：路由只在 [6] 里被「打一遍」，而「打了 33 条」证明不了「表里就这 33 条」，
  // 插件壳 register 用的却是清单 —— 两边各数一遍正是「插件悄悄少挂一条」的成因。
  head('[5] 路由表一致性：导出的表 ≡ routes.expected.json；assets 清单 ≡ 盘上文件；插件注册集合 ≡ 表 − DENY + EXTRA + 静态');
  const tableRun = spawnSync(process.execPath, [path.join(TDIR, 'lib', 'routes-of.mjs')],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let table = null;
  try { table = JSON.parse(String(tableRun.stdout || '').trim().split('\n').pop()); } catch {}
  ok('取得到服务端导出的路由表（test/lib/routes-of.mjs）', !!table, table ? '' : (out(tableRun).slice(-300) || '（子进程没有输出）'));
  if (table) {
    const sort = a => [...a].sort();
    const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const mExact = sort(manifest.routes.map(r => r.path));
    const tExact = sort(table.exact.map(r => r.path));
    const missing = mExact.filter(p => !tExact.includes(p));
    const extra = tExact.filter(p => !mExact.includes(p));
    ok('精确路由条数一致（' + mExact.length + ' 条）', tExact.length === mExact.length, '表里 ' + tExact.length + ' / 清单 ' + mExact.length);
    ok('精确路由的路径集合全等（缺=' + (missing.join(' ') || '无') + '，多=' + (extra.join(' ') || '无') + '）',
      missing.length === 0 && extra.length === 0 && eq(tExact, mExact));
    // method 逐条对齐：它是**对外口径**（守卫按它挑探法、插件壳按它决定注册范围）
    const mMethod = new Map(manifest.routes.map(r => [r.path, r.method]));
    const badMethod = table.exact.filter(r => mMethod.get(r.path) !== r.method)
      .map(r => r.path + '(表 ' + r.method + ' / 清单 ' + mMethod.get(r.path) + ')');
    ok('每条路由的 method 与清单逐字一致', badMethod.length === 0, badMethod.join(' '));
    // 表**自己**不能自相矛盾：对外口径说 GET，实现却只认 POST 的话，守卫会照着清单去打、然后红在别处
    const selfContra = table.exact.filter(r => r.methods && !r.method.split('/').every(m => r.methods.includes(m)))
      .map(r => r.path + '(对外 ' + r.method + ' / 实现 ' + r.methods.join(',') + ')');
    ok('表内部一致：对外的 method 都落在实现接受的方法里', selfContra.length === 0, selfContra.join(' '));
    const badMiss = table.exact.filter(r => !['404', '405'].includes(r.miss)).map(r => r.path);
    ok('miss 只有 404 / 405 两种取值', badMiss.length === 0, badMiss.join(' '));
    // miss 与清单的 probe 必须对得上：probe='isolated' 的那些（GET 落兜底）实现里不能答 405，反之亦然。
    // 这条是「清单说了怎么探、实现就得怎么答」的对账，探法写错会静默变成一次假绿。
    const wantMiss = { isolated: '404', 'GET:405': '405' };
    const missBad = table.exact.filter(r => wantMiss[manifest.routes.find(m => m.path === r.path)?.probe]
      && wantMiss[manifest.routes.find(m => m.path === r.path).probe] !== r.miss)
      .map(r => r.path);
    ok('miss 与清单 probe 对得上（isolated→404 / GET:405→405）', missBad.length === 0, missBad.join(' '));
    const noFn = table.exact.filter(r => r.fn !== 'function').map(r => r.path);
    ok('每条精确路由都挂着处理函数', noFn.length === 0, noFn.join(' '));
    ok('前缀路由集合全等（' + manifest.prefix.length + ' 条）',
      eq(sort(table.prefix.map(p => p.path)), sort(manifest.prefix.map(p => p.path)))
      && table.prefix.every(p => p.fn === 'function'), table.prefix.map(p => p.path).join(' '));
    // 宿主内的门：插件要的是 (req,res) 处理器，不是 server 对象
    ok('handle 是导出的函数（hosted 模式的门）', table.handle === 'function', table.handle);
    ok('宿主模式名已就位（MODES=' + table.modes.join('/') + '）',
      Array.isArray(table.modes) && table.modes.join() === 'cli,lib,hosted');
  }

  // 资产清单（routes.expected.json 的 assets 段，78 条）：prefix 路由在真宿主上不生效，
  // 静态文件只能**逐个注册成 exact**，所以这份清单就是那条资产路由的白名单与对账表。
  // 三向对账：
  //   ① 清单里每条都真在盘上（少了 = hosted 面板白屏 / 样式全丢）
  //   ② 目录**递归**全集 ≡ 清单（加了文件不来登记就红 —— 那正是「悄悄少挂一条」）
  //   ③ 主页引用的每个 /page/* 都在清单里（第二向，防漏挂）
  // 只比**文件名**不比 size：size 一变（改一行页面代码）就红，那是第二个指纹陷阱，红三次就没人看了。
  const assets = manifest.assets || { page: [], vendor: [] };
  const assetPaths = [...assets.page, ...assets.vendor].map(a => a.p);
  const gone = assetPaths.filter(p => !fs.existsSync(path.join(PKG, p)));
  ok('assets 清单的 ' + assetPaths.length + ' 个文件都在盘上', gone.length === 0, gone.join(' ') || (assets.count ? '清单自报 ' + assets.count.total : ''));
  // ② 递归列（readdirSync withFileTypes 下钻目录）。**必须递归**：图标在 vendor/svg/ 下（54 个），
  //    只看顶层的话它们既不在清单的可见部分、也不在盘上列表里 —— 两边一起错、断言还绿，
  //    正是「检查被削弱」那个形状（不报错，只是不再拦任何东西）。2026-09-29 插件侧把清单从
  //    24 条扩到 78 条（vendor 递归含图标）时，这一步不跟着递归就会红成「缺 svg/…」。
  //    这也是**唯一能守住图标的那一向**：它们在 src/href 里根本不存在（page/shared.js 运行时拼
  //    'vendor/svg/' + 名字），引用扫描看不见它们 ⇒ 图标只能靠「目录全集 ≡ 清单」这一条兜。
  const listFiles = (root) => {          // 递归列常规文件，返回相对 root 的 posix 风格路径
    const acc = [];
    const walk = (d, pre) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const rel = pre ? pre + '/' + e.name : e.name;
        if (e.isDirectory()) walk(path.join(d, e.name), rel);
        else if (e.isFile()) acc.push(rel);
      }
    };
    walk(root, '');
    return acc.sort();
  };
  const listPage = listFiles(path.join(PKG, 'page'));
  const listVendor = listFiles(path.join(PKG, 'vendor'));
  // 清单的键是**包根相对路径**（page/x.js / vendor/svg/x.svg），不是 URL 形式 —— 剥掉目录前缀再比。
  const assetPage = assets.page.map(a => a.p.replace(/^page\//, '')).sort();
  const assetVendor = assets.vendor.map(a => a.p.replace(/^vendor\//, '')).sort();
  const diff = (a, b) => '缺=' + (b.filter(x => !a.includes(x)).join(',') || '无') + ' 多=' + (a.filter(x => !b.includes(x)).join(',') || '无');
  ok('page/ 递归全集 ≡ assets.page（' + listPage.length + ' 个）', listPage.join() === assetPage.join(), diff(listPage, assetPage));
  ok('vendor/ 递归全集 ≡ assets.vendor（' + listVendor.length + ' 个，含 svg/ 下的图标）',
    listVendor.join() === assetVendor.join(), diff(listVendor, assetVendor));
  // ③ 第二向：用**主页正文**里真实的 /page/ 引用去比，而不是拿目录列表比 —— 目录里可能有没人引用的
  //    孤儿文件，而这里要守的是「面板真的会去拉的每一个文件都得在白名单里」。
  //    它**守不住图标**（见上），所以它是补充而不是替代：漏挂组件时它比 ② 更早、更准地指出是哪一条。
  const pageRefs = [...new Set([...fs.readFileSync(PAGE_HTML, 'utf8').matchAll(/(?:src|href)="\/page\/([^"]+)"/g)].map(m => m[1]))].sort();
  const notListed = pageRefs.filter(n => !assetPage.includes(n));
  ok('主页引用的 ' + pageRefs.length + ' 个 /page/* 全在清单里（第二向，图标不在引用里）', notListed.length === 0, notListed.join(' '));
  ok('清单自报的条数与实际一致（page ' + assets.count.page + ' + vendor ' + assets.count.vendor + ' = ' + assets.count.total + '）',
    assets.count.total === assetPaths.length && assets.count.page === assetPage.length && assets.count.vendor === assetVendor.length);

  // ---- [5] 第三向：**插件侧**注册集合（I11 批 2） ----
  // 前两向守的是 core 导出的表与盘上资产；可插件往宿主注册的**不是**那张表，而是
  //   表 − HOSTED_DENY + HOSTED_EXTRA + 静态文件
  // 这一份（宿主里不该有 /api/shutdown 那四条，静态文件在真宿主上只能逐个注册成 exact）。
  // 「少挂一条」在插件侧是**静默**的：面板少个功能，没有别的信号 —— 所以这一面必须有人数。
  //
  // 数注册**不能**去驱动 apply()：那会真跑 start({mode:'hosted'})，等于在用户机器上多出一个索引写者
  //（2026-09-29 我这么试过一次，约 2 秒，事后 mtime 无法归因）。所以只读它的纯函数 hostedRouteSpecs()。
  const hostRun = spawnSync(process.execPath, [path.join(TDIR, 'lib', 'hosted-routes-of.mjs')],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  let hosted = null;
  try { hosted = JSON.parse(String(hostRun.stdout || '').trim().split('\n').pop()); } catch {}
  ok('取得到插件侧的路由集合（test/lib/hosted-routes-of.mjs）', !!hosted && Array.isArray(hosted.specs),
    hosted ? '' : (out(hostRun).slice(-300) || '（子进程没有输出）'));
  if (hosted) {
    const specPaths = hosted.specs.map(s => s.path);
    const specSet = [...new Set(specPaths)];
    // 应等数由三样**现算**出来，不抄常量：core 的表（本轮已跟清单对过账）+ 插件自己的 DENY/EXTRA + 资产清单。
    // 任何一样变了而插件没跟上，这条就红 —— 这正是「少挂一条」那个静默失效的正面判据。
    const wantCount = hosted.routes.length - hosted.deny.length + hosted.extra.length + assetPaths.length;
    ok('插件注册集合条数 ≡ ROUTES − DENY + EXTRA + 静态文件（应为 ' + wantCount + ' 条）',
      specPaths.length === wantCount,
      '实为 ' + specPaths.length + '（' + hosted.routes.length + ' − ' + hosted.deny.length + ' + '
      + hosted.extra.length + ' + ' + assetPaths.length + '）');
    // 重复的 (kind,path) 会让宿主 register 直接抛错 —— 插件**整个加载不上**，不是少一个功能。
    const specDupes = [...new Set(specPaths.filter((p, i) => specPaths.indexOf(p) !== i))];
    ok('插件注册集合无重复', specDupes.length === 0, specDupes.join(' '));
    const denyLeak = hosted.deny.filter(p => specSet.includes(p));
    ok('DENY 的 ' + hosted.deny.length + ' 条一条都不在注册集合里',
      denyLeak.length === 0, denyLeak.length ? '漏进来了: ' + denyLeak.join(' ') : hosted.deny.join(' '));
    // 条数对得上仍挡不住「换了一条」（少挂 A、多挂 B，条数照样平）。所以成员也要逐条对：
    // 这里就是 hostedRouteSpecs() 那张实现表的对账面 —— 缺=插件少挂了，多=挂了不该挂的
    //（比如哪天有人把 DENY 里某条又加了回去）。
    const wantSet = [...new Set([
      ...hosted.routes.filter(p => !hosted.deny.includes(p)),
      ...hosted.extra,
      ...assetPaths.map(p => '/' + p),   // 清单里存的是包根相对路径（page/x.js），URL 形式要补前导斜杠
    ])].sort();
    const missSpec = wantSet.filter(p => !specSet.includes(p));
    const extraSpec = specSet.filter(p => !wantSet.includes(p));
    ok('插件注册集合 ≡ 逐条算出来的应等集合（缺=' + (missSpec.join(' ') || '无') + '，多=' + (extraSpec.join(' ') || '无') + '）',
      missSpec.length === 0 && extraSpec.length === 0 && specSet.length === wantSet.length);
  }

  // ================= [6] 路由可达性 =================
  head('[6] 路由可达性：真起服务，按 routes.expected.json 的 probe 分类逐条打');
  // 端口被占就先说清楚再退：这时下面每条断言都会红成一片，读的人会去查根本不存在的路由问题。
  // 「守卫红了三次就没人理它」正是这么开始的 —— 拒绝跑 > 跑出一堆假红。
  let busy = false;
  try { busy = (await fetch(base + '/api/ping', { signal: AbortSignal.timeout(800) })).ok; } catch {}
  if (busy) {
    console.log('  ✗ 端口 ' + PORT + ' 已被占用 —— 本守卫拒绝往下跑（会被读成一串路由问题，实际只是端口撞了）');
    console.log('     先 `agentacta --stop`，或确认没有别的隔离实例还在退出中，然后再跑一次。');
    process.exit(1);
  }
  const logFp = fs.openSync(path.join(work, 'server.log'), 'w');
  child = spawn(process.execPath, [SERVER], { env: envFor(pLive), detached: true, stdio: ['ignore', logFp, logFp], windowsHide: true });
  child.unref();
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { try { up = (await fetch(base + '/api/ping', { signal: AbortSignal.timeout(1500) })).ok; } catch {} if (!up) await sleep(400); }
  ok('隔离实例起来了（下面的断言才有意义）', up);
  await sleep(1200);   // 数据类接口挂在 whenReady 上：首扫没完就断言会把「还没就绪」当成路由问题

  // 6.0 地基：404 兜底的**形状**必须仍然可辨认。这条要是哪天变红，说明兜底改了写法 ——
  // 那么下面所有 isFallback404 判断会静默变成「永远为假」，整个守卫变成永远绿的空转。
  const ghost = await probe('/api/__cliguard_nonexistent__');
  ok('地基：不存在的路由答的是裸文本 404「not found」', isFallback404(ghost), ghost.status + ' / ' + JSON.stringify(ghost.body.slice(0, 40)));
  // 反向对照：路由**自己**答的 404 是 JSON，与兜底分得开 —— 否则上面那条就成了唯一判据
  const own404 = await probe('/api/repro?id=__none__');
  ok('地基：路由自己答的 404 是 JSON（与兜底分得开）', own404.status === 404 && !isFallback404(own404),
    own404.status + ' / ' + own404.body.slice(0, 40));

  // 6.1 前缀路由（2 条）：manifest 只给了前缀，取样文件在下面这张表里
  const PREFIX_SAMPLE = { '/page/': 'shared.js', '/vendor/': 'vue.global.prod.js' };
  ok('manifest 里的前缀路由仍是那 ' + Object.keys(PREFIX_SAMPLE).length + ' 条（多一条就要来补取样文件）',
    manifest.prefix.length === Object.keys(PREFIX_SAMPLE).length
    && manifest.prefix.every(p => PREFIX_SAMPLE[p.path]), manifest.prefix.map(p => p.path).join(' '));
  for (const p of manifest.prefix) {
    const sample = PREFIX_SAMPLE[p.path];
    if (!sample) continue;
    const r = await probe(p.path + sample);
    ok('前缀 ' + p.path + '（取样 ' + sample + '）答 200', r.status === 200, 'status=' + r.status);
  }

  // 6.2 四条只有 POST 才命中的（isolated）：真 POST 会改状态，所以整套守卫都跑在隔离 profile 里。
  // 请求体刻意用不存在的名字：既证明路由接上了，又少改一份配置（真机上跑才不至于动手）。
  const ISOLATED_PROBE = {
    '/api/archive/skip': { agent: '__cliguard__' },
    '/api/agents/toggle': { name: '__cliguard__', enabled: true },
    '/api/trae/clear-key': {},
    '/api/probe': { path: '   ' },
  };
  // 只有 GET 才安全的两条（POST 会停服务 / 起一个 Electron 壳）——它们**必须**用 GET 打，405 就是证据
  const byProbe = (k) => manifest.routes.filter(r => r.probe === k);
  const probed = new Set();
  // 该组共 29 条 = 27 条 /api/* + / + /widget。豁免已清零（capture-key 归回来照常 GET 打，见文件头）。

  console.log('   · GET 即达：逐条断言 200');
  // 空 profile 上有正当非 200 答案的几条：答案来自路由自己的分支（不是兜底），所以登记在案而不是放行。
  // 它们变了就会红 —— 那时请人来确认「这是有意改的还是坏了」，别把断言放宽。
  const EXPECT_OTHER = {
    '/api/repro': [404],            // 缺 id：'找不到该条目'
    '/api/archive/entry': [404],    // 还没归档到这个 key
    '/api/attachment': [404],       // 没给 hash：'找不到该附件'（路由自己的 JSON 404，不是兜底）
    '/api/search': [400],           // 没给 q：'关键词为空'
  };
  for (const r of byProbe('GET:200')) {
    const got = await probe(r.path);
    probed.add(r.path);
    const want = EXPECT_OTHER[r.path];
    if (want) {
      ok(r.path + ' 答 ' + want.join('/') + '（空 profile 上的正当答案，不是兜底）',
        want.includes(got.status) && !isFallback404(got), 'status=' + got.status + ' ' + got.body.slice(0, 60));
    } else {
      ok(r.path + ' 答 200', got.status === 200, 'status=' + got.status + (got.status !== 200 ? ' ' + got.body.slice(0, 80) : ''));
    }
  }

  console.log('   · GET 才安全：必须是 405（真 POST 会停服务 / 起 Electron 壳）');
  for (const r of byProbe('GET:405')) {
    const got = await probe(r.path);
    probed.add(r.path);
    ok(r.path + ' 用 GET 打答 405（= 路由在表里，且没真执行）', got.status === 405, 'status=' + got.status);
  }

  console.log('   · 只有 POST 才命中：GET 落兜底 404、POST 到达路由自己的分支');
  for (const r of byProbe('isolated')) {
    const get = await probe(r.path);
    ok(r.path + ' 用 GET 打落兜底 404（写法是 pathname && method 同判；若实现改成 405，请同步 routes.expected.json 的 probe）',
      isFallback404(get), 'status=' + get.status + ' ' + get.body.slice(0, 40));
    const got = await probe(r.path, 'POST', JSON.stringify(ISOLATED_PROBE[r.path] ?? {}));
    probed.add(r.path);
    // 非 404/非 405 就说明请求真的走进了这条路由的分支（400「没有这个 agent」也算证据）
    ok(r.path + ' 用 POST 打到达路由自己（不是兜底）', got.status != null && got.status !== 404 && got.status !== 405,
      'status=' + got.status + ' ' + got.body.slice(0, 70));
  }

  // 6.3 覆盖完整性：manifest 里每条都必须**真被打过**（豁免数恒为 0）。
  // 加一条路由却忘了加断言，就是「检查被削弱」的典型形状（不报错，只是不再拦任何东西），
  // 所以这里要红而不是静默放过。
  const allPaths = manifest.routes.map(r => r.path);
  const uncovered = allPaths.filter(p => !probed.has(p));
  ok('manifest 的 ' + allPaths.length + ' 条路由全部真被打过（打了 ' + probed.size + ' 条 / 豁免 0 条）',
    uncovered.length === 0, uncovered.length ? '没覆盖: ' + uncovered.join(' ') : '');
  ok('打过数 = manifest 条数（加路由就得来加断言）',
    probed.size === allPaths.length, probed.size + ' vs ' + allPaths.length);
  const dupes = allPaths.filter((p, i) => allPaths.indexOf(p) !== i);
  ok('manifest 里没有重复路径（重复会让覆盖数虚高）', dupes.length === 0, dupes.join(' '));

  // ================= [7] Origin 闸：cli 不变、hosted 收宿主自己的 Origin =================
  // Step 2 补丁的回归。badOrigin() 原来把同源判据硬绑在 PORT(14570) 上：CLI 下是对的，
  // 宿主里是错的 —— 面板 iframe 的 Origin 是 http://127.0.0.1:<宿主端口> 或 dsh-app://app，
  // 端口永远对不上 ⇒ 13 处写路径全 403，而读路径不查 Origin，所以症状是
  // 「面板能读、任何保存都失败」，排障会往 CORS / 反代 / 权限上找。
  //
  // **这一节必须两半边同时绿**，缺一半就等于没验：
  //   · 只测 hosted 放行 → 看不出来「闸门被改松」（把判据改成永远放行也会绿）
  //   · 只测 cli 拒绝   → 看不出来「闸门被改死」（把端口写死就红不了 hosted 那半边）
  // 所以下面是同一句话的两半边：hosted 放行宿主端口的 Origin、cli 仍然只认自己的端口。
  head('[7] Origin 闸：hosted 收宿主的 Origin（端口不限）/ cli 仍然只认同端口');
  // POST /api/settings 是 13 处写路径里**副作用最轻**的一条（只写 scanMs/idleExitMs），
  // 而且它就在第一行判 badOrigin —— 拿它验闸门不会顺手改坏别的东西。
  const SETTINGS_BODY = JSON.stringify({ scanMs: 3000 });
  // 用裸 http.request 而不是 fetch：Origin 在浏览器里是 forbidden header，这里要**确保**它真的发出去了
  // （fetch 恰好能设，但闸门测试的判据不该建立在「某个实现恰好允许」上）。
  const postOrigin = (port, p, origin) => new Promise(resolve => {
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(SETTINGS_BODY) };
    if (origin !== null) headers.Origin = origin;
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers, timeout: 15000 },
      r => { let s = ''; r.on('data', d => s += d); r.on('end', () => resolve({ status: r.statusCode, body: s })); });
    req.on('error', e => resolve({ status: null, body: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: null, body: 'timeout' }); });
    req.end(SETTINGS_BODY);
  });
  const cliPort = PORT;
  ok('cli · 同源（Origin 端口 = 本服务端口）放行', (await postOrigin(cliPort, '/api/settings', 'http://127.0.0.1:' + cliPort)).status === 200,
    '这是反证：闸门不是「一律 403」');
  const cliWrongPort = await postOrigin(cliPort, '/api/settings', 'http://127.0.0.1:9999');
  ok('cli · 端口不符仍然 403（搬家前的老口径，一个字节没动）', cliWrongPort.status === 403, 'status=' + cliWrongPort.status);
  ok('cli · 外来主机名仍然 403', (await postOrigin(cliPort, '/api/settings', 'http://evil.example')).status === 403);
  ok('cli · 无 Origin（curl / 导航请求）放行', (await postOrigin(cliPort, '/api/settings', null)).status === 200);

  // hosted：另起一个实例（走的是插件侧将来要走的同一句 start({mode:'hosted', listen:false})）
  const HOSTED_PORT = 14623;
  const pHosted = mkProfile('hosted');
  const logHosted = fs.openSync(path.join(work, 'hosted.log'), 'w');
  hostedChild = spawn(process.execPath, [path.join(TDIR, 'lib', 'hosted-serve.mjs'), String(HOSTED_PORT)],
    { env: envFor(pHosted), detached: true, stdio: ['ignore', logHosted, logHosted], windowsHide: true });
  hostedChild.unref();
  let hUp = false;
  for (let i = 0; i < 50 && !hUp; i++) {
    try { hUp = (await fetch('http://127.0.0.1:' + HOSTED_PORT + '/api/ping', { signal: AbortSignal.timeout(1500) })).ok; } catch {}
    if (!hUp) await sleep(400);
  }
  ok('hosted 隔离实例起来了（下面的断言才有意义）', hUp,
    hUp ? '' : (String(fs.readFileSync(path.join(work, 'hosted.log'), 'utf8')).slice(-300) || '（没有日志）'));
  if (hUp) {
    const hostedWrongPort = await postOrigin(HOSTED_PORT, '/api/settings', 'http://127.0.0.1:9999');
    ok('hosted · 宿主端口（9999）的 Origin 被放行 —— 这条在打补丁前是 403', hostedWrongPort.status === 200,
      'status=' + hostedWrongPort.status + ' ' + hostedWrongPort.body.slice(0, 50));
    ok('hosted · dsh-app:// 协议的 Origin 被放行', (await postOrigin(HOSTED_PORT, '/api/settings', 'dsh-app://app')).status === 200);
    ok('hosted · 无 Origin 照旧放行', (await postOrigin(HOSTED_PORT, '/api/settings', null)).status === 200);
    // 收紧的那一维仍然在：跨站页面照样拒 —— 「放行宿主」不等于「放行所有人」
    ok('hosted · 外来主机名仍然 403（闸门没被改松）', (await postOrigin(HOSTED_PORT, '/api/settings', 'http://evil.example')).status === 403);
    ok('hosted · 非环回的公网 IP 仍然 403', (await postOrigin(HOSTED_PORT, '/api/settings', 'http://10.0.0.5:9999')).status === 403);
    ok('hosted · 解析不出来的 Origin 仍然 403', (await postOrigin(HOSTED_PORT, '/api/settings', 'not a url')).status === 403);
    // 顺带把「这确实是 hosted」钉住：不 listen ⇒ 不写 pid 文件（与 [6] 起的那份对照）
    ok('hosted 实例没写 pid 文件（确认它真是 hosted，不是又起了一个 cli）',
      !fs.readdirSync(dataDirOf(pHosted)).some(n => /^server-\d+\.pid$/.test(n)),
      fs.readdirSync(dataDirOf(pHosted)).join(' ') || '(空)');
  }
} finally {
  if (hostedChild) {
    try { process.kill(hostedChild.pid); } catch {}
    try { hostedChild.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { process.kill(hostedChild.pid); } catch {}
  }
  if (child) {
    try { await fetch(base + '/api/shutdown', { method: 'POST', signal: AbortSignal.timeout(3000) }); } catch {}
    await sleep(600);
    try { process.kill(child.pid); } catch {}
  }
  if (fail) console.log('  （临时目录保留：' + work + '）');
  else { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
}

// 收尾只报「失败落在哪几类」+ 指路，不替人下结论。原来那句一律写「老 CLI 的行为被改动了」——
// 可资产账对不上、路由表漂了、Origin 闸松了，没有一条等于 CLI 行为变了；把主语写错，
// 读的人会拿着「搬家改坏了行为」去查一个根本没动过的地方（这次 assets 扩到 78 条就是这种情形：
// 红的是清单与盘上对不上，CLI 那边一个字节都没改）。
console.log(fail
  ? '\n✗ ' + fail + ' 项失败，落在：' + [...failedSections].join(' / ') +
    '\n  现场在每条 ✗ 自己的 detail 里（缺=/多=、status=…、哪条旗标/路由丢了都写在那行）。' +
    '\n  这七类各管一摊：契约与参数校验红了才叫「老 CLI 行为变了」；路由表/资产账/Origin 闸红了' +
    '多半是清单与代码对不上，见 claude-step.md §0.5 更正 5 / 更正 6。'
  : '\n✓ CLI 行为守卫：契约 / 零副作用 / 参数校验 / --doctor 只读 / 路由表一致性 / 路由可达性 / Origin 闸 七类不变式成立');
process.exit(fail ? 1 : 0);
