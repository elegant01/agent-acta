// I14 会话命名回归：把「产品自己写的会话标题」从 claude 转录里读出来，替掉会话列表里的裸 UUID。
//
// 为什么值得单独一个测试：这条链的**失效形状特别具有欺骗性** —— 功能其实生效了，但只有新会话有名字，
// 老会话照旧是 UUID，看着就像「功能没做」。原因是 ai-title 平均落在文件 48.8% 处，老会话的标题
// 早已落在 `off` 增量读跳过的那一段里。所以本文件的重头戏是 D 组：**预置一份 rev=7 的老 index**
// （m/s 与磁盘一致、off 已在文件尾），断言它被丢弃并重扫、老会话补上名字 —— 这正是 bump
// PARSER_REV.claude 7→8 要守住的东西，忘了 bump 就整组红。
//
// 验收点：
//   A. ai-title 命中：会话名 = aiTitle（不是 file basename 的 UUID）；
//   B. 同一文件多条 ai-title **取最后一条**（会话进行中产品会重写标题）；
//   C. 只有 last-prompt、没有 ai-title 的形态（qoder-cn 实测如此）→ 名字取 lastPrompt；
//      ai-title 优先于 last-prompt（两者都在时不能被兜底盖掉）；
//   D. 预置 rev=7 老 index → 被丢弃重扫，老会话一样拿到名字（不 bump 就永远补不回来）；
//   E. 两者都没有 → name 保持 null（**如实为空**，不拿文件名冒充标题）。
//
// 隔离 HOME，不动真实数据。    node claude-title-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14691;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-claudetitle-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/TitleDemo';
const T0 = Date.parse('2026-09-15T10:00:00.000Z');
const tsOf = i => new Date(T0 + i * 60000).toISOString();

// 一轮 = user 文本（开轮）+ assistant（带 usage/model），与 claude 转录的最小形状一致
const turn = (i, text) => [
  L({ type: 'user', cwd: CWD, timestamp: tsOf(i), message: { content: [{ type: 'text', text }] } }),
  L({ type: 'assistant', timestamp: tsOf(i + 1), message: {
    id: 'm' + i, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: 'text', text: '回答 ' + i }] } }),
];
const aiTitle = t => L({ type: 'ai-title', aiTitle: t, sessionId: 'sid-demo' });
const lastPrompt = t => L({ type: 'last-prompt', lastPrompt: t, leafUuid: 'leaf-demo', sessionId: 'sid-demo' });

// —— fixture A：有 ai-title，且**故意放在偏后位置**（第 6、7 轮之间）+ 多条取最后一条 ——
const TITLE_A = 'ZCode 日志数据源适配';
const linesA = [
  ...turn(0, '第一个问题'), ...turn(2, '第二个问题'), ...turn(4, '第三个问题'),
  aiTitle('旧标题（会被后面的覆盖）'),
  ...turn(6, '第四个问题'), ...turn(8, '第五个问题'),
  aiTitle(TITLE_A),
  ...turn(10, '第六个问题'),
];
// —— fixture C：只有 last-prompt（qoder-cn 的形态），另有一条 last-prompt 取最后一条 ——
const LP_C = '帮我把这个函数的超时改长一点';
const linesC = [
  ...turn(0, '第三个会话的第一句'),
  lastPrompt('更早的那句原话'),
  ...turn(2, '第三个会话的第二句'),
  lastPrompt(LP_C),
];
// —— fixture E：两者都没有 ——
const linesE = [...turn(0, '一个既没有 ai-title 也没有 last-prompt 的会话'), ...turn(2, '再来一轮')];

const projDir = path.join(profile, '.claude', 'projects', '-Work-TitleDemo');
fs.mkdirSync(projDir, { recursive: true });
const fpA = path.join(projDir, 'aaaaaaaa-1111-2222-3333-444444444444.jsonl');
const fpC = path.join(projDir, 'cccccccc-1111-2222-3333-444444444444.jsonl');
const fpE = path.join(projDir, 'eeeeeeee-1111-2222-3333-444444444444.jsonl');
fs.writeFileSync(fpA, linesA.join('\n') + '\n');
fs.writeFileSync(fpC, linesC.join('\n') + '\n');
fs.writeFileSync(fpE, linesE.join('\n') + '\n');

// —— 预置「老版本写出来的」index：rev=7（就是 I14 之前那一版），turns 是旧口径 ——
// 关键：m/s 与磁盘**完全一致**、off 已推到文件尾 —— 不 bump rev 的话，重扫只会走
// scanClaude 开头那句短路，页面永远补不上名字（正是 I14 提醒的那个形状）。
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
  v: 2, rev: 7,   // ⚠️ 故意写老 rev —— 当前代码是 13，这份必须被判失效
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

  // 等三个会话都进列表（首扫 + 聚合各一拍）
  let sessions = [];
  for (let i = 0; i < 30; i++) {
    const j = await get('/api/sessions?agent=claude&limit=50');
    sessions = j.sessions || [];
    if (sessions.length >= 3) break;
    await sleep(500);
  }
  const byKey = k => sessions.find(s => String(s.key).startsWith(k)) || {};
  const A = byKey('aaaaaaaa'), C = byKey('cccccccc'), E = byKey('eeeeeeee');

  console.log('[1] 会话名（/api/sessions 的 name 字段）');
  ok('三个 fixture 会话都在列表里', !!(A.key && C.key && E.key), sessions.map(s => s.key.slice(0, 8)).join(','));

  // ---- A / B：ai-title 命中，且多条取最后一条 ----
  ok('A · ai-title 成了会话名（不再是裸 UUID）', A.name === TITLE_A, JSON.stringify(A.name));
  ok('B · 同一文件多条 ai-title 取最后一条（没被前面那条旧标题盖住）', A.name !== '旧标题（会被后面的覆盖）', JSON.stringify(A.name));

  // ---- C：只有 last-prompt 时兜底 ----
  ok('C · 只有 last-prompt 时，会话名取 lastPrompt（qoder-cn 形态）', C.name === LP_C, JSON.stringify(C.name));

  // ---- E：两者都没有 → 如实为空 ----
  ok('E · 都没有时 name 保持 null（不拿文件名/UUID 冒充标题）', E.name === null || E.name === undefined,
    JSON.stringify(E.name));

  console.log('\n[2] 老 index（rev=7）必须被丢弃重扫');
  // 逐轮条目：A 的预览不能还是 index 里那份 STALE —— 说明重扫真发生了
  const snap = await get('/api/snapshot?agent=claude&limit=200');
  const aTurns = (snap.entries || []).filter(e => (e.session || '').startsWith('aaaaaaaa'));
  ok('D · 老 index 的 STALE 轮没被沿用（rev 生效、整文件重扫）',
    aTurns.length > 0 && !aTurns.some(e => e.preview === 'STALE-旧口径'),
    aTurns.length + ' 轮 · ' + JSON.stringify(aTurns[0] && aTurns[0].preview));
  ok('D · 重扫后每一轮都带上了会话名（名字落在轮上，列表任取一轮即可）',
    aTurns.length > 0 && aTurns.every(e => e.name === TITLE_A), JSON.stringify(aTurns[0] && aTurns[0].name));

  // ---- /api/session 单会话视图也拿得到名字 ----
  // 名字放在会话级 agg.name 上（不是每一轮都带一份 —— 那会在响应里重复 N 遍同一个标题）。
  const one = await get('/api/session?key=' + encodeURIComponent(A.key) + '&agent=claude&project=' + encodeURIComponent(A.projectKey || ''));
  ok('D · /api/session 会话级带 name（会话视图标题不退回裸 UUID）',
    one.ok && one.name === TITLE_A && (one.entries || []).length > 0,
    JSON.stringify(one.name));

  console.log('\n[3] 复现包 meta 里的口径号');
  const meta = (await get('/api/repro?id=' + encodeURIComponent(aTurns[0].id))).meta;
  ok('D · PARSER_REV.claude = 14（I14 用掉 8、I15 用掉 9、I17 用掉 10、I12 用掉 11、compDrop 口径修正 12、I16 子 agent 谱系 13、I16 收口「子转录项目跟父走」14；忘了它 D 组就会红）',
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I14 会话命名：产品自写的标题成了会话名，老 index 会失效重扫');
process.exit(fail ? 1 : 0);
