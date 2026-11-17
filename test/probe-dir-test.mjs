// 探测任意目录（POST /api/probe）回归测试。
//
// 为什么单独测它：这是「添加 agent」那条路的**只读前置**——它自己不注册任何东西，只回答
// 「这层是什么格式、根在哪、已被谁扫了、没认出来是因为什么」。认错/说错比不认更坏：
// 用户会照着建议去 Add，然后被 dupRootError 拦下，白折腾一轮。所以这里守四件事：
//
//   A. 本层命中：给 <data>/sessions 根，认出 cline、matchDepth=0、sessions 解析到该根，并给出可用的建议名；
//   B. 往上找：给会话目录下面的**几层空目录**，结构在祖先那层才认出来，matchDepth < 0；
//      （会话目录本身会被 clineTranscripts 的「父目录」分支直接认出来，所以这里必须再深两层才有区分度）
//   C. 往下扫两层：给应用根（.probeagent，basename 不在 cline 的几个别名里），本层认不出，
//      但 children 里报出 data 那层 —— 这就是「Scan subfolders」的对标能力，少扫一层就全瞎；
//   D. 归属：先手动把这份落盘注册成 probecli，再探测同一个根/它下面的目录，
//      必须点名 ownedBy 且 exact 区分正确 —— 不然用户会以为「还能再加一遍」；
//   E. 诚实：不存在的路径 / UNC / 空串明确失败；文件型根（直接给 *.messages.json）能认；
//      无关目录不硬认（recognized=false、有 hint、tried 里每层都有原因）；
//   F. 只读：探测前 / 探测后 /api/agents 的条数不变（探测不能偷偷注册）。
//
//   node probe-dir-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14715;   // 全 test/ 互不重复（见 selftest.mjs 顶部约束）

const work = path.join(os.tmpdir(), 'al-probe-' + Date.now());
const profile = path.join(work, 'profile');

// fixture：一份**不在任何自动发现名单上**的 cline 落盘。应用根叫 .probeagent（不是 .cline / data / sessions），
// 所以只能靠「往下一层到 data」才认得出来 —— 这正是 C 组要证的那条路。
// 目录形态与真件一致：<app>/data/sessions/<sid>/<sid>.messages.json
const APP = path.join(profile, '.probeagent');
const DATA = path.join(APP, 'data');
const SESS = path.join(DATA, 'sessions');
const SID = '1790000000000_probe';
const SDIR = path.join(SESS, SID);
const MSGF = path.join(SDIR, SID + '.messages.json');
const DEEP = path.join(SDIR, 'nested', 'deeper');   // B 组：往上才认得出的深层空目录
fs.mkdirSync(DEEP, { recursive: true });
fs.writeFileSync(MSGF, JSON.stringify({
  version: 1, sessionId: SID,
  messages: [{ id: 'm1', role: 'user', ts: 1790000000000, content: [{ type: 'text', text: '探测用的一轮' }] }],
}));
// D 组：真正**不同**的一份副本（避开「同一根不能再加一遍」）
const SESS2 = path.join(work, 'manual', 'sessions');
fs.mkdirSync(path.join(SESS2, 'sid2'), { recursive: true });
fs.writeFileSync(path.join(SESS2, 'sid2', 'sid2.messages.json'), JSON.stringify({
  version: 1, sessionId: 'sid2',
  messages: [{ id: 'm1', role: 'user', ts: 1790000001000, content: [{ type: 'text', text: '第二份' }] }],
}));
// 噪音：普通目录，探测器必须说「没认出来」，不能硬认一个 kind
const NOISE = path.join(work, 'noise');
fs.mkdirSync(path.join(NOISE, 'stuff'), { recursive: true });
fs.writeFileSync(path.join(NOISE, 'notes.txt'), 'nothing');
fs.writeFileSync(path.join(NOISE, 'stuff', 'a.log'), 'x');

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
// 本机若真设过 cline 的两个环境变量，隔离 profile 会被带到真实 ~/.cline 上（与 hermes / cline-test 同源坑）
delete env.CLINE_SESSION_DATA_DIR;
delete env.CLINE_DATA_DIR;
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  return await r.json();
};
const probe = p => post('/api/probe', { path: p });

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };
const same = (a, b) => !!a && path.resolve(String(a)) === path.resolve(String(b));

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  const agents0 = (await get('/api/agents')).length;

  // ---- A. 本层命中 ----
  const a = await probe(SESS);
  ok('A · 给 sessions 根：认出 cline、认在**这一层**', a.ok && a.recognized === true && a.kind === 'cline' && a.matchDepth === 0,
    JSON.stringify({ kind: a.kind, depth: a.matchDepth }).slice(0, 80));
  ok('A · sessions 解析到该根（不是往上爬到应用根）', same(a.sessions, SESS) && same(a.matchedAt, SESS), String(a.sessions));
  ok('A · 给出可直接添加的建议名（cline 或 cline-N）', /^cline(-\d+)?$/.test(a.suggestedName || ''), String(a.suggestedName));
  ok('A · 这个根没被别人扫 ⇒ ownedBy 为 null', a.ownedBy === null, JSON.stringify(a.ownedBy));
  ok('A · 路径与存在性字段齐全', same(a.path, SESS) && a.exists === true && a.isFile === false);

  // ---- B. 往上找：给深层空目录 ----
  const b = await probe(DEEP);
  ok('B · 深层目录本身认不出，但结构在祖先那层认出来了', b.ok && b.recognized === true && b.kind === 'cline' && b.matchDepth < 0,
    JSON.stringify({ kind: b.kind, depth: b.matchDepth }).slice(0, 80));
  // 向上第一层是会话目录（它自己的父目录分支就能认），所以 matchedAt 落在会话目录而不是 sessions 根
  ok('B · matchedAt 指向真正认出来的那一层（不是用户填的那层）', same(b.matchedAt, SDIR), String(b.matchedAt));
  ok('B · note 说清「你填的是第 N 层、结构认在 X」', /层/.test(b.note || '') && /认在/.test(b.note || ''), (b.note || '').slice(0, 60));

  // ---- C. 往下扫两层 ----
  const c = await probe(APP);
  ok('C · 应用根本层认不出（basename 不在 cline 的别名里）', c.ok && c.recognized === false && c.kind === 'cline',
    JSON.stringify({ recognized: c.recognized, kids: (c.children || []).length }).slice(0, 90));
  ok('C · children 里报出 data 那层（否则这条路就是瞎的）',
    (c.children || []).some(x => x.kind === 'cline' && same(x.path, DATA)),
    (c.children || []).map(x => x.rel + ':' + x.kind).join(' '));
  ok('C · 建议名与建议根跟着第一个命中的子目录走', /^cline(-\d+)?$/.test(c.suggestedName || '') && same(c.matchedAt, DATA), String(c.matchedAt));
  ok('C · 扫过的子目录数与 truncated 标记都在（预算耗尽时要说得出来）',
    typeof c.scanned === 'number' && c.scanned >= 1 && c.truncated === false, 'scanned=' + c.scanned);

  // ---- D. 归属 ----
  const add = await post('/api/agents', { name: 'probecli', path: SESS });
  ok('D · 先把这份落盘手动注册成 probecli', add.ok === true && add.kind === 'cline', JSON.stringify(add).slice(0, 90));
  const d = await probe(SESS);
  ok('D · 再探测同一个根：ownedBy 点名 probecli 且 exact=true',
    !!d.ownedBy && d.ownedBy.name === 'probecli' && d.ownedBy.exact === true, JSON.stringify(d.ownedBy));
  const d2 = await probe(SDIR);
  ok('D · 探测它下面的会话目录：包含关系也要报出来（exact=false）',
    !!d2.ownedBy && d2.ownedBy.name === 'probecli' && d2.ownedBy.exact === false, JSON.stringify(d2.ownedBy));
  const d3 = await probe(APP);
  ok('D · 往下扫出来的候选也带归属（页面才不会建议一个加不进去的目录）',
    (d3.children || []).every(x => !x.kind || !!x.ownedBy), (d3.children || []).length + ' kids');

  // ---- E. 诚实与边界 ----
  const no = await probe(path.join(work, 'does-not-exist'));
  ok('E · 不存在的路径明确失败（不是空结果）', no.ok === false && no.exists === false && /不存在/.test(no.error || ''), (no.error || '').slice(0, 50));
  const unc = await post('/api/probe', { path: '\\\\server\\share\\x' });
  ok('E · UNC / 网络盘拒绝', unc.ok === false && /UNC/.test(unc.error || ''));
  const blank = await post('/api/probe', { path: '   ' });
  ok('E · 空路径拒绝', blank.ok === false);
  const f = await probe(MSGF);
  ok('E · 直接给那份 messages.json：文件型根也认（isFile=true）',
    f.ok && f.recognized === true && f.kind === 'cline' && f.isFile === true, JSON.stringify(f).slice(0, 90));
  const n = await probe(NOISE);
  ok('E · 无关目录本层不认出（selfRecognized=false）', n.ok && n.selfRecognized === false, JSON.stringify(n).slice(0, 90));
  ok('E · 整条链都没认出来：hint 说清长什么样、tried 里每层都有原因',
    n.recognized === false && typeof n.hint === 'string' && n.hint.length > 0 && (n.tried || []).length >= 1,
    'hint=' + String(n.hint).slice(0, 40) + ' tried=' + (n.tried || []).length);
  ok('E · 无关目录不报出子目录候选（没有硬凑）', (n.children || []).length === 0);

  // ---- F. 只读 ----
  const agents1 = (await get('/api/agents')).length;
  ok('F · 探测不改变 agent 列表（只读接口）', agents1 === agents0 + 1, agents0 + ' → ' + agents1 + '（+1 是 D 组手动加的那个）');
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 探测任意目录全流程通过');
process.exit(fail ? 1 : 0);