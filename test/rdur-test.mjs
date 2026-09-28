// I17 非 LLM 时间分解回归：把「真实工作时间」从墙钟里剥出来（turn_duration → rdur）。
//
// 痛点：现有耗时 dur 是「轮内首条→末条」的**墙钟**差，混进了用户去开会/隔夜/idle 的时间，
// 实测虚高 2.5 倍。claude 转录在**每轮结束**发 system/turn_duration，产品自报 durationMs
// = 这一轮的真实工作时间（剔除 idle gap）。本文件守着「rdur 是新增字段、不替换 dur」这个边界。
//
// 为什么值得单独一个测试：失效形状有欺骗性 —— 功能生效了但只有**新会话**有 rdur，
// 老会话照旧显示墙钟，看着就像没做。原因是 turn_duration 事件在轮末、早已落在 `off`
// 增量读跳过的那一段里。所以重头戏是 D 组：**预置一份 rev=9 的老 index**（m/s 与磁盘一致、
// off 在文件尾），断言它被丢弃重扫、老会话补上 rdur —— 这正是 bump PARSER_REV.claude 9→10
// 要守住的东西，忘了 bump 就整组红。
//
// 验收点：
//   A. turn_duration.durationMs → 该轮的 rdur（真实工作时间），与墙钟 dur 并存（不替换）；
//   B. turn_duration 挂在**它所属的那一轮**上（不越界串到下一轮）；
//   C. 没有 turn_duration 的轮（进行中/未发事件）→ rdur 如实为空；
//   D. 预置 rev=9 老 index → 被丢弃重扫，老会话补上 rdur（不 bump 就永远补不回来）；
//   E. /api/analyze 返回 aP50 / aP95 / aMax / aCount（实际耗时分位数 + 覆盖轮数）。
//
// 隔离 HOME，不动真实数据。    node rdur-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14688;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-rdur-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/RDurDemo';
const T0 = Date.parse('2026-09-16T10:00:00.000Z');
const tsAt = (offsetMs) => new Date(T0 + offsetMs).toISOString();

// 一轮 = user（开轮）+ assistant；turn 的墙钟 dur = 「首条 user → 末条 assistant」。
// turn_duration 是 production 在轮末发的 system 行，带自报 durationMs（真实工作时间）。
const userLine = (offsetMs, text) => L({ type: 'user', cwd: CWD, timestamp: tsAt(offsetMs),
  message: { content: [{ type: 'text', text }] } });
const asstLine = (offsetMs, mid) => L({ type: 'assistant', timestamp: tsAt(offsetMs), message: {
  id: mid, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 },
  content: [{ type: 'text', text: '回答' }] } });
const tdLine = (offsetMs, durationMs, messageCount) => L({
  type: 'system', subtype: 'turn_duration', durationMs, messageCount,
  timestamp: tsAt(offsetMs), sessionId: 'sid-rdur' });

// —— fixture：三个轮。前两轮各带 turn_duration（挂到各自那一轮），第三轮没有（= 进行中/未发）。
//    注意把「user 打字前的 idle gap」塞进墙钟序列里，让 dur 明显大于 rdur —— 正是 I17 要修正的形状：
//      turn1 墙钟 = 30000ms（10:00:00 user → 10:00:30 assistant），rdur = 5000ms；
//      turn2 墙钟 = 10000ms（10:01:00 → 10:01:10），        rdur = 6000ms；
//      turn3 照旧只有墙钟。
const lines = [
  userLine(0, '第一轮问题'),
  tdLine(5000, 5000, 2),   // 先发一轮 turn_duration，验证「不挂在还没开的轮上」
  asstLine(30000, 't1'),
  tdLine(31000, 5000, 2),  // → 这轮所属是 turn1
  userLine(60000, '第二轮问题'),
  asstLine(70000, 't2'),
  tdLine(71000, 6000, 2),  // → 这轮所属是 turn2（不越界串到 turn1）
  userLine(180000, '第三轮问题'),
  asstLine(180000, 't3'),
  // （第三轮没有 turn_duration）
];

const projDir = path.join(profile, '.claude', 'projects', '-Work-RDurDemo');
fs.mkdirSync(projDir, { recursive: true });
const fp = path.join(projDir, 'rdur0000-1111-2222-3333-444444444444.jsonl');
fs.writeFileSync(fp, lines.join('\n') + '\n');

// —— 预置「老版本写出来的」index：rev=9（I17 之前），turns 是旧口径（没有 rdur / rdurMsg）——
// 关键：m/s 与磁盘**完全一致**、off 已推到文件尾 —— 不 bump rev 的话，重扫只会走
// scanClaude 开头那句短路，老会话的 rdur 永远补不上（正是 I17 提醒的那个形状）。
const st = fs.statSync(fp);
const indexPath = path.join(profile, '.agent-acta', 'index', 'claude.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = (i, time) => ({
  idx: i, time, lastTs: time + 5000,
  tin: 10, tout: 5, tcache: 0, tools: 0, calls: 1, ctxUsed: 15,
  credits: 0, ctxRatio: 0, compacts: 0, compPre: 0, compPost: 0,
  models: ['claude-sonnet-4-5'], mids: ['stale' + i], err: false, aborted: false,
  preview: 'STALE-旧口径', toolNames: {},
});
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, rev: 9,   // ⚠️ 故意写老 rev —— 当前代码是 10，这份必须被判失效
  files: [[fp, { agent: 'claude', kind: 'claude', m: st.mtimeMs, s: st.size, off: st.size,
    data: { cwd: CWD, title: '', lastPrompt: '', turns: [staleTurn(0, T0), staleTurn(1, T0 + 60000), staleTurn(2, T0 + 180000)], emitted: 3 } }]],
}));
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

  // 等三档都进列表
  let entries = [];
  for (let i = 0; i < 30; i++) {
    const j = await get('/api/snapshot?agent=claude&limit=50');
    entries = (j.entries || []).filter(e => (e.session || '').startsWith('rdur0000'));
    if (entries.length >= 3) break;
    await sleep(500);
  }
  const byPreview = p => entries.find(e => (e.preview || '').startsWith(p)) || {};
  const t1 = byPreview('第一轮问题'), t2 = byPreview('第二轮问题'), t3 = byPreview('第三轮问题');

  console.log('[1] 老 index（rev=9）必须被丢弃重扫');
  ok('A/D · 老 index 的 STALE 轮没被沿用（rev 生效、整文件重扫）',
    entries.length === 3 && !entries.some(e => e.preview === 'STALE-旧口径'),
    entries.length + ' 轮');
  ok('D · 重扫后每一轮都拿到真实会话内容（不是预置的 STALE 口径）',
    t1.preview === '第一轮问题' && t2.preview === '第二轮问题' && t3.preview === '第三轮问题');

  console.log('\n[2] turn_duration → rdur（真实工作时间，与墙钟并存不替换）');
  ok('A · turn1 的 rdur = 产品自报 durationMs（5000）', t1.rdur === 5000, 'rdur=' + t1.rdur + ' dur=' + t1.dur);
  ok('A · turn1 的墙钟 dur 仍在且明显大于 rdur（30000 vs 5000）',
    t1.dur === 30000 && t1.rdur !== t1.dur, 'dur=' + t1.dur + ' rdur=' + t1.rdur);
  ok('B · turn2 的 rdur = 6000（turn_duration 挂到它所属的那一轮，没串到 turn1）',
    t2.rdur === 6000, 'turn2 rdur=' + t2.rdur + ' turn1 rdur=' + t1.rdur);
  ok('C · 没有 turn_duration 的 turn3 → rdur 如实为空', t3.rdur === undefined || t3.rdur === null,
    JSON.stringify(t3.rdur));
  ok('A · 别家/无自报值不冒充：snapshot 里非 claude 或没该字段的行不带 rdur 数值',
    !(t3.rdur > 0));

  console.log('\n[3] /api/analyze 的实际耗时分位数（I17 页面「墙钟 / 实际」两列的数据源）');
  const ana = await get('/api/analyze?agent=claude&limit=50');
  ok('E · analyze 返回 aP95 / aMax / aCount（实际耗时分位数 + 覆盖轮数）',
    ana.ok && typeof ana.aP95 === 'number' && ana.aCount === 2,
    'aCount=' + ana.aCount + ' aP95=' + ana.aP95 + '（墙钟 p95=' + ana.p95 + '）');
  ok('E · 实际 aMax≤ 墙钟 maxDur（真实工作时间不会比墙钟更长）',
    ana.aMax <= ana.maxDur, 'aMax=' + ana.aMax + ' maxDur=' + ana.maxDur);
  const slowR = (ana.slowest || []).find(s => (s.preview || '').startsWith('第一轮问题'));
  ok('E · 最慢轮行也带 rdur（页面每行可同表展示墙钟/实际）', slowR && slowR.rdur === 5000,
    JSON.stringify(slowR && { dur: slowR.dur, rdur: slowR.rdur }));

  console.log('\n[4] 复现包 meta 里的口径号');
  const meta = (await get('/api/repro?id=' + encodeURIComponent(t1.id))).meta;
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I17 非 LLM 时间分解：真实工作时间从墙钟里剥出来了，老 index 会失效重扫');
process.exit(fail ? 1 : 0);