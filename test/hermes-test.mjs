// hermes（Hermes Agent：%LOCALAPPDATA%\hermes\state.db）接入验收脚本。
// 与 zcode-sqlite-test / opencode-sqlite-test 同一套做法：隔离 USERPROFILE + 临时 fixture 库 + 起真服务对账。
//
//   node hermes-test.mjs                      # 默认测源码目录
//   node hermes-test.mjs <server.mjs 路径>     # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 %LOCALAPPDATA%\hermes：fixture 用 node:sqlite 在临时 profile 里现建（WAL，与真库一致），
//    外加一份手搓 logs/agent.log（逐次 token 的唯一来源）。覆盖：
//    失败轮（agent.log 的 failed-after-retries 行）/ 成功轮 / 工具轮（tool_calls↔tool 行回填）/
//    空 user、active=0、_compressed_summary、首条 user 之前的杂行 / title_generation 用量表不参与 /
//    子会话 ⤷ / 数据库独占锁容错 / WAL 增量 / agent.log 缺失退化（_usage_anchor 只摊尾轮）/ 库不存在。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14658;
const HOME = path.join(os.tmpdir(), 'hermes-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const HB = path.join(HOME, 'AppData', 'Local', 'hermes');   // Windows 原生 home（LOCALAPPDATA\hermes）
const DB = path.join(HB, 'state.db');
const LOG = path.join(HB, 'logs', 'agent.log');
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');
const T0 = 1789610000;      // 固定时间基准（epoch **秒**，与真库 timestamp REAL 同口径）
const T1 = T0 + 600;
const SA = '20260921_120000_aaaa';   // 会话 id 形如真库：YYYYMMDD_HHMMSS_xxxx（agent.log 行内标签要对上）
const SB = '20260921_130000_bbbb';

// agent.log 时间戳是**本地时区**，解析端按本地时间 parse —— 这里从 epoch 秒反推本地串，两边必然对上
function stamp(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())},000`;
}
const logLine = (sid, sec, msg) => `${stamp(sec)} INFO [${sid}] agent.conversation_loop: ${msg}\r\n`;  // 真库是 CRLF，必须照搬（LF 会让 \r 藏进行尾、正则恒不命中）

function insRow(db, t, row) {
  const ks = Object.keys(row);
  db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
}

// ---------------------------------------------------------------- fixture
// 表结构照抄真库（schema v30）里解析器用到的列；数据故意摆进所有要守的边界。
function makeFixture() {
  fs.mkdirSync(path.join(HB, 'logs'), { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, model TEXT, title TEXT,
      parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT,
      message_count INTEGER, tool_call_count INTEGER, api_call_count INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, billing_provider TEXT, cwd TEXT, model_config TEXT,
      archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
      content TEXT, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, timestamp REAL,
      finish_reason TEXT, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0,
      _compressed_summary INTEGER DEFAULT 0, token_count INTEGER);
    CREATE TABLE session_model_usage (session_id TEXT, task TEXT, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER);
    CREATE TABLE system_prompts (session_id TEXT, prompt TEXT);
  `);
  const ins = (t, row) => insRow(db, t, row);

  // —— 会话 A（主会话）：3 轮 —— 失败轮 / 纯文本轮 / 工具轮 ——
  ins('sessions', { id: SA, source: 'cli', model: 'nous/welcome', title: '查一下格式', parent_session_id: null,
    started_at: T0 - 5, ended_at: 0, end_reason: null, message_count: 8, tool_call_count: 1, api_call_count: 3,
    input_tokens: 6100, output_tokens: 75, cache_read_tokens: 1000, cache_write_tokens: 0, reasoning_tokens: 0,
    billing_provider: 'nous', cwd: 'F:\\proj\\demo',
    model_config: JSON.stringify({ model: 'nous/welcome', _usage_anchor: { prompt_tokens: 5000, completion_tokens: 10 } }),
    archived: 0, hidden: 0 });

  ins('messages', { session_id: SA, role: 'assistant', content: '（首条 user 之前的系统注入杂行）', timestamp: T0 - 5, active: 1 });
  // 轮 1：失败轮 —— assistant 行是合成的、finish_reason NULL；错误原文只在 agent.log
  ins('messages', { session_id: SA, role: 'user', content: '请求一', timestamp: T0, active: 1 });
  ins('messages', { session_id: SA, role: 'assistant', content: 'Your request was not processed due to an error.',
    timestamp: T0 + 2, active: 1, finish_reason: null });
  // 轮 2：纯文本成功轮（1 次调用，agent.log in=2000 cache=1000 → tin=1000 tcache=1000 ctxUsed=2000）
  ins('messages', { session_id: SA, role: 'user', content: 'hi', timestamp: T0 + 20, active: 1 });
  ins('messages', { session_id: SA, role: 'assistant', content: '你好！', timestamp: T0 + 21, active: 1, finish_reason: 'stop' });
  // 轮 3：工具轮（中间 assistant 带 tool_calls → tool 行回填 → 收尾 assistant stop；2 次调用）
  ins('messages', { session_id: SA, role: 'user', content: '看下当前目录有什么文件', timestamp: T0 + 40, active: 1 });
  ins('messages', { session_id: SA, role: 'assistant', content: '', timestamp: T0 + 41, active: 1,
    tool_calls: JSON.stringify([{ id: 'call_1', type: 'function', function: { name: 'terminal', arguments: '{"command": "ls"}' } }]),
    finish_reason: 'tool_calls' });
  ins('messages', { session_id: SA, role: 'tool', content: 'file1\nfile2', timestamp: T0 + 43, active: 1,
    tool_call_id: 'call_1', tool_name: 'terminal' });
  ins('messages', { session_id: SA, role: 'assistant', content: '看完了，有两个文件', timestamp: T0 + 44, active: 1, finish_reason: 'stop' });
  // 噪声三连：空 user 不开轮 / active=0（compaction 旧行）/ _compressed_summary（摘要伪装行）—— 都不许成轮
  ins('messages', { session_id: SA, role: 'user', content: '', timestamp: T0 + 50, active: 1 });
  ins('messages', { session_id: SA, role: 'assistant', content: '（被压缩掉的旧行）', timestamp: T0 + 51, active: 0, finish_reason: 'stop' });
  ins('messages', { session_id: SA, role: 'user', content: '（compaction 摘要注入）', timestamp: T0 + 52, active: 1, _compressed_summary: 1 });

  // —— 会话 B（子会话，parent=A）：1 轮 ——
  ins('sessions', { id: SB, source: 'cli', model: 'nous/welcome', title: '子任务调查', parent_session_id: SA,
    started_at: T1, ended_at: T1 + 10, end_reason: 'complete', message_count: 2, tool_call_count: 0, api_call_count: 0,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
    billing_provider: 'nous', cwd: 'F:\\proj\\demo', model_config: null, archived: 0, hidden: 0 });
  ins('messages', { session_id: SB, role: 'user', content: '调查存储', timestamp: T1, active: 1 });
  ins('messages', { session_id: SB, role: 'assistant', content: '结论在 state.db 里', timestamp: T1 + 5, active: 1, finish_reason: 'stop' });

  // —— 会话 C：只有 title_generation 用量行、没有 messages —— 不许产出任何条目（sessions 聚合不含辅助调用，
  //    usage 表根本不读；这条守的是「给标题调用建卡」的歪路）
  ins('sessions', { id: '20260921_140000_cccc', source: 'cli', model: 'nous/welcome', title: '', parent_session_id: null,
    started_at: T1 + 100, ended_at: 0, end_reason: null, message_count: 0, tool_call_count: 0, api_call_count: 1,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
    billing_provider: null, cwd: null, model_config: null, archived: 0, hidden: 0 });
  ins('session_model_usage', { session_id: '20260921_140000_cccc', task: 'title_generation', model: 'small/aux',
    input_tokens: 800, output_tokens: 12, cache_read_tokens: 0 });
  ins('session_model_usage', { session_id: SA, task: 'title_generation', model: 'small/aux',
    input_tokens: 900, output_tokens: 9, cache_read_tokens: 0 });
  db.close();

  // —— agent.log：逐次调用行 + 失败收尾行；#N 跨轮累加，标题调用不打这行 ——
  fs.writeFileSync(LOG,
    logLine(SA, T0 + 2, 'API call failed after 3 retries. Provider returned 401 unauthorized | provider=nous') +
    logLine(SB, T1 + 1, 'Turn started') +                                     // 非调用行，必须被忽略
    logLine(SA, T0 + 21, 'API call #1: model=Reka-X provider=nous in=2000 out=5 total=2005 latency=1.2s cache=1000/2000 (50%) id=gen-1 upstream=Reka-X') +
    logLine(SA, T0 + 41, 'API call #2: model=Reka-X provider=nous in=2100 out=30 total=2130 latency=2s cache=0/2100 (0%) id=gen-2 upstream=Reka-X') +
    logLine(SA, T0 + 44, 'API call #3: model=Reka-X provider=nous in=2200 out=40 total=2240 latency=1.5s cache=0/2200 (0%) id=gen-3 upstream=Reka-X') +
    logLine(SA, T0 + 45, 'Turn ended: reason=stop api_calls=2/3 tool_turns=1')
  );
}

// WAL 增量：第 4 轮。写连接保持打开 —— 新行只落在 state.db-wal 里，库文件本身不动（真库跑会话时就这样）
function appendTurn4() {
  const db = new DatabaseSync(DB);
  insRow(db, 'messages', { session_id: SA, role: 'user', content: '第四轮追加', timestamp: T0 + 100, active: 1 });
  insRow(db, 'messages', { session_id: SA, role: 'assistant', content: '好', timestamp: T0 + 101, active: 1, finish_reason: 'stop' });
  return db;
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
  delete env.HERMES_HOME;   // 上一轮真机可能设过 —— 隔离 profile 不能被它带偏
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
  console.log('fixture 库：' + DB + '（临时新建，WAL；辅源 agent.log 手搓。真实 %LOCALAPPDATA%\\hermes 一个字节不碰）');

  // ---- ① 自动发现 + 条目对账 ----
  console.log('\n① 自动发现（隔离 profile，零配置，只有 fixture 库 + agent.log）');
  rmProfile();
  makeFixture();
  let U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'hermes');
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'hermes 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 hermes 这一行');
  check(!!row && row.kind === 'hermes', '认出来的 kind 是 hermes', row ? 'kind=' + row.kind : '');
  check(!!row && row.sessions && row.sessions.endsWith('state.db'), 'sessions 字段是 state.db 文件本身', row ? String(row.sessions) : '');

  let snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  const ents = snap.entries || [];
  check(ents.length === 4, '条目数 = 4（主会话 3 轮 + 子会话 1 轮；噪声行/空 user/title_generation 不成轮）', ents.length + ' 条');
  const byKey = Object.fromEntries(ents.map(e => [e.id, e]));
  const e1 = ents.find(e => e.preview.startsWith('请求一'));
  const e2 = ents.find(e => e.preview === 'hi');
  const e3 = ents.find(e => e.preview.startsWith('看下当前目录'));
  const eB = ents.find(e => e.session === SB);
  check(!!e1 && !!e2 && !!e3 && !!eB, '四轮都在（失败轮/文本轮/工具轮/子会话轮）');
  check(!ents.some(e => e.session === '20260921_140000_cccc'), 'title_generation 会话不出条目');
  check(!ents.some(e => String(e.preview || '').includes('被压缩掉') || String(e.preview || '').includes('摘要注入')), 'active=0 与摘要行不进条目');
  // 时间口径钉：真库踩过的坑 —— DB timestamp 是 REAL 秒，直接塞进条目 time，
  // 页面按毫秒 from/to 一筛就恒空（侧栏有计数、列表 0 条）。fixture 用秒存库，正好复现。
  check(ents.every(e => e.time > 1e12), '条目 time 是毫秒 epoch（DB 的秒 ×1000 后出门）', ents[0] ? String(ents[0].time) : '');
  const ranged = await j(U, '/api/snapshot?agent=hermes&limit=200&from=' + Math.floor((T0 - 3600) * 1000) + '&to=' + Math.floor((T0 + 7200) * 1000));
  check((ranged.entries || []).length === 4, '页面同款毫秒 from/to 区间能筛出全部条目', (ranged.entries || []).length + ' 条');

  if (e2) {
    check(e2.tin === 1000 && e2.tout === 5 && e2.tcache === 1000, '第 2 轮 token 取 agent.log（in 含 cache → tin=in-cache）',
      'tin=' + e2.tin + ' tout=' + e2.tout + ' tcache=' + e2.tcache);
    check(e2.calls === 1 && e2.tools === 0, '第 2 轮 1 次调用 0 个工具', 'calls=' + e2.calls + ' tools=' + e2.tools);
    check(e2.ctxUsed === 2000, '第 2 轮上下文占用 = 最后一次调用的 in（含缓存）', 'ctxUsed=' + e2.ctxUsed);
    check((e2.models || []).join(',') === 'Reka-X', '模型名取日志里的真实模型（upstream 覆盖了预设名）', JSON.stringify(e2.models));
    check(e2.project === 'F:\\proj\\demo', '项目取 sessions.cwd', 'project=' + e2.project);
    check(e2.name === '查一下格式', '卡片名取 sessions.title', 'name=' + e2.name);
  }
  if (e1) {
    check(e1.status === 'error', '失败轮（assistant 行 finish_reason=NULL）标成 error', 'status=' + e1.status);
    check(e1.tin === 0 && e1.calls === 1, '失败轮调用只留结构、不编 token', 'tin=' + e1.tin + ' calls=' + e1.calls);
    check(e1.finished === true, '后面还有新轮 → 失败轮算已结束', String(e1.finished));
  }
  if (e3) {
    check(e3.calls === 2 && e3.tools === 1, '工具轮 = 中间调用 + 收尾调用共 2 次、1 个工具', 'calls=' + e3.calls + ' tools=' + e3.tools);
    check(e3.tin === 4300 && e3.tcache === 0, '两轮调用 token 累加', 'tin=' + e3.tin + ' tcache=' + e3.tcache);
    check(e3.ctxUsed === 2200, '上下文占用取轮内最后一次调用', 'ctxUsed=' + e3.ctxUsed);
    check(JSON.stringify(e3.toolNames) === '{"terminal":1}', '工具名去重计数直接可看', JSON.stringify(e3.toolNames));
  }
  if (eB) {
    check(eB.name === '⤷ 子任务调查', '子会话标题带 ⤷ 前缀（parent_session_id）', 'name=' + eB.name);
    check(eB.tin === 0 && (eB.models || []).join(',') === 'nous/welcome', '日志没有该会话的行 → 不编 token、模型退回会话行', JSON.stringify({ tin: eB.tin, models: eB.models }));
  }

  // ---- ② session 列表 / 逐轮详情 ----
  console.log('\n② /api/sessions 与 /api/entry 详情');
  const sl = await j(U, '/api/sessions?agent=hermes');
  const sA = (sl.sessions || []).find(s => s.key.includes(SA));
  const sB = (sl.sessions || []).find(s => s.key.includes(SB));
  check((sl.sessions || []).length === 2, '会话列表 2 个（title_generation 会话没有轮，不挂空行）', (sl.sessions || []).length + ' 个');
  check(!!sA && sA.turns === 3 && !!sA.hasTimeline, '主会话 3 轮、hasTimeline=true', sA ? 'turns=' + sA.turns + ' tl=' + sA.hasTimeline : '缺主会话');
  check(!!sB && sB.turns === 1, '子会话独立成行', sB ? 'turns=' + sB.turns : '缺子会话');

  if (e2) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(e2.id));
    check(det.user === 'hi', '详情：用户输入是 user 行正文', JSON.stringify(det.user));
    check(det.assistant === '你好！', '详情：助手正文是 assistant 行正文', JSON.stringify(det.assistant));
    check(det.calls?.[0]?.model === 'Reka-X' && det.calls[0].tin === 1000 && det.calls[0].tcache === 1000, '详情：逐次调用与 agent.log 一对一配对', JSON.stringify(det.calls?.[0] && { m: det.calls[0].model, tin: det.calls[0].tin }));
    check(det.calls?.[0]?.upstream === 'Reka-X' && det.calls[0].provider === 'nous', '详情：provider/upstream 带出（网关后真实模型）');
    check(det.calls?.[0]?.dur === 1200, '详情：调用耗时毫秒口径（日志 latency 1.2s → 1200）', 'dur=' + det.calls?.[0]?.dur);
    const eks = (det.events || []).map(ev => ev.k);
    check(eks.includes('user') && eks.includes('llm') && eks.includes('end'), '事件流齐（user/llm/end）', eks.join(','));
  }
  if (e3) {
    const det3 = await j(U, '/api/entry?id=' + encodeURIComponent(e3.id));
    check(det3.tools?.[0]?.name === 'terminal' && String(det3.tools[0].input).includes('ls') && String(det3.tools[0].output).includes('file1'), '详情：tool 行按 tool_call_id 回填出入参', JSON.stringify(det3.tools?.[0] && { n: det3.tools[0].name, o: String(det3.tools[0].output).slice(0, 8) }));
    check(det3.tools?.[0]?.dur === 2000, '详情：工具耗时毫秒口径 = tool 行时间 − 调用行时间', 'dur=' + det3.tools?.[0]?.dur);
    check(det3.calls?.[0]?.finishReason === 'tool_calls', '详情：中间调用保留非 stop 的 finish_reason', JSON.stringify(det3.calls?.[0]?.finishReason));
    const callEv = (det3.events || []).find(ev => ev.k === 'call');
    const resEv = (det3.events || []).find(ev => ev.k === 'result');
    check(!!callEv && callEv.name === 'terminal' && !!resEv && resEv.dur === 2000, 'call/result 事件在（i 与 tools[] 同下标）');
  }
  if (e1) {
    const det1 = await j(U, '/api/entry?id=' + encodeURIComponent(e1.id));
    check(String(det1.callsNote || '').includes('401'), '失败轮带 agent.log 里的错误原文', JSON.stringify(String(det1.callsNote || '').slice(0, 60)));
  }

  // ---- ③ 锁定容错：已有数据后库被独占锁 —— 条目保留、服务不崩 ----
  console.log('\n③ 数据库被锁定（已有数据保留，不崩不掉条目）');
  const lk = new DatabaseSync(DB);
  lk.exec('PRAGMA journal_mode=DELETE');
  lk.exec('BEGIN EXCLUSIVE');
  snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  check((snap.entries || []).length === 4, '锁定期间条目保留旧数据', (snap.entries || []).length + ' 条');
  check((await fetch(U + '/api/ping')).ok, '锁定期间服务照常应答');
  lk.exec('ROLLBACK');
  lk.exec('PRAGMA journal_mode=WAL');
  lk.close();

  // ---- ④ WAL 增量：追加第 4 轮（数据只在 -wal 里），签名靠 wal 变化触发重解析 ----
  console.log('\n④ 增量刷新（WAL 追加一轮 → scan=1 → 多出一条且不重复）');
  const wr = appendTurn4();
  check(fs.existsSync(DB + '-wal'), '追加后 wal 文件存在（签名依据）');
  snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  const ids = (snap.entries || []).map(e => e.id);
  check(ids.length === 5, '增量后 5 条', ids.length + ' 条');
  check(new Set(ids).size === ids.length, '没有重复条目');
  check((snap.entries || []).some(e => e.preview.startsWith('第四轮追加')), '新轮被扫出来');
  snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  check((snap.entries || []).length === 5, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  wr.close();

  // ---- ⑤ agent.log 滚掉：逐轮 token 退化，_usage_anchor 只摊给最后一轮 ----
  console.log('\n⑤ agent.log 缺失（日志滚动场景）：不编逐轮 token，锚点只兜尾轮');
  fs.rmSync(LOG);
  snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  const ents5 = snap.entries || [];
  check(ents5.length === 5, '条目数不变（正文全在 DB 里）', ents5.length + ' 条');
  const e2b = ents5.find(e => e.id === e2?.id);
  const e4b = ents5.find(e => e.preview.startsWith('第四轮追加'));
  check(!!e2b && e2b.tin === 0 && e2b.tcache === 0 && (e2b.models || []).join(',') === 'nous/welcome', '中间轮退回 DB 口径：0 token、模型取会话行', e2b ? 'tin=' + e2b.tin : '缺第 2 轮');
  check(!!e4b && e4b.ctxUsed === 5000, '_usage_anchor 只摊给该会话最后一轮（宁可缺，不摊假数）', e4b ? 'ctxUsed=' + e4b.ctxUsed : '缺尾轮');
  check(!!e2b && !e2b.ctxUsed, '其余轮上下文留空而不是复制锚点', e2b ? 'ctxUsed=' + e2b.ctxUsed : '');
  await shutdown(U);

  // ---- ⑥ 锁定时冷启动：手工配置（跳过嗅探）+ 库被独占锁 → 0 条但诊断写明原因 ----
  console.log('\n⑥ 冷启动撞上锁定的库（诊断要说清原因，不是「格式细节对不上」）');
  const lk2 = new DatabaseSync(DB);
  lk2.exec('PRAGMA journal_mode=DELETE');
  lk2.exec('BEGIN EXCLUSIVE');
  seedConfig({ hermes: { kind: 'hermes', sessions: DB, traces: null, builtin: false, enabled: true, source: 'manual' } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'hermes');
  snap = await j(U, '/api/snapshot?agent=hermes&limit=500&scan=1');
  console.log('   诊断行：' + JSON.stringify({ state: row?.state, note: row?.note }));
  check((snap.entries || []).length === 0, '锁定时 0 条', (snap.entries || []).length + ' 条');
  check(!!row && String(row.note || '').includes('读取失败'), '诊断里写明最近一次读取失败的原因', String(row?.note || '').slice(0, 60));
  await shutdown(U);
  lk2.exec('ROLLBACK');
  lk2.exec('PRAGMA journal_mode=WAL');
  lk2.close();

  // ---- ⑦ 数据库不存在 ----
  console.log('\n⑦ 数据库不存在（profile 里没有 hermes）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'hermes');
  check(!!row && row.state === 'absent', '没有库时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 hermes 行');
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
