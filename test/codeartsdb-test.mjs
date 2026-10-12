// CodeArts Doer 会话库（kind=codeartsdb，条目归侧栏 codearts 一行）回归测试。
//
// 覆盖：
//   A. 认领：Doer 库的判据 = 三张核心表 + cag_*/digital_avatars 独有表；**opencode 探针必须挡回去**
//      （它那库文件名字面就叫 opencode.db，五张共享表也全为真 —— 不挡就被接走，侧栏多一条假 opencode）；
//      ~/.codeartsdoer / codearts-data / db 文件本身三种写法都认。
//   B. 库优先：同一个 codearts 行下，库读到数据时**不扫插件日志**（两份是同一批调用的不同序列化，
//      一起扫就是把会话数两遍），诊断 note 要能说出用的是哪一份。
//   C. token 口径：tout = output + **reasoning**（家族口径；日志源以前把 reasoning 丢了，见 PARSER_REV.codearts=3）、
//      tcache = cache.read + cache.write，逐轮 = 轮内各次调用之和。
//   D. 轮状态：轮内有失败工具 → error；`error.name=MessageAbortedError`（Doer 写中断的写法，finish 为 null）
//      → canceled 而不是 error（207/250 的「error」其实是用户按了停止）。
//   E. 详情：逐次 calls（model/tin/tout/dur/ttft）、工具出入参按 part 回填、事件流。
//   F. 回退：把库挪走 → 下一轮改吃日志、kind 变 codearts、库侧条目被清干净（不留半截）。
//   G. 安全：Doer 目录里 session_diff / codearts.json 的内容不外泄（解析器只读那份 db）。
//
//   node codeartsdb-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14712;
const work = path.join(os.tmpdir(), 'al-codeartsdb-' + Date.now());
const HOME = path.join(work, 'profile');
const DOER = path.join(HOME, '.codeartsdoer');
const DB = path.join(DOER, 'codearts-data', 'opencode.db');
const LOGS = path.join(HOME, 'AppData', 'Roaming', 'codearts-agent', 'User', 'logs');
fs.mkdirSync(path.dirname(DB), { recursive: true });
fs.mkdirSync(LOGS, { recursive: true });

const CANARY = 'DOER-DIFF-CANARY-9931';
fs.mkdirSync(path.join(DOER, 'codearts-data', 'storage', 'session_diff'), { recursive: true });
fs.writeFileSync(path.join(DOER, 'codearts-data', 'storage', 'session_diff', 'ses_x.json'), JSON.stringify({ leak: CANARY }));
fs.writeFileSync(path.join(DOER, 'codearts-data', 'codearts.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', leak: CANARY }));

// ---- fixture 库：老世代 schema（session 没有 path/agent/model/cost/tokens_* 列，全在 data JSON 里）----
const T = 1790213291282;   // 2026-09-24 前后某刻，毫秒
function makeDb(fp) {
  fs.rmSync(fp, { force: true });
  const db = new DatabaseSync(fp);
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT,
                          time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    -- part 故意**没有 time_updated 列**：家族主体一旦把列名写死，这条 SELECT 就静默失败 → 全部 part 丢失
    -- （工具数与 ttft 归 0、不报错）。真库有这列，这里是在守「schema 漂移不复发」那条修复。
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT);
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER);
    CREATE TABLE cag_session_extra (session_id TEXT);
    CREATE TABLE cag_message_extra (message_id TEXT);
    CREATE TABLE digital_avatars (id TEXT);
  `);
  const ins = (t, row) => { const ks = Object.keys(row); db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k])); };
  ins('project', { id: 'p1', worktree: 'F:\\work\\demo' });
  ins('session', { id: 'ses_ok', project_id: 'p1', parent_id: null, directory: 'F:\\work\\demo', title: '正常的一轮', time_created: T, time_updated: T + 9000 });
  ins('session', { id: 'ses_abort', project_id: 'p1', parent_id: null, directory: 'F:\\work\\demo', title: '被中断的', time_created: T + 20000, time_updated: T + 24000 });
  ins('session', { id: 'ses_toolerr', project_id: 'p1', parent_id: null, directory: 'F:\\work\\demo', title: '工具有失败', time_created: T + 40000, time_updated: T + 44000 });

  const msg = (id, sid, role, extra, tc, tu) => ins('message', { id, session_id: sid, time_created: tc, time_updated: tu, data: JSON.stringify({ role, time: { created: tc, completed: tu }, ...extra }) });
  const prt = (id, mid, sid, tc, data) => ins('part', { id, message_id: mid, session_id: sid, time_created: tc, data: JSON.stringify(data) });

  // 轮 1：两条 assistant 调用，reasoning 必须并进 tout；工具全部成功
  msg('m_u1', 'ses_ok', 'user', {}, T, T);
  prt('pt_u1', 'm_u1', 'ses_ok', T, { type: 'text', text: '把这两处一起改掉' });
  msg('m_a1', 'ses_ok', 'assistant', { agent: 'build', modelID: 'GLM-5.2', providerID: 'inferhub-provider', finish: 'tool-calls', cost: 0,
    tokens: { input: 1000, output: 50, reasoning: 30, cache: { read: 200, write: 30 } } }, T + 1000, T + 3000);
  prt('pt_s1', 'm_a1', 'ses_ok', T + 1000, { type: 'step-start' });
  prt('pt_t1', 'm_a1', 'ses_ok', T + 1500, { type: 'reasoning', text: '先看一眼', time: { start: T + 1200, end: T + 1500 } });
  prt('pt_tool1', 'm_a1', 'ses_ok', T + 2000, { type: 'tool', tool: 'read', callID: 'c1', state: { status: 'completed', input: { path: 'a.ts' }, output: 'file a', time: { start: T + 1800, end: T + 2400 } } });
  prt('pt_f1', 'm_a1', 'ses_ok', T + 3000, { type: 'step-finish', tokens: { input: 1000, output: 50, reasoning: 30, cache: { read: 200, write: 30 } }, cost: 0 });
  msg('m_a2', 'ses_ok', 'assistant', { agent: 'build', modelID: 'GLM-5.2', providerID: 'inferhub-provider', finish: 'stop', cost: 0,
    tokens: { input: 300, output: 40, reasoning: 20, cache: { read: 1200, write: 0 } } }, T + 4000, T + 6000);
  prt('pt_t2', 'm_a2', 'ses_ok', T + 4500, { type: 'text', text: '改完了', time: { start: T + 4200, end: T + 5000 } });
  prt('pt_f2', 'm_a2', 'ses_ok', T + 6000, { type: 'step-finish', tokens: { input: 300, output: 40, reasoning: 20, cache: { read: 1200, write: 0 } }, cost: 0 });

  // 轮 2（另一个会话）：Doer 把用户中断写成 error.name=MessageAbortedError、finish 为 null
  msg('m_u2', 'ses_abort', 'user', {}, T + 20000, T + 20000);
  prt('pt_u2', 'm_u2', 'ses_abort', T + 20000, { type: 'text', text: '别跑了' });
  msg('m_a3', 'ses_abort', 'assistant', { tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    error: { name: 'MessageAbortedError', data: { message: '操作已中止。' } } }, T + 21000, T + 22000);

  // 轮 3：工具失败（家规：轮内有失败工具即 error）
  msg('m_u3', 'ses_toolerr', 'user', {}, T + 40000, T + 40000);
  prt('pt_u3', 'm_u3', 'ses_toolerr', T + 40000, { type: 'text', text: 'grep 一下' });
  msg('m_a4', 'ses_toolerr', 'assistant', { agent: 'build', modelID: 'Glm-5-internal', providerID: 'inferhub-provider', finish: 'tool-calls', cost: 0,
    tokens: { input: 900, output: 20, reasoning: 5, cache: { read: 100, write: 0 } } }, T + 41000, T + 43000);
  prt('pt_tool4', 'm_a4', 'ses_toolerr', T + 42000, { type: 'tool', tool: 'grep', callID: 'c4', state: { status: 'error', input: { pattern: 'zzz' }, error: 'No matches found', time: { start: T + 41500, end: T + 42500 } } });
  db.close();
}
makeDb(DB);

// ---- 插件日志（回退源）：口径同款，含 reasoning 那一组 ----
function logLine(ts, body) { return ts + '.000 [INFO] ' + body + '\n'; }
function makeLog(fp, sid, preview, tin, tout, rea, cr, cw) {
  const s = logLine('2026-09-20 10:00:00', '【AgentCore question】partsInfo {"sessionID":"' + sid + '","model":{"modelID":"GLM-5.2"},"parts":[{"type":"text","text":"' + preview + '"}]}')
    + logLine('2026-09-20 10:00:05', '【AgentCore updated tokens】 tokens:[ROOT_SECRET],"input":' + tin + ',"output":' + tout + ',"reasoning":' + rea + ',"cache":{"write":' + cw + ',"read":' + cr + '}')
    + logLine('2026-09-20 10:00:09', 'type: tool info:{"type":"message.part.updated","properties":{"sessionID":"' + sid + '","part":{"type":"tool","toolName":"read"}}}')
    + logLine('2026-09-20 10:00:12', '【AgentCore turn complete】 {"sessionID":"' + sid + '"}');
  fs.writeFileSync(fp, s);
}
makeLog(path.join(LOGS, 'CodeArts Agent-777-2026-09-20.log'), 'ses_logonly', 'ONLY-FROM-LOG-9931', 100, 20, 7, 5, 1);

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: HOME, HOME, APPDATA: path.join(HOME, 'AppData/Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData/Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();
const U = 'http://127.0.0.1:' + PORT;
const get = async (p) => await (await fetch(U + p, { signal: AbortSignal.timeout(20000) })).json();
const post = async (p, b) => await (await fetch(U + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), signal: AbortSignal.timeout(20000) })).json();

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
async function waitFor(pred, tries = 30) { for (let i = 0; i < tries; i++) { const r = await pred(); if (r) return r; await sleep(500); } return null; }

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 认领 ----
  const D = await import('../parsers/discovery.mjs');
  const C = await import('../parsers/codeartsdb.mjs');
  ok('A · Doer 库判据命中（核心三表 + cag_* 独有表）', C.codeartsDoerDbVerify(DB) === true);
  ok('A · opencode 探针把这个库挡回去（否则会被抢走）', D.opencodeDbVerify(DB) === false);
  for (const [lbl, p] of [['根 ~/.codeartsdoer', DOER], ['codearts-data 那层', path.join(DOER, 'codearts-data')], ['db 文件本身', DB]]) {
    const sn = D.sniffBase(p);
    ok('A · 手工填「' + lbl + '」解到同一份库', !!sn && sn.kind === 'codeartsdb' && sn.sessions === DB, sn ? String(sn.sessions) : 'null');
  }

  // ---- B. 库优先（并到 codearts 一行，日志不双计）----
  const add = await post('/api/agents', { name: 'codearts', path: path.join(HOME, 'AppData', 'Roaming', 'codearts-agent') });
  ok('B · 手工加 codearts（指插件日志根）成功', !!add.ok && add.kind === 'codearts', JSON.stringify(add).slice(0, 120));
  const snap = await waitFor(async () => { const s = await get('/api/snapshot?agent=codearts&limit=50'); return (s.entries || []).length >= 3 ? s : null; });
  const es = (snap && snap.entries) || [];
  ok('B · 条目来自库（3 轮），日志那份没被一起扫', es.length === 3 && es.every(e => /cadb#/.test(e.id)), es.length + ' 条');
  ok('B · 日志独有的那条 preview 不出现（不双计）', !es.some(e => String(e.preview).includes('ONLY-FROM-LOG')), es.map(e => e.preview).join(' / '));
  const diag = await get('/api/diagnose');
  const row = (diag.agents || []).find(a => a.name === 'codearts');
  ok('B · 诊断说得出现在用的是哪一份', !!row && /Doer 会话库/.test(row.note || '') && /635|3 个会话/.test(row.note || ''), String(row && row.note).slice(0, 120));

  // ---- C. token 口径 ----
  const t0 = es.find(e => e.session === 'ses_ok') || {};
  ok('C · tin = 轮内两次 input 之和', t0.tin === 1300, 'tin=' + t0.tin);
  ok('C · tout = output + reasoning（家族口径，日志源已对齐）', t0.tout === 140, 'tout=' + t0.tout + '（50+30+40+20）');
  ok('C · tcache = cache.read + cache.write', t0.tcache === 1430, 'tcache=' + t0.tcache + '（200+30+1200）');
  ok('C · total = tin+tout+tcache、tools 与 calls 计数', t0.total === 1300 + 140 + 1430 && t0.calls === 2 && t0.tools === 1, JSON.stringify({ total: t0.total, calls: t0.calls, tools: t0.tools }));
  ok('C · 项目取 session.directory、会话名取 session.title', t0.project === 'F:\\work\\demo' && t0.name === '正常的一轮', JSON.stringify([t0.project, t0.name]));

  // ---- D. 轮状态 ----
  const ta = es.find(e => e.session === 'ses_abort') || {};
  const te = es.find(e => e.session === 'ses_toolerr') || {};
  ok('D · MessageAbortedError（finish 为 null）算 canceled、不算 error', ta.status === 'canceled' && ta.aborted === true, 'status=' + ta.status + ' aborted=' + ta.aborted);
  ok('D · 轮内有失败工具 → status=error', te.status === 'error', 'status=' + te.status);

  // ---- E. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('E · 详情正文与逐次调用（含 ttft/dur）', det.user === '把这两处一起改掉' && det.calls.length === 2
    && det.calls[0].tin === 1000 && det.calls[0].tout === 80 && det.calls[0].dur === 2000 && det.calls[0].ttft === 200,
    JSON.stringify(det.calls && det.calls[0]));
  ok('E · 工具按 part 回填出入参与耗时', det.tools.length === 1 && det.tools[0].name === 'read' && det.tools[0].output === 'file a' && det.tools[0].error === null, JSON.stringify(det.tools && det.tools[0]).slice(0, 140));
  ok('E · 事件流有 user/llm/result/end', Array.isArray(det.events) && det.events.some(e => e.k === 'user') && det.events.some(e => e.k === 'end'), JSON.stringify((det.events || []).map(e => e.k)));
  const detE = await get('/api/entry?id=' + encodeURIComponent(te.id) + '&full=1');
  ok('E · 失败工具的出参带着错误原文', detE.tools.some(x => x.name === 'grep' && x.error), JSON.stringify((detE.tools || [])[0]).slice(0, 120));

  // ---- F. 回退：把库挪走 ----
  fs.renameSync(DB, DB + '.off');
  const back = await waitFor(async () => {
    const s = await get('/api/snapshot?agent=codearts&limit=50');
    const e2 = s.entries || [];
    return e2.length === 1 && /ca#/.test(e2[0].id) ? e2 : null;
  });
  ok('F · 库没了就回退日志，库侧条目被清干净', !!back && back[0].preview === 'ONLY-FROM-LOG-9931', back ? JSON.stringify(back.map(e => e.id)) : '没回退');
  ok('F · 回退后 tout 含 reasoning（与库同源口径）', !!back && back[0].tout === 27 && back[0].tcache === 6, back ? 'tout=' + back[0].tout : '');
  const diag2 = await get('/api/diagnose');
  ok('F · 诊断说得出「Doer 会话库未用」', /Doer 会话库未用/.test(((diag2.agents || []).find(a => a.name === 'codearts') || {}).note || ''));
  fs.renameSync(DB + '.off', DB);

  // ---- G. 安全 + 复现包 ----
  const bodies = [await get('/api/snapshot?agent=codearts&limit=50'), det, diag];
  ok('G · Doer 目录里非会话源的文件不外泄', !bodies.some(b => JSON.stringify(b).includes(CANARY)));
  const repro = await get('/api/repro?id=' + encodeURIComponent((await waitFor(async () => {
    const s = await get('/api/snapshot?agent=codearts&limit=50');
    const e3 = (s.entries || []).find(x => /cadb#/.test(x.id)); return e3 || null; }))?.id || 'x'));
  ok('G · 复现包对库型源头说「切不出原始片段」（不假装可切、也不崩）', typeof repro === 'object' && (repro.ok === false || repro.raw?.extractable === false), JSON.stringify(repro).slice(0, 130));
  const SH = await import('../parsers/shared.mjs');
  ok('G · PARSER_REV 登记（codeartsdb=1、codearts bump 到 3）', SH.PARSER_REV.codeartsdb === 1 && SH.PARSER_REV.codearts === 3, JSON.stringify({ cadb: SH.PARSER_REV.codeartsdb, ca: SH.PARSER_REV.codearts }));
} catch (e) {
  fail++; console.log('  ✗ 异常 ' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
} finally {
  try { await fetch(U + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500); try { process.kill(child.pid); } catch {}
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} } else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ codeartsdb（Doer 会话库）全流程通过');
process.exit(fail ? 1 : 0);
