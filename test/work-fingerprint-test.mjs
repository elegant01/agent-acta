// I15 工作指纹回归：git 分支 / 权限模式 / 产品版本从 claude 转录里读出来，并能在 /api/work 上聚合。
//
// 为什么值得单独一个测试：这条链有两个容易翻车、翻车还不自知的地方 ——
//   ① bump 依赖：branch/permMode/cliVer 落在每一轮上、老 state 没有、off 又在文件尾 ⇒
//      不 bump PARSER_REV.claude 的话老会话永远显示「无此维度」，且重扫补不回来（D 组盯着）；
//   ② 口径依赖：值必须取「轮内最后一次声明」（会话中途切分支/切权限，后面的才是当前值），
//      取成第一条或第一条之前的值都会让「切分支后烧的 token 归错分支」（B 组盯着）；
//   ③ 覆盖边界：别家没有这些维度 ⇒ /api/work 的 covered 如实列出、无维度的轮单列「未声明」，
//      绝不替别家印 0（C 组盯着）。
//
// 隔离 HOME，不动真实数据。    node work-fingerprint-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14703;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-workfp-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/FpDemo';
const T0 = Date.parse('2026-09-15T10:00:00.000Z');
const tsOf = i => new Date(T0 + i * 60000).toISOString();

// 一行 user（开轮，可带顶层 gitBranch/version/permissionMode）+ 一行 assistant（带 usage）。
// ⚠️ 真实数据里 gitBranch/version 在**每一行**都带、且同一轮内一致（产品每行写当前状态），
// 所以 assistant 行必须与同轮 user 行写同一个分支/版本 —— 写岔了就是「轮内最后一次声明」
// 被 assistant 行覆盖，那是我 fixture 的错，不是解析器的行为。
const userLine = (i, text, extra = {}) => L({ type: 'user', cwd: CWD, timestamp: tsOf(i), message: { content: [{ type: 'text', text }] }, version: '2.1.263', gitBranch: 'HEAD', ...extra });
const asstLine = (i, mid, extra = {}) => L({ type: 'assistant', timestamp: tsOf(i), message: { id: mid, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: '回答 ' + mid }] }, version: '2.1.263', gitBranch: 'HEAD', ...extra });
// 权限模式声明行：无时间戳，产品在开轮前/后都可能写（type: 'permission-mode'）
const permLine = m => L({ type: 'permission-mode', permissionMode: m });

// fixture A：两个分支、两个权限模式、一个版本 —— 验证「轮内最后一次声明」与字段落点。
//   轮 0：auto，HEAD（声明在开轮前）—— 轮内所有行一致 HEAD
//   轮 1：切到 yxz（user 行声明，轮内所有行 yxz）+ 中间声明 plan 又声明 auto —— 最后 = auto
//   轮 2：yxz 继续 + user 行自带 acceptEdits —— 轮内最后一次权限声明 = acceptEdits
const linesA = [
  permLine('auto'),
  userLine(0, '第一问', { gitBranch: 'HEAD' }),
  asstLine(1, 'm0', { gitBranch: 'HEAD' }),
  userLine(2, '切分支', { gitBranch: 'yxz' }),
  permLine('plan'),
  asstLine(3, 'm1', { gitBranch: 'yxz' }),
  permLine('auto'),             // 轮 1 内最后一次权限声明 = auto
  userLine(4, '切权限', { gitBranch: 'yxz', permissionMode: 'acceptEdits' }),
  asstLine(5, 'm2', { gitBranch: 'yxz' }),
];

// fixture B：老版本（2.1.148）在 ydraw 分支上 —— 验证版本聚合（两轮，各行一致）
const linesB = [
  userLine(10, '老版本的第一问', { gitBranch: 'ydraw', version: '2.1.148' }),
  asstLine(11, 'm10', { gitBranch: 'ydraw', version: '2.1.148' }),
  userLine(12, '老版本第二问', { gitBranch: 'ydraw', version: '2.1.148' }),
  asstLine(13, 'm11', { gitBranch: 'ydraw', version: '2.1.148' }),
];

const projDir = path.join(profile, '.claude', 'projects', '-Work-FpDemo');
fs.mkdirSync(projDir, { recursive: true });
const fpA = path.join(projDir, 'aaaaaaaa-1111-2222-3333-444444444444.jsonl');
const fpB = path.join(projDir, 'bbbbbbbb-1111-2222-3333-444444444444.jsonl');
fs.writeFileSync(fpA, linesA.join('\n') + '\n');
fs.writeFileSync(fpB, linesB.join('\n') + '\n');

// —— 预置「老版本写出来的」index：rev=8（I15 之前），turns 是旧口径（没有 branch 等字段）——
// 关键：m/s 与磁盘**完全一致**、off 已推到文件尾 —— 不 bump rev 的话，重扫只会走
// scanClaude 开头那句短路，老会话永远补不上工作指纹（正是 I15 提醒的那个形状）。
const stA = fs.statSync(fpA);
const indexPath = path.join(profile, '.agent-acta', 'index', 'claude.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = (i) => ({
  idx: i, time: T0 + i * 60000, lastTs: T0 + i * 60000 + 1000,
  tin: 10, tout: 5, tcache: 0, tools: 0, calls: 1, ctxUsed: 15,
  credits: 0, ctxRatio: 0, compacts: 0, compPre: 0, compPost: 0,
  models: ['claude-sonnet-4-5'], mids: ['m' + i], err: false, aborted: false,
  preview: 'STALE-旧口径', toolNames: {},
});
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, rev: 8,   // ⚠️ 故意写老 rev —— 当前代码是 9，这份必须被判失效
  files: [[fpA, { agent: 'claude', kind: 'claude', m: stA.mtimeMs, s: stA.size, off: stA.size,
    data: { cwd: CWD, title: '', lastPrompt: '', turns: [0, 2, 4].map(staleTurn), emitted: 3 } }]],
}));
// 配置也写一份，免得首启因为「无 config」多绕一圈
const configPath = path.join(profile, '.agent-acta', 'config.json');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({ v: 3, scanMs: 1000, idleExitMs: 0, agents: {} }, null, 2));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
const get = async p => { const r = await fetch(BASE + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // 等条目都进列表
  let snap = { entries: [] };
  for (let i = 0; i < 30; i++) {
    snap = await get('/api/snapshot?agent=claude&limit=200');
    if ((snap.entries || []).length >= 5) break;
    await sleep(500);
  }
  const entries = snap.entries || [];
  const aTurns = entries.filter(e => (e.session || '').startsWith('aaaaaaaa')).sort((a, b) => a.time - b.time);
  const bTurns = entries.filter(e => (e.session || '').startsWith('bbbbbbbb')).sort((a, b) => a.time - b.time);

  console.log('[1] 老 index（rev=8）必须被丢弃重扫');
  ok('A · 老 index 的 STALE 轮没被沿用（rev 生效、整文件重扫）',
    aTurns.length > 0 && !aTurns.some(e => e.preview === 'STALE-旧口径'),
    aTurns.length + ' 轮');
  ok('A · 重扫后每一轮都带上了工作指纹（branch 非空）',
    aTurns.length > 0 && aTurns.every(e => e.branch), JSON.stringify(aTurns.map(e => e.branch)));

  console.log('\n[2] 字段落点：轮内最后一次声明');
  // 轮 0：auto / HEAD
  ok('B · 轮 0 = auto / HEAD（开轮前声明的 permission-mode 也拿到）',
    aTurns[0].permMode === 'auto' && aTurns[0].branch === 'HEAD' && aTurns[0].cliVer === '2.1.263',
    JSON.stringify(aTurns[0] && { b: aTurns[0].branch, p: aTurns[0].permMode, v: aTurns[0].cliVer }));
  // 轮 1：user 行切到 yxz，中间声明 plan 又声明 auto —— 最后一次 = auto
  ok('B · 轮 1 = yxz / auto（轮内最后一次权限声明 auto 盖过 plan）',
    aTurns[1] && aTurns[1].branch === 'yxz' && aTurns[1].permMode === 'auto',
    JSON.stringify(aTurns[1] && { b: aTurns[1].branch, p: aTurns[1].permMode }));
  // 轮 2：user 行自带 acceptEdits —— 最后一次 = acceptEdits
  ok('B · 轮 2 = yxz / acceptEdits（user 行自带的 permissionMode 也要算）',
    aTurns[2] && aTurns[2].branch === 'yxz' && aTurns[2].permMode === 'acceptEdits',
    JSON.stringify(aTurns[2] && { b: aTurns[2].branch, p: aTurns[2].permMode }));
  // fixture B 全部 ydraw / 2.1.148
  ok('B · fixture B 全部 ydraw / 2.1.148（版本维度）',
    bTurns.length === 2 && bTurns.every(e => e.branch === 'ydraw' && e.cliVer === '2.1.148'),
    JSON.stringify(bTurns.map(e => e.branch + '/' + e.cliVer)));

  console.log('\n[3] /api/work 聚合');
  const wf = await get('/api/work?agent=claude&range=all');
  ok('C · covered = claude（有数据的 agent 如实列出）',
    wf.ok && Array.isArray(wf.covered) && wf.covered.includes('claude'), JSON.stringify(wf.covered));
  const branchRows = (wf.branch || {}).rows || [];
  const byKey = k => branchRows.find(r => r.key === k) || {};
  ok('C · 分支聚合：yxz 2 轮 / HEAD 1 轮 / ydraw 2 轮',
    byKey('yxz').count === 2 && byKey('HEAD').count === 1 && byKey('ydraw').count === 2,
    JSON.stringify(branchRows.map(r => r.key + ':' + r.count)));
  const permRows = (wf.permMode || {}).rows || [];
  const pByKey = k => permRows.find(r => r.key === k) || {};
  ok('C · 权限聚合：auto 2 / acceptEdits 1（未声明不冒充 default）',
    pByKey('auto').count === 2 && pByKey('acceptEdits').count === 1,
    JSON.stringify(permRows.map(r => r.key + ':' + r.count)));
  const verRows = (wf.cliVer || {}).rows || [];
  const vByKey = k => verRows.find(r => r.key === k) || {};
  ok('C · 版本聚合：2.1.263 3 轮 / 2.1.148 2 轮',
    vByKey('2.1.263').count === 3 && vByKey('2.1.148').count === 2,
    JSON.stringify(verRows.map(r => r.key + ':' + r.count)));
  ok('C · 工作指纹筛选（branch=yxz 只剩 2 轮）',
    ((await get('/api/snapshot?agent=claude&branch=yxz&limit=100')).entries || []).length === 2);

  console.log('\n[4] 复现包 meta 里的口径号');
  const meta = (await get('/api/repro?id=' + encodeURIComponent(aTurns[0].id))).meta;
  ok('D · PARSER_REV.claude = 14（I15 用掉 9、I17 用掉 10、I12 用掉 11、compDrop 口径修正 12、I16 子 agent 谱系 13、I16 收口「子转录项目跟父走」14；忘了它 [1] 组就会红）',
    meta && meta.parserRev && meta.parserRev.claude === 14, JSON.stringify(meta && meta.parserRev));
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message);
} finally {
  try { await fetch(BASE + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I15 工作指纹：分支/权限/版本从 claude 转录读出来，/api/work 能聚合，老 index 会失效重扫');
process.exit(fail ? 1 : 0);
