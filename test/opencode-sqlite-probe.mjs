// OpenCode SQLite 格式探针（仅观察，不接入主解析器）。
//
// 用法：
//   node test/opencode-sqlite-probe.mjs
//   node test/opencode-sqlite-probe.mjs C:\\Users\\4399\\.local\\share\\opencode\\opencode.db
//
// 目的：先把 OpenCode 的真实落盘契约固化下来：
//   · 明文 SQLite，不需要解密；
//   · 主库旁边有 WAL，node:sqlite 只读打开时能看到 WAL 中的数据；
//   · 会话/消息/part/event 的字段与 JSON 形状；
//   · token、模型、完成状态在 message.data；工具在 part.data；
//   · 不依赖也不修改 agent-acta-server.mjs。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
let DatabaseSync;
try {
  ({ DatabaseSync } = req('node:sqlite'));
} catch (err) {
  console.error('✗ 当前 Node 没有 node:sqlite（需要 Node 22.5+）：' + err.message);
  process.exit(1);
}

const defaultDb = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const DB = process.argv[2] || process.env.OPENCODE_DB || defaultDb;
const check = (ok, label, detail = '') => {
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? ' —— ' + detail : ''));
  if (!ok) failures++;
};
let failures = 0;

if (!fs.existsSync(DB)) {
  console.log('— 跳过：OpenCode 数据库不存在：' + DB);
  process.exit(0);
}

const rawHead = fs.readFileSync(DB).subarray(0, 16).toString('latin1');
const wal = DB + '-wal';
const shm = DB + '-shm';
const walSize = fs.existsSync(wal) ? fs.statSync(wal).size : 0;

console.log('被测数据库：' + DB);
console.log('主库大小：' + fs.statSync(DB).size + ' bytes；WAL：' + walSize + ' bytes；SHM：' + (fs.existsSync(shm) ? fs.statSync(shm).size : 0) + ' bytes');

check(rawHead === 'SQLite format 3\0', '页头是标准 SQLite format 3（不是 SQLCipher/加密库）', JSON.stringify(rawHead));
check(walSize === 0 || walSize > 32, 'WAL 文件不存在或有合法内容', String(walSize));

let db;
try {
  // 只读打开：探针不能给 OpenCode 原库写入任何 pragma / checkpoint。
  db = new DatabaseSync(DB, { readOnly: true });

  const journal = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
  const pageSize = db.prepare('PRAGMA page_size').get()?.page_size;
  const encoding = db.prepare('PRAGMA encoding').get()?.encoding;
  check(journal === 'wal', '数据库使用 WAL 模式', String(journal));
  check(pageSize === 4096, '页大小为 4096', String(pageSize));
  check(encoding === 'UTF-8', '编码为 UTF-8', String(encoding));

  const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const tables = new Set(tableRows.map(r => r.name));
  for (const name of ['session', 'message', 'part', 'event', 'event_sequence']) {
    check(tables.has(name), '存在核心表 ' + name);
  }

  const cols = (table) => new Set(db.prepare('PRAGMA table_info("' + table + '")').all().map(r => r.name));
  for (const [table, required] of [
    ['session', ['id', 'project_id', 'parent_id', 'directory', 'title', 'agent', 'model', 'time_created', 'time_updated']],
    ['message', ['id', 'session_id', 'time_created', 'time_updated', 'data']],
    ['part', ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data']],
    ['event', ['id', 'aggregate_id', 'seq', 'type', 'data']],
  ]) {
    const got = cols(table);
    check(required.every(k => got.has(k)), table + ' 具备解析所需字段', required.filter(k => !got.has(k)).join(',') || 'required fields present');
  }

  const sessions = db.prepare('SELECT * FROM session ORDER BY time_created').all();
  const messages = db.prepare('SELECT * FROM message ORDER BY session_id, time_created, id').all();
  const parts = db.prepare('SELECT * FROM part ORDER BY session_id, time_created, id').all();
  const events = db.prepare('SELECT * FROM event ORDER BY aggregate_id, seq').all();
  check(sessions.length > 0, '至少有一个会话', String(sessions.length));
  check(messages.length > 0, '至少有一条消息', String(messages.length));
  check(parts.length > 0, '至少有一个消息 part', String(parts.length));
  check(events.length > 0, '至少有一条事件投影', String(events.length));

  const parsedMessages = messages.map(row => ({ row, data: JSON.parse(row.data) }));
  const roles = new Set(parsedMessages.map(x => x.data.role));
  check(roles.has('user'), 'message.data 能识别 user 消息', [...roles].join(','));
  check(roles.has('assistant'), 'message.data 能识别 assistant 消息', [...roles].join(','));
  check(parsedMessages.some(x => x.data.time?.created === x.row.time_created), 'message.data.time.created 与列时间可对齐');

  const assistant = parsedMessages.filter(x => x.data.role === 'assistant');
  check(assistant.some(x => typeof x.data.modelID === 'string' && x.data.modelID), 'assistant message.data 带 modelID');
  check(assistant.some(x => typeof x.data.providerID === 'string' && x.data.providerID), 'assistant message.data 带 providerID');
  check(assistant.some(x => x.data.tokens && typeof x.data.tokens === 'object'), 'assistant message.data 带 tokens 对象');
  check(assistant.some(x => typeof x.data.finish === 'string'), 'assistant message.data 带 finish 状态');
  check(assistant.some(x => typeof x.data.time?.completed === 'number'), 'assistant message.data 带 completed 时间');

  const parsedParts = parts.map(row => ({ row, data: JSON.parse(row.data) }));
  const partTypes = new Set(parsedParts.map(x => x.data.type));
  for (const type of ['text', 'step-start', 'step-finish']) {
    check(partTypes.has(type), 'part.data 包含 ' + type + ' 类型', [...partTypes].join(','));
  }
  const textParts = parsedParts.filter(x => x.data.type === 'text');
  check(textParts.some(x => typeof x.data.text === 'string' && x.data.text.length > 0), 'text part 的正文在 data.text');
  const finish = parsedParts.find(x => x.data.type === 'step-finish');
  check(!!finish && finish.data.tokens && typeof finish.data.tokens.input === 'number', 'step-finish part 带本次调用 token 快照');

  const tools = parsedParts.filter(x => x.data.type === 'tool');
  check(tools.length > 0, '至少有一个 tool part', String(tools.length));
  if (tools.length) {
    const tool = tools[0].data;
    check(typeof tool.tool === 'string' && tool.tool.length > 0, 'tool part 带工具名', tool.tool);
    check(typeof tool.callID === 'string' && tool.callID.length > 0, 'tool part 带 callID', tool.callID);
    check(tool.state && typeof tool.state === 'object', 'tool part 带 state');
    check(tool.state && typeof tool.state.input === 'object', 'tool state 带 input');
    check(tool.state && typeof tool.state.status === 'string', 'tool state 带 status', tool.state?.status);
    check(tool.state && ('output' in tool.state || 'metadata' in tool.state), 'tool state 带 output 或 metadata');
  }

  const messageIds = new Set(messages.map(r => r.id));
  check(parts.every(r => messageIds.has(r.message_id)), '所有 part 都能关联到 message');
  check(events.every(r => r.aggregate_id && r.type && typeof r.data === 'string'), 'event 行具备 aggregate/type/data');
  const eventTypes = new Set(events.map(r => r.type));
  check([...eventTypes].every(t => /\.1$/.test(t)), 'event.type 使用版本化事件名', [...eventTypes].join(','));
  const eventData = events.map(r => JSON.parse(r.data));
  check(eventData.some(d => d.info?.role === 'user'), 'event.data 能还原 user message 投影');
  check(eventData.some(d => d.info?.role === 'assistant'), 'event.data 能还原 assistant message 投影');
  check(eventData.some(d => d.part?.type === 'tool'), 'event.data 能还原 tool part 投影');

  const counts = {};
  for (const x of parsedParts) counts[x.data.type || '(missing)'] = (counts[x.data.type || '(missing)'] || 0) + 1;
  console.log('观测摘要：' + JSON.stringify({
    sessions: sessions.length,
    messages: messages.length,
    parts: parts.length,
    events: events.length,
    roles: [...roles],
    partTypes: counts,
    walBytes: walSize,
  }));
} catch (err) {
  failures++;
  console.error('✗ 只读探针异常：' + (err && err.stack || err));
} finally {
  try { db?.close(); } catch {}
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未通过' : '✓ OpenCode SQLite 格式探针全部通过'));
process.exit(failures ? 1 : 0);
