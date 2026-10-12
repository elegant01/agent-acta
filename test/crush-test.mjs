// crush（Charm 的终端 agent：**每个项目一份** <cwd>/.crush/crush.db，数据目录里只有 projects.json 索引）解析器回归测试。
//
// 覆盖（骨架与 devindb / codeartsdb 同款）：
//   A. 自动发现：%LOCALAPPDATA%\\crush 被 basesFor 铺出、sniffBase 经 crushRoot 认成 crush，
//      sessions 存的是**数据目录**（库不在那儿，在索引指向的各个项目目录下）；
//      ⚠️ 判据必须带列集合（messages.parts + messages.is_summary_message）—— 表名与 opencode 家族
//      只差一个复数 s，只看表名会把别家的库接走（这里造一份「同名表但没有那两列」的库反证）。
//   B. 解析：四处钉死的口径（改任何一条必须 bump PARSER_REV.crush，见 shared.mjs 的 crush:1 注释）
//      ① 时间列是 **unix 秒** ⇒ 入库 ×1000；工具耗时在 metadata 的 start_time/end_time（**毫秒**）；
//      ② **逐轮 token 源头不可得** ⇒ tin/tout/tcache/total 一律如实 0，calls[].tin 留 null（不印假 0），
//         绝不拿 sessions 那两个「最后一次请求」的快照冒充某一轮、也不按轮摊累计 cost；
//      ③ 同一秒的 user/assistant **按 rowid 稳定序**（拿 uuid 当次级键会把回复排到提问前面 → 那一轮 0 次调用）；
//      ④ is_summary_message=1 的那条是压缩摘要：正文不进、compacts +1；
//      另：一个 agent 名下**多份库**（两个项目）都要扫到；finish.reason 的 error 标红、abort/cancel 记中断；
//      title='Untitled Session' 不进 name。
//   C. 详情：calls 逐次（model/provider/dur/finishReason）、工具按 tool_call_id 回填出参与 is_error、
//      others 留住 reasoning 与摘要、事件流齐（user/llm/call/result/end）。
//   D. 增量：往库里补一轮（WAL/签名变了）→ 下轮扫描补出来，旧条目不漂移。
//   E. 复现包：库型源诚实标 extractable:false；meta.parserRev.crush = 1。
//   F. 手动添加：数据目录 / 项目目录 / .crush 目录 / crush.db 文件四种写法都认；
//      不是 crush 形状的 sqlite 不误接。
//   G. 安全：providers.json 里的密钥不进任何接口响应。
//
//   node crush-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14714;   // 全 test/ 互不重复（见 selftest.mjs 顶部约束）

const work = path.join(os.tmpdir(), 'al-crush-' + Date.now());
const profile = path.join(work, 'profile');
// 生产摆法（crush dirs 本机实测）：数据目录 = %LOCALAPPDATA%\crush，库 = <项目>\.crush\crush.db
const LAD = path.join(profile, 'AppData', 'Local');
const DATA = path.join(LAD, 'crush');
const P1 = path.join(work, 'projOne');
const P2 = path.join(work, 'projTwo');
const DB1 = path.join(P1, '.crush', 'crush.db');
const DB2 = path.join(P2, '.crush', 'crush.db');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(path.dirname(DB1), { recursive: true });
fs.mkdirSync(path.dirname(DB2), { recursive: true });

const THE_KEY = 'sk-CRUSH-LEAK-CANARY-01';
const S1 = '11111111-aaaa-bbbb-cccc-111111111111';
const S2 = '22222222-aaaa-bbbb-cccc-222222222222';
const S3 = '33333333-aaaa-bbbb-cccc-333333333333';
const U = o => JSON.stringify(o);
const T = 1791786100;   // **秒**（真实库里就是秒）

function openDb(fp) {
  const db = new DatabaseSync(fp);
  db.exec(`
    CREATE TABLE goose_db_version (id INTEGER PRIMARY KEY, version_id INTEGER, is_applied INTEGER, tstamp TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT, message_count INTEGER,
      prompt_tokens INTEGER, completion_tokens INTEGER, cost REAL, updated_at INTEGER, created_at INTEGER,
      summary_message_id TEXT, todos TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, parts TEXT, model TEXT,
      created_at INTEGER, updated_at INTEGER, finished_at INTEGER, provider TEXT, is_summary_message INTEGER,
      prism_model_id TEXT, prism_model_name TEXT, prism_hypercredit_savings REAL, prism_dollar_savings REAL);
    CREATE TABLE files (id TEXT);
    CREATE TABLE read_files (session_id TEXT);
  `);
  return db;
}
const insSession = (db, s) => db.prepare(
  'INSERT INTO sessions (id, parent_session_id, title, message_count, prompt_tokens, completion_tokens, cost, updated_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
).run(s.id, s.parent || null, s.title, s.n || 0, s.pt || 0, s.ct || 0, s.cost || 0, s.at || s.created, s.created);
// 列顺序与真实库一致；时间一律**秒**
const insMsg = (db, m) => db.prepare(
  'INSERT INTO messages (id, session_id, role, parts, model, created_at, updated_at, finished_at, provider, is_summary_message) VALUES (?,?,?,?,?,?,?,?,?,?)'
).run(m.id, m.sid, m.role, m.parts, m.model || '', m.created, m.created, m.finished || null, m.provider || null, m.summary ? 1 : 0);

const pText = t => ({ type: 'text', data: { text: t } });
const pThink = (t, a, b) => ({ type: 'reasoning', data: { thinking: t, signature: 'sig', started_at: a, finished_at: b } });
const pCall = (id, name, input) => ({ type: 'tool_call', data: { id, name, input: U(input), provider_executed: false, finished: true } });
const pRes = (id, name, content, meta, isError) => ({ type: 'tool_result', data: { tool_call_id: id, name, content, data: '', mime_type: '', metadata: U(meta || {}), is_error: !!isError } });
const pFinish = (reason, time, extra) => ({ type: 'finish', data: { reason, time: time || 0, ...extra } });

// ---- 库 1：会话 S1（工具轮 + 同秒的 user/assistant —— ③ 的证据），S2（失败轮），S3（摘要 + 中断）----
const db1 = openDb(DB1);
insSession(db1, { id: S1, title: '列目录并读文件', n: 4, pt: 12068, ct: 64, cost: 0.0504348, created: T, at: T + 8 });
insSession(db1, { id: S2, title: 'Untitled Session', n: 2, pt: 0, ct: 0, cost: 0, created: T + 100, at: T + 101 });
insSession(db1, { id: S3, title: '带摘要的会话', n: 3, pt: 11304, ct: 33, cost: 0.06, created: T + 200, at: T + 240 });
// user 与第一条 assistant **同一秒**（真实库就长这样：1791786342 / 1791786342）
insMsg(db1, { id: 'm1u', sid: S1, role: 'user', created: T, parts: U([pText('用 bash 工具跑一下 ls，然后告诉我看到几条'), pFinish('stop')]) });
insMsg(db1, { id: 'zz-a1', sid: S1, role: 'assistant', created: T, finished: T + 5, model: 'claude-sonnet-4-6', provider: 'anthropic',
  parts: U([pThink('先跑 ls', T + 1, T + 3), pCall('tc1', 'bash', { command: 'ls -la .' }), pFinish('tool_use', T + 5)]) });
insMsg(db1, { id: 'm1t', sid: S1, role: 'tool', created: T + 5, parts: U([
  pRes('tc1', 'bash', 'a.txt\nb.txt', { start_time: (T + 5) * 1000 + 19, end_time: (T + 5) * 1000 + 220, working_directory: P1 }),
  pFinish('stop')]) });
insMsg(db1, { id: 'm1a2', sid: S1, role: 'assistant', created: T + 5, finished: T + 8, model: 'claude-sonnet-4-6', provider: 'anthropic',
  parts: U([pText('两条：a.txt 与 b.txt。'), pFinish('end_turn', T + 8)]) });
// 失败轮：finish.reason=error 带 message/details
insMsg(db1, { id: 'm2u', sid: S2, role: 'user', created: T + 100, parts: U([pText('这一轮要失败'), pFinish('stop')]) });
insMsg(db1, { id: 'm2a', sid: S2, role: 'assistant', created: T + 100, finished: T + 101, model: 'claude-opus-5', provider: 'anthropic',
  parts: U([pFinish('error', T + 101, { message: 'Forbidden', details: 'POST "https://api.anthropic.com/v1/messages": 403 Forbidden' })]) });
// 摘要消息（is_summary_message=1）+ 一次中断（finish.reason=canceled）+ 一个失败工具
insMsg(db1, { id: 'm3u', sid: S3, role: 'user', created: T + 200, parts: U([pText('压缩与中断都在这轮'), pFinish('stop')]) });
insMsg(db1, { id: 'm3s', sid: S3, role: 'assistant', created: T + 205, finished: T + 206, model: 'claude-sonnet-4-6', provider: 'anthropic', summary: 1,
  parts: U([pText('（这是产品自己写的会话摘要，不该进正文）'), pFinish('end_turn', T + 206)]) });
insMsg(db1, { id: 'm3a', sid: S3, role: 'assistant', created: T + 210, finished: T + 212, model: 'claude-sonnet-4-6', provider: 'anthropic',
  parts: U([pCall('tc2', 'edit', { path: 'x' }), pFinish('tool_use', T + 212)]) });
insMsg(db1, { id: 'm3t', sid: S3, role: 'tool', created: T + 212, parts: U([
  pRes('tc2', 'edit', 'ENOENT', { start_time: (T + 212) * 1000, end_time: (T + 212) * 1000 + 5 }, true), pFinish('stop')]) });
insMsg(db1, { id: 'm3b', sid: S3, role: 'assistant', created: T + 220, finished: T + 221, model: 'claude-sonnet-4-6', provider: 'anthropic',
  parts: U([pFinish('canceled', T + 221)]) });
db1.close();

// ---- 库 2：另一个项目一份库 ⇒ 同一个 agent 名下多份库都要扫到 ----
const S4 = '44444444-aaaa-bbbb-cccc-444444444444';
const db2 = openDb(DB2);
insSession(db2, { id: S4, title: '另一个项目', n: 2, pt: 5000, ct: 20, cost: 0.01, created: T + 300, at: T + 304 });
insMsg(db2, { id: 'n1u', sid: S4, role: 'user', created: T + 300, parts: U([pText('第二个项目的库也要被扫到'), pFinish('stop')]) });
insMsg(db2, { id: 'n1a', sid: S4, role: 'assistant', created: T + 303, finished: T + 304, model: 'gpt-6.1-sol', provider: 'openai',
  parts: U([pText('收到。'), pFinish('end_turn', T + 304)]) });
db2.close();

// 数据目录的索引 + 带密钥的 providers.json（canary）
fs.writeFileSync(path.join(DATA, 'projects.json'), U({ projects: [
  { path: P1, data_dir: path.join(P1, '.crush'), last_accessed: '2026-10-12T06:21:40.5502274Z' },
  { path: P2, data_dir: path.join(P2, '.crush'), last_accessed: '2026-10-12T06:30:00.0000000Z' },
] }));
fs.writeFileSync(path.join(DATA, 'providers.json'), U([{ id: 'anthropic', name: 'Anthropic', api_key: THE_KEY, base_url: 'https://example.invalid' }]));
// 反证件：表名一模一样（sessions/messages 复数）但**没有 parts / is_summary_message 两列** —— 不许被认成 crush
const FAKE = path.join(work, 'fakeProj');
fs.mkdirSync(path.join(FAKE, '.crush'), { recursive: true });
const fdb = new DatabaseSync(path.join(FAKE, '.crush', 'crush.db'));
fdb.exec('CREATE TABLE sessions (id TEXT); CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT);');
fdb.close();

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: LAD,
};
delete env.CRUSH_GLOBAL_DATA;   // candidateBases 里它优先，真机设过会把隔离 profile 带偏（同 hermes/pi 的处理）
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
    const snap = await get('/api/snapshot?agent=crush&limit=50');
    if ((snap.entries || []).length >= min) return snap;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=crush&limit=50');
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'crush');
  ok('A · crush 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · %LOCALAPPDATA%\\crush 被认成 crush，sessions 存的是数据目录（库在索引指向的项目下）',
    !!drow && drow.registered && drow.kind === 'crush' && drow.sessions === DATA, drow ? String(drow.sessions) : '');

  // ---- B. 解析 ----
  const snap = await snapshot(5);
  const es = snap.entries || [];
  ok('B · 两个项目的两份库都扫到（四个会话各一轮 = 4 条）', es.length === 4, es.length + ' 条 ' + JSON.stringify(es.map(e => e.preview)));
  const t0 = es.find(e => e.preview === '用 bash 工具跑一下 ls，然后告诉我看到几条') || {};
  const t2 = es.find(e => e.preview === '这一轮要失败') || {};
  const t3 = es.find(e => e.preview === '压缩与中断都在这轮') || {};
  const t4 = es.find(e => e.preview === '第二个项目的库也要被扫到') || {};
  ok('B · 时间列按 unix 秒 ×1000 入库', t0.time === T * 1000, 'time=' + t0.time);
  ok('B · 轮 = 一条 role:user 开轮，其后 assistant/tool 并入（calls=2 是同轮两次调用）',
    t0.calls === 2 && t0.tools === 1, `calls=${t0.calls} tools=${t0.tools}`);
  // ③ 的核心证据：user 与 assistant 同秒，靠 rowid 稳定序才排得对（拿 uuid 当次级键 → 0 次调用）
  ok('B · 同秒的 user/assistant 按写入序排（assistant 的 uuid 排在 user 前面也不许丢那一轮的调用）',
    t0.calls >= 1 && JSON.stringify(t0.models) === '["claude-sonnet-4-6"]', `calls=${t0.calls} models=${JSON.stringify(t0.models)}`);
  // ② 的核心证据：库里没有逐轮用量 ⇒ 如实 0
  ok('B · 逐轮 token 不可得 ⇒ tin/tout/tcache/total 全 0（不冒充会话快照 12068/64）',
    t0.tin === 0 && t0.tout === 0 && t0.tcache === 0 && t0.total === 0, JSON.stringify([t0.tin, t0.tout, t0.tcache, t0.total]));
  ok('B · ctx 恒 0（库里没有窗口容量，不编分母）、ctxUsed 不印假 0', t0.ctx === 0 && (t0.ctxUsed === null || t0.ctxUsed === undefined), JSON.stringify([t0.ctx, t0.ctxUsed]));
  ok('B · dur = 轮内末次活动 − 轮首（秒级源，8s）', t0.dur === 8000, 'dur=' + t0.dur);
  ok('B · 成功轮 finished=true；末轮（S4）也收到 end_turn ⇒ finished=true', t0.finished === true && t4.finished === true);
  ok('B · name 取 sessions.title，Untitled Session 不进 name', t0.name === '列目录并读文件' && (t2.name === null || t2.name === ''), JSON.stringify([t0.name, t2.name]));
  ok('B · project = 索引里那份 path（不是 .crush 目录名）',
    t0.project === P1 && t4.project === P2, JSON.stringify([t0.project, t4.project]));
  ok('B · session = sessions.id', t0.session === S1, String(t0.session));
  ok('B · toolNames 去重计数', !!t0.toolNames && t0.toolNames.bash === 1, JSON.stringify(t0.toolNames));
  ok('B · finish.reason=error → 该轮 status=error', t2.status === 'error' && t2.aborted === false, `status=${t2.status}`);
  ok('B · finish.reason=canceled → 记中断、不标红', t3.aborted === true && t3.status === 'ok', `ab=${t3.aborted} st=${t3.status}`);
  // ④：is_summary_message=1 的那条算一次压缩、正文不进本轮回复
  ok('B · is_summary_message 的那条算 compacts、不算一次对话调用', t3.compacts === 1 && t3.calls === 2, `compacts=${t3.compacts} calls=${t3.calls}`);
  ok('B · 反证件（表名相同但没有 parts/is_summary_message 两列）没被认成 crush',
    !es.some(e => e.project === FAKE), JSON.stringify(es.map(e => e.project)));

  // ---- C. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('C · 用户输入原样', det.user.includes('用 bash 工具跑一下 ls'), JSON.stringify(det.user).slice(0, 80));
  ok('C · assistant 只拼正文块（reasoning 进 others，不混进正文）',
    det.assistant.includes('两条：a.txt 与 b.txt。') && !det.assistant.includes('先跑 ls'), JSON.stringify(det.assistant).slice(0, 100));
  ok('C · 工具按 tool_call_id 回填出参', det.tools.length === 1 && det.tools[0].name === 'bash' && det.tools[0].output.includes('a.txt'),
    JSON.stringify(det.tools).slice(0, 160));
  ok('C · 工具入参是库里那份 JSON 串（原样给出）', det.tools[0].input.includes('ls -la'), det.tools[0].input);
  // ① 的后半：工具耗时在 metadata 的 start_time/end_time（毫秒）—— 消息时间戳只有秒级精度
  ok('C · 工具耗时取 metadata 的毫秒对（201ms，不是秒级时间差 0/1000）', det.tools[0].dur === 201, 'dur=' + det.tools[0].dur);
  ok('C · 成功的工具不标红', det.tools[0].error === null, JSON.stringify(det.tools[0].error));
  ok('C · calls 逐次带 model/provider/dur/finishReason，token 留 null 不印假 0',
    det.calls.length === 2 && det.calls[0].model === 'claude-sonnet-4-6' && det.calls[0].provider === 'anthropic' &&
    det.calls[0].dur === 5000 && det.calls[0].finishReason === 'tool_use' && det.calls[0].tin === null,
    JSON.stringify(det.calls.map(c => [c.dur, c.finishReason, c.tin])));
  ok('C · others 留住 reasoning', det.others.some(o => o.type === 'thinking' && o.json.includes('先跑 ls')), JSON.stringify(det.others.map(o => o.type)));
  ok('C · 事件流齐全且有序', ['user', 'llm', 'call', 'result', 'end'].every(k => det.events.some(e => e.k === k)),
    JSON.stringify(det.events.map(e => e.k)));
  ok('C · callsNote 明写「库里没有逐轮 token」与秒/毫秒这一格',
    det.callsNote.includes('没有逐轮 token') && det.callsNote.includes('秒'), (det.callsNote || '').slice(0, 120));
  const det2 = await get('/api/entry?id=' + encodeURIComponent(t2.id) + '&full=1');
  ok('C · 失败轮详情带出 message + details 原文', det2.callsNote.includes('Forbidden') && det2.callsNote.includes('403'), (det2.callsNote || '').slice(0, 160));
  const det3 = await get('/api/entry?id=' + encodeURIComponent(t3.id) + '&full=1');
  ok('C · 失败工具在详情里标红、错误原文进得出', det3.tools.some(x => x.name === 'edit' && x.error && x.output.includes('ENOENT')),
    JSON.stringify(det3.tools).slice(0, 160));
  ok('C · 摘要正文不进 assistant、只进 others', !det3.assistant.includes('不该进正文') && det3.others.some(o => o.type === 'summary'),
    JSON.stringify([det3.assistant, det3.others.map(o => o.type)]));

  // ---- D. 增量（库里追加一轮）----
  const app = new DatabaseSync(DB1);
  const T5 = T + 400;
  insMsg(app, { id: 'm4u', sid: S1, role: 'user', created: T5, parts: U([pText('追加一轮试试'), pFinish('stop')]) });
  insMsg(app, { id: 'm4a', sid: S1, role: 'assistant', created: T5, finished: T5 + 3, model: 'claude-sonnet-4-6', provider: 'anthropic',
    parts: U([pText('已追加。'), pFinish('end_turn', T5 + 3)]) });
  app.prepare('UPDATE sessions SET message_count = message_count + 2, updated_at = ? WHERE id = ?').run(T5 + 3, S1);
  app.close();
  let t5 = null;
  for (let i = 0; i < 24 && !t5; i++) {
    await sleep(500);
    t5 = ((await get('/api/snapshot?agent=crush&limit=50')).entries || []).find(e => e.preview === '追加一轮试试');
  }
  ok('D · 库里追加的那一轮被补出来（同秒的 user/assistant 也没丢调用）', !!t5 && t5.calls === 1, t5 ? `calls=${t5.calls}` : '');
  const es2 = ((await get('/api/snapshot?agent=crush&limit=50')).entries) || [];
  const t0b = es2.find(e => e.preview === '用 bash 工具跑一下 ls，然后告诉我看到几条');
  ok('D · 旧条目未漂移（共 5 轮、首轮时间/调用数/「无 token」都不变）',
    es2.length === 5 && !!t0b && t0b.time === T * 1000 && t0b.calls === 2 && t0b.tin === 0, String(es2.length));
  ok('D · 追加时 user 与 assistant 仍同秒 ⇒ 顺序判据(③)在增读路径同样生效', !!t5 && t5.time === T5 * 1000, 'time=' + (t5 && t5.time));

  // ---- E. 复现包对库型源的诚实态度 + 口径号 ----
  const repro = await get('/api/repro?id=' + encodeURIComponent(t0.id));
  ok('E · 复现包对 SQLite 源说「切不出原始片段」（不假装可切、也不崩）',
    !!repro.raw && repro.raw.extractable === false && !!repro.raw.note, JSON.stringify(repro.raw && { x: repro.raw.extractable }).slice(0, 120));
  ok('E · meta.parserRev.crush = 1（忘了 bump 就红）', !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.crush === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.crush));

  // ---- F. 手动添加的四种写法 ----
  const D0 = await import('../parsers/discovery.mjs');
  const forms = [['数据目录', DATA], ['项目目录', P1], ['.crush 目录', path.join(P1, '.crush')], ['crush.db 文件', DB1]];
  for (const [lbl, p] of forms) {
    const sn = D0.sniffBase(p);
    ok('F · 手工填「' + lbl + '」认成 crush', !!sn && sn.kind === 'crush', sn ? String(sn.sessions) : 'null');
  }
  const snFake = D0.sniffBase(FAKE);
  ok('F · 反证件（缺列的 sqlite）不被 sniff 认成 crush', !snFake || snFake.kind !== 'crush', JSON.stringify(snFake));
  const addDup = await post('/api/agents', { name: 'crushdup', path: DATA });
  ok('F · 指到已被 crush 占着的数据目录：明确拒绝并点名归属', !addDup.ok && addDup.ownedBy === 'crush', JSON.stringify(addDup).slice(0, 150));
  // 诚实记录一条已知边界：dirTaken 比的是**路径字符串**，而 crush 一个 agent 名下有 N 份库（都在索引里），
  // 手工再指**其中一份库**时字符串对不上 ⇒ 不会被拒。多库型 agent 特有的这个形状留作已知限制，
  // 不在这里假装已经防住（真要防，得让 dirTaken 认「被某个已注册索引包含」，那是服务端的另一件事）。
  const addInside = await post('/api/agents', { name: 'crushin', path: DB2 });
  ok('F · 已知边界：手工指到索引里的某一份库仍然会接受（重复计数风险由使用者承担，页面按 agent 分列）',
    !!addInside.ok && addInside.kind === 'crush', JSON.stringify(addInside).slice(0, 120));
  if (addInside.ok) await fetch(base + '/api/agents?name=crushin', { method: 'DELETE' });
  const COPY = path.join(work, 'crushcopy');
  fs.cpSync(P1, COPY, { recursive: true });
  const addOk = await post('/api/agents', { name: 'crushman', path: COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!addOk.ok && addOk.kind === 'crush', JSON.stringify(addOk).slice(0, 150));
  if (addOk.ok) {
    const es3 = ((await get('/api/snapshot?agent=crushman&limit=50')).entries) || [];
    ok('F · 手工那份目录也真扫出了条目', es3.length >= 2, String(es3.length));
    await fetch(base + '/api/agents?name=crushman', { method: 'DELETE' });
  } else fail++;

  // ---- G. 安全：providers.json 里的密钥不得进入任何接口响应 ----
  const leaks = [
    ['/api/snapshot', await get('/api/snapshot?agent=crush&limit=50')],
    ['/api/entry', det],
    ['/api/diagnose', diag],
    ['/api/repro', repro],
  ].filter(([, body]) => JSON.stringify(body).includes(THE_KEY)).map(([p]) => p);
  ok('G · providers.json 的 api_key 不出现在任何响应里', leaks.length === 0, leaks.join(' '));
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ crush 解析器全流程通过');
process.exit(fail ? 1 : 0);
