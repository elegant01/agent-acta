// R15（Kimi 接入）验收脚本：隔离 USERPROFILE + junction 指向真实 ~/.kimi-code，真实索引一个字节不动。
//
//   node r15-kimi-test.mjs                       # 默认测源码目录
//   node r15-kimi-test.mjs <server.mjs 路径>      # 测指定的那一份（如装好的全局包，验「发出去的包里也对」）
//
// 量三件事（对应需求书 R15 的三条验收）：
//   ① 自动发现：「本地有 Kimi 日志、但配置里没有任何 kimi 条目」时，服务能不能自己把 kimi 认出来，
//      认成什么 kind、扫出多少条 —— 这条最容易被「迁移路径掩盖」：
//      本机配置里那条 kimi 是历史手动项迁移来的（source:manual，kind 直接写死），
//      它一直有 59 条，于是**看起来自动发现是通的**，实际上 sniffBase 可能根本认不出来。
//   ② 迁移：配置里只有历史的手动 `kimi-code`（kind 还是别的）→ 启动后必须变成唯一的 `kimi`。
//   ③ 单入口：/api/snapshot 的 agents 映射里不能同时出现 kimi 与 kimi-code。
//
// 隔离方式抄 first-scan-bench.mjs：junction（mklink /J，不需要管理员）让服务照常读真实日志，
// 服务对 agent 目录只读，配置与索引全落在隔离目录里。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';

const SRC = process.argv[2] || new URL('../agent-acta-server.mjs', import.meta.url).pathname.replace(/^\//, '');
const PORT = 14652;
const REAL = os.homedir();
const HOME = path.join(os.tmpdir(), 'r15-kimi-home');
const DATA = path.join(HOME, '.agent-acta');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

// 隔离 profile：只挂 .kimi-code（要测的就是它，别的 agent 缺席反而让输出干净）
function makeProfile() {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  const src = path.join(REAL, '.kimi-code');
  if (!fs.existsSync(src)) { console.error('真实目录不存在：' + src); process.exit(1); }
  const dst = path.join(HOME, '.kimi-code');
  const r = spawnSync('cmd', ['/c', 'mklink', '/J', dst, src], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) { console.error('junction 失败：' + (r.stderr || r.stdout)); process.exit(1); }
}

// 合成一份 Kimi CLI（~/.kimi）布局：sessions/<md5(workdir)>/<uuid>/wire.jsonl，
// 也就是**少了 agents/main 那一层**的摆法。wire.jsonl 的内容直接从本机真实 kimi-code 会话里
// 复制几行**真实事件**（不是编的），所以测的是「两种摆法都能被这套枚举认出来」，
// 不是「猜 wire 格式长什么样」——后者没有样本就没法测。
function makeKimiCliProfile() {
  fs.rmSync(HOME, { recursive: true, force: true });
  const srcRoot = path.join(REAL, '.kimi-code', 'sessions');
  let srcFile = null;
  for (const slug of fs.readdirSync(srcRoot)) {
    for (const sess of fs.readdirSync(path.join(srcRoot, slug))) {
      const fp = path.join(srcRoot, slug, sess, 'agents', 'main', 'wire.jsonl');
      if (fs.existsSync(fp)) { srcFile = fp; break; }
    }
    if (srcFile) break;
  }
  if (!srcFile) { console.error('找不到可用的真实 wire.jsonl 做样本'); process.exit(1); }
  const lines = fs.readFileSync(srcFile, 'utf8').split('\n').filter(Boolean).slice(0, 2000);
  const sessDir = path.join(HOME, '.kimi', 'sessions', 'd41d8cd98f00b204e9800998ecf8427e', 'aaaaaaaa-1111-2222-3333-444444444444');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'wire.jsonl'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(sessDir, 'state.json'), JSON.stringify({ title: 'synthetic' }));
  return { sample: srcFile, out: path.join(sessDir, 'wire.jsonl'), lines: lines.length };
}

// 写一份「用户在界面上手动加过 kimi-code」的配置，模拟历史遗留
function seedKimiCodeConfig(kind) {
  fs.mkdirSync(DATA, { recursive: true });
  const cfg = {
    v: 3, scanMs: 0, idleExitMs: 0,
    agents: {
      'kimi-code': { kind, sessions: path.join(HOME, '.kimi-code', 'sessions'), traces: null, builtin: false, enabled: true, source: 'manual' },
    },
  };
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(cfg, null, 2));
}

// 默认把 APPDATA / LOCALAPPDATA 也指进隔离目录：否则 `%APPDATA%\kimi-desktop` 会被真的读到
// （那个环境变量不受 USERPROFILE 影响），kimi 会额外挂上本机桌面版那份 home，
// ①④ 两个场景就量不准了。要测桌面版的场景 ⑥ 反过来显式用真实 APPDATA。
async function boot(waitMs = 4000, realAppData = false) {
  const env = {
    ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    ...(realAppData ? {} : { APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local') }),
  };
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(waitMs);   // 等首扫跑完
  return U;
}

async function shutdown(U) {
  await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(900);
}

const j = async (U, p) => (await fetch(U + p)).json();

// 直接读盘上的配置（迁移是否落盘，只能看文件，不能看内存）
const cfgOnDisk = () => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')); } catch { return null; }
};

try {
  // ---- ① 自动发现：配置里没有任何 kimi 条目 ----
  console.log('\n① 自动发现（隔离 profile 里没有配置文件，只有真实的 ~/.kimi-code）');
  makeProfile();
  let U = await boot();
  const diag = await j(U, '/api/diagnose');
  const row = diag.agents.find(a => a.name === 'kimi');
  const snap = await j(U, '/api/snapshot?limit=1');
  console.log('   诊断行：' + (row ? JSON.stringify({ registered: row.registered, kind: row.kind, source: row.source, state: row.state, entries: row.entries }) : '无'));
  check(!!row && row.registered, 'kimi 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 kimi 这一行');
  check(!!row && row.kind === 'kimi', '认出来的 kind 是 kimi（不是 atomcode 兜底）', row ? 'kind=' + row.kind : '');
  check(!!row && row.entries > 0, '扫出条目', row ? row.entries + ' 条' : '');
  check((snap.agents || {}).kimi > 0, '/api/snapshot 的 agents 映射里有 kimi', JSON.stringify(snap.agents || {}));
  const cand = (row?.candidates || []).find(c => c.exists);
  check(!!cand && cand.kind === 'kimi', '诊断里「存在的候选目录」判成 kimi', cand ? cand.path + ' → ' + cand.kind : '没有存在的候选目录');
  await shutdown(U);

  // ---- ② 迁移：历史手动 kimi-code（kind 是错的 atomcode）----
  console.log('\n② 迁移（配置里只有历史手动 kimi-code，kind=atomcode）');
  seedKimiCodeConfig('atomcode');
  U = await boot();
  const snap2 = await j(U, '/api/snapshot?limit=1');
  const names = Object.keys(snap2.agents || {});
  const cfg2 = cfgOnDisk();
  console.log('   落盘配置的 agent 键：' + JSON.stringify(Object.keys(cfg2?.agents || {})) + '   kind=' + cfg2?.agents?.kimi?.kind);
  console.log('   /api/snapshot agents：' + JSON.stringify(snap2.agents || {}));
  check(!!cfg2?.agents?.kimi, 'kimi-code 已改名为 kimi 并落盘');
  check(!cfg2?.agents?.['kimi-code'], 'kimi-code 已从配置里消失');
  check(cfg2?.agents?.kimi?.kind === 'kimi', '迁移时顺带纠正了 kind', 'kind=' + cfg2?.agents?.kimi?.kind);
  check(!names.includes('kimi-code'), '侧栏只有一个入口（无 kimi-code 并列）', names.join(', '));
  check((snap2.agents || {}).kimi > 0, '迁移后 kimi 仍有数据', (snap2.agents || {}).kimi + ' 条');
  await shutdown(U);

  // ---- ③ 两者并存：kimi 已被自动发现接管时，kimi-code 应被丢弃而不是并列 ----
  console.log('\n③ 并存（配置里同时有 kimi 与 kimi-code）');
  seedKimiCodeConfig('atomcode');
  const c = cfgOnDisk();
  c.agents.kimi = { kind: 'kimi', sessions: path.join(HOME, '.kimi-code', 'sessions'), traces: null, builtin: false, enabled: true, source: 'auto' };
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify(c, null, 2));
  U = await boot();
  const snap3 = await j(U, '/api/snapshot?limit=1');
  const names3 = Object.keys(snap3.agents || {});
  console.log('   /api/snapshot agents：' + JSON.stringify(snap3.agents || {}));
  check(!names3.includes('kimi-code'), '并存时 kimi-code 被丢弃，不并列', names3.join(', '));
  await shutdown(U);

  // ---- ④ Kimi CLI（~/.kimi）布局：sessions/<hash>/<uuid>/wire.jsonl，少一层 agents/main ----
  console.log('\n④ Kimi CLI 布局（~/.kimi/sessions/<hash>/<uuid>/wire.jsonl，wire 内容取本机真实事件）');
  const syn = makeKimiCliProfile();
  console.log('   样本：' + syn.sample);
  console.log('   合成：' + syn.out + '（' + syn.lines + ' 行）');
  U = await boot();
  const diag4 = await j(U, '/api/diagnose');
  const row4 = diag4.agents.find(a => a.name === 'kimi');
  const snap4 = await j(U, '/api/snapshot?limit=1');
  console.log('   诊断行：' + JSON.stringify({ registered: row4?.registered, kind: row4?.kind, sessions: row4?.sessions, entries: row4?.entries }));
  check(!!row4 && row4.kind === 'kimi', '~/.kimi 布局被认成 kimi（不是 atomcode 兜底）', 'kind=' + row4?.kind);
  check(!!row4 && /\.kimi[\\/]sessions$/.test(String(row4.sessions)), '接的是 ~/.kimi/sessions', String(row4?.sessions));
  check((snap4.agents || {}).kimi > 0, '从该布局扫出条目', (snap4.agents || {}).kimi + ' 条');
  // ctxUsed：卡片「上下文」那一格的分子（kimi 无窗口容量，页面只显示占用、不画条）
  const ent = (await j(U, '/api/snapshot?agent=kimi&limit=50')).entries || [];
  const withCtx = ent.filter(e => e.ctxUsed > 0);
  check(withCtx.length > 0, '条目带上了 ctxUsed（上下文占用）', withCtx.length + '/' + ent.length + ' 条有值，例：' + (withCtx[0] ? withCtx[0].ctxUsed : '—'));
  check(ent.every(e => e.ctxUsed !== undefined), 'ctxUsed 字段存在（不是 undefined，避免页面退回累加值 e.total）');
  check(ent.some(e => e.session === 'aaaaaaaa-1111-2222-3333-444444444444'), '会话名取到的是 uuid 目录名（不是 hash 那一层）', ent[0] ? 'session=' + ent[0].session : '');
  // 这套布局没有 session_index.jsonl，项目名只能靠从工具调用里挖的 cwd（见服务端 findCwd）。
  // 挖不到就该退回哈希目录名 —— 这里断言挖到了，否则项目筛选里会出现一串哈希。
  const proj = ent[0] ? ent[0].project : '';
  check(!!proj && !/^[0-9a-f]{32}$/.test(proj), '项目名来自工具调用里的 cwd（不是 md5 目录名）', 'project=' + proj);
  await shutdown(U);

  // ---- ⑤ 上下文窗口表也管 kimi：填了容量就该出分母，不填就只显示占用 ----
  console.log('\n⑤ 上下文窗口表（填了 kimi 的模型 → 卡片才画得出进度条）');
  makeProfile();
  U = await boot();
  const before = (await j(U, '/api/snapshot?agent=kimi&limit=100')).entries || [];
  const m = (before.find(e => (e.models || []).length) || {}).models?.[0] || 'kimi-for-coding';
  console.log('   日志里的模型名：' + m + '，填表前 ctx=' + (before.find(e => (e.models || []).length) || {}).ctx);
  check(before.length && before.every(e => !e.ctx), '没填表时分母为 0（只显示占用、不画条）', 'ctx=' + (before[0] || {}).ctx);
  check(before.some(e => e.ctxUsed > 0), '同一时间分子仍有值', 'ctxUsed=' + (before.find(e => e.ctxUsed > 0) || {}).ctxUsed);
  const win = await fetch(U + '/api/ctxwindows', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ windows: [{ name: m, value: 262144 }] }),
  }).then(r => r.json());
  console.log('   填表返回：' + JSON.stringify(win).slice(0, 200));
  const after = (await j(U, '/api/snapshot?agent=kimi&limit=100')).entries || [];
  const hit = after.find(e => (e.models || []).includes(m));
  check(!!hit && hit.ctx === 262144, '填了容量后条目的 ctx 就地变成 262144（不用等重扫）',
    hit ? m + ' 那条：ctx=' + hit.ctx + ' ctxUsed=' + hit.ctxUsed : '没有带模型的条目');
  const unk = (await j(U, '/api/ctxwindows')).unknown || [];
  console.log('   待填清单：' + JSON.stringify(unk.slice(0, 5)));
  check(unk.every(u => u.model !== m), '填过的模型不再出现在「待填」里', JSON.stringify(unk.map(u => u.model)));
  await shutdown(U);

  // ---- ⑥ Kimi 桌面版：只有桌面版、没有 CLI 的机器能不能被发现 ----
  // 隔离 HOME（里面**没有** .kimi-code）+ **真实 APPDATA**（桌面版把数据根记在那儿）。
  // 这一条同时验两件事：(a) 只装桌面版时也能注册；(b) 桌面版内嵌的那份 kimi-code home 被扫到了。
  console.log('\n⑥ Kimi 桌面版（隔离 HOME 无 .kimi-code + 真实 APPDATA）');
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  U = await boot(4000, true);
  const diag6 = await j(U, '/api/diagnose');
  const row6 = diag6.agents.find(a => a.name === 'kimi');
  const snap6 = await j(U, '/api/snapshot?agent=kimi&limit=100');
  const cands6 = (row6?.candidates || []).filter(c => c.known);
  console.log('   诊断行：' + JSON.stringify({ registered: row6?.registered, kind: row6?.kind, sessions: row6?.sessions, entries: row6?.entries, source: row6?.source }));
  console.log('   实际在扫的根：' + JSON.stringify(cands6.map(c => c.path)));
  const desktopRoots = (cands6.map(c => c.path) || []).filter(p => /KimiData|runtime[\\/]kimi-code/i.test(p));
  if (!desktopRoots.length) {
    console.log('   （本机没装桌面版 / 没读到 daimon-storage.json —— 这一条跳过，不算失败）');
  } else {
    check(!!row6 && row6.kind === 'kimi', '只装桌面版也能注册成 kimi', 'kind=' + row6?.kind + ' source=' + row6?.source);
    check(desktopRoots.some(p => /runtime[\\/]kimi-code[\\/]home[\\/]sessions$/.test(p)), '根落在内嵌 kimi-code 的 home 下', desktopRoots.join(' , '));
    check((snap6.entries || []).length > 0, '从桌面版扫出条目', (snap6.entries || []).length + ' 条');
    const withCtx = (snap6.entries || []).filter(e => e.ctxUsed > 0);
    check(withCtx.length > 0, '桌面版条目也带 token/上下文占用', withCtx.length + '/' + (snap6.entries || []).length + ' 有 ctxUsed');
  }
  await shutdown(U);
} finally {
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log('\n隔离环境已清理；真实索引与配置未被触碰。');
}
console.log(failures ? '\n✗ ' + failures + ' 项未通过' : '\n✓ 全部通过');
process.exit(failures ? 1 : 0);
