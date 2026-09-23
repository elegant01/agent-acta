// zcode（ZCode CLI 的 ~/.zcode/cli/db/db.sqlite）接入验收脚本。
// 与 dsh-test / parser-rev-test 同一套做法：隔离 USERPROFILE + 临时 fixture 库 + 起真服务对账。
//
//   node zcode-sqlite-test.mjs                      # 默认测源码目录
//   node zcode-sqlite-test.mjs <server.mjs 路径>     # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 ~/.zcode：fixture 库是用 node:sqlite 在临时目录里现建的（WAL 模式，与真库一致），
//    覆盖：session 查询 / message↔part 关联 / 文本与未知 part / 损坏 JSON / tool_usage / model_usage /
//    多会话 / 子会话（parent_id）/ 增量刷新 / 数据库不存在 / 数据库被锁定 / WAL 读取。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14655;
const HOME = path.join(os.tmpdir(), 'zcode-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const DB_DIR = path.join(HOME, '.zcode', 'cli', 'db');
const DB = path.join(DB_DIR, 'db.sqlite');
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');
const T0 = 1789610000000; // 固定时间基准（epoch ms，与真库同一口径）

// ---------------------------------------------------------------- fixture 库
// 结构照抄真实 schema 里解析器用到的列（另带几个真实表有、但用不到的列，验「多出来的列不碍事」）。
// 数据故意摆进所有要守的边界：未知 part、损坏 JSON、只有 session_input 的用户输入、失败轮、子会话。
function makeFixture() {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT,
      slug TEXT, directory TEXT, path TEXT, title TEXT, version TEXT, share_url TEXT,
      time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER,
      task_type TEXT, title_source TEXT, title_message_id TEXT, time_title_updated INTEGER, trace_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER,
      data TEXT, sequence INTEGER);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER,
      time_updated INTEGER, data TEXT, sequence INTEGER);
    CREATE TABLE session_input (id TEXT PRIMARY KEY, session_id TEXT, kind TEXT, delivery TEXT, payload TEXT,
      admitted_sequence INTEGER, promoted_sequence INTEGER, promoted_message_id TEXT, status TEXT,
      status_reason TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE tool_usage (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, trace_id TEXT,
      tool_call_id TEXT, tool_name TEXT, status TEXT, started_at INTEGER, completed_at INTEGER,
      duration_ms INTEGER, exit_code INTEGER, stdout_bytes INTEGER, stderr_bytes INTEGER,
      error_type TEXT, error_code TEXT, error_message TEXT);
    CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
      parent_user_message_id TEXT, assistant_message_id TEXT, provider_id TEXT, model_id TEXT,
      status TEXT, started_at INTEGER, first_token_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
      time_to_first_token_ms INTEGER, finish_reason TEXT, tool_call_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
      error_type TEXT, error_code TEXT, error_message TEXT);
    CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, user_message_id TEXT, status TEXT,
      started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER,
      tool_call_count INTEGER, error_type TEXT, error_code TEXT, PRIMARY KEY (session_id, turn_id));
  `);
  // ⚠️ 显式列名插入：裸 VALUES 靠「对象键序 == 建表列序」，键序写岔了值就错列（踩过：sequence 列塞进了 data）
  const ins = (t, row) => {
    const ks = Object.keys(row);
    db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
  };

  // —— 主会话 S1 ——
  ins('session', { id: 'sess_main_1', project_id: null, workspace_id: null, parent_id: null, slug: null,
    directory: 'F:\\proj\\demo', path: 'F:\\proj\\demo', title: '主会话', version: '1', share_url: null,
    time_created: T0, time_updated: T0 + 12000, time_compacting: null, time_archived: null,
    task_type: 'interactive', title_source: null, title_message_id: null, time_title_updated: null, trace_id: null });

  // 第 1 轮：文本 part + 工具 part + 未知 part + 损坏 JSON + 推理 + step-finish
  ins('message', { id: 'u1', session_id: 'sess_main_1', time_created: T0 + 1000, time_updated: T0 + 1000, sequence: 0,
    data: JSON.stringify({ role: 'user', time: { created: T0 + 1000 } }) });
  ins('part', { id: 'p_u1', message_id: 'u1', session_id: 'sess_main_1', time_created: T0 + 1000, time_updated: T0 + 1000, sequence: 0,
    data: JSON.stringify({ type: 'text', text: '查一下日志格式' }) });
  ins('session_input', { id: 'si1', session_id: 'sess_main_1', kind: 'sendText', delivery: null,
    payload: JSON.stringify({ text: '查一下日志格式', intent: {} }), admitted_sequence: null, promoted_sequence: null,
    promoted_message_id: 'u1', status: 'promoted', status_reason: null, time_created: T0 + 999, time_updated: T0 + 1000 });
  ins('message', { id: 'a1', session_id: 'sess_main_1', time_created: T0 + 2000, time_updated: T0 + 8000, sequence: 1,
    data: JSON.stringify({ role: 'assistant', time: { created: T0 + 2000, completed: T0 + 8000 }, modelID: 'gpt-5.6-luna', providerID: 'prov1' }) });
  const a1parts = [
    ['p_a1_step', 0, { type: 'step-start' }],
    ['p_a1_tool', 1, { type: 'tool', callID: 'tc_1', tool: 'Bash', state: { status: 'completed', input: { command: 'ls' }, output: 'file1\nfile2' } }],
    ['p_a1_text', 2, { type: 'text', text: '查好了，格式如下' }],
    ['p_a1_reason', 3, { type: 'reasoning', text: '（思考过程）' }],
    ['p_a1_weird', 4, { type: 'mystery-event', payload: { x: 1 } }],
    ['p_a1_done', 6, { type: 'step-finish', reason: 'stop', tokens: { total: 1180, input: 1000, output: 180, reasoning: 0, cache: { read: 600, write: 0 } } }],
  ];
  for (const [id, seq, d] of a1parts) ins('part', { id, message_id: 'a1', session_id: 'sess_main_1', time_created: T0 + 2000 + seq * 100, time_updated: T0 + 2000 + seq * 100, sequence: seq, data: JSON.stringify(d) });
  // 损坏 JSON 的 part：不能拖垮整个会话，要作为结构化原文进 others
  ins('part', { id: 'p_a1_broken', message_id: 'a1', session_id: 'sess_main_1', time_created: T0 + 2500, time_updated: T0 + 2500, sequence: 5, data: '{broken json' });

  ins('model_usage', { id: 'mu1', session_id: 'sess_main_1', turn_id: 'turn_1', parent_user_message_id: 'u1', assistant_message_id: 'a1',
    provider_id: 'prov1', model_id: 'gpt-5.6-luna', status: 'completed', started_at: T0 + 2000, first_token_at: T0 + 3500,
    completed_at: T0 + 8000, duration_ms: 6000, time_to_first_token_ms: 1500, finish_reason: 'stop', tool_call_count: 1,
    input_tokens: 1000, output_tokens: 180, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 600,
    error_type: null, error_code: null, error_message: null });
  ins('tool_usage', { id: 'tu1', session_id: 'sess_main_1', turn_id: 'turn_1', trace_id: null, tool_call_id: 'tc_1',
    tool_name: 'Bash', status: 'completed', started_at: T0 + 2500, completed_at: T0 + 3000, duration_ms: 500,
    exit_code: 0, stdout_bytes: 12, stderr_bytes: 0, error_type: null, error_code: null, error_message: null });
  ins('turn_usage', { session_id: 'sess_main_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'completed',
    started_at: T0 + 1000, completed_at: T0 + 8000, duration_ms: 7000, time_to_first_token_ms: 2500,
    input_tokens: 1000, output_tokens: 180, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 600,
    tool_call_count: 1, error_type: null, error_code: null });

  // 第 2 轮：user 消息没有 text part（正文只在 session_input.conversationInputIntent），模型调用失败
  ins('message', { id: 'u2', session_id: 'sess_main_1', time_created: T0 + 10000, time_updated: T0 + 10000, sequence: 2,
    data: JSON.stringify({ role: 'user', time: { created: T0 + 10000 } }) });
  ins('session_input', { id: 'si2', session_id: 'sess_main_1', kind: 'sendText', delivery: null,
    payload: JSON.stringify({ conversationInputIntent: { text: '第二轮（仅 input）' } }), admitted_sequence: null, promoted_sequence: null,
    promoted_message_id: 'u2', status: 'promoted', status_reason: null, time_created: T0 + 9999, time_updated: T0 + 10000 });
  ins('message', { id: 'a2', session_id: 'sess_main_1', time_created: T0 + 11000, time_updated: T0 + 12000, sequence: 3,
    data: JSON.stringify({ role: 'assistant', time: { created: T0 + 11000, completed: T0 + 12000 },
      error: { name: 'AiSdkModelAdapterError', data: { message: 'Not found' } } }) });
  ins('model_usage', { id: 'mu2', session_id: 'sess_main_1', turn_id: 'turn_2', parent_user_message_id: 'u2', assistant_message_id: 'a2',
    provider_id: 'prov1', model_id: 'gpt-5.6-luna', status: 'error', started_at: T0 + 11000, first_token_at: null,
    completed_at: T0 + 12000, duration_ms: 1000, time_to_first_token_ms: null, finish_reason: null, tool_call_count: 0,
    input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    error_type: 'invalid_request', error_code: 'model_not_found', error_message: 'Not found' });
  ins('turn_usage', { session_id: 'sess_main_1', turn_id: 'turn_2', user_message_id: 'u2', status: 'error',
    started_at: T0 + 10000, completed_at: T0 + 12000, duration_ms: 2000, time_to_first_token_ms: null,
    input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    tool_call_count: 0, error_type: 'invalid_request', error_code: 'model_not_found' });

  // —— 子会话 S2（parent_id → 主会话）——
  ins('session', { id: 'sess_child_1', project_id: null, workspace_id: null, parent_id: 'sess_main_1', slug: null,
    directory: 'F:\\proj\\demo', path: 'F:\\proj\\demo', title: '子任务调查', version: '1', share_url: null,
    time_created: T0 + 20000, time_updated: T0 + 25000, time_compacting: null, time_archived: null,
    task_type: 'subagent_child', title_source: null, title_message_id: null, time_title_updated: null, trace_id: null });
  ins('message', { id: 'cu1', session_id: 'sess_child_1', time_created: T0 + 20000, time_updated: T0 + 20000, sequence: 0,
    data: JSON.stringify({ role: 'user', time: { created: T0 + 20000 } }) });
  ins('part', { id: 'p_cu1', message_id: 'cu1', session_id: 'sess_child_1', time_created: T0 + 20000, time_updated: T0 + 20000, sequence: 0,
    data: JSON.stringify({ type: 'text', text: '调查存储机制' }) });
  ins('message', { id: 'ca1', session_id: 'sess_child_1', time_created: T0 + 21000, time_updated: T0 + 25000, sequence: 1,
    data: JSON.stringify({ role: 'assistant', time: { created: T0 + 21000, completed: T0 + 25000 } }) });
  ins('part', { id: 'p_ca1', message_id: 'ca1', session_id: 'sess_child_1', time_created: T0 + 24000, time_updated: T0 + 24000, sequence: 0,
    data: JSON.stringify({ type: 'text', text: '调查结论：在 SQLite 里' }) });
  ins('model_usage', { id: 'cmu1', session_id: 'sess_child_1', turn_id: 'turn_c1', parent_user_message_id: 'cu1', assistant_message_id: 'ca1',
    provider_id: 'prov1', model_id: 'GLM-5.3', status: 'completed', started_at: T0 + 21000, first_token_at: T0 + 21500,
    completed_at: T0 + 25000, duration_ms: 4000, time_to_first_token_ms: 500, finish_reason: 'stop', tool_call_count: 0,
    input_tokens: 500, output_tokens: 50, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    error_type: null, error_code: null, error_message: null });
  ins('turn_usage', { session_id: 'sess_child_1', turn_id: 'turn_c1', user_message_id: 'cu1', status: 'completed',
    started_at: T0 + 20000, completed_at: T0 + 25000, duration_ms: 5000, time_to_first_token_ms: 1500,
    input_tokens: 500, output_tokens: 50, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    tool_call_count: 0, error_type: null, error_code: null });
  db.close();
}

// 增量场景：向正在跑的 fixture 库里追加第 3 轮。**写连接保持打开**（不 close）——
// 这样新数据只落在 db.sqlite-wal 里、库文件本身不动，正是要验的读取路径
// （签名必须靠 wal 文件的 {mtime,size} 变化触发；ZCode 自己跑会话时就是这个状态）。
function appendTurn3() {
  const db = new DatabaseSync(DB);   // 调用方负责 close
  const t3 = T0 + 30000;
  insRow(db, 'message', { id: 'u3', session_id: 'sess_main_1', time_created: t3, time_updated: t3, sequence: 4,
    data: JSON.stringify({ role: 'user', time: { created: t3 } }) });
  insRow(db, 'part', { id: 'p_u3', message_id: 'u3', session_id: 'sess_main_1', time_created: t3, time_updated: t3, sequence: 0,
    data: JSON.stringify({ type: 'text', text: '第三轮追加' }) });
  insRow(db, 'message', { id: 'a3', session_id: 'sess_main_1', time_created: t3 + 1000, time_updated: t3 + 3000, sequence: 5,
    data: JSON.stringify({ role: 'assistant', time: { created: t3 + 1000, completed: t3 + 3000 } }) });
  insRow(db, 'part', { id: 'p_a3', message_id: 'a3', session_id: 'sess_main_1', time_created: t3 + 2900, time_updated: t3 + 2900, sequence: 0,
    data: JSON.stringify({ type: 'text', text: '第三轮回复' }) });
  insRow(db, 'model_usage', { id: 'mu3', session_id: 'sess_main_1', turn_id: 'turn_3', parent_user_message_id: 'u3', assistant_message_id: 'a3',
    provider_id: 'prov1', model_id: 'gpt-5.6-luna', status: 'completed', started_at: t3 + 1000, first_token_at: t3 + 1500,
    completed_at: t3 + 3000, duration_ms: 2000, time_to_first_token_ms: 500, finish_reason: 'stop', tool_call_count: 0,
    input_tokens: 2000, output_tokens: 20, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500,
    error_type: null, error_code: null, error_message: null });
  insRow(db, 'turn_usage', { session_id: 'sess_main_1', turn_id: 'turn_3', user_message_id: 'u3', status: 'completed',
    started_at: t3, completed_at: t3 + 3000, duration_ms: 3000, time_to_first_token_ms: 1500,
    input_tokens: 2000, output_tokens: 20, reasoning_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 1500,
    tool_call_count: 0, error_type: null, error_code: null });
  return db;
}
function insRow(db, t, row) {
  const ks = Object.keys(row);
  db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
}

function rmProfile() { fs.rmSync(HOME, { recursive: true, force: true }); fs.mkdirSync(HOME, { recursive: true }); }
function seedConfig(agents) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'),
    JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents }, null, 2));
}

async function boot() {
  const env = {
    ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
  };
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(2500); // 首扫
  return U;
}
async function shutdown(U) { await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {}); await sleep(900); }
const j = async (U, p) => (await fetch(U + p)).json();

try {
  console.log('被测服务：' + SRC);
  console.log('fixture 库：' + DB + '（临时新建，WAL 模式；真实 ~/.zcode 一个字节不碰）');

  // ---- ① 自动发现 + 条目对账 ----
  console.log('\n① 自动发现（隔离 profile，零配置，只有 fixture 库）');
  rmProfile();
  makeFixture();
  let U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'zcode');
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'zcode 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 zcode 这一行');
  check(!!row && row.kind === 'zcode', '认出来的 kind 是 zcode', row ? 'kind=' + row.kind : '');
  check(!!row && row.sessions && row.sessions.endsWith('db.sqlite'), 'sessions 字段是数据库文件本身', row ? String(row.sessions) : '');

  let snap = await j(U, '/api/snapshot?agent=zcode&limit=500&scan=1');
  const ents = snap.entries || [];
  check(ents.length === 3, '条目数 = 3（主会话 2 轮 + 子会话 1 轮）', ents.length + ' 条');
  const byKey = Object.fromEntries(ents.map(e => [e.id, e]));
  const e1 = ents.find(e => e.preview.startsWith('查一下日志格式'));
  const e2 = ents.find(e => e.status === 'error');
  const e3 = ents.find(e => e.session === 'sess_child_1');
  check(!!e1 && !!e2 && !!e3, '三轮都在（含失败轮与子会话轮）');
  if (e1) {
    check(e1.tin === 1000 && e1.tout === 180 && e1.tcache === 600, '第 1 轮 token 取 turn_usage 轮级账',
      'tin=' + e1.tin + ' tout=' + e1.tout + ' tcache=' + e1.tcache);
    check(e1.calls === 1 && e1.tools === 1, '第 1 轮 1 次 LLM 调用 + 1 个工具', 'calls=' + e1.calls + ' tools=' + e1.tools);
    check(e1.dur === 7000, '第 1 轮耗时取 turn 起止', 'dur=' + e1.dur);
    check(e1.project === 'F:\\proj\\demo', '项目取 session.directory', 'project=' + e1.project);
    check((e1.models || []).join(',') === 'gpt-5.6-luna', '模型名来自 model_usage', JSON.stringify(e1.models));
    check(e1.ctxUsed === 1600, '上下文占用 = input + cache（最后一次调用）', 'ctxUsed=' + e1.ctxUsed);
  }
  if (e3) check(e3.name === '⤷ 子任务调查', '子会话标题带 ⤷ 前缀（parent_id）', 'name=' + e3.name);

  // ---- ② session 列表 / 逐轮详情 ----
  console.log('\n② /api/sessions 与 /api/entry 详情');
  const sl = await j(U, '/api/sessions?agent=zcode');
  const sMain = (sl.sessions || []).find(s => s.key.includes('sess_main_1'));
  const sChild = (sl.sessions || []).find(s => s.key.includes('sess_child_1'));
  check((sl.sessions || []).length === 2, '会话列表 2 个（多会话）', (sl.sessions || []).length + ' 个');
  check(!!sMain && sMain.turns === 2 && !!sMain.hasTimeline, '主会话 2 轮、hasTimeline=true', sMain ? 'turns=' + sMain.turns : '缺主会话');
  check(!!sChild && sChild.turns === 1, '子会话独立成行', sChild ? 'turns=' + sChild.turns : '缺子会话');

  if (e1) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(e1.id));
    check(det.user === '查一下日志格式', '详情：用户输入来自 text part', JSON.stringify(det.user));
    check(String(det.assistant || '').includes('查好了'), '详情：助手正文来自 assistant 的 text part');
    check(det.tools?.[0]?.name === 'Bash' && det.tools[0].dur === 500, '详情：工具带 tool_usage 的真实耗时',
      JSON.stringify(det.tools?.[0] ? { name: det.tools[0].name, dur: det.tools[0].dur } : null));
    check(String(det.tools?.[0]?.input || '').includes('ls') && String(det.tools?.[0]?.output || '').includes('file1'), '详情：工具入参/返回都在');
    check(det.calls?.[0]?.model === 'gpt-5.6-luna' && det.calls[0].tin === 1000, '详情：逐次调用明细来自 model_usage');
    check(String(det.calls?.[0]?.text || '').includes('查好了'), '详情：本次输出按 assistant_message_id 关联');
    const ots = (det.others || []).map(o => o.type);
    check(ots.includes('mystery-event'), '未知 part 类型保留进 others', JSON.stringify(ots));
    check(ots.includes('(损坏的 JSON)'), '损坏 JSON 的 part 保留进 others（且不拖垮会话）');
    check(ots.includes('reasoning') && ots.includes('step-finish'), '推理锚点与 step-finish 进 others');
    const eks = (det.events || []).map(ev => ev.k);
    check(eks.includes('user') && eks.includes('llm') && eks.includes('call') && eks.includes('result') && eks.includes('end'), '事件流齐（user/llm/call/result/end）', eks.join(','));
    const llmEv = (det.events || []).find(ev => ev.k === 'llm');
    check(llmEv && llmEv.ttft === 1500, 'llm 事件的 TTFT 取 first_token_at − started_at', llmEv ? 'ttft=' + llmEv.ttft : '没有 llm 事件');
    const resEv = (det.events || []).find(ev => ev.k === 'result');
    check(resEv && resEv.dur === 500, 'result 事件的 dur 取 tool_usage.duration_ms', resEv ? 'dur=' + resEv.dur : '没有 result 事件');
  }
  if (e2) {
    const det2 = await j(U, '/api/entry?id=' + encodeURIComponent(e2.id));
    check(det2.user === '第二轮（仅 input）', '用户输入兜底到 session_input.conversationInputIntent', JSON.stringify(det2.user));
    check(String(det2.callsNote || '').includes('Not found'), '失败轮带源头错误原文', JSON.stringify(det2.callsNote || ''));
    check(det2.calls?.[0]?.error === 'Not found', '失败的模型调用带 error', JSON.stringify(det2.calls?.[0]?.error));
  }

  // ---- ③ 锁定容错：服务已读到数据后库被独占锁，条目必须保留、服务不崩 ----
  console.log('\n③ 数据库被锁定（已有数据保留，不崩不掉条目）');
  const lk = new DatabaseSync(DB);
  lk.exec('PRAGMA journal_mode=DELETE');   // 退出 WAL 才能用排他锁挡住读者（WAL 下读者本来就不被挡）
  lk.exec('BEGIN EXCLUSIVE');
  snap = await j(U, '/api/snapshot?agent=zcode&limit=500&scan=1');
  check((snap.entries || []).length === 3, '锁定期间条目保留旧数据', (snap.entries || []).length + ' 条');
  check((await fetch(U + '/api/ping')).ok, '锁定期间服务照常应答');
  lk.exec('ROLLBACK');
  lk.exec('PRAGMA journal_mode=WAL');
  lk.close();

  // ---- ④ 增量刷新：WAL 追加第 3 轮，签名靠 wal 文件变化触发重解析 ----
  console.log('\n④ 增量刷新（WAL 追加一轮 → scan=1 → 多出一条且不重复）');
  const wr = appendTurn3();              // 写连接保持打开：数据在 wal 里，库文件本身不动
  check(fs.existsSync(DB + '-wal'), '追加后 wal 文件存在（签名依据）');
  snap = await j(U, '/api/snapshot?agent=zcode&limit=500&scan=1');
  const ids = (snap.entries || []).map(e => e.id);
  check(ids.length === 4, '增量后 4 条', ids.length + ' 条');
  check(new Set(ids).size === ids.length, '没有重复条目');
  check(ids.some(id => byKey[id] === undefined) && (snap.entries || []).some(e => e.preview.startsWith('第三轮追加')), '新轮被扫出来');
  // 再扫一次：签名不变 → 不重复灌
  snap = await j(U, '/api/snapshot?agent=zcode&limit=500&scan=1');
  check((snap.entries || []).length === 4, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  wr.close();
  await shutdown(U);

  // ---- ⑤ 锁定时冷启动：手工配置（跳过嗅探）+ 库被独占锁 → 0 条但诊断写明原因 ----
  console.log('\n⑤ 冷启动撞上锁定的库（诊断要说清原因，不是「格式细节对不上」）');
  const lk2 = new DatabaseSync(DB);
  lk2.exec('PRAGMA journal_mode=DELETE');
  lk2.exec('BEGIN EXCLUSIVE');
  seedConfig({ zcode: { kind: 'zcode', sessions: DB, traces: null, builtin: false, enabled: true, source: 'manual' } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'zcode');
  snap = await j(U, '/api/snapshot?agent=zcode&limit=500&scan=1');
  console.log('   诊断行：' + JSON.stringify({ state: row?.state, note: row?.note }));
  check((snap.entries || []).length === 0, '锁定时 0 条', (snap.entries || []).length + ' 条');
  check(!!row && String(row.note || '').includes('读取失败'), '诊断里写明最近一次读取失败的原因', String(row?.note || '').slice(0, 60));
  await shutdown(U);
  lk2.exec('ROLLBACK');
  lk2.exec('PRAGMA journal_mode=WAL');
  lk2.close();

  // ---- ⑥ 数据库不存在 ----
  console.log('\n⑥ 数据库不存在（profile 里没有 .zcode）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'zcode');
  check(!!row && row.state === 'absent', '没有库时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 zcode 行');
  check((await fetch(U + '/api/ping')).ok, '服务正常');
  await shutdown(U);
} catch (e) {
  failures++;
  console.error('\n脚本异常：' + (e && e.stack || e));
} finally {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
