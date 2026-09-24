// devin（Devin CLI：%APPDATA%\Devin\cli\sessions.db）接入验收脚本。
// 与 hermes-test / opencode-sqlite-test 同一套做法：隔离 USERPROFILE + 临时 fixture 库 + 起真服务对账。
//
//   node devin-test.mjs                       # 默认测源码目录
//   node devin-test.mjs <server.mjs 路径>      # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 %APPDATA%\Devin：fixture 用 node:sqlite 在临时 profile 里现建（WAL，与真库一致）。
//    覆盖：**消息森林的主线回溯**（旁支不许进条目）/ 一次 assistant 节点 = 一次调用（可带多个工具）/
//    工具按 tool_call_id 回填 + 逐工具 ✗ / 打断（settled 但被顶掉）与失败（没结算就被顶掉）的定级 /
//    空 user 不开轮 / system 节点跳过 / token 口径（input 不含 cache）+ ctxUsed /
//    **created_at 列不可用**（整列同值）/ ISO 纳秒必须截到毫秒 / 数据库独占锁容错 / WAL 增量 / 库不存在。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14621;
const HOME = path.join(os.tmpdir(), 'devin-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const DB = path.join(HOME, 'AppData', 'Roaming', 'Devin', 'cli', 'sessions.db');   // 真机摆法：%APPDATA%\Devin\cli\sessions.db
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');
const BASE = Date.UTC(2026, 8, 24, 1, 0, 0);   // 固定时间基准（毫秒 epoch）
const SA = '20260924_010000_aaaa';             // 主会话（森林里带旁支）
const SB = '20260924_020000_bbbb';             // 第二个会话（hidden=1，验证不按 hidden 过滤）
const SC = '20260924_030000_cccc';             // main_chain_id 为空的空会话
const GM = 'swe-1-6-slow';                     // 真实模型名在每次调用的 generation_model 上

// chat_message.metadata.created_at 是 ISO-8601 **纳秒**（真库实测 "…T01:58:56.086899700Z"）。
// 前 3 位小数刻意取 000：截到毫秒后时间戳正好落在整秒上，期望值可以写死成 BASE + off*1000。
function isoAt(offSec) {
  const d = new Date(BASE + offSec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.000123400Z`;
}
const msAt = (offSec) => BASE + offSec * 1000;

function insRow(db, t, row) {
  const ks = Object.keys(row);
  db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
}

// ---------------------------------------------------------------- fixture
// 表结构照抄真库（列名与类型一致）；数据故意摆进所有要守的边界。
//   两条**不能动**的 fixture 约定：
//     ① message_nodes.created_at（列）整库同一个值 —— 真库如此，解析器**必须**改读 chat_message.metadata.created_at；
//        谁要是回退去读列，条目时间会变成 1，本文件的毫秒断言立刻红。
//     ② 旁支节点（node_id 100/101）是「重新生成」留下的，不在 main_chain_id 的祖先链上，**一条条目都不该产出**。
function makeFixture() {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
      model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
      title TEXT, main_chain_id INTEGER, shell_last_seen_index INTEGER DEFAULT 0, cogs_json TEXT,
      workspace_dirs TEXT, hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL,
      metadata TEXT, UNIQUE(session_id, node_id));
    CREATE TABLE tool_call_state (session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
      tool_call_json TEXT, tool_call_update_json TEXT, PRIMARY KEY (session_id, tool_call_id));
  `);

  // 一次 LLM 调用/一个工具节点。md 里的 metrics 缺省即 null（= 没结算的调用）。
  const chat = (role, content, offSec, opt = {}) => {
    const cm = { message_id: 'm-' + role + '-' + offSec, role, content };
    if (opt.tool_calls) cm.tool_calls = opt.tool_calls;
    if (opt.tool_call_id) cm.tool_call_id = opt.tool_call_id;
    if (opt.thinking) cm.thinking = { thinking: opt.thinking, signature: '' };
    cm.metadata = {
      num_tokens: null, is_user_input: role === 'user' ? true : null, request_id: null,
      metrics: opt.metrics || null, finish_reason: opt.finish || null,
      extensions: opt.ext || {}, created_at: isoAt(offSec),
      telemetry: { source: role, operation: 'unknown' },
    };
    if (opt.generation_model) cm.metadata.generation_model = opt.generation_model;
    return cm;
  };
  // ⚠️ created_at 一律写 1：故意与真实时间脱钩（守「列不可用」这条）
  const node = (sid, nid, parent, cm) =>
    insRow(db, 'message_nodes', { session_id: sid, node_id: nid, parent_node_id: parent, chat_message: JSON.stringify(cm), created_at: 1, metadata: null });

  const M = (t, o, i, cr, cc, ttft) => ({ ttft_ms: ttft, total_time_ms: t, input_tokens: i, output_tokens: o, cache_read_tokens: cr, cache_creation_tokens: cc });

  insRow(db, 'sessions', { id: SA, working_directory: 'F:\\proj\\demo', backend_type: 'windsurf', model: 'preset-model',
    agent_mode: 'default', created_at: BASE, last_activity_at: msAt(63), title: '查一下存储', main_chain_id: 13,
    cogs_json: null, workspace_dirs: null, hidden: 0, metadata: null });

  // 主线（0..13）
  node(SA, 0, null, chat('system', '<system_info>注入</system_info>', -5));
  node(SA, 1, 0, chat('user', '第一轮问题', 0));
  // 轮 1：调用结算过、但 finish_reason 不是 stop，随后被下一条 user 顶掉 ⇒ 打断（aborted，不算失败）
  node(SA, 2, 1, chat('assistant', '', 2, { metrics: M(500, 15, 500, 1000, null, 100), finish: 'tool_calls', generation_model: GM }));
  node(SA, 3, 2, chat('user', '第二轮问题', 20));
  // 轮 2：工具轮 —— 一次调用带 2 个工具（并行），工具节点逐个回填；第 2 个失败
  node(SA, 4, 3, chat('assistant', '', 21, {
    finish: 'tool_calls', generation_model: GM, metrics: M(500, 20, 1000, 200, 50, 100),
    tool_calls: [
      { id: 'call_a', name: 'grep', arguments: { pattern: 'foo', path: 'src' }, index: 0, kind: 'function' },
      { id: 'call_b', name: 'exec', arguments: { command: 'ls -la' }, index: 1, kind: 'function' },
    ],
  }));
  node(SA, 5, 4, chat('tool', 'src/a.ts:12: foo', 22, {
    tool_call_id: 'call_a',
    ext: { 'chisel/tool_result_meta': { success: true, kind: 'other' }, 'chisel/tool_call_timing': { duration_ms: 30 } },
  }));
  node(SA, 6, 5, chat('tool', 'boom: command failed', 23, {
    tool_call_id: 'call_b',
    ext: { 'chisel/tool_result_meta': { success: false, kind: 'other' }, 'chisel/tool_call_timing': { duration_ms: 70 } },
  }));
  node(SA, 7, 6, chat('assistant', '第二轮答案', 30, { finish: 'stop', generation_model: GM, metrics: M(900, 40, 1200, 300, 0, 200), thinking: '让我想想这里该怎么答' }));
  node(SA, 8, 7, chat('user', '第三轮问题', 40));
  // 轮 3：调用**一次都没结算**，随后被下一条 user 顶掉 ⇒ 失败（error），错误原文由 callsNote 带出
  node(SA, 9, 8, chat('assistant', '（半截回复）', 41, { finish: null }));
  node(SA, 10, 9, chat('user', '第四轮问题', 60));
  node(SA, 11, 10, chat('assistant', '第四轮答案', 61, { finish: 'stop', generation_model: GM, metrics: M(300, 10, 2000, 0, null, 50) }));
  node(SA, 12, 11, chat('system', '<additional_metadata>注入</additional_metadata>', 62));
  node(SA, 13, 12, chat('user', '', 63));   // 空 user 不开轮（改链尾，正好一起守到）

  // 旁支（不在 main_chain_id 的祖先链上）：整表扫会把它算成一整轮 —— 必须一条都不出
  node(SA, 100, 2, chat('user', '旁支问题（重新生成留下）', 20));
  node(SA, 101, 100, chat('assistant', '旁支答案', 21, { finish: 'stop', generation_model: GM, metrics: M(100, 1, 9999, 0, null, 10) }));

  // 第二个会话（hidden=1 —— 不按 hidden 过滤，静默丢数据比多一行更难查）
  insRow(db, 'sessions', { id: SB, working_directory: 'F:\\proj\\other', backend_type: 'windsurf', model: 'preset-model',
    agent_mode: 'default', created_at: msAt(120), last_activity_at: msAt(121), title: '第二个会话', main_chain_id: 1,
    cogs_json: null, workspace_dirs: null, hidden: 1, metadata: null });
  node(SB, 0, null, chat('user', '第二会话的问题', 120));
  node(SB, 1, 0, chat('assistant', '第二会话的答案', 121, { finish: 'stop', generation_model: GM, metrics: M(100, 5, 100, 0, 0, 10) }));

  // 空会话（main_chain_id 为 NULL）：不出条目
  insRow(db, 'sessions', { id: SC, working_directory: 'F:\\proj\\empty', backend_type: 'windsurf', model: 'preset-model',
    agent_mode: 'default', created_at: msAt(200), last_activity_at: msAt(200), title: '', main_chain_id: null,
    cogs_json: null, workspace_dirs: null, hidden: 0, metadata: null });

  // tool_call_state：解析器不读（只作嗅探判据），但真库有，摆一条防 schema 漂移
  insRow(db, 'tool_call_state', { session_id: SA, tool_call_id: 'call_a', tool_call_json: '{}', tool_call_update_json: '{"status":"completed"}' });
  db.close();
}

// WAL 增量：追加第 5 轮。写连接保持打开 —— 新行只落在 sessions.db-wal 里，主库本身不动（真库跑会话时就这样）。
// ⚠️ 真机同时会 UPDATE sessions.main_chain_id 指向新叶节点；不更新链就不会变，解析器也就看不到新轮。
function appendTurn5() {
  const db = new DatabaseSync(DB);
  const chat = (role, content, offSec, metrics, finish) => ({
    message_id: 'm-' + offSec, role, content,
    metadata: { num_tokens: null, is_user_input: role === 'user' ? true : null, request_id: null, metrics: metrics || null,
      finish_reason: finish || null, extensions: {}, created_at: isoAt(offSec), generation_model: 'swe-1-6-slow' },
  });
  insRow(db, 'message_nodes', { session_id: SA, node_id: 14, parent_node_id: 13,
    chat_message: JSON.stringify(chat('user', '第五轮问题', 80)), created_at: 1, metadata: null });
  insRow(db, 'message_nodes', { session_id: SA, node_id: 15, parent_node_id: 14,
    chat_message: JSON.stringify(chat('assistant', '第五轮答案', 81,
      { ttft_ms: 60, total_time_ms: 400, input_tokens: 3000, output_tokens: 5, cache_read_tokens: 100, cache_creation_tokens: 0 }, 'stop')),
    created_at: 1, metadata: null });
  db.prepare('UPDATE sessions SET main_chain_id = 15 WHERE id = ?').run(SA);
  return db;
}

function rmProfile() { fs.rmSync(HOME, { recursive: true, force: true }); fs.mkdirSync(HOME, { recursive: true }); }
function seedConfig(agents) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'),
    JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents }, null, 2));
}

let curChild = null;
let curBase = 'http://127.0.0.1:' + PORT;
async function boot() {
  const env = {
    ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
  };
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  curChild = child;
  const U = curBase;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(2500); // 首扫
  return U;
}
// 收服务：先请它自己退（走正常关停路径），再补一刀 kill —— 脚本中途抛异常时不留僵尸占住端口
// （僵尸会让下一次运行的 ping 命中「上一次那份进程」，诊断恒 absent，看着像解析器坏了）。
async function shutdown(U) {
  await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(900);
  try { process.kill(curChild.pid); } catch {}
}
const j = async (U, p) => (await fetch(U + p)).json();

try {
  console.log('被测服务：' + SRC);
  console.log('fixture 库：' + DB + '（临时新建，WAL。真实 %APPDATA%\\Devin 一个字节不碰）');
  // 上一次运行若崩在半路，端口上可能还挂着它的服务 —— 先请它退，别让本次 ping 命中别人
  await fetch(curBase + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(400);

  // ---- ① 自动发现 + 条目对账 ----
  console.log('\n① 自动发现（隔离 profile，零配置，只有 fixture 库）');
  rmProfile();
  makeFixture();
  let U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'devin');
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'devin 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 devin 这一行');
  check(!!row && row.kind === 'devindb', '认出来的 kind 是 devindb', row ? 'kind=' + row.kind : '');
  check(!!row && row.sessions && row.sessions.endsWith('sessions.db'), 'sessions 字段是 sessions.db 文件本身', row ? String(row.sessions) : '');

  let snap = await j(U, '/api/snapshot?agent=devin&limit=500&scan=1');
  const ents = snap.entries || [];
  const e1 = ents.find(e => String(e.preview).startsWith('第一轮问题'));
  const e2 = ents.find(e => String(e.preview).startsWith('第二轮问题'));
  const e3 = ents.find(e => String(e.preview).startsWith('第三轮问题'));
  const e4 = ents.find(e => String(e.preview).startsWith('第四轮问题'));
  const eB = ents.find(e => e.session === SB);
  check(ents.length === 5, '条目数 = 5（主会话 4 轮 + 第二会话 1 轮）', ents.length + ' 条');
  check(!!e1 && !!e2 && !!e3 && !!e4 && !!eB, '五轮都在（打断轮/工具轮/失败轮/正常轮/第二会话）');
  check(!ents.some(e => String(e.preview).includes('旁支')), '**旁支节点不进条目**（整表扫会把它算成额外一轮）');
  check(!ents.some(e => e.session === SC), 'main_chain_id 为 NULL 的空会话不出条目');

  // 时间口径钉：真库踩过的两个坑 —— (a) created_at 列整库同值、不可用（fixture 全写 1）；
  // (b) 真时间在 chat_message.metadata.created_at 里，是 ISO **纳秒**，不截到毫秒在部分运行时直接 NaN。
  check(ents.every(e => e.time > 1e12), '条目 time 是毫秒 epoch（不是 created_at 列的 1，也没被纳秒喂成 NaN/0）', String(ents[0]?.time));
  check(!!e1 && e1.time === msAt(0), '第 1 轮时间 = chat_message 里的 ISO 时间（纳秒截到毫秒）', 'time=' + e1?.time + ' 期望=' + msAt(0));
  check(!!e2 && e2.time === msAt(20) && !!e4 && e4.time === msAt(60), '逐轮时间各自取自本轮的 user 节点', 't2=' + e2?.time + ' t4=' + e4?.time);
  const ranged = await j(U, '/api/snapshot?agent=devin&limit=200&from=' + (BASE - 3600000) + '&to=' + (BASE + 7200000));
  check((ranged.entries || []).length === 5, '页面同款毫秒 from/to 区间能筛出全部条目', (ranged.entries || []).length + ' 条');

  if (e1) {
    check(e1.aborted === true && e1.status === 'ok', '打断轮（结算过但没等到 stop 就被顶掉）标 aborted、不算失败', 'aborted=' + e1.aborted + ' status=' + e1.status);
    check(e1.finished === true && e1.calls === 1 && e1.tools === 0, '打断轮仍算已结束、1 次调用 0 个工具', JSON.stringify({ fin: e1.finished, calls: e1.calls, tools: e1.tools }));
    check(e1.tin === 500 && e1.tout === 15 && e1.tcache === 1000, 'token 取 metrics：tin=input（**不含 cache**）、tcache=cache_read', JSON.stringify({ tin: e1.tin, tout: e1.tout, tcache: e1.tcache }));
    check(e1.ctxUsed === 1500, '上下文占用 = 最后一次调用的 input+cache_read+cache_creation（500+1000+0）', 'ctxUsed=' + e1.ctxUsed);
    check(e1.ctx === 0, '窗口容量源头没有 → ctx 恒 0（不编分母）', 'ctx=' + e1.ctx);
    check((e1.models || []).join(',') === GM, '模型取每次调用的 generation_model（覆盖会话行的 preset-model）', JSON.stringify(e1.models));
    check(e1.dur === 2000, '轮耗时 = 轮内最晚节点 − user 节点（毫秒）', 'dur=' + e1.dur);
    check(e1.name === '查一下存储' && e1.project === 'F:\\proj\\demo', '标题取 sessions.title、项目取 working_directory', JSON.stringify({ n: e1.name, p: e1.project }));
  }
  if (e2) {
    check(e2.calls === 2 && e2.tools === 2, '工具轮 = 2 次调用（中间 assistant + 收尾 assistant）、2 个工具（一次调用带俩）', JSON.stringify({ calls: e2.calls, tools: e2.tools }));
    check(e2.tin === 2200 && e2.tout === 60 && e2.tcache === 500, '两次调用 token 逐次累加（1000+1200 / 20+40 / 200+300）', JSON.stringify({ tin: e2.tin, tout: e2.tout, tcache: e2.tcache }));
    check(e2.ctxUsed === 1500, '上下文占用取轮内最后一次调用（1200+300+0，不是两次相加）', 'ctxUsed=' + e2.ctxUsed);
    check(JSON.stringify(e2.toolNames) === '{"grep":1,"exec":1}', '工具名去重计数直接可看', JSON.stringify(e2.toolNames));
    check(e2.dur === 10000, '轮耗时覆盖到收尾 assistant 节点', 'dur=' + e2.dur);
    // 逐工具失败**不把整轮染红**：跑错一条命令在 devin 里太常见
    check(e2.status === 'ok', '有工具失败但轮级 status 仍是 ok（不连坐）', 'status=' + e2.status);
  }
  if (e3) {
    check(e3.status === 'error', '失败轮（一次都没结算就被顶掉）标 error', 'status=' + e3.status);
    check(e3.tin === 0 && e3.calls === 1 && !e3.ctxUsed, '失败轮只留调用结构、不编 token 与上下文', JSON.stringify({ tin: e3.tin, calls: e3.calls, ctx: e3.ctxUsed }));
    check(e3.finished === true, '后面还有新轮 → 失败轮算已结束', String(e3.finished));
    check((e3.models || []).join(',') === 'preset-model', '没结算的调用没有 generation_model → 模型退回会话行', JSON.stringify(e3.models));
  }
  if (e4) {
    check(e4.status === 'ok' && e4.finished === true && e4.aborted === false, '正常收轮（finish_reason=stop）不标打断/失败', JSON.stringify({ s: e4.status, fin: e4.finished, ab: e4.aborted }));
    check(e4.tin === 2000 && e4.ctxUsed === 2000, '单次调用的轮：tin 与 ctxUsed 都等于该次 input（cache 全 0）', JSON.stringify({ tin: e4.tin, ctx: e4.ctxUsed }));
  }
  if (eB) {
    check(eB.name === '第二个会话' && (eB.models || []).join(',') === GM, '第二会话独立成条', JSON.stringify({ n: eB.name, m: eB.models }));
    check(eB.tin === 100 && eB.ctxUsed === 100, '第二会话 token 读得对', 'tin=' + eB.tin);
    check(eB.status === 'ok', 'hidden=1 的会话照常出条目（不按 hidden 过滤）');
  }

  // ---- ② session 列表 / 逐轮详情 ----
  console.log('\n② /api/sessions 与 /api/entry 详情');
  const sl = await j(U, '/api/sessions?agent=devin');
  const sA = (sl.sessions || []).find(s => s.key.includes(SA));
  const sB = (sl.sessions || []).find(s => s.key.includes(SB));
  check((sl.sessions || []).length === 2, '会话列表 2 个（空会话没有轮，不挂空行）', (sl.sessions || []).length + ' 个');
  check(!!sA && sA.turns === 4 && !!sA.hasTimeline, '主会话 4 轮、hasTimeline=true', sA ? 'turns=' + sA.turns + ' tl=' + sA.hasTimeline : '缺主会话');
  check(!!sB && sB.turns === 1, '第二会话独立成行', sB ? 'turns=' + sB.turns : '缺第二会话');

  if (e2) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(e2.id));
    check(det.user === '第二轮问题', '详情：用户输入是 user 节点正文', JSON.stringify(det.user));
    check(det.assistant === '第二轮答案', '详情：助手正文是轮内 assistant 节点正文', JSON.stringify(det.assistant));
    check(det.calls?.length === 2 && det.calls[0].tin === 1000 && det.calls[0].tcache === 200 && det.calls[1].tin === 1200, '详情：逐次调用各自带 token', JSON.stringify(det.calls?.map(c => c.tin)));
    check(det.calls?.[0]?.model === GM && det.calls?.[0]?.dur === 500 && det.calls?.[0]?.ttft === 100, '详情：调用耗时/首字延迟取 metrics（total_time_ms / ttft_ms）', JSON.stringify({ m: det.calls?.[0]?.model, dur: det.calls?.[0]?.dur, ttft: det.calls?.[0]?.ttft }));
    check(det.calls?.[0]?.finishReason === 'tool_calls', '详情：中间调用保留非 stop 的 finish_reason', JSON.stringify(det.calls?.[0]?.finishReason));
    check(det.tools?.length === 2 && det.tools[0].name === 'grep' && det.tools[1].name === 'exec', '详情：一次调用的两个工具都登记上', JSON.stringify(det.tools?.map(t => t.name)));
    check(String(det.tools?.[0]?.input).includes('"pattern"') && String(det.tools?.[0]?.input).includes('foo'), '详情：工具入参是对象 → 序列化成字符串（页面只认字符串）', String(det.tools?.[0]?.input).slice(0, 40));
    check(String(det.tools?.[1]?.output).includes('command failed') && det.tools[1].error === 'error', '详情：tool 节点按 tool_call_id 回填返回，失败的带 error', JSON.stringify({ o: String(det.tools?.[1]?.output).slice(0, 20), e: det.tools?.[1]?.error }));
    check(det.tools?.[0]?.error == null && det.tools[0].dur === 30 && det.tools[1].dur === 70, '详情：逐工具耗时取 chisel/tool_call_timing，正常工具不带 error', JSON.stringify({ d0: det.tools?.[0]?.dur, d1: det.tools?.[1]?.dur }));
    check(det.others?.length === 1 && det.others[0].type === 'thinking' && String(det.others[0].json).includes('让我想想'), '详情：thinking 归 others（不是正文）', JSON.stringify(det.others?.map(o => o.type)));
    const eks = (det.events || []).map(ev => ev.k);
    check(eks.includes('user') && eks.includes('llm') && eks.includes('call') && eks.includes('result') && eks.includes('end'), '事件流齐（user/llm/call/result/end）', eks.join(','));
    const llmEv = (det.events || []).find(ev => ev.k === 'llm');
    check(!!llmEv && llmEv.dur === 400 && llmEv.ttft === 100, '时间线：llm 拆成等待(ttft=100) + 解码(dur=total−ttft=400)', llmEv ? 'ttft=' + llmEv.ttft + ' dur=' + llmEv.dur : '');
    const resEv = (det.events || []).find(ev => ev.k === 'result' && ev.i === 1);
    check(!!resEv && resEv.dur === 70 && resEv.error === true, 'result 事件带耗时与失败标记（i 与 tools[] 同下标）', JSON.stringify(resEv && { dur: resEv.dur, err: resEv.error }));
    check(!det.callsNote, '打断轮不是失败 → 详情不带 callsNote', JSON.stringify(det.callsNote));
  }
  if (e3) {
    const det3 = await j(U, '/api/entry?id=' + encodeURIComponent(e3.id));
    check(String(det3.callsNote || '').includes('模型回复'), '失败轮详情带错误说明', JSON.stringify(String(det3.callsNote || '').slice(0, 50)));
  }
  if (e4) {
    const det4 = await j(U, '/api/entry?id=' + encodeURIComponent(e4.id));
    check(det4.user === '第四轮问题' && det4.assistant === '第四轮答案', '正常轮详情正文对（轮中间的 system 节点被跳过）', JSON.stringify({ u: det4.user, a: det4.assistant }));
  }

  // ---- ③ 锁定容错：已有数据后库被独占锁 —— 条目保留、服务不崩 ----
  console.log('\n③ 数据库被锁定（已有数据保留，不崩不掉条目）');
  const lk = new DatabaseSync(DB);
  lk.exec('PRAGMA journal_mode=DELETE');
  lk.exec('BEGIN EXCLUSIVE');
  snap = await j(U, '/api/snapshot?agent=devin&limit=500&scan=1');
  check((snap.entries || []).length === 5, '锁定期间条目保留旧数据', (snap.entries || []).length + ' 条');
  check((await fetch(U + '/api/ping')).ok, '锁定期间服务照常应答');
  lk.exec('ROLLBACK');
  lk.exec('PRAGMA journal_mode=WAL');
  lk.close();

  // ---- ④ WAL 增量：追加第 5 轮（数据只在 -wal 里），签名靠 wal 变化触发重解析 ----
  console.log('\n④ 增量刷新（WAL 追加一轮 + 改 main_chain_id → scan=1 → 多出一条且不重复）');
  const wr = appendTurn5();
  check(fs.existsSync(DB + '-wal'), '追加后 wal 文件存在（签名依据）');
  snap = await j(U, '/api/snapshot?agent=devin&limit=500&scan=1');
  let ids = (snap.entries || []).map(e => e.id);
  check(ids.length === 6, '增量后 6 条', ids.length + ' 条');
  check(new Set(ids).size === ids.length, '没有重复条目');
  const e5 = (snap.entries || []).find(e => String(e.preview).startsWith('第五轮问题'));
  check(!!e5 && e5.tin === 3000 && e5.ctxUsed === 3100, '新轮被扫出来且 token 正确（3000+100+0）', e5 ? 'tin=' + e5.tin + ' ctx=' + e5.ctxUsed : '缺第 5 轮');
  snap = await j(U, '/api/snapshot?agent=devin&limit=500&scan=1');
  check((snap.entries || []).length === 6, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  wr.close();
  await shutdown(U);

  // ---- ⑤ 锁定时冷启动：手工配置（跳过嗅探）+ 库被独占锁 → 0 条但诊断写明原因 ----
  console.log('\n⑤ 冷启动撞上锁定的库（诊断要说清原因，不是「格式细节对不上」）');
  const lk2 = new DatabaseSync(DB);
  lk2.exec('PRAGMA journal_mode=DELETE');
  lk2.exec('BEGIN EXCLUSIVE');
  seedConfig({ devin: { kind: 'devindb', sessions: DB, traces: null, builtin: false, enabled: true, source: 'manual' } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'devin');
  snap = await j(U, '/api/snapshot?agent=devin&limit=500&scan=1');
  console.log('   诊断行：' + JSON.stringify({ state: row?.state, note: row?.note }));
  check((snap.entries || []).length === 0, '锁定时 0 条', (snap.entries || []).length + ' 条');
  check(!!row && String(row.note || '').includes('读取失败'), '诊断里写明最近一次读取失败的原因', String(row?.note || '').slice(0, 60));
  await shutdown(U);
  lk2.exec('ROLLBACK');
  lk2.exec('PRAGMA journal_mode=WAL');
  lk2.close();

  // ---- ⑥ 数据库不存在 ----
  console.log('\n⑥ 数据库不存在（profile 里没有 Devin）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'devin');
  check(!!row && row.state === 'absent', '没有库时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 devin 行');
  check((await fetch(U + '/api/ping')).ok, '服务正常');
  await shutdown(U);
} catch (e) {
  failures++;
  console.error('\n脚本异常：' + (e && e.stack || e));
} finally {
  try { await fetch(curBase + '/api/shutdown', { method: 'POST' }); } catch {}
  try { process.kill(curChild.pid); } catch {}
  await sleep(300);
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
