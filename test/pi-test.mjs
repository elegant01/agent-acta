// pi（Pi Coding Agent：<agentDir>/sessions/--<cwd 编码>--/<时间>_<uuid>.jsonl 追加式会话树）解析器回归测试。
//
// 覆盖（骨架与 openclaw / minimax 同款，A–G 七段）：
//   A. 自动发现：隔离 profile 下 ~/.pi 被 basesFor 铺出、sniffBase 经 piTranscripts 认成 pi，
//      且 sessions 存的是**会话根**（那一层可被 PI_CODING_AGENT_SESSION_DIR 改名挪走，不能靠 join('sessions')）；
//   B. 解析：开轮判据 / 三桶用量 / 上下文占用 / ctx 分母 / 工具计数 / 会话名 / 项目 / 轮时长 /
//      aborted 与 status 独立 / stopReason=error 与 toolResult.isError 都算失败轮；
//      ⚠️ 三条 pi 专属口径在这里钉死（改任何一条必须 bump PARSER_REV.pi，见 shared.mjs 的 pi:1 注释）：
//        ① usage.input **不含** cache，tcache = cacheRead + cacheWrite + **cacheWrite1h**；
//        ② **整棵树全量累加、不剪废弃分支**（与 pi 自己 /session 的账一字不差 —— 实样比对结论），
//           所以 cache_warm 的 usage 行、compaction/branch_summary 的 usage 都计入所在轮；
//        ③ ctxUsed 只由**对话调用**覆写：预热与压缩摘要的 input 不是下一轮的 prompt 占用；
//   C. 详情：正文分段、工具按 toolCallId 回填、calls 逐次带 durationMs（openclaw 没有这一位）、
//      callsNote 点明压缩/预热/被 context_edit 摘出上下文的尝试；
//   D. 增量：追加新轮后下一轮扫描续读，旧条目不重发、上一轮 finished 被就地修正；
//   E. PARSER_REV：预置「无 rev」老 index 断言被丢弃重扫 + /api/repro 的 meta.parserRev.pi；
//   F. 手动添加：会话根 / agentDir / ~/.pi / 单个项目目录四种写法都解析到同一个会话根；
//   G. 安全：models-store.json 与 models.json 里的 apiKey 不出现在任何接口响应里。
//
//   node pi-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14710;   // 挑一个全 test/ 都没占的号

const work = path.join(os.tmpdir(), 'al-pi-' + Date.now());
const profile = path.join(work, 'profile');
// 生产摆法：~/.pi/agent/{models-store.json, models.json, sessions/--<cwd 编码>--/<时间>_<uuid>.jsonl}
const AGENT_DIR = path.join(profile, '.pi', 'agent');
const SESS_ROOT = path.join(AGENT_DIR, 'sessions');
const PROJ_DIR = path.join(SESS_ROOT, '--F--work-piDemo--');
fs.mkdirSync(PROJ_DIR, { recursive: true });

const THE_KEY = 'sk-PI-LEAK-CANARY-0001';
const SID_A = '01a12dca-c5c0-73f2-bfff-60888ef7893c';
const SID_B = '01a12dcd-cb2d-7328-beb4-70cf6faf6b9e';
// ⚠️ 文件名带创建时间 + uuid（2026-10-12T01-40-12-501Z_<uuid>.jsonl）：解析器取 sessionId 时
//    必须从第一个 '_' 之后切，写死「去掉 .jsonl」会把时间戳整段当 id（页面会话列显示一长串日期）。
const FP_A = path.join(PROJ_DIR, '2026-10-12T01-40-12-501Z_' + SID_A + '.jsonl');
const FP_B = path.join(PROJ_DIR, '2026-10-12T02-10-00-000Z_' + SID_B + '.jsonl');

const L = o => JSON.stringify(o);
const head = (sid, cwd, ts) => L({ type: 'session', version: 3, id: sid, timestamp: ts, cwd });
// 条目：id/parentId 组树（首行头之外每条都有），timestamp 是 ISO 字符串
const entry = (type, id, parentId, ts, rest = {}) => L({ type, id, parentId, timestamp: new Date(ts).toISOString(), ...rest });
// 消息条目：内层 message.timestamp 是**毫秒数**（与外层 ISO 两套时间，pi 就是这样落的）
const msg = (id, parentId, role, content, ts, obj = {}) => L({
  type: 'message', id, parentId, timestamp: new Date(ts).toISOString(),
  message: { role, content, timestamp: ts, ...obj },
});
const usage = (input, output, cacheRead, cacheWrite, cacheWrite1h) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  ...(cacheWrite1h ? { cacheWrite1h } : {}),
});

const T1 = 1791769824210;   // 轮 0 的用户消息
const T2 = 1791769830000;   // 轮 1
const T3 = 1791769836000;   // 轮 2（废弃分支上的用户消息，文件里排在后面）

fs.writeFileSync(FP_A, [
  head(SID_A, 'F:\\work\\piDemo', '2026-10-12T01:40:12.501Z'),
  entry('model_change', 'n-root', null, T1 - 900, { provider: 'demo', modelId: 'pi-test-model' }),
  entry('thinking_level_change', 'n-2', 'n-root', T1 - 880, { thinkingLevel: 'medium' }),
  msg('m-sys', 'n-2', 'system', '', T1 - 800, { sections: { preamble: 'You are pi.', cwd: 'F:/work/piDemo' }, toolsAdded: [{ name: 'read' }] }),
  // 噪声：任何 user 之前的 assistant / toolResult —— 无当前轮，必须被忽略而不是崩
  msg('m-noise-1', 'm-sys', 'assistant', [{ type: 'text', text: '（无主的开场白）' }], T1 - 700, { usage: usage(9999, 9999, 9999, 9999) }),
  msg('m-noise-2', 'm-noise-1', 'toolResult', [{ type: 'text', text: '（无主的工具结果）' }], T1 - 600, { toolCallId: 'x', toolName: 'x', isError: true }),
  // 噪声：空用户消息不开轮（开了轮序号就错位）
  msg('m-noise-3', 'm-noise-2', 'user', [{ type: 'text', text: '   ' }], T1 - 500),
  // ---- 轮 0 ----
  msg('m-u1', 'm-sys', 'user', 'pi 的会话到底存在哪', T1),
  msg('m-a1', 'm-u1', 'assistant',
    [{ type: 'thinking', thinking: '先看 ~/.pi' }, { type: 'text', text: '我查一下。' },
     { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'F:/work/piDemo/notes.md' } }],
    T1 + 1000, { api: 'anthropic-messages', provider: 'demo', model: 'pi-test-model', stopReason: 'toolUse',
      durationMs: 1200, thinkingLevel: 'medium', usage: usage(1000, 50, 200, 30, 70) }),
  msg('m-t1', 'm-a1', 'toolResult', [{ type: 'text', text: 'line 1 … line 45' }], T1 + 1400, { toolCallId: 'call_1', toolName: 'read', isError: false }),
  // cache_warm：不进上下文、但进会话总量（pi 自己的账里有它）
  entry('usage', 'u-warm', 'm-t1', T1 + 1500, { kind: 'cache_warm', provider: 'demo', model: 'pi-test-model',
    usage: usage(0, 0, 0, 6000), note: 'warmed prompt cache while idle' }),
  msg('m-a2', 'u-warm', 'assistant', [{ type: 'text', text: '在 ~/.pi/agent/sessions/。' }], T1 + 2000,
    { api: 'anthropic-messages', provider: 'demo', model: 'pi-test-model', stopReason: 'stop', durationMs: 800,
      usage: usage(300, 40, 1200, 0) }),
  // 压缩：正文不进、usage 进总量，tokensBefore 供页面 compacts 那一列
  entry('compaction', 'c-1', 'm-a2', T1 + 2600, { summary: 'User asked where pi stores sessions.',
    firstKeptEntryId: 'm-a1', tokensBefore: 5782, fromHook: false, details: { readFiles: ['notes.md'], modifiedFiles: [] },
    usage: usage(1682, 990, 0, 0) }),
  // ---- 轮 1：用户中断 ----
  msg('m-u2', 'c-1', 'user', '再看看别的', T2),
  msg('m-a3', 'm-u2', 'assistant', [], T2 + 500,
    { api: 'anthropic-messages', provider: 'demo', model: 'pi-test-model', stopReason: 'aborted', durationMs: 300,
      usage: usage(500, 0, 0, 0) }),
  // ---- 轮 2：废弃分支（挂在 m-u1 下的另一个子树，文件里排在后面）----
  msg('m-u3', 'm-sys', 'user', '（废弃分支）换个做法', T3),
  msg('m-a5', 'm-u3', 'assistant', [{ type: 'text', text: '那条路走不通。' }], T3 + 400,
    { api: 'anthropic-messages', provider: 'demo', model: 'pi-test-model', stopReason: 'stop', durationMs: 600,
      usage: usage(100, 10, 0, 0) }),
  // pi 的 overflow 恢复：把这条尝试摘出后续上下文（token 已花，不再回放）
  entry('context_edit', 'ce-1', 'm-a5', T3 + 500, { targetId: 'm-a5', replacement: null }),
  entry('branch_summary', 'bs-1', 'm-a5', T3 + 600, { fromId: 'm-a5', summary: 'Branch explored and abandoned.',
    usage: usage(30, 12, 0, 0) }),
  entry('label', 'lb-1', 'bs-1', T3 + 700, { targetId: 'm-a5', label: 'checkpoint-1' }),
  entry('session_info', 'si-1', 'bs-1', T3 + 800, { name: 'pi 会话位置排查' }),
].join('\n') + '\n');

// —— fixture B：失败轮（stopReason=error + 工具 isError），且落在**另一个项目目录**下 ——
const T4 = 1791769900000;
const PROJ_DIR_B = path.join(SESS_ROOT, '--F--work-other--');
fs.mkdirSync(PROJ_DIR_B, { recursive: true });
fs.writeFileSync(FP_B, [
  head(SID_B, 'F:\\work\\other', '2026-10-12T02:10:00.000Z'),
  msg('m-u4', null, 'user', '崩了一次', T4),
  msg('m-a6', 'm-u4', 'assistant', [{ type: 'text', text: '' }], T4 + 100,
    { api: 'anthropic-messages', provider: 'other', model: 'tiny-model', stopReason: 'error',
      errorMessage: '上游 503：no healthy upstream', durationMs: 200, usage: usage(10, 0, 0, 0) }),
  msg('m-t2', 'm-a6', 'toolResult', [{ type: 'text', text: 'ENOENT: no such file or directory' }], T4 + 300,
    { toolCallId: 'call_z', toolName: 'read', isError: true }),
].join('\n') + '\n');

// 模型目录（ctx 分母的真源）：**带 apiKey** —— 只许取 contextWindow，绝不能外泄
fs.writeFileSync(path.join(AGENT_DIR, 'models-store.json'), L({
  demo: { models: [{ id: 'pi-test-model', name: 'Test', api: 'anthropic-messages', provider: 'demo',
    baseUrl: 'https://example.invalid', reasoning: true, input: ['text'],
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    contextWindow: 200000, maxTokens: 8000, apiKey: THE_KEY }] },
}));
// 用户自定义端点那份也带 key（第二条来源，同样不许外泄）
fs.writeFileSync(path.join(AGENT_DIR, 'models.json'), L({
  providers: { other: { baseUrl: 'https://example.invalid', apiKey: THE_KEY,
    models: [{ id: 'tiny-model', contextWindow: 32000 }] } },
}));

// —— 预置一份「老版本写出来的」pi index：无 rev 键、m/s 与磁盘一致、turns 是旧口径（preview=STALE）。
//    若 PARSER_REV.pi 没生效，loadIndex 会原样恢复它 → 下面 E 断言立刻红。——
const stA = fs.statSync(FP_A);
const indexPath = path.join(profile, '.agent-acta', 'index', 'pi.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = {
  idx: 0, time: 0, lastTs: 0, tin: 0, tout: 0, tcache: 0, ctxUsed: 0, win: 0,
  calls: 0, tools: 0, models: [], err: false, aborted: false, errMsg: '', compacts: 0, toolNames: {},
  preview: 'STALE-PREVIEW',
};
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2,   // ⚠️ 故意不写 rev
  files: [[FP_A, {
    agent: 'pi', kind: 'pi', m: stA.mtimeMs, s: stA.size, off: stA.size,
    data: { turns: [staleTurn], emitted: 1, sessionId: SID_A, session: SID_A, name: '', cwd: 'F:\\work\\piDemo', project: 'F:\\work\\piDemo', startedAt: 0 },
  }]],
}));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
// 真机上这两个可能被设过（PI_CODING_AGENT_DIR 在 candidateBases 里优先级很高）—— 隔离 profile 不能被带偏。
// 与 hermes-test 删 HERMES_HOME、openclaw-test 删 OPENCLAW_STATE_DIR 同源。
delete env.PI_CODING_AGENT_DIR;
delete env.PI_CODING_AGENT_SESSION_DIR;
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

async function snapshot(min) {
  for (let i = 0; i < 24; i++) {
    const snap = await get('/api/snapshot?agent=pi&limit=50');
    if ((snap.entries || []).length >= min) return snap;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=pi&limit=50');
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'pi');
  ok('A · pi 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · ~/.pi 被嗅探认成 pi，且 sessions 存的是会话根（不是 agentDir）',
    !!drow && drow.registered && drow.kind === 'pi' && drow.sessions === SESS_ROOT, drow ? String(drow.sessions) : '');

  // ---- B. 解析 ----
  const snap = await snapshot(4);
  const es = snap.entries || [];
  ok('B · 两个会话共 4 轮（头/系统消息/空 user/导航条目都不开轮）', es.length === 4, es.length + ' 条');
  const t0 = es.find(e => e.preview === 'pi 的会话到底存在哪') || {};
  const t1 = es.find(e => e.preview === '再看看别的') || {};
  const t2 = es.find(e => e.preview === '（废弃分支）换个做法') || {};
  const t3 = es.find(e => e.preview === '崩了一次') || {};
  ok('B · 轮时间取自 user 消息的 message.timestamp（内层毫秒）', t0.time === T1, String(t0.time));
  // tin = 1000(调用1) + 300(调用2) + 0(预热) + 1682(压缩) = 2982
  ok('B · tin = usage.input 直接取（input 不含 cache），且预热/压缩行的 input 也计入', t0.tin === 2982, `tin=${t0.tin}`);
  ok('B · tout = 各来源 output 之和', t0.tout === 50 + 40 + 990, `tout=${t0.tout}`);
  // tcache = (200+30+70) + 6000(预热) + (1200+0+0) = 7500
  ok('B · tcache = cacheRead + cacheWrite + cacheWrite1h，并含 cache_warm 那一行', t0.tcache === 7500, `tcache=${t0.tcache}`);
  ok('B · total = tin + tout + tcache', t0.total === 2982 + 1080 + 7500, `total=${t0.total}`);
  ok('B · ctxUsed 只由对话调用覆写（末次 = 300+1200，不含预热的 6000）', t0.ctxUsed === 1500, `ctxUsed=${t0.ctxUsed}`);
  ok('B · ctx = models-store.json 里该 provider+model 的 contextWindow', t0.ctx === 200000, `ctx=${t0.ctx}`);
  ok('B · calls = assistant 行数、tools = toolCall 数（toolResult 不重复计）', t0.calls === 2 && t0.tools === 1, `calls=${t0.calls} tools=${t0.tools}`);
  ok('B · toolNames 逐行累计', !!t0.toolNames && t0.toolNames.read === 1, JSON.stringify(t0.toolNames));
  ok('B · model = assistant 行 message.model', JSON.stringify(t0.models) === '["pi-test-model"]', JSON.stringify(t0.models));
  ok('B · session = 文件名里下划线之后那段 uuid（不是整串时间戳）', t0.session === SID_A, String(t0.session));
  ok('B · name 取 session_info', t0.name === 'pi 会话位置排查', JSON.stringify(t0.name));
  ok('B · project = 会话头 cwd（不是目录名反解）', t0.project === 'F:\\work\\piDemo' && t3.project === 'F:\\work\\other', String(t0.project));
  ok('B · compacts = 本轮之后的 compaction 行数（branch_summary 不算压缩）', t0.compacts === 1, `compacts=${t0.compacts}`);
  ok('B · dur = 下一轮 time − 本轮 time', t0.dur === T2 - T1, `dur=${t0.dur}`);
  ok('B · 成功轮 status=ok、finished=true；末轮 finished=false', t0.status === 'ok' && t0.finished === true && t3.finished === false);
  ok('B · aborted（用户中断）独立于 status', t1.aborted === true && t1.status === 'ok', `aborted=${t1.aborted} status=${t1.status}`);
  ok('B · stopReason=error → status=error', t3.status === 'error' && t3.aborted === false, `status=${t3.status}`);
  ok('B · ctx 也从 models.json 的**嵌套**形状取到（providers.<p>.models[]，真机踩过这里全 0）', t3.ctx === 32000, `ctx=${t3.ctx}`);
  // 口径 ② 的核心证据：废弃分支照常成行、照常计 token（剪掉它就与 pi 自己的账不符）；
  // branch_summary 的 usage 也计入所在轮（那一次摘要确实花了 token）
  ok('B · 废弃分支的轮照常成行，且 branch_summary 的用量计入本轮', t2.calls === 1 && t2.tin === 100 + 30 && t2.tout === 10 + 12, `tin=${t2.tin} tout=${t2.tout} calls=${t2.calls}`);
  // 无主 assistant（usage 9999×4）必须被忽略：全量 token 里不能出现它
  const sumAll = es.reduce((a, e) => a + e.total, 0);
  ok('B · 无主条目的 9999×4 用量没被计进任何轮', !es.some(e => e.tin > 3000) && sumAll < 20000, 'sum=' + sumAll);

  // ---- C. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('C · 详情用户输入 = 原样正文', det.user === 'pi 的会话到底存在哪', JSON.stringify(det.user));
  ok('C · assistant 分段拼接（thinking + text 都进正文）',
    det.assistant.includes('先看 ~/.pi') && det.assistant.includes('我查一下。') && det.assistant.includes('在 ~/.pi/agent/sessions/。'),
    JSON.stringify(det.assistant).slice(0, 120));
  ok('C · 工具按 toolCallId 回填出参', det.tools.length === 1 && det.tools[0].name === 'read' && det.tools[0].output.includes('line 1'),
    JSON.stringify(det.tools).slice(0, 140));
  ok('C · 工具入参来自 toolCall.arguments（对象 → 可读文本）', det.tools[0].input.includes('notes.md'), det.tools[0].input);
  ok('C · 成功的工具不标红', det.tools[0].error === null, JSON.stringify(det.tools[0].error));
  ok('C · calls 逐次明细带 durationMs（openclaw 那一族没有这一位）',
    det.calls.length === 2 && det.calls[0].dur === 1200 && det.calls[1].dur === 800,
    JSON.stringify(det.calls.map(c => c.dur)));
  ok('C · calls[].tcache 含 cacheWrite1h', det.calls[0].tcache === 300, `tcache=${det.calls[0].tcache}`);
  ok('C · callsNote 说明 token 口径与全树累加',
    typeof det.callsNote === 'string' && det.callsNote.includes('不含') && det.callsNote.includes('全量累加'), (det.callsNote || '').slice(0, 120));
  ok('C · callsNote 点明压缩与预热', det.callsNote.includes('压缩') && det.callsNote.includes('预热'), det.callsNote || '');

  const det2 = await get('/api/entry?id=' + encodeURIComponent(t2.id));
  ok('C · 被 context_edit 摘出上下文的尝试：详情点明且不进正文',
    det2.callsNote.includes('摘出') && !det2.assistant.includes('那条路走不通'), JSON.stringify(det2.assistant) + ' | ' + (det2.callsNote || ''));
  const det3 = await get('/api/entry?id=' + encodeURIComponent(t3.id));
  ok('C · 失败轮详情直接给出 errorMessage 原话', typeof det3.callsNote === 'string' && det3.callsNote.includes('no healthy upstream'), det3.callsNote || '');
  ok('C · 没有对应 toolCall 的 toolResult 不硬造一条工具行（按 id 回填，回填不上就丢）', det3.tools.length === 0,
    JSON.stringify(det3.tools).slice(0, 120));

  // ---- D. 增量续读（off 语义）----
  const T5 = 1791769950000;
  fs.appendFileSync(FP_A, msg('m-u5', 'bs-1', 'user', '再确认一下增量', T5) + '\n' +
    msg('m-a7', 'm-u5', 'assistant', [{ type: 'text', text: '已追加。' }], T5 + 200,
      { api: 'anthropic-messages', provider: 'demo', model: 'pi-test-model', stopReason: 'stop', durationMs: 400,
        usage: usage(700, 20, 100, 0) }) + '\n');
  let t4 = null;
  for (let i = 0; i < 24 && !t4; i++) {
    await sleep(500);
    t4 = ((await get('/api/snapshot?agent=pi&limit=50')).entries || []).find(e => e.preview === '再确认一下增量');
  }
  ok('D · 追加的新轮被续读出来', !!t4 && t4.calls === 1 && t4.tin === 700 && t4.tcache === 100, t4 ? `calls=${t4.calls} tin=${t4.tin}` : '');
  const es2 = ((await get('/api/snapshot?agent=pi&limit=50')).entries) || [];
  const t0b = es2.find(e => e.preview === 'pi 的会话到底存在哪');
  const t1b = es2.find(e => e.preview === '再看看别的');
  ok('D · 旧条目未被重发/漂移（共 5 轮、首轮 time/用量不变）',
    es2.length === 5 && !!t0b && t0b.time === T1 && t0b.tin === 2982, String(es2.length));
  ok('D · 上一轮被就地修正 finished=true（新轮把它收了口）', !!t1b && t1b.finished === true && t1b.aborted === true, `finished=${t1b && t1b.finished}`);

  // ---- E. 旧 index 丢弃重扫（PARSER_REV.pi 生效）+ 复现包口径号 ----
  ok('E · 无 rev 的旧 index 被丢弃重扫（preview 不是 STALE）', es.every(e => e.preview !== 'STALE-PREVIEW'));
  const repro = await get('/api/repro?id=' + encodeURIComponent(t0.id));
  ok('E · /api/repro 认得 pi（切出该轮原始片段）', !!repro.ok && repro.raw && repro.raw.extractable === true && repro.raw.lines.length >= 4,
    JSON.stringify(repro.raw && { extractable: repro.raw.extractable, n: repro.raw.lines && repro.raw.lines.length }));
  ok('E · meta.parserRev.pi = 1（忘了 bump 就红）', !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.pi === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.pi));

  // ---- F. 手动添加：四种写法都要解到同一个会话根 ----
  const D0 = await import('../parsers/discovery.mjs');
  for (const [lbl, p] of [['会话根', SESS_ROOT], ['agentDir', AGENT_DIR], ['~/.pi', path.join(profile, '.pi')], ['单个项目目录', PROJ_DIR]]) {
    const sn = D0.sniffBase(p);
    ok('F · 手工填「' + lbl + '」解析到会话根', !!sn && sn.kind === 'pi' && sn.sessions === SESS_ROOT, sn ? String(sn.sessions) : 'null');
  }
  const addDup = await post('/api/agents', { name: 'pidup', path: AGENT_DIR });
  ok('F · 指到已被 pi 占着的根：明确拒绝并点名归属', !addDup.ok && addDup.ownedBy === 'pi' && /不能再加一遍/.test(addDup.error || ''),
    JSON.stringify(addDup).slice(0, 150));
  const COPY = path.join(work, 'pimanual');
  fs.cpSync(path.join(profile, '.pi'), COPY, { recursive: true });
  const addOk = await post('/api/agents', { name: 'piman', path: COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!addOk.ok && addOk.kind === 'pi', JSON.stringify(addOk).slice(0, 150));
  if (addOk.ok) await fetch(base + '/api/agents?name=piman', { method: 'DELETE' });
  const add3 = await post('/api/agents', { name: 'pibad', path: path.join(profile, 'AppData') });
  ok('F · 指到无关目录不会误接（明确失败）', !add3.ok, JSON.stringify(add3).slice(0, 120));

  // ---- G. 安全：两份模型目录里的 apiKey 不得进入任何接口响应 ----
  const leaks = [
    ['/api/snapshot', await get('/api/snapshot?agent=pi&limit=50')],
    ['/api/entry', det],
    ['/api/diagnose', diag],
    ['/api/repro', repro],
  ].filter(([, body]) => JSON.stringify(body).includes(THE_KEY)).map(([p]) => p);
  ok('G · models-store.json / models.json 的 apiKey 不出现在任何响应里', leaks.length === 0, leaks.join(' '));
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ pi 解析器全流程通过');
process.exit(fail ? 1 : 0);
