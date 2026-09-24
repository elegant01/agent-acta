// KiloCode（Kilo CLI：~/.local/share/kilo/kilo.db，明文 SQLite + WAL）接入验收脚本。
// 与 opencode-sqlite-test / zcode-sqlite-test / mimocode-test 同一套做法：隔离 USERPROFILE + 临时 fixture 库 + 起真服务对账。
//
//   node kilo-test.mjs                       # 默认测源码目录
//   node kilo-test.mjs <agent-acta-server.mjs 路径>   # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 ~/.local/share/kilo：fixture 库是用 node:sqlite 在临时目录里现建的（WAL 模式，与真库一致）。
// 覆盖：
//   ⓪ 发现层判据 —— 5 种路径形态、与 opencode 的**双向互斥**，以及 session_context_epoch 那个实测陷阱
//      （那张表在真 opencode.db 里也有，误当 kilo 独有会让 opencode 被抢走；本机真库踩到过）。
//   ① 自动发现 + 条目对账（轮级 token / 调用数 / 工具数 / 上下文占用 / 项目 / 会话名 / 模型 / finished）
//   ② /api/sessions 与 /api/entry 详情（用户输入、助手正文、工具耗时、逐次调用、事件流、others）
//   ③ 数据库被独占锁定：已有条目保留、服务不崩
//   ④ WAL 增量：库文件一个字节不动、靠 wal 签名触发重解析且不重复
//   ⑤ 冷启动撞上锁定的库：0 条但诊断写明原因
//   ⑥ 两家库同时在（本机真实情形）：kilo 与 opencode 各自认对、条目不混、id 前缀不撞
//   ⑦ 没装 KiloCode：诊断报「未安装」而不是误注册
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14654;
const HOME = path.join(os.tmpdir(), 'kilo-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const DB_DIR = path.join(HOME, '.local', 'share', 'kilo');
const DB = path.join(DB_DIR, 'kilo.db');
const OC_DIR = path.join(HOME, '.local', 'share', 'opencode');
const OC_DB = path.join(OC_DIR, 'opencode.db');
const T0 = 1790216982863; // 固定时间基准（epoch ms，取真实样本同一量级）
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

// ---------------------------------------------------------------- fixture 库
// 建表**照真实库**来。⚠️ 关键：真 kilo.db 同时具备 opencode 家族那五张表
// （session/message/part/event/event_sequence）**以及**自己的 kilo_board / kilo_board_message；
// 只建后者或不建前者都会让 ⓪ 的互斥断言变成假绿（判据短路，而不是真的认对了）。
function makeFixture() {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, sandboxes TEXT NOT NULL, commands TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT,
      slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, version TEXT NOT NULL,
      share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,
      summary_diffs TEXT, metadata TEXT, cost REAL DEFAULT 0 NOT NULL,
      tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL,
      tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_write INTEGER DEFAULT 0 NOT NULL, revert TEXT, permission TEXT, agent TEXT, model TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_compacting INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, owner_id TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL, seq INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE kilo_board (root_session_id TEXT PRIMARY KEY, objective TEXT NOT NULL, objective_message_id TEXT,
      next_seq INTEGER NOT NULL, cleared_seq INTEGER NOT NULL, message_count INTEGER NOT NULL,
      message_bytes INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE kilo_board_message (id TEXT PRIMARY KEY, board_root_session_id TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, sender_session_id TEXT NOT NULL, recipient TEXT NOT NULL, type TEXT NOT NULL,
      body TEXT NOT NULL, reply_to TEXT, source_message_id TEXT NOT NULL, source_call_id TEXT NOT NULL);
  `);
  // ⚠️ 显式列名插入：裸 VALUES 靠「对象键序 == 建表列序」，键序写岔了值就错列
  const ins = (t, row) => {
    const ks = Object.keys(row);
    db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
  };
  const sess = (id, parent, dir, title, t0) => ins('session', {
    id, project_id: 'global', workspace_id: null, parent_id: parent, slug: id.slice(4, 14),
    directory: dir, path: dir.replace(/[\\/]/g, '/').replace(/^[A-Za-z]:/, ''), title, version: '7.7.9',
    share_url: null, summary_additions: 0, summary_deletions: 0, summary_files: 0, summary_diffs: null,
    metadata: null, cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0,
    tokens_cache_read: 0, tokens_cache_write: 0, revert: null, permission: null, agent: 'code', model: null,
    time_created: t0, time_updated: t0 + 5000, time_compacting: null, time_archived: null,
  });
  const msg = (id, sid, t0, t1, data) => ins('message', { id, session_id: sid, time_created: t0, time_updated: t1, data: JSON.stringify(data) });
  const part = (id, mid, sid, t0, data) => ins('part', { id, message_id: mid, session_id: sid, time_created: t0, time_updated: t0, data: typeof data === 'string' ? data : JSON.stringify(data) });

  ins('project', { id: 'global', worktree: '/', vcs: null, name: null, time_created: T0, time_updated: T0, sandboxes: '[]', commands: null });

  // —— 主会话 S1 —— 形态照真实样本：一次提问 → 多个 assistant message（多步工具循环），
  // 每条 message.data.tokens 是**该次调用**的用量（input 逐条递增是上下文在长，不是累计）
  sess('ses_kilo_1', null, 'C:\\Users\\demo', 'New session - 2026-09-24', T0);

  // 第 1 轮：两次 assistant 调用 + 两个工具 + 未知 part + 损坏 JSON
  msg('u1', 'ses_kilo_1', T0 + 1000, T0 + 1000, { role: 'user', time: { created: T0 + 1000 }, agent: 'code', model: { providerID: 'kilo', modelID: 'kilo-auto/free' }, summary: { diffs: [] } });
  part('p_u1', 'u1', 'ses_kilo_1', T0 + 1000, { type: 'text', text: '查一下日志格式' });
  part('p_a1_step', 'a1', 'ses_kilo_1', T0 + 2000, { type: 'step-start' });
  part('p_a1_reason', 'a1', 'ses_kilo_1', T0 + 2500, { type: 'reasoning', text: '（思考过程）', time: { start: T0 + 2500, end: T0 + 3000 } });
  part('p_a1_tool', 'a1', 'ses_kilo_1', T0 + 3500, {
    type: 'tool', tool: 'bash', callID: 'tc_1',
    state: { status: 'completed', input: { command: 'ls' }, output: 'file1\nfile2', metadata: { exit: 0 }, time: { start: T0 + 3500, end: T0 + 5000 } },
  });
  part('p_a1_text', 'a1', 'ses_kilo_1', T0 + 5200, { type: 'text', text: '查好了，格式如下', time: { start: T0 + 5200, end: T0 + 6000 } });
  part('p_a1_done', 'a1', 'ses_kilo_1', T0 + 6000, { type: 'step-finish', reason: 'stop', cost: 0, tokens: { total: 1180, input: 1000, output: 180, reasoning: 0, cache: { read: 600, write: 0 } }, model: { providerID: 'kilo', modelID: 'nex-agi/nex-n2.5-pro:free' } });
  msg('a1', 'ses_kilo_1', T0 + 2000, T0 + 6000, {
    role: 'assistant', parentID: 'u1', mode: 'code', agent: 'code', path: { cwd: 'C:\\Users\\demo', root: '/' },
    cost: 0, tokens: { total: 1180, input: 1000, output: 180, reasoning: 0, cache: { write: 0, read: 600 } },
    modelID: 'nex-agi/nex-n2.5-pro:free', providerID: 'kilo', time: { created: T0 + 2000, completed: T0 + 6000 }, finish: 'stop',
  });
  msg('a2', 'ses_kilo_1', T0 + 6500, T0 + 8000, {
    role: 'assistant', parentID: 'u1', mode: 'code', agent: 'code', cost: 0,
    tokens: { total: 1620, input: 1000, output: 20, reasoning: 0, cache: { write: 0, read: 600 } },
    modelID: 'nex-agi/nex-n2.5-pro:free', providerID: 'kilo', time: { created: T0 + 6500, completed: T0 + 8000 }, finish: 'stop',
  });
  part('p_a2_text', 'a2', 'ses_kilo_1', T0 + 7500, { type: 'text', text: '补充一句。', time: { start: T0 + 7500, end: T0 + 7900 } });
  // 没有 callID 的 tool part：不能因为「解析 part」与「归调用」两处各跑一遍而重复登记
  part('p_a2_tool2', 'a2', 'ses_kilo_1', T0 + 7700, {
    type: 'tool', tool: 'read',
    state: { status: 'completed', input: { filePath: 'a.ts' }, output: 'contents', time: { start: T0 + 7700, end: T0 + 8000 } },
  });
  part('p_a2_weird', 'a2', 'ses_kilo_1', T0 + 8000, { type: 'mystery-event', payload: { x: 1 } });
  part('p_a2_broken', 'a2', 'ses_kilo_1', T0 + 8100, '{broken json');

  // 第 2 轮：模型调用失败（源头把错误挂在 message 上）
  msg('u2', 'ses_kilo_1', T0 + 10000, T0 + 10000, { role: 'user', time: { created: T0 + 10000 }, agent: 'code', summary: { diffs: [] } });
  part('p_u2', 'u2', 'ses_kilo_1', T0 + 10000, { type: 'text', text: '第二轮问题' });
  msg('a3', 'ses_kilo_1', T0 + 11000, T0 + 12000, {
    role: 'assistant', parentID: 'u2', mode: 'code', agent: 'code', cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: 'nex-agi/nex-n2.5-pro:free', providerID: 'kilo', time: { created: T0 + 11000 }, finish: 'error',
    error: { name: 'ProviderError', data: { message: 'Not found' } },
  });

  // 空轮（打开了没说话）：只有 user 消息、没有任何 part 与 assistant → 不该灌条目
  msg('u_empty', 'ses_kilo_1', T0 + 13000, T0 + 13000, { role: 'user', time: { created: T0 + 13000 } });

  // —— 子会话 S2（parent_id → 主会话）——
  sess('ses_kilo_child', 'ses_kilo_1', 'C:\\Users\\demo\\sub', '子任务调查', T0 + 20000);
  msg('cu1', 'ses_kilo_child', T0 + 20000, T0 + 20000, { role: 'user', time: { created: T0 + 20000 } });
  part('p_cu1', 'cu1', 'ses_kilo_child', T0 + 20000, { type: 'text', text: '调查存储机制' });
  msg('ca1', 'ses_kilo_child', T0 + 21000, T0 + 25000, {
    role: 'assistant', parentID: 'cu1', mode: 'code', agent: 'code', cost: 0,
    tokens: { total: 600, input: 500, output: 50, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: 'kilo-auto/free', providerID: 'kilo', time: { created: T0 + 21000, completed: T0 + 25000 }, finish: 'stop',
  });
  part('p_ca1', 'ca1', 'ses_kilo_child', T0 + 24000, { type: 'text', text: '调查结论：在 SQLite 里', time: { start: T0 + 24000, end: T0 + 24500 } });

  // kilo 自家扩展表：真实库里有这个 board（objective='hi'），存一条证明「有这表也不影响解析」
  ins('kilo_board', {
    root_session_id: 'ses_kilo_1', objective: 'hi', objective_message_id: 'u1', next_seq: 1, cleared_seq: 0,
    message_count: 0, message_bytes: 0, time_created: T0, time_updated: T0,
  });

  // 事件投影（真实库里是同一份状态的事件流；解析器不该把它当第二条数据源重复计数）
  ins('event_sequence', { aggregate_id: 'ses_kilo_1', seq: 3, owner_id: null });
  ins('event', { id: 'evt_1', aggregate_id: 'ses_kilo_1', seq: 0, type: 'session.created.1', data: JSON.stringify({ sessionID: 'ses_kilo_1' }) });
  ins('event', { id: 'evt_2', aggregate_id: 'ses_kilo_1', seq: 1, type: 'message.updated.1', data: JSON.stringify({ sessionID: 'ses_kilo_1' }) });
  db.close();
}

// 一个**真 opencode 形状**的库：同样五张表，也带 session_context_epoch
// ⚠️ 这张表是关键回归点 —— 它在真 opencode.db 里也存在，误当 kilo 独有会让 opencode 被 kiloDbVerify 认走，
// 而 sniffBase 里 kilo 又排在 opencode 前面 → 真 opencode 被静默抢走（本机真库实测踩到，故单列断言）。
function makeOpencodeFixture() {
  fs.mkdirSync(OC_DIR, { recursive: true });
  const db = new DatabaseSync(OC_DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, path TEXT,
      title TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT, seq INTEGER, type TEXT, data TEXT);
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER, owner_id TEXT);
    CREATE TABLE session_context_epoch (session_id TEXT PRIMARY KEY, baseline TEXT, snapshot TEXT);
    CREATE TABLE credential (id TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE project_directory (project_id TEXT PRIMARY KEY, directory TEXT);
  `);
  db.prepare('INSERT INTO session (id,project_id,directory,title,time_created,time_updated) VALUES (?,?,?,?,?,?)')
    .run('ses_oc_1', 'global', 'F:\\proj\\oc', 'opencode 会话', T0, T0 + 1000);
  // 也放一轮内容：⑦ 要验证两家**同时有数据**时各认各的、id 前缀不撞
  // ⚠️ 列要按真库给全（message/part 都有 time_updated）：解析器的 SELECT 是显式列名，
  // 少一列查询就整体报错、被 || [] 吞成「没有消息」→ 静默 0 条（这里踩到过，别删 time_updated）。
  const om = (id, t, data) => db.prepare('INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)')
    .run(id, 'ses_oc_1', t, t, JSON.stringify(data));
  om('ocu1', T0 + 1000, { role: 'user', time: { created: T0 + 1000 } });
  db.prepare('INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)')
    .run('ocp_u1', 'ocu1', 'ses_oc_1', T0 + 1000, T0 + 1000, JSON.stringify({ type: 'text', text: '这是 opencode 的轮' }));
  om('oca1', T0 + 2000, {
    role: 'assistant', parentID: 'ocu1', modelID: 'big-pickle', providerID: 'opencode',
    tokens: { total: 100, input: 80, output: 20, reasoning: 0, cache: { write: 0, read: 0 } },
    time: { created: T0 + 2000, completed: T0 + 3000 }, finish: 'stop',
  });
  db.close();
}

// 增量场景：向正在跑的 fixture 库里追加第 3 轮。**写连接保持打开**（不 close）——
// 这样新数据只落在 kilo.db-wal 里、库文件本身不动，正是要验的读取路径。
function appendTurn3() {
  const db = new DatabaseSync(DB);
  const t3 = T0 + 30000;
  const rows = [
    ['message', { id: 'u3', session_id: 'ses_kilo_1', time_created: t3, time_updated: t3, data: JSON.stringify({ role: 'user', time: { created: t3 } }) }],
    ['part', { id: 'p_u3', message_id: 'u3', session_id: 'ses_kilo_1', time_created: t3, time_updated: t3, data: JSON.stringify({ type: 'text', text: '第三轮追加' }) }],
    ['message', { id: 'a4', session_id: 'ses_kilo_1', time_created: t3 + 1000, time_updated: t3 + 3000, data: JSON.stringify({
      role: 'assistant', parentID: 'u3', modelID: 'nex-agi/nex-n2.5-pro:free', providerID: 'kilo',
      tokens: { total: 2020, input: 2000, output: 20, reasoning: 0, cache: { write: 0, read: 1500 } },
      time: { created: t3 + 1000, completed: t3 + 3000 }, finish: 'stop' }) }],
    ['part', { id: 'p_a4', message_id: 'a4', session_id: 'ses_kilo_1', time_created: t3 + 2900, time_updated: t3 + 2900, data: JSON.stringify({ type: 'text', text: '第三轮回复', time: { start: t3 + 2900, end: t3 + 2950 } }) }],
  ];
  for (const [t, row] of rows) {
    const ks = Object.keys(row);
    db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
  }
  return db;
}

// 「叫 kilo.db 但不是 kilo 的库」：有 session/message/part，但没有 kilo 独有表
function makePlainSqlite() {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `);
  db.prepare('INSERT INTO session (id,title) VALUES (?,?)').run('s1', '不是 kilo');
  db.close();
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
const prevOf = (e) => String(e && e.preview || '');
let U = null;

try {
  console.log('被测服务：' + SRC);
  console.log('fixture 库：' + DB + '（临时新建，WAL 模式；真实 ~/.local/share/kilo 一个字节不碰）');

  // ---- 发现层纯函数（不起服务也能验）：判据与 opencode 双向互斥 ----
  console.log('\n⓪ 发现层判据（内容认库 + 与 opencode 双向互不误认）');
  const disc = await import(pathToFileURL(path.join(path.dirname(SRC), 'parsers', 'discovery.mjs')).href);
  rmProfile();
  makeFixture();
  const forms = [DB, DB_DIR, path.join(HOME, '.local', 'share'), path.join(HOME, '.local'), HOME];
  check(forms.every(b => disc.kiloDbFile(b) === DB), '手工添加的 5 种路径形态都认到 kilo.db',
    forms.map(b => (disc.kiloDbFile(b) ? 'ok' : 'miss')).join(','));
  check(disc.sniffBase(DB_DIR)?.kind === 'kilo', 'sniffBase 把数据根认成 kind=kilo', JSON.stringify(disc.sniffBase(DB_DIR)));
  check(disc.candidateBases('kilo').some(p => p.endsWith(path.join('.local', 'share', 'kilo'))),
    '候选根包含 XDG 的 ~/.local/share/kilo', JSON.stringify(disc.candidateBases('kilo')));
  // 反向一：kilo 的库不能被 opencode 判据认走（两家都有那五张表，靠 kilo 独有表区分）
  check(disc.opencodeDbVerify(DB) === false, 'kilo 形状的库不会被 opencode 判据认走');
  check(disc.sniffBase(DB_DIR)?.kind !== 'opencode', 'sniffBase 也不会把它交给 opencode');
  // 反向二（本机实测踩到的坑）：opencode 的库不能被 kilo 判据认走 —— 真 opencode.db 同样有 session_context_epoch
  makeOpencodeFixture();
  check(disc.opencodeDbVerify(OC_DB) === true, 'opencode 形状的库仍归 opencode 判据（没被 kilo 挤掉）');
  check(disc.kiloDbVerify(OC_DB) === false, 'opencode 形状的库不会被 kilo 判据认走（session_context_epoch 不算 kilo 独有）');
  check(disc.sniffBase(OC_DIR)?.kind === 'opencode', 'sniffBase 把 opencode 根认成 kind=opencode', JSON.stringify(disc.sniffBase(OC_DIR)));
  fs.rmSync(OC_DIR, { recursive: true, force: true });

  // ---- ① 自动发现 + 条目对账 ----
  console.log('\n① 自动发现（隔离 profile，零配置，只有 fixture 库）');
  rmProfile();
  makeFixture();
  U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'kilo');
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'kilo 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 kilo 这一行');
  check(!!row && row.kind === 'kilo', '认出来的 kind 是 kilo', row ? 'kind=' + row.kind : '');
  check(!!row && String(row.sessions).endsWith('kilo.db'), 'sessions 字段是数据库文件本身', String(row?.sessions));

  let snap = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  const ents = snap.entries || [];
  check(ents.length === 3, '条目数 = 3（主会话 2 轮 + 子会话 1 轮；空轮没进来）', ents.length + ' 条');
  check(ents.every(e => String(e.id).startsWith('kl#')), '条目 id 前缀是 kilo 自己的（kl#，不与 oc# 撞）', String(ents[0]?.id).slice(0, 12));
  const e1 = ents.find(e => prevOf(e).startsWith('查一下日志格式'));
  const e2 = ents.find(e => e.status === 'error');
  const e3 = ents.find(e => e.session === 'ses_kilo_child');
  check(!!e1 && !!e2 && !!e3, '三轮都在（含失败轮与子会话轮）');
  if (e1) {
    check(e1.tin === 2000 && e1.tout === 200 && e1.tcache === 1200,
      '轮级 token = 两次调用求和（tin=1000+1000 / tout=180+20 / tcache=600+600）', 'tin=' + e1.tin + ' tout=' + e1.tout + ' tcache=' + e1.tcache);
    check(e1.calls === 2 && e1.tools === 2, '2 次 LLM 调用 + 2 个工具（含一个没有 callID 的，不重复登记）', 'calls=' + e1.calls + ' tools=' + e1.tools);
    check(e1.ctxUsed === 1600, '上下文占用 = 最后一次调用的 input + cache（不是两次求和 3200）', 'ctxUsed=' + e1.ctxUsed);
    check(e1.dur === 7000, '轮耗时取首末消息的真实起止', 'dur=' + e1.dur);
    check(e1.project === 'C:\\Users\\demo', '项目取 session.directory', 'project=' + e1.project);
    check(e1.name === 'New session - 2026-09-24', '会话名取 session.title', 'name=' + e1.name);
    check((e1.models || []).join(',') === 'nex-agi/nex-n2.5-pro:free', '模型名来自 assistant message.modelID', JSON.stringify(e1.models));
    check(e1.toolNames?.bash === 1 && e1.toolNames?.read === 1, '工具名计数（卡片层摘要）', JSON.stringify(e1.toolNames));
    check(e1.finished === true, '收尾的轮标 finished');
  }
  if (e2) check(String(e2.preview).startsWith('第二轮问题'), '失败轮仍出卡片且预览为用户输入', prevOf(e2).slice(0, 20));
  if (e3) check(e3.name === '⤷ 子任务调查', '子会话标题带 ⤷ 前缀（parent_id）', 'name=' + e3.name);

  // ---- ② 会话列表 / 逐轮详情 ----
  console.log('\n② /api/sessions 与 /api/entry 详情');
  const sl = await j(U, '/api/sessions?agent=kilo');
  const sMain = (sl.sessions || []).find(s => s.key.includes('ses_kilo_1'));
  const sChild = (sl.sessions || []).find(s => s.key.includes('ses_kilo_child'));
  check((sl.sessions || []).length === 2, '会话列表 2 个（多会话）', (sl.sessions || []).length + ' 个');
  check(!!sMain && sMain.turns === 2 && !!sMain.hasTimeline, '主会话 2 轮、hasTimeline=true', sMain ? 'turns=' + sMain.turns + ' tl=' + sMain.hasTimeline : '缺主会话');
  check(!!sChild && sChild.turns === 1, '子会话独立成行', sChild ? 'turns=' + sChild.turns : '缺子会话');

  if (e1) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(e1.id));
    check(det.user === '查一下日志格式', '详情：用户输入来自 user 的 text part', JSON.stringify(det.user));
    check(String(det.assistant || '').includes('查好了') && String(det.assistant || '').includes('补充一句'),
      '详情：助手正文按轮拼接两次调用的 text part');
    const t0 = det.tools?.[0];
    check(t0?.name === 'bash' && t0.dur === 1500, '详情：工具带真实耗时（state.time 起止）', JSON.stringify({ n: t0?.name, dur: t0?.dur }));
    check(String(t0?.input || '').includes('ls') && String(t0?.output || '').includes('file1'), '详情：工具入参/返回都在');
    check(det.tools?.length === 2 && det.tools[1].name === 'read' && det.tools[1].dur === 300,
      '详情：没有 callID 的工具也只登记一条（不因两处遍历重复）', JSON.stringify(det.tools?.map(x => ({ n: x.name, dur: x.dur }))));
    check(det.calls?.length === 2 && det.calls[0].tin === 1000 && det.calls[0].tcache === 600, '详情：逐次调用明细（每次 assistant message 一条）',
      JSON.stringify(det.calls?.map(c => ({ tin: c.tin, tout: c.tout, tcache: c.tcache }))));
    check(det.calls?.[0]?.ttft > 0 && det.calls[0].ttft <= 1000, '详情：TTFT 取本轮最早内容片段的起点', 'ttft=' + det.calls?.[0]?.ttft);
    check(det.calls?.[0]?.tools?.join(',') === 'bash', '详情：这次调用发起了哪些工具', JSON.stringify(det.calls?.[0]?.tools));
    check(det.calls?.[1]?.tools?.join(',') === 'read', '详情：第二次调用只认领自己的工具', JSON.stringify(det.calls?.[1]?.tools));
    const ots = (det.others || []).map(o => o.type);
    check(ots.includes('mystery-event'), '未知 part 类型保留进 others', JSON.stringify(ots));
    check(ots.includes('(损坏的 JSON)'), '损坏 JSON 的 part 保留进 others（且不拖垮会话）');
    check(ots.includes('reasoning') && ots.includes('step-finish'), '推理与 step-finish 进 others');
    const eks = (det.events || []).map(ev => ev.k);
    check(['user', 'llm', 'call', 'result', 'end'].every(k => eks.includes(k)), '事件流齐（user/llm/call/result/end）', eks.join(','));
    const resEv = (det.events || []).find(ev => ev.k === 'result');
    check(resEv && resEv.dur === 1500 && resEv.i === 0, 'result 事件与 tools[] 同下标、带真实耗时', JSON.stringify({ i: resEv?.i, dur: resEv?.dur }));
    check(String(det.v || '').startsWith('kl'), '详情版本号用 kilo 自己的前缀（不与 oc 撞缓存）', String(det.v));
  }
  if (e2) {
    const det2 = await j(U, '/api/entry?id=' + encodeURIComponent(e2.id));
    check(String(det2.callsNote || '').includes('Not found'), '失败轮带源头错误原文', JSON.stringify(det2.callsNote || ''));
    check(det2.calls?.[0]?.error === 'Not found', '失败的调用带 error', JSON.stringify(det2.calls?.[0]?.error));
  }

  // ---- ③ 锁定容错 ----
  console.log('\n③ 数据库被锁定（已有数据保留，不崩不掉条目）');
  const lk = new DatabaseSync(DB);
  lk.exec('PRAGMA journal_mode=DELETE');   // 退出 WAL 才能用排他锁挡住读者
  lk.exec('BEGIN EXCLUSIVE');
  snap = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  check((snap.entries || []).length === 3, '锁定期间条目保留旧数据', (snap.entries || []).length + ' 条');
  check((await fetch(U + '/api/ping')).ok, '锁定期间服务照常应答');
  lk.exec('ROLLBACK');
  lk.exec('PRAGMA journal_mode=WAL');
  lk.close();

  // ---- ④ 增量刷新（WAL） ----
  console.log('\n④ 增量刷新（WAL 追加一轮 → scan=1 → 多出一条且不重复）');
  const stDb = fs.statSync(DB);
  const wr = appendTurn3();
  check(fs.existsSync(DB + '-wal'), '追加后 wal 文件存在（签名依据）');
  snap = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  const ids = (snap.entries || []).map(e => e.id);
  check(ids.length === 4, '增量后 4 条', ids.length + ' 条');
  check(new Set(ids).size === ids.length, '没有重复条目');
  check((snap.entries || []).some(e => prevOf(e).startsWith('第三轮追加')), '新轮被扫出来');
  const stDb2 = fs.statSync(DB);
  check(stDb2.mtimeMs === stDb.mtimeMs && stDb2.size === stDb.size, '增量靠 wal 签名触发：库文件一个字节没动');
  snap = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  check((snap.entries || []).length === 4, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  wr.close();
  await shutdown(U); U = null;

  // ---- ⑤ 锁定时冷启动：手工配置（跳过嗅探）+ 库被独占锁 ----
  console.log('\n⑤ 冷启动撞上锁定的库（诊断要说清原因）');
  const lk2 = new DatabaseSync(DB);
  lk2.exec('PRAGMA journal_mode=DELETE');
  lk2.exec('BEGIN EXCLUSIVE');
  seedConfig({ kilo: { kind: 'kilo', sessions: DB, traces: null, builtin: false, enabled: true, source: 'manual' } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'kilo');
  snap = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  console.log('   诊断行：' + JSON.stringify({ state: row?.state, note: String(row?.note || '').slice(0, 60) }));
  check((snap.entries || []).length === 0, '锁定时 0 条', (snap.entries || []).length + ' 条');
  check(!!row && String(row.note || '').includes('读取失败'), '诊断里写明最近一次读取失败的原因', String(row?.note || '').slice(0, 60));
  await shutdown(U); U = null;
  lk2.exec('ROLLBACK');
  lk2.exec('PRAGMA journal_mode=WAL');
  lk2.close();

  // ---- ⑥ 同名但不是 kilo 的库 ----
  console.log('\n⑥ 同名普通 SQLite 库（有 session/message/part，但没有 kilo 独有表）');
  rmProfile();
  makePlainSqlite();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'kilo');
  check(!!row && !row.registered, '普通库不被注册成 kilo', JSON.stringify({ registered: row?.registered, kind: row?.kind }));
  check(!!row && row.state === 'unrecognized', '诊断报「目录在但未识别」而不是误接入', row ? 'state=' + row.state : '');
  snap = await j(U, '/api/snapshot?agent=kilo&limit=10&scan=1');
  check((snap.entries || []).length === 0, '普通库一条也不灌', (snap.entries || []).length + ' 条');
  await shutdown(U); U = null;

  // ---- ⑦ 两家库同时在（本机真实情形） ----
  console.log('\n⑦ 装了 KiloCode 又装了 OpenCode（两家库同时存在，必须各认各的）');
  rmProfile();
  makeFixture();
  makeOpencodeFixture();
  U = await boot();
  diag = await j(U, '/api/diagnose');
  const rowK = diag.agents.find(a => a.name === 'kilo');
  const rowO = diag.agents.find(a => a.name === 'opencode');
  check(!!rowK && rowK.kind === 'kilo' && String(rowK.sessions).endsWith('kilo.db'), 'kilo 仍认成 kilo.db', JSON.stringify({ k: rowK?.kind, s: String(rowK?.sessions) }));
  check(!!rowO && rowO.kind === 'opencode' && String(rowO.sessions).endsWith('opencode.db'), 'opencode 仍认成 opencode.db（没被 kilo 抢走）', JSON.stringify({ k: rowO?.kind, s: String(rowO?.sessions) }));
  check(!!rowO && rowO.state === 'ok' && !String(rowO.note || '').includes('读取失败'), 'opencode 的库能正常读出内容（没被误判/误挡）', JSON.stringify({ state: rowO?.state, note: String(rowO?.note || '').slice(0, 40) }));
  const snapK = await j(U, '/api/snapshot?agent=kilo&limit=500&scan=1');
  const snapO = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  const eK = snapK.entries || [];
  const eO = snapO.entries || [];
  check(eK.length === 3 && eK.every(e => String(e.id).startsWith('kl#')), 'kilo 3 条、id 前缀 kl#', eK.length + ' 条');
  check(eO.length === 1 && eO.every(e => String(e.id).startsWith('oc#')), 'opencode 1 条、id 前缀 oc#（两家前缀不撞）', eO.length + ' 条');
  check(eO.every(e => e.agent === 'opencode') && eK.every(e => e.agent === 'kilo'), '按 agent 过滤后各家条目归属正确、没串家',
    JSON.stringify({ k: [...new Set(eK.map(e => e.agent))], o: [...new Set(eO.map(e => e.agent))] }));
  const idPool = new Set(eK.map(e => e.id));
  check(!eO.some(o => idPool.has(o.id)), '两家条目 id 无交集');
  await shutdown(U); U = null;

  // ---- ⑧ 数据库不存在 ----
  console.log('\n⑧ 没装 KiloCode（profile 里没有 .local/share/kilo）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'kilo');
  check(!!row && row.state === 'absent', '没有库时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 kilo 行');
  check((await fetch(U + '/api/ping')).ok, '服务正常');
  await shutdown(U); U = null;
} catch (e) {
  failures++;
  console.error('\n脚本异常：' + (e && e.stack || e));
} finally {
  if (U) { try { await shutdown(U); } catch {} }
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
