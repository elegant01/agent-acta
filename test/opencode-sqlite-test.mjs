// OpenCode（~/.local/share/opencode/opencode.db，明文 SQLite + WAL）接入验收脚本。
// 与 zcode-sqlite-test / copilot-test 同一套做法：隔离 USERPROFILE + 临时 fixture 库 + 起真服务对账。
//
//   node opencode-sqlite-test.mjs                       # 默认测源码目录
//   node opencode-sqlite-test.mjs <agent-acta-server.mjs 路径>   # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 ~/.local/share/opencode：fixture 库是用 node:sqlite 在临时目录里现建的（WAL 模式，
//    与真库一致）。覆盖：自动发现 / 多会话 / 子会话 / 逐轮 token 与模型 / 工具入参返回与耗时 /
//    失败轮 / 未知 part 与损坏 JSON / 空轮过滤 / 事件流 / WAL 增量 / 锁定容错 / 非 OpenCode 库不误认。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14657;
const HOME = path.join(os.tmpdir(), 'opencode-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const DB_DIR = path.join(HOME, '.local', 'share', 'opencode');
const DB = path.join(DB_DIR, 'opencode.db');
const T0 = 1789710000000; // 固定时间基准（epoch ms，与真库同一口径）
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

// ---------------------------------------------------------------- fixture 库
// 结构照抄真实 schema（列名/类型一致，另留真实表里有、解析器用不到的列，验「多出来的列不碍事」）。
// 数据故意摆进所有要守的边界：未知 part、损坏 JSON、失败轮、空轮、子会话、带推理的调用。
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
  `);
  // ⚠️ 显式列名插入：裸 VALUES 靠「对象键序 == 建表列序」，键序写岔了值就错列
  const ins = (t, row) => {
    const ks = Object.keys(row);
    db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
  };
  const sess = (id, parent, dir, title, t0) => ins('session', {
    id, project_id: 'global', workspace_id: null, parent_id: parent, slug: id.slice(4, 14),
    directory: dir, path: dir.replace(/[\\/]/g, '/').replace(/^[A-Za-z]:/, ''), title, version: '1.18.31',
    share_url: null, summary_additions: 0, summary_deletions: 0, summary_files: 0, summary_diffs: null,
    metadata: null, cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0,
    tokens_cache_read: 0, tokens_cache_write: 0, revert: null, permission: null, agent: 'build', model: null,
    time_created: t0, time_updated: t0 + 5000, time_compacting: null, time_archived: null,
  });
  const msg = (id, sid, t0, t1, data) => ins('message', { id, session_id: sid, time_created: t0, time_updated: t1, data: JSON.stringify(data) });
  const part = (id, mid, sid, t0, data) => ins('part', { id, message_id: mid, session_id: sid, time_created: t0, time_updated: t0, data: typeof data === 'string' ? data : JSON.stringify(data) });
  const evt = (id, agg, seq, type, data) => ins('event', { id, aggregate_id: agg, seq, type, data: JSON.stringify(data) });

  ins('project', { id: 'global', worktree: '/', vcs: null, name: null, time_created: T0, time_updated: T0, sandboxes: '[]', commands: null });

  // —— 主会话 S1 ——
  sess('ses_main_1', null, 'F:\\proj\\demo', '主会话', T0);

  // 第 1 轮：推理 + 工具 + 未知 part + 损坏 JSON + step-start/step-finish，两次 assistant 调用
  msg('u1', 'ses_main_1', T0 + 1000, T0 + 1000, { role: 'user', time: { created: T0 + 1000 }, agent: 'build', model: { providerID: 'opencode', modelID: 'big-pickle' }, summary: { diffs: [] } });
  part('p_u1', 'u1', 'ses_main_1', T0 + 1000, { type: 'text', text: '查一下日志格式' });
  part('p_a1_step', 'a1', 'ses_main_1', T0 + 2000, { type: 'step-start' });
  part('p_a1_reason', 'a1', 'ses_main_1', T0 + 2500, { type: 'reasoning', text: '（思考过程）', time: { start: T0 + 2500, end: T0 + 3000 } });
  part('p_a1_tool', 'a1', 'ses_main_1', T0 + 3500, {
    type: 'tool', tool: 'bash', callID: 'tc_1',
    state: { status: 'completed', input: { command: 'ls' }, output: 'file1\nfile2', metadata: { exit: 0 }, time: { start: T0 + 3500, end: T0 + 5000 } },
  });
  part('p_a1_text', 'a1', 'ses_main_1', T0 + 5200, { type: 'text', text: '查好了，格式如下', time: { start: T0 + 5200, end: T0 + 6000 } });
  part('p_a1_done', 'a1', 'ses_main_1', T0 + 6000, { type: 'step-finish', reason: 'stop', cost: 0, tokens: { total: 1180, input: 1000, output: 180, reasoning: 0, cache: { read: 600, write: 0 } } });
  msg('a1', 'ses_main_1', T0 + 2000, T0 + 6000, {
    role: 'assistant', parentID: 'u1', mode: 'build', agent: 'build', path: { cwd: 'F:\\proj\\demo', root: '/' },
    cost: 0, tokens: { total: 1180, input: 1000, output: 180, reasoning: 0, cache: { write: 0, read: 600 } },
    modelID: 'big-pickle', providerID: 'opencode', time: { created: T0 + 2000, completed: T0 + 6000 }, finish: 'stop',
  });
  msg('a2', 'ses_main_1', T0 + 6500, T0 + 8000, {
    role: 'assistant', parentID: 'u1', mode: 'build', agent: 'build', cost: 0,
    tokens: { total: 1620, input: 1000, output: 20, reasoning: 0, cache: { write: 0, read: 600 } },
    modelID: 'big-pickle', providerID: 'opencode', time: { created: T0 + 6500, completed: T0 + 8000 }, finish: 'stop',
  });
  part('p_a2_text', 'a2', 'ses_main_1', T0 + 7500, { type: 'text', text: '补充一句。', time: { start: T0 + 7500, end: T0 + 7900 } });
  // 没有 callID 的 tool part：不能因为「解析 part」与「归调用」两处各跑一遍而重复登记
  part('p_a2_tool2', 'a2', 'ses_main_1', T0 + 7700, {
    type: 'tool', tool: 'read',
    state: { status: 'completed', input: { filePath: 'a.ts' }, output: 'contents', time: { start: T0 + 7700, end: T0 + 8000 } },
  });
  // 未知 part 与损坏 JSON：都不能拖垮这条会话，且要能在详情「其他事件」里看到
  part('p_a2_weird', 'a2', 'ses_main_1', T0 + 8000, { type: 'mystery-event', payload: { x: 1 } });
  part('p_a2_broken', 'a2', 'ses_main_1', T0 + 8100, '{broken json');

  // 第 2 轮：模型调用失败（源头把错误挂在 message 上）
  msg('u2', 'ses_main_1', T0 + 10000, T0 + 10000, { role: 'user', time: { created: T0 + 10000 }, agent: 'build', summary: { diffs: [] } });
  part('p_u2', 'u2', 'ses_main_1', T0 + 10000, { type: 'text', text: '第二轮问题' });
  msg('a3', 'ses_main_1', T0 + 11000, T0 + 12000, {
    role: 'assistant', parentID: 'u2', mode: 'build', agent: 'build', cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: 'big-pickle', providerID: 'opencode', time: { created: T0 + 11000 }, finish: 'error',
    error: { name: 'ProviderError', data: { message: 'Not found' } },
  });

  // 空轮（打开了没说话）：只有 user 消息、没有任何 part 与 assistant → 不该灌条目
  msg('u_empty', 'ses_main_1', T0 + 13000, T0 + 13000, { role: 'user', time: { created: T0 + 13000 } });

  // —— 子会话 S2（parent_id → 主会话）——
  sess('ses_child_1', 'ses_main_1', 'F:\\proj\\demo\\sub', '子任务调查', T0 + 20000);
  msg('cu1', 'ses_child_1', T0 + 20000, T0 + 20000, { role: 'user', time: { created: T0 + 20000 } });
  part('p_cu1', 'cu1', 'ses_child_1', T0 + 20000, { type: 'text', text: '调查存储机制' });
  msg('ca1', 'ses_child_1', T0 + 21000, T0 + 25000, {
    role: 'assistant', parentID: 'cu1', mode: 'build', agent: 'build', cost: 0,
    tokens: { total: 600, input: 500, output: 50, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: 'GLM-5.3', providerID: 'opencode', time: { created: T0 + 21000, completed: T0 + 25000 }, finish: 'stop',
  });
  part('p_ca1', 'ca1', 'ses_child_1', T0 + 24000, { type: 'text', text: '调查结论：在 SQLite 里', time: { start: T0 + 24000, end: T0 + 24500 } });

  // 事件投影（真实库里是同一份状态的事件流；解析器不该把它当第二条数据源重复计数）
  ins('event_sequence', { aggregate_id: 'ses_main_1', seq: 3, owner_id: null });
  evt('evt_1', 'ses_main_1', 0, 'session.created.1', { sessionID: 'ses_main_1', info: { id: 'ses_main_1', title: '主会话', directory: 'F:\\proj\\demo' } });
  evt('evt_2', 'ses_main_1', 1, 'message.updated.1', { sessionID: 'ses_main_1', info: { id: 'u1', role: 'user', time: { created: T0 + 1000 } } });
  evt('evt_3', 'ses_main_1', 2, 'message.part.updated.1', { sessionID: 'ses_main_1', part: { id: 'p_a1_tool', messageID: 'a1', type: 'tool', tool: 'bash' } });
  db.close();
}

// 增量场景：向正在跑的 fixture 库里追加第 3 轮。**写连接保持打开**（不 close）——
// 这样新数据只落在 opencode.db-wal 里、库文件本身不动，正是要验的读取路径
// （签名必须靠 wal 文件的 {mtime,size} 变化触发；OpenCode 自己跑会话时就是这个状态）。
function appendTurn3() {
  const db = new DatabaseSync(DB);
  const t3 = T0 + 30000;
  const rows = [
    ['message', { id: 'u3', session_id: 'ses_main_1', time_created: t3, time_updated: t3, data: JSON.stringify({ role: 'user', time: { created: t3 } }) }],
    ['part', { id: 'p_u3', message_id: 'u3', session_id: 'ses_main_1', time_created: t3, time_updated: t3, data: JSON.stringify({ type: 'text', text: '第三轮追加' }) }],
    ['message', { id: 'a4', session_id: 'ses_main_1', time_created: t3 + 1000, time_updated: t3 + 3000, data: JSON.stringify({
      role: 'assistant', parentID: 'u3', modelID: 'big-pickle', providerID: 'opencode',
      tokens: { total: 2020, input: 2000, output: 20, reasoning: 0, cache: { write: 0, read: 1500 } },
      time: { created: t3 + 1000, completed: t3 + 3000 }, finish: 'stop' }) }],
    ['part', { id: 'p_a4', message_id: 'a4', session_id: 'ses_main_1', time_created: t3 + 2900, time_updated: t3 + 2900, data: JSON.stringify({ type: 'text', text: '第三轮回复', time: { start: t3 + 2900, end: t3 + 2950 } }) }],
  ];
  for (const [t, row] of rows) {
    const ks = Object.keys(row);
    db.prepare('INSERT INTO ' + t + ' (' + ks.join(',') + ') VALUES (' + ks.map(() => '?').join(',') + ')').run(...ks.map(k => row[k]));
  }
  return db;
}

// 「不是 OpenCode 的库」：同样叫 opencode.db、同样有 session/message/part，但没有事件投影两张表
function makePlainSqlite() {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
  `);
  db.prepare('INSERT INTO session (id,title) VALUES (?,?)').run('s1', '不是 opencode');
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
  console.log('fixture 库：' + DB + '（临时新建，WAL 模式；真实 ~/.local/share/opencode 一个字节不碰）');

  // ---- 发现层纯函数（不起服务也能验）：判据与 zcode 不抢库 ----
  console.log('\n⓪ 发现层判据（内容认库 + 与 zcode 的库互不误认）');
  const disc = await import(pathToFileURL(path.join(path.dirname(SRC), 'parsers', 'discovery.mjs')).href);
  rmProfile();
  makeFixture();
  const forms = [DB, DB_DIR, path.join(HOME, '.local', 'share'), path.join(HOME, '.local'), HOME];
  check(forms.every(b => disc.opencodeDbFile(b) === DB), '手工添加的 5 种路径形态都认到 opencode.db',
    forms.map(b => (disc.opencodeDbFile(b) ? 'ok' : 'miss')).join(','));
  check(disc.sniffBase(DB_DIR)?.kind === 'opencode', 'sniffBase 把数据根认成 kind=opencode', JSON.stringify(disc.sniffBase(DB_DIR)));
  check(disc.candidateBases('opencode').some(p => p.endsWith(path.join('.local', 'share', 'opencode'))),
    '候选根包含 XDG 的 ~/.local/share/opencode', JSON.stringify(disc.candidateBases('opencode')));
  // 反向：zcode 的库不能被 opencode 判据认走（两者都有 session/message/part，靠事件投影表区分）
  const zcDb = path.join(HOME, '.zcode', 'cli', 'db', 'db.sqlite');
  fs.mkdirSync(path.dirname(zcDb), { recursive: true });
  const zdb = new DatabaseSync(zcDb);
  zdb.exec(`CREATE TABLE session (id TEXT); CREATE TABLE message (id TEXT); CREATE TABLE part (id TEXT);
    CREATE TABLE session_input (id TEXT); CREATE TABLE turn_usage (turn_id TEXT);
    CREATE TABLE model_usage (id TEXT); CREATE TABLE tool_usage (id TEXT);`);
  zdb.close();
  check(disc.opencodeDbVerify(zcDb) === false, 'zcode 形状的库不会被 opencode 判据认走');
  check(disc.sniffBase(zcDb)?.kind === 'zcode', 'zcode 形状的库仍归 zcode（没被 opencode 抢走）', JSON.stringify(disc.sniffBase(zcDb)));
  fs.rmSync(path.join(HOME, '.zcode'), { recursive: true, force: true });

  // ---- ① 自动发现 + 条目对账 ----
  console.log('\n① 自动发现（隔离 profile，零配置，只有 fixture 库）');
  rmProfile();
  makeFixture();
  U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'opencode');
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'opencode 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 opencode 这一行');
  check(!!row && row.kind === 'opencode', '认出来的 kind 是 opencode', row ? 'kind=' + row.kind : '');
  check(!!row && String(row.sessions).endsWith('opencode.db'), 'sessions 字段是数据库文件本身', String(row?.sessions));

  let snap = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  const ents = snap.entries || [];
  check(ents.length === 3, '条目数 = 3（主会话 2 轮 + 子会话 1 轮；空轮没进来）', ents.length + ' 条');
  check(ents.every(e => String(e.id).startsWith('oc#')), '条目 id 前缀是库路径指纹', String(ents[0]?.id).slice(0, 12));
  const e1 = ents.find(e => prevOf(e).startsWith('查一下日志格式'));
  const e2 = ents.find(e => e.status === 'error');
  const e3 = ents.find(e => e.session === 'ses_child_1');
  check(!!e1 && !!e2 && !!e3, '三轮都在（含失败轮与子会话轮）');
  if (e1) {
    check(e1.tin === 2000 && e1.tout === 200 && e1.tcache === 1200,
      '轮级 token = 两次调用求和（tin=1000+1000 / tout=180+20 / tcache=600+600）', 'tin=' + e1.tin + ' tout=' + e1.tout + ' tcache=' + e1.tcache);
    check(e1.calls === 2 && e1.tools === 2, '2 次 LLM 调用 + 2 个工具（含一个没有 callID 的，不重复登记）', 'calls=' + e1.calls + ' tools=' + e1.tools);
    check(e1.ctxUsed === 1600, '上下文占用 = 最后一次调用的 input + cache（不是两次求和 3200）', 'ctxUsed=' + e1.ctxUsed);
    check(e1.dur === 7000, '轮耗时取首末消息的真实起止', 'dur=' + e1.dur);
    check(e1.project === 'F:\\proj\\demo', '项目取 session.directory', 'project=' + e1.project);
    check(e1.name === '主会话', '会话名取 session.title', 'name=' + e1.name);
    check((e1.models || []).join(',') === 'big-pickle', '模型名来自 assistant message.modelID', JSON.stringify(e1.models));
    check(e1.toolNames?.bash === 1 && e1.toolNames?.read === 1, '工具名计数（卡片层摘要）', JSON.stringify(e1.toolNames));
    check(e1.finished === true, '收尾的轮标 finished');
  }
  if (e2) check(String(e2.preview).startsWith('第二轮问题'), '失败轮仍出卡片且预览为用户输入', prevOf(e2).slice(0, 20));
  if (e3) check(e3.name === '⤷ 子任务调查', '子会话标题带 ⤷ 前缀（parent_id）', 'name=' + e3.name);

  // ---- ② 会话列表 / 逐轮详情 ----
  console.log('\n② /api/sessions 与 /api/entry 详情');
  const sl = await j(U, '/api/sessions?agent=opencode');
  const sMain = (sl.sessions || []).find(s => s.key.includes('ses_main_1'));
  const sChild = (sl.sessions || []).find(s => s.key.includes('ses_child_1'));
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
      JSON.stringify(det.calls?.map(c => ({ tin: c.tin, tout: c.tout, tcache: c.tcache }))));    check(det.calls?.[0]?.ttft > 0 && det.calls[0].ttft <= 1000, '详情：TTFT 取本轮最早内容片段的起点', 'ttft=' + det.calls?.[0]?.ttft);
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
  }
  if (e2) {
    const det2 = await j(U, '/api/entry?id=' + encodeURIComponent(e2.id));
    check(String(det2.callsNote || '').includes('Not found'), '失败轮带源头错误原文', JSON.stringify(det2.callsNote || ''));
    check(det2.calls?.[0]?.error === 'Not found', '失败的调用带 error', JSON.stringify(det2.calls?.[0]?.error));
  }

  // ---- ③ 锁定容错：服务已读到数据后库被独占锁，条目必须保留、服务不崩 ----
  console.log('\n③ 数据库被锁定（已有数据保留，不崩不掉条目）');
  const lk = new DatabaseSync(DB);
  lk.exec('PRAGMA journal_mode=DELETE');   // 退出 WAL 才能用排他锁挡住读者（WAL 下读者本来就不被挡）
  lk.exec('BEGIN EXCLUSIVE');
  snap = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  check((snap.entries || []).length === 3, '锁定期间条目保留旧数据', (snap.entries || []).length + ' 条');
  check((await fetch(U + '/api/ping')).ok, '锁定期间服务照常应答');
  lk.exec('ROLLBACK');
  lk.exec('PRAGMA journal_mode=WAL');
  lk.close();

  // ---- ④ 增量刷新：WAL 追加第 3 轮，签名靠 wal 文件变化触发重解析 ----
  console.log('\n④ 增量刷新（WAL 追加一轮 → scan=1 → 多出一条且不重复）');
  const stDb = fs.statSync(DB);
  const wr = appendTurn3();               // 写连接保持打开：数据在 wal 里，库文件本身不动
  check(fs.existsSync(DB + '-wal'), '追加后 wal 文件存在（签名依据）');
  snap = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  const ids = (snap.entries || []).map(e => e.id);
  check(ids.length === 4, '增量后 4 条', ids.length + ' 条');
  check(new Set(ids).size === ids.length, '没有重复条目');
  check((snap.entries || []).some(e => prevOf(e).startsWith('第三轮追加')), '新轮被扫出来');
  const stDb2 = fs.statSync(DB);
  check(stDb2.mtimeMs === stDb.mtimeMs && stDb2.size === stDb.size, '增量靠 wal 签名触发：库文件一个字节没动');
  snap = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  check((snap.entries || []).length === 4, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  wr.close();
  await shutdown(U); U = null;

  // ---- ⑤ 锁定时冷启动：手工配置（跳过嗅探）+ 库被独占锁 → 0 条但诊断写明原因 ----
  console.log('\n⑤ 冷启动撞上锁定的库（诊断要说清原因，不是「格式细节对不上」）');
  const lk2 = new DatabaseSync(DB);
  lk2.exec('PRAGMA journal_mode=DELETE');
  lk2.exec('BEGIN EXCLUSIVE');
  seedConfig({ opencode: { kind: 'opencode', sessions: DB, traces: null, builtin: false, enabled: true, source: 'manual' } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'opencode');
  snap = await j(U, '/api/snapshot?agent=opencode&limit=500&scan=1');
  console.log('   诊断行：' + JSON.stringify({ state: row?.state, note: String(row?.note || '').slice(0, 60) }));
  check((snap.entries || []).length === 0, '锁定时 0 条', (snap.entries || []).length + ' 条');
  check(!!row && String(row.note || '').includes('读取失败'), '诊断里写明最近一次读取失败的原因', String(row?.note || '').slice(0, 60));
  await shutdown(U); U = null;
  lk2.exec('ROLLBACK');
  lk2.exec('PRAGMA journal_mode=WAL');
  lk2.close();

  // ---- ⑥ 同名但不是 OpenCode 的库：不能被认成 opencode ----
  console.log('\n⑥ 同名普通 SQLite 库（有 session/message/part，但没有事件投影表）');
  rmProfile();
  makePlainSqlite();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'opencode');
  check(!!row && !row.registered, '普通库不被注册成 opencode', JSON.stringify({ registered: row?.registered, kind: row?.kind }));
  check(!!row && row.state === 'unrecognized', '诊断报「目录在但未识别」而不是误接入', row ? 'state=' + row.state : '');
  snap = await j(U, '/api/snapshot?agent=opencode&limit=10&scan=1');
  check((snap.entries || []).length === 0, '普通库一条也不灌', (snap.entries || []).length + ' 条');
  await shutdown(U); U = null;

  // ---- ⑦ 数据库不存在 ----
  console.log('\n⑦ 没装 OpenCode（profile 里没有 .local/share/opencode）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'opencode');
  check(!!row && row.state === 'absent', '没有库时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 opencode 行');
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
