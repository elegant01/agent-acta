// I12 上下文压缩画像回归：把「压掉多少 / 等了多久 / 自动还是手动」从源里落到轮上。
//
// 痛点：长会话被压缩后上下文里原本有什么就永久丢了。页面以前只回答「压过几次」，
// 回答不了「一共丢了多少、这次压缩等了多久、是自动还是手动」。字段其实早就在源里
// （compact_boundary 的 compactMetadata），只是 claude 那一侧被 emitClaudeTurns 的
// isQoder 守卫丢掉了。本文件守着这条线：字段对 claude 也落、且**缺席不冒充 0**。
//
// 为什么值得单独一个测试：失效形状有欺骗性 —— 功能生效了但只有**新会话**有压缩画像，
// 老会话照旧什么都没有。原因是 compact_boundary 落在文件中部/后段，早已越过 `off`
// 增量读的位置。所以重头戏是 D 组：预置一份 rev=10 的老 index（m/s 与磁盘一致、off 在
// 文件尾），断言它被丢弃重扫 —— 这正是 bump PARSER_REV.claude 11→12 要守住的东西，忘了就整组红。
//
// ⚠️ fixture 的 `cumulativeDroppedTokens` 必须**按文件往上累**（像真实转录那样），否则本测试会
// 把错的语义写成期望：源里这一位是会话累计、不是单次丢弃量，落盘取的是相邻事件增量。
// 2026-09-28 修过一次 —— 原 fixture 填的是单事件值，于是「逐条相加」这个 bug 一路绿灯。
//
// 验收点：
//   A. compact_boundary → 该轮的 compacts / compPre / compPost / compDrop / compMs；
//   B. trigger=auto / manual → compAuto / compManual 计数（认不出的取值两边都不计）；
//   C. 一轮压多次 → compDrop / compMs **累加**（问的是「这轮一共丢了多少 / 等了多久」），
//      且逐轮 compDrop 之和 == 末次累计（per-turn 增量 telescoping 回会话总量）；
//   D. 源里没有 cumulativeDroppedTokens（qoder 形态）→ compDrop 如实为空，compMs 照落（缺席 ≠ 0）；
//   E. 预置 rev=10 老 index → 被丢弃重扫，老会话补上压缩画像（不 bump 就永远补不回来）；
//   F. /api/session 把新字段一起透传（会话视图的压缩小结靠它，漏了就只剩「压过几次」）；
//   G. PARSER_REV.claude = 12（复现包 meta）。
//
// 隔离 HOME，不动真实数据。    node compact-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14689;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-compact-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/CompactDemo';
const T0 = Date.parse('2026-09-16T10:00:00.000Z');
const tsAt = (offsetMs) => new Date(T0 + offsetMs).toISOString();

const userLine = (offsetMs, text) => L({ type: 'user', cwd: CWD, timestamp: tsAt(offsetMs),
  message: { content: [{ type: 'text', text }] } });
const asstLine = (offsetMs, mid) => L({ type: 'assistant', timestamp: tsAt(offsetMs), message: {
  id: mid, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 },
  content: [{ type: 'text', text: '回答' }] } });
// compact_boundary 是产品在压缩那一刻发的 system 行；cm 就是 compactMetadata。
const compLine = (offsetMs, cm) => L({ type: 'system', subtype: 'compact_boundary',
  content: 'Conversation compacted', level: 'info', isCompactSummary: true, compactMetadata: cm,
  timestamp: tsAt(offsetMs), sessionId: 'sid-compact' });

const MIN = 60000;
// —— fixture：6 轮。逐条覆盖 A–D 的每种形态。
// ⚠️ 带 cumulativeDroppedTokens 的行，值必须是**到该次为止的会话累计**（本例 = 前几次丢弃量之和），
//    模拟真实转录；落盘的是「相邻事件累计的增量」，所以每条断言的 compDrop 仍等于该轮自己的丢弃量。
const lines = [
  // 轮1：自动压缩，claude 形态（带会话累计；首个事件累计 == 自身丢弃量）
  userLine(0, '第一轮问题'),
  asstLine(1000, 't1'),
  compLine(2000, { trigger: 'auto', preTokens: 167061, messagesSummarized: 300, postTokens: 11939, cumulativeDroppedTokens: 155122, durationMs: 30869 }),
  // 轮2：手动压缩（累计 = 155122 + 397875）
  userLine(MIN, '第二轮问题'),
  asstLine(MIN + 1000, 't2'),
  compLine(MIN + 2000, { trigger: 'manual', preTokens: 409472, postTokens: 11597, cumulativeDroppedTokens: 552997, durationMs: 27506 }),
  // 轮3：qoder 形态 —— 有 durationMs、**没有 cumulativeDroppedTokens**（compDrop 必须为空）
  userLine(2 * MIN, '第三轮问题'),
  asstLine(2 * MIN + 1000, 't3'),
  compLine(2 * MIN + 2000, { trigger: 'auto', preTokens: 100000, postTokens: 5000, durationMs: 12000 }),
  // 轮4：一轮压两次（一次 auto + 一次 manual）→ 两个量都累加；累计继续往上叠（552997+161000 / +160000）
  userLine(3 * MIN, '第四轮问题'),
  asstLine(3 * MIN + 1000, 't4'),
  compLine(3 * MIN + 2000, { trigger: 'auto', preTokens: 170000, postTokens: 9000, cumulativeDroppedTokens: 713997, durationMs: 30000 }),
  compLine(3 * MIN + 3000, { trigger: 'manual', preTokens: 168000, postTokens: 8000, cumulativeDroppedTokens: 873997, durationMs: 20000 }),
  // 轮5：trigger 认不出（两边都不计，但 compacts 仍记；累计 = 873997 + 500）
  userLine(4 * MIN, '第五轮问题'),
  asstLine(4 * MIN + 1000, 't5'),
  compLine(4 * MIN + 2000, { trigger: 'system', preTokens: 1000, postTokens: 500, cumulativeDroppedTokens: 874497, durationMs: 1000 }),
  // 轮6：没压过 → compacts = 0
  userLine(5 * MIN, '第六轮问题'),
  asstLine(5 * MIN + 1000, 't6'),
];

const projDir = path.join(profile, '.claude', 'projects', '-Work-CompactDemo');
fs.mkdirSync(projDir, { recursive: true });
const fp = path.join(projDir, 'cmp0000-1111-2222-3333-444444444444.jsonl');
fs.writeFileSync(fp, lines.join('\n') + '\n');

// —— 预置「老版本写出来的」index：rev=10（I12 之前），turns 是旧口径（没有压缩画像新字段）——
// 关键：m/s 与磁盘**完全一致**、off 已推到文件尾 —— 不 bump rev 的话，重扫只会走
// scanClaude 开头那句短路，老会话的压缩画像永远补不上（正是 I12 提醒的那个形状）。
const st = fs.statSync(fp);
const indexPath = path.join(profile, '.agent-acta', 'index', 'claude.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = (i, time) => ({
  idx: i, time, lastTs: time + 1000,
  tin: 10, tout: 5, tcache: 0, tools: 0, calls: 1, ctxUsed: 15,
  credits: 0, ctxRatio: 0, compacts: 0, compPre: 0, compPost: 0,
  models: ['claude-sonnet-4-5'], mids: ['stale' + i], err: false, aborted: false,
  preview: 'STALE-旧口径', toolNames: {},
});
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, rev: 10,   // ⚠️ 故意写老 rev —— 当前代码是 12，这份必须被判失效
  files: [[fp, { agent: 'claude', kind: 'claude', m: st.mtimeMs, s: st.size, off: st.size,
    data: { cwd: CWD, title: '', lastPrompt: '', turns: [0, 1, 2, 3, 4, 5].map(i => staleTurn(i, T0 + i * MIN)), emitted: 6 } }]],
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

  let entries = [];
  for (let i = 0; i < 30; i++) {
    const j = await get('/api/snapshot?agent=claude&limit=50');
    entries = (j.entries || []).filter(e => (e.session || '').startsWith('cmp0000'));
    if (entries.length >= 6) break;
    await sleep(500);
  }
  const byPreview = p => entries.find(e => (e.preview || '').startsWith(p)) || {};

  console.log('[1] 老 index（rev=10）必须被丢弃重扫');
  ok('E · 老 index 的 STALE 轮没被沿用（rev 生效、整文件重扫）',
    entries.length === 6 && !entries.some(e => e.preview === 'STALE-旧口径'), entries.length + ' 轮');

  console.log('\n[2] 压缩字段（A / B / C / D）');
  const t1 = byPreview('第一轮问题'), t2 = byPreview('第二轮问题'), t3 = byPreview('第三轮问题');
  const t4 = byPreview('第四轮问题'), t5 = byPreview('第五轮问题'), t6 = byPreview('第六轮问题');
  ok('A · 轮1 自动压缩：compacts=1 / compPre→compPost / compDrop / compMs 全落',
    t1.compacts === 1 && t1.compPre === 167061 && t1.compPost === 11939
      && t1.compDrop === 155122 && t1.compMs === 30869,
    JSON.stringify({ c: t1.compacts, pre: t1.compPre, post: t1.compPost, drop: t1.compDrop, ms: t1.compMs }));
  ok('B · 轮1 trigger=auto → compAuto=1 / compManual=0', t1.compAuto === 1 && t1.compManual === 0,
    'auto=' + t1.compAuto + ' manual=' + t1.compManual);
  ok('B · 轮2 trigger=manual → compManual=1 / compAuto=0',
    t2.compManual === 1 && t2.compAuto === 0 && t2.compDrop === 397875 && t2.compMs === 27506,
    JSON.stringify({ auto: t2.compAuto, manual: t2.compManual, drop: t2.compDrop, ms: t2.compMs }));
  ok('C · 轮4 压两次：compacts=2、compDrop / compMs **累加**（本轮各自丢弃 161000+160000 / 等待 30000+20000）',
    t4.compacts === 2 && t4.compDrop === 321000 && t4.compMs === 50000
      && t4.compAuto === 1 && t4.compManual === 1,
    JSON.stringify({ c: t4.compacts, drop: t4.compDrop, ms: t4.compMs, a: t4.compAuto, m: t4.compManual }));
  // 这条钉死「per-turn 是增量不是会话累计」：逐轮 compDrop 之和必须等于末次累计（874497）。
  // 若哪次又把 cumulativeDroppedTokens 直接逐条相加，轮2 会变成 552997、和变 1,587,994，这里立刻红。
  ok('C+ · 逐轮 compDrop 之和 == 末次累计（per-turn 增量 telescoping 回会话总量，不是会话累计本身）',
    [t1, t2, t4, t5].reduce((a, x) => a + (x.compDrop || 0), 0) === 874497 && t2.compDrop === 397875,
    JSON.stringify({ sum: [t1, t2, t4, t5].reduce((a, x) => a + (x.compDrop || 0), 0), t2: t2.compDrop }));
  ok('D · 轮3（qoder 形态，无 cumulativeDroppedTokens）：compDrop 如实为空、compMs 照落',
    (t3.compDrop === undefined || t3.compDrop === null) && t3.compMs === 12000 && t3.compacts === 1,
    JSON.stringify({ drop: t3.compDrop, ms: t3.compMs }));
  ok('D · 轮3 的响应里**没有** compDrop 这个键（缺席 ≠ 0，不冒充「压了却没丢」）',
    !Object.prototype.hasOwnProperty.call(t3, 'compDrop'));
  ok('B · 轮5 trigger 认不出：compacts 记 1，但 auto / manual 两边都不计',
    t5.compacts === 1 && t5.compAuto === 0 && t5.compManual === 0,
    JSON.stringify({ c: t5.compacts, a: t5.compAuto, m: t5.compManual }));
  ok('A · 轮6 没压过：compacts=0，compDrop / compMs 为空',
    t6.compacts === 0 && (t6.compDrop === undefined || t6.compDrop === null)
      && (t6.compMs === undefined || t6.compMs === null));

  console.log('\n[3] /api/session 把压缩画像一起透传（F）');
  const sess = await get('/api/session?key=' + encodeURIComponent('cmp0000-1111-2222-3333-444444444444') + '&agent=claude');
  const se = (sess.entries || []).find(e => (e.preview || '').startsWith('第一轮问题')) || {};
  ok('F · 会话视图逐轮带 compDrop / compMs / compAuto / compManual（漏透传图上的小结就读不到）',
    se.compDrop === 155122 && se.compMs === 30869 && se.compAuto === 1 && se.compManual === 0,
    JSON.stringify({ drop: se.compDrop, ms: se.compMs, a: se.compAuto, m: se.compManual }));

  console.log('\n[4] 复现包 meta 里的口径号');
  const meta = (await get('/api/repro?id=' + encodeURIComponent(t1.id))).meta;
  ok('G · PARSER_REV.claude = 14（I14 用掉 8、I15 用掉 9、I17 用掉 10、I12 用掉 11、compDrop 口径修正 12、I16 子 agent 谱系 13、I16 收口「子转录项目跟父走」14）',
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I12 上下文压缩画像：丢多少 / 等多久 / 自动手动都落下来了，老 index 会失效重扫');
process.exit(fail ? 1 : 0);