#!/usr/bin/env node
// 解析器自检的 runner（I5 → R32）：把 test/ 下这一堆回归脚本**串行**跑一遍，收成一份机器可读的结果。
//
// 为什么要它：这些脚本各自为政（34 个，无 scripts 段、无 runner 约定），改完解析口径想知道有没有弄坏
// 邻居，就得挨个敲、挨个看终端。页面上「解析器自检」那层看的正是本文件写的结果文件
// （默认落 ~/.agent-acta/selftest.json，服务端只读它、绝不代替你跑）。
//
// 三条设计约束（都是这批脚本的实际形状逼出来的，不是偏好）：
//   1) **串行，绝不并行**。端口是按脚本硬编码的，且已做到**全 test/ 唯一**（14589–14658 / 14677 / 14690–14703，
//      外加派生号如 mimocode 的 PORT+1）；另有 `%TEMP%\dsh-home` 这类固定名临时目录 —— 仍是串行跑的理由：
//      两条会话同时跑同一批脚本，哪怕端口不同也会互相**改写对方的隔离 HOME / 数据目录**。
//   2) **成败只认退出码**。这些脚本没有统一的 JSON 结果协议，末行文案还有 8 个都是「✓ 全部通过」，
//      光看文字区分不了是谁 —— 所以每一行结果都由 runner 自己贴上文件名。
//   3) **默认跑的那组必须不依赖仓库外的东西**。真机数据、`../dist` 的历史 tgz、git 特定修订、
//      以及「靶子是常驻 14570」的在线对账，全部分组隔离且**默认不跑**（跑法与原因写进结果里，页面能解释
//      「为什么这里少了一类测试」）。名字里带 probe / bench 的那几个连失败概念都没有（找不到目录也退 0），
//      永久排除在自动跑之外 —— 一个永远绿的检查比没有检查更糟。
//
//   node test/selftest.mjs                 跑默认组（static / parser / cli）
//   node test/selftest.mjs --only page-syntax,parser-rev
//   node test/selftest.mjs --group parity  只跑某一组（分组见下面 GROUPS）
//   node test/selftest.mjs --all           连默认不跑的组一起跑（release / real / parity / slow 要看本机脸色）
//   node test/selftest.mjs --json          结果 JSON 同时打到 stdout
//   另有 --timeout <ms> 单脚本超时（默认 240000）、--out <file> 改结果文件落点（默认写数据目录）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 只借服务端导出的版本 / 指纹 / PARSER_REV，用来给结果盖「是哪版代码下跑出来的」章。
// 这里不调 LIBRO.open()，所以既不扫盘也不写盘。
// 输出一律用 out() / say() 显式指定流，不借 console.log —— 服务端的诊断走它自己的出口
//（core/log.mjs 的 log()；2026-09-29 起不再改全局 console），本测试该去哪条流自己说了算。
import { LIBRO } from '../agent-acta-server.mjs';

const TDIR = path.dirname(fileURLToPath(import.meta.url));
// 结果落点：**数据目录**，不是本目录。服务端读的就是这个位置（见 selftestReport 上方注释），
// 而全局安装那份服务脚本的旁边根本没有 test/ —— 写在这里的话常驻服务的页面永远读不到。
const OUT_DEFAULT = path.join(LIBRO.dataDir, 'selftest.json');
const ARG = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : (i >= 0 ? '' : d); };
const HAS = n => process.argv.includes('--' + n);
const out = (s = '') => { process.stdout.write(s + '\n'); };
const say = (s) => { process.stderr.write(s + '\n'); };

const GROUPS = [
  { id: 'static', label: '页面静态一致性', def: true, note: '不起服务、不碰磁盘上的真数据，纯编译与结构检查' },
  { id: 'parser', label: '解析器口径回归', def: true, note: '各 agent 的 fixture 解析与增量语义' },
  { id: 'cli', label: 'CLI 与服务端特性回归', def: true, note: '归档 / 磁盘占用 / --doctor / MCP 这四条特性各自的验收' },
  { id: 'release', label: '随包发布路径', def: false, note: '要仓库外的 ../dist/*.tgz（每发一版才有）与本机某个具体的 .cursor 转录，异机必红' },
  { id: 'real', label: '要真机数据', def: false, note: '缺对应的 agent 目录就直接红 —— 那是「这台机器没装它」，不是解析器坏了' },
  { id: 'parity', label: '在线对账（靶子是常驻 14570）', def: false, note: '吃真实数据：条目边跑边变会瞬时报错，且 daily-parity 的 400 天上限是已知假红；proj-parity 没有 try/catch，服务一停是直接崩而不是红' },
  { id: 'slow', label: '一轮过分钟', def: false, note: '要 git 特定修订并起停十余次服务，不适合随手跑' },
  { id: 'none', label: '不是回归（bench / probe）', def: false, note: '没有失败概念：量不出数据、找不到目录都退 0。永久排除在自动跑之外 —— 需要时人在终端里看它打印' },
];

// why 只在「默认不跑」的条目上必填：它就是页面上那一句解释。
const SUITES = [
  { f: 'page-syntax.mjs', g: 'static', t: '页面语法与引用完整性' },
  { f: 'page-check.mjs', g: 'static', t: '模板标识符与 setup return 对齐' },
  { f: 'page-components-test.mjs', g: 'static', t: 'R25 组件跨文件结构契约' },
  { f: 'apply-update-filter-test.mjs', g: 'static', t: 'SSE applyUpdate 多选态收窄' },
  { f: 'shared-snippet-test.mjs', g: 'static', t: '跨端共享片段单一来源（R12）' },

  { f: 'parser-rev-test.mjs', g: 'parser', t: 'PARSER_REV 约定与落盘指纹' },
  { f: 'generic-jsonl-test.mjs', g: 'parser', t: 'generic-jsonl 声明式解析（R18）' },
  { f: 'codex-blocks-test.mjs', g: 'parser', t: 'codex 内容块形态输出' },
  { f: 'gemini-jsonl-test.mjs', g: 'parser', t: 'gemini 新版 .jsonl 会话' },
  { f: 'buddy-dedup-test.mjs', g: 'parser', t: 'buddy 同 id 消息开轮去重' },
  { f: 'claude-title-test.mjs', g: 'parser', t: 'claude 会话命名（ai-title / last-prompt，I14）' },
  { f: 'work-fingerprint-test.mjs', g: 'parser', t: 'claude 工作指纹（分支/权限/版本，I15）' },
  { f: 'rdur-test.mjs', g: 'parser', t: 'claude 非 LLM 时间分解（turn_duration→rdur，I17）' },
  { f: 'compact-test.mjs', g: 'parser', t: 'claude 上下文压缩画像（compact_boundary→丢多少/等多久/自动手动，I12）' },
  { f: 'subagent-tree-test.mjs', g: 'parser', t: '子 agent 拓扑（显式谱系成树 / atomcode time 取起点与时间未知，I16）' },
  { f: 'atomcode-events-test.mjs', g: 'parser', t: 'atomcode 两代落盘格式（10-12 起 .index + .events，逐轮明细改由事件供给）' },
  { f: 'doubao-test.mjs', g: 'parser', t: '豆包解析器全流程' },
  { f: 'minimax-test.mjs', g: 'parser', t: 'minimax（Mavis 本地运行时）解析器' },
  { f: 'openclaw-test.mjs', g: 'parser', t: 'openclaw（追加式会话树）解析器' },
  { f: 'pi-test.mjs', g: 'parser', t: 'pi（Pi Coding Agent 追加式会话树，全树累加口径）解析器' },
  { f: 'codeartsdb-test.mjs', g: 'parser', t: 'codeartsdb（CodeArts Doer 会话库，与插件日志二选一供数）解析器' },
  { f: 'qwen-test.mjs', g: 'parser', t: 'qwen（Qwen Code：gemini-cli 的 fork，promptTokenCount 含缓存 + 后台子 agent 不计入）解析器' },
  { f: 'crush-test.mjs', g: 'parser', t: 'crush（Charm 的终端 agent：每项目一份 crush.db、逐轮 token 源头不可得）解析器' },
  { f: 'droid-test.mjs', g: 'parser', t: 'droid（Factory Droid CLI：注入行不开轮、逐轮 token 源头不可得、账本在 .settings.json）解析器' },
  { f: 'goose-test.mjs', g: 'parser', t: 'goose（Block Goose：sessions.db 累计读 accumulated_*、inputTokens 含缓存、toolRequest/toolResponse 配对）解析器' },
  { f: 'openhands-test.mjs', g: 'parser', t: 'openhands（OpenHands：一事件一文件、逐轮无 usage 但 ctx 分母白送、api_key 不外泄）解析器' },
  { f: 'commandcode-test.mjs', g: 'parser', t: 'commandcode（Command Code：usage 在行顶层且 inputTokens 含缓存、工具回执与错误文案行不开轮、轮时间取 meta.createdAt）解析器' },
  { f: 'cline-test.mjs', g: 'parser', t: 'cline（Cline CLI 整份 JSON 会话）解析器' },
  { f: 'comate-test.mjs', g: 'parser', t: 'comate（百度 Comate 整份 JSON 会话）解析器' },
  { f: 'buddyext-test.mjs', g: 'parser', t: 'buddyext（CodeBuddy 扩展版 Data/…/history 多文件会话）解析器' },
  { f: 'hermes-test.mjs', g: 'parser', t: 'hermes 解析器（fixture 自建库）' },
  { f: 'devin-test.mjs', g: 'parser', t: 'devin 解析器（Devin CLI 的 sessions.db，消息森林）' },
  { f: 'zcode-sqlite-test.mjs', g: 'parser', t: 'zcode SQLite 库解析' },
  { f: 'traedb-test.mjs', g: 'parser', t: 'Trae 加密库解析（fixture 手写页）' },
  { f: 'opencode-sqlite-test.mjs', g: 'parser', t: 'OpenCode SQLite 解析（fixture）' },
  { f: 'kilo-test.mjs', g: 'parser', t: 'KiloCode（opencode fork 的 SQLite 库）解析 + 判据互斥' },
  { f: 'mimocode-test.mjs', g: 'parser', t: 'mimocode（Drizzle SQLite 库）解析 + 判据互斥' },
  { f: 'copilot-test.mjs', g: 'parser', t: 'Copilot 接入' },
  { f: 'platform-test.mjs', g: 'parser', t: '跨平台：三平台候选目录 + 换平台的索引自愈（R34）' },

  { f: 'cli-behavior-guard.mjs', g: 'cli', t: '老 CLI 行为守卫：契约 / 零副作用 / --doctor 只读 / 路由可达（I11 Step 0）' },
  { f: 'cli-entry-mode-test.mjs', g: 'cli', t: 'CLI 入口判据：npm 在 Unix 上是软链，判错就零输出（09-30 同事 mac 装机实错）' },
  { f: 'plugin-delivery-test.mjs', g: 'cli', t: '插件壳的面板递送：引用改写 / 资产白名单 / 垫片形状，不起服务（I11 批 2）' },
  { f: 'plugin-hosted-test.mjs', g: 'cli', t: '插件端到端：108 条注册 / 入口递 HTML / Origin 闸 / 代理透传 / 回收（I11 批 2）' },
  { f: 'plugin-takeover-test.mjs', g: 'cli', t: '插件接手时序：CLI 上游中途退出后静默起 hosted，不再给人一页按钮（I11 批 4）' },
  { f: 'archive-test.mjs', g: 'cli', t: '归档：冻结 / 幂等 / 保留策略（R28）' },
  { f: 'usage-test.mjs', g: 'cli', t: '磁盘占用四件事（R30）' },
  { f: 'doctor-test.mjs', g: 'cli', t: '--doctor 只读与退出码（R29）' },
  { f: 'mcp-test.mjs', g: 'cli', t: 'MCP 协议 / 工具面 / 只读（R31）' },
  { f: 'selftest.mjs', g: 'cli', t: '本 runner 自己的契约', self: 'selftest-contract-test.mjs' },
  { f: 'selftest-api-test.mjs', g: 'cli', t: '/api/selftest 只把结果递出去、诚实标注多旧（R32）' },
  { f: 'search-test.mjs', g: 'cli', t: '全文搜索：假命中 / 假漏检 / 片段形状（R33）' },
  { f: 'alert-test.mjs', g: 'cli', t: '异常巡检：规则持久化 / 命中集合 / 广播（R9）' },
  { f: 'repro-test.mjs', g: 'cli', t: '单轮复现包：/api/repro 形状与开轮切片（I8）' },
  { f: 'tool-fail-test.mjs', g: 'cli', t: '工具失败画像：三态 / 分母同批 / 样本下限（I6）+ 超时算失败、软失败单列、无信号不印 0（I13）' },

  { f: 'pack-smoke.mjs', g: 'release', t: '打包冒烟（解包那份真跑一遍）', why: '要 ../dist 里有一个 tgz；刚 pack 完才有东西可验' },
  { f: 'cursor-detect-test.mjs', g: 'release', t: 'cursor 新旧版 A/B 对照', why: '要 dist 里那个 1.3.0 历史包 + 本机某一个具体转录文件；且 node:sqlite 缺失时会跳过 11 条却仍然报绿' },
  { f: 'r6-verify.mjs', g: 'release', t: 'R6 概览条与事件行 54 项', why: '要 junction 挂真实 agent 目录并拷真实 config，且会按 pid SIGKILL 兜底 —— 不该由页面触发' },

  { f: 'dsh-test.mjs', g: 'real', t: 'dsh 解析器', why: '必须有真实 ~/.dsh，缺了直接 exit 1；还会把真实会话 copy 进临时目录且不清理' },
  { f: 'cursor-hook-test.mjs', g: 'real', t: 'cursor 逐轮 token 采集 hook（注入/卸载 + 配对口径）', why: '必须有本机 ~/.cursor 里那份真转录当老形态样本（缺了直接 exit 1）；注入/卸载那几条会往隔离 profile 写 hooks.json' },
  { f: 'r15-kimi-test.mjs', g: 'real', t: 'kimi 接入（R15）', why: '必须有真实 ~/.kimi-code 并从里面捞真 wire.jsonl 当样本' },

  { f: 'daily-parity.mjs', g: 'parity', t: '逐日聚合独立重算对账', why: '打的是常驻 14570 的真实数据（条目边跑边变），且 MAX_DAYS=400 之外的历史会让它对不上 —— 已知假红' },
  { f: 'proj-parity.mjs', g: 'parity', t: '项目归一化逐组对账', why: '同上，且全文没有 try/catch：服务没在跑时是抛异常退出而不是报红，页面上会显示成「崩」' },

  { f: 'migrate-datadir-test.mjs', g: 'slow', t: '数据目录搬迁 A–I 九组', why: '要 git 可用且 ad2269c 在史里，12 次起停每次等 4 秒，一轮过分钟；固定名临时目录跑完不清理' },

  { f: 'first-scan-bench.mjs', g: 'none', t: '首扫耗时基准（不是检查）', why: '没有失败概念：量不出数据、超时都退 0，时长完全由盘上真数据决定' },
  { f: 'first-screen-shot.mjs', g: 'none', t: '首屏时间线采样（不是检查）', why: '同上，扫描时间线只打印不判定' },
  { f: 'kimi-desktop-probe.mjs', g: 'none', t: 'kimi 目录采集（接入前用）', why: '找不到目录反而 exit 0，末行是给人贴消息的提示；还会打真实目录结构' },
  { f: 'opencode-sqlite-probe.mjs', g: 'none', t: 'OpenCode 落盘契约观察', why: '没装 OpenCode 就「跳过」并 exit 0（= 永远绿），且整库读进内存' },
  { f: 'qoder-parse-probe.mjs', g: 'none', t: 'qoder 单文件解析观察', why: '硬编码了某一次会话的文件路径，且完全没有 process.exit —— 换机必假、永远退 0' },
];

const known = new Set(SUITES.flatMap(s => [s.f, s.self].filter(Boolean)));
const orphans = fs.readdirSync(TDIR).filter(f => f.endsWith('.mjs') && !known.has(f));
if (orphans.length) {
  say('[selftest] ⚠ 这些脚本没登记进 runner，不会被跑（请补进 SUITES）：' + orphans.join(' '));
}

function runOne(s, timeoutMs) {
  const fp = path.join(TDIR, s.f);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [fp], { cwd: TDIR, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const lines = String((r.stdout || '') + '\n' + (r.stderr || '')).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const row = {
    file: s.f, title: s.t, group: s.g, ms,
    reds: lines.filter(l => l.startsWith('✗') || l.includes('❌')).slice(0, 12),
    note: s.why || '',
  };
  // 三态要分得开：spawnSync 超时给的是 error.code === 'ETIMEDOUT'（不是 status 非 0），
  // 而「脚本自己 exit(1)」才是断言红。前者多半是在等一个不会来的端口 / 卡在真机目录上，
  // 把它报成「红」会让人去查一个根本没错的解析器。
  if (r.error && r.error.code === 'ETIMEDOUT') { row.status = 'timeout'; row.code = null; row.tail = '超时 ' + timeoutMs + 'ms 未结束（已杀掉；多半是它在自己等端口或扫真机目录）'; }
  else if (r.error) { row.status = 'error'; row.code = null; row.tail = String(r.error.message).slice(0, 300); }
  else if (r.status == null) { row.status = 'timeout'; row.code = null; row.tail = '被信号 ' + (r.signal || '?') + ' 终止（未正常收尾）'; }
  else { row.code = r.status; row.status = r.status === 0 ? 'pass' : 'fail'; }
  const marks = lines.filter(l => /^(✓|✗)/.test(l));
  row.tail = row.tail || String(marks[marks.length - 1] || lines[lines.length - 1] || '（无输出）').slice(0, 300);
  return row;
}

function selected() {
  if (HAS('all')) return SUITES.filter(s => s.g !== 'none');
  const only = ARG('only');
  if (only) {
    const keys = only.split(',').map(x => x.trim().replace(/\.mjs$/, '')).filter(Boolean);
    return SUITES.filter(s => keys.some(k => s.f === k + '.mjs' || s.f.startsWith(k) || s.t.includes(k)));
  }
  const g = ARG('group');
  if (g) { const gs = g.split(',').map(x => x.trim()).filter(Boolean); return SUITES.filter(s => gs.includes(s.g)); }
  return SUITES.filter(s => GROUPS.find(x => x.id === s.g)?.def);
}

// 先化成整秒再拆分/秒：反过来（先取分再四舍五入余下的秒）会把 119.5 秒打成「1 分 60 秒」。
const fmtMs = n => {
  if (n < 1000) return n + ' ms';
  const tot = Math.round(n / 1000);
  if (tot < 60) return (n / 1000).toFixed(1) + ' 秒';
  const m = Math.floor(tot / 60), s = tot % 60;
  return m + ' 分' + (s ? ' ' + s + ' 秒' : '');
};
const markOf = { pass: '✓', fail: '✗', timeout: '✗', error: '✗' };

const list = selected();
if (!list.length) { say('[selftest] 没有匹配到任何脚本（--only / --group 写错了？）'); process.exit(2); }
const timeoutMs = Number(ARG('timeout', 240000)) || 240000;
say('[selftest] ' + list.length + ' 个脚本，串行跑（超时 ' + fmtMs(timeoutMs) + '/个）；结果写 ' + (ARG('out') || OUT_DEFAULT));

const rows = [];
const t0 = Date.now();
for (let i = 0; i < list.length; i++) {
  const s = list[i];
  if (s.self) {
    // 递归：runner 不能真的 spawn 自己（会套一层同样的清单跑下去）。所以标了 self 的条目改跑**替身**，
    // 替身验的是本 runner 的分组表与判据口径（登记漏一个脚本 = 静默少一类检查，比红更糟）。
    say('  [' + (i + 1) + '/' + list.length + '] ' + s.self + ' ' + s.t + '（替身，不递归）…');
    rows.push(runOne({ ...s, f: s.self }, timeoutMs));
    continue;
  }
  say('  [' + (i + 1) + '/' + list.length + '] ' + s.f + ' ' + s.t + ' …');
  rows.push(runOne(s, timeoutMs));
}
const dur = Date.now() - t0;

const sum = rows.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
const payload = {
  v: 1,
  at: new Date().toISOString(),
  durationMs: dur,
  // 盖「是哪版代码跑出来的」章：页面拿它跟自己比，版本不一致时要提示结果可能已经不代表当前代码。
  self: { version: LIBRO.version, build: LIBRO.build, parserRev: LIBRO.parserRev },
  env: { node: process.version, platform: process.platform },
  groups: GROUPS.map(g => ({ id: g.id, label: g.label, def: !!g.def, note: g.note })),
  rows,
  skipped: SUITES.filter(s => !list.includes(s)).map(s => ({ file: s.f, title: s.t, group: s.g, why: s.why || GROUPS.find(g => g.id === s.g)?.note || '' })),
  summary: { total: rows.length, pass: sum.pass || 0, fail: sum.fail || 0, timeout: sum.timeout || 0, error: sum.error || 0 },
};
const outFile = ARG('out') || OUT_DEFAULT;
fs.writeFileSync(outFile, JSON.stringify(payload, null, 2));

for (const r of rows) out('  ' + markOf[r.status] + ' ' + r.file.padEnd(28) + String(fmtMs(r.ms)).padStart(10) + '  ' + r.tail.slice(0, 96));
const bad = payload.summary.fail + payload.summary.timeout + payload.summary.error;
out('');
out(bad
  ? '✗ 自检：' + bad + ' 项不绿（共 ' + rows.length + ' 项，用时 ' + fmtMs(dur) + '）—— 明细见上面带 ✗ 的行，结果文件 ' + path.relative(process.cwd(), outFile)
  : '✓ 自检：' + rows.length + ' 项全绿（用时 ' + fmtMs(dur) + '，结果已写 ' + path.relative(process.cwd(), outFile) + '）');
if (HAS('json')) out(JSON.stringify(payload));
process.exit(bad ? 1 : 0);
