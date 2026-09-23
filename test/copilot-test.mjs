// GitHub Copilot CLI 接入验收：隔离 HOME，构造 events.jsonl + session-store.db fixture，走真实服务接口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = process.argv[2] || path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14603;
const work = path.join(os.tmpdir(), 'al-copilot-verify-' + Date.now());
const profile = path.join(work, 'profile');
const state = path.join(profile, '.copilot', 'session-state', 'sess-copilot-1');
const events = path.join(state, 'events.jsonl');
const dbPath = path.join(profile, '.copilot', 'session-store.db');
const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');
let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? ' —— ' + detail : ''));
};
const L = x => JSON.stringify(x);
const line = (type, data, timestamp) => L({ type, data, timestamp, id: type + '-' + timestamp });

function makeDb() {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE assistant_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT,
      parent_tool_call_id TEXT, model TEXT NOT NULL, copilot_usage_model TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
      reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, duration_ms INTEGER,
      time_to_first_token_ms INTEGER, output_ttft_ms REAL, inter_token_latency_ms INTEGER,
      initiator TEXT, api_endpoint TEXT, reasoning_effort TEXT, finish_reason TEXT,
      content_filter_triggered INTEGER, token_details_json TEXT, created_at TEXT
    );
  `);
  db.prepare('INSERT INTO sessions (id,cwd,summary,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run('sess-copilot-1', 'F:\\proj\\copilot-demo', 'Copilot fixture', '2026-09-18T06:00:00.000Z', '2026-09-18T06:00:10.000Z');
  const ins = db.prepare(`INSERT INTO assistant_usage_events
    (session_id,turn_index,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,duration_ms,time_to_first_token_ms,finish_reason,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('sess-copilot-1', 0, 'mai-code-1.1-flash', 1200, 40, 300, 0, 0, 875, 220, 'stop', '2026-09-18T06:00:01.100Z');
  ins.run('sess-copilot-1', 1, 'mai-code-1.1-flash', 1800, 60, 800, 0, 0, 1200, 300, 'stop', '2026-09-18T06:00:04.100Z');
  db.close();
}

function makeEvents() {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'workspace.yaml'), [
    'id: sess-copilot-1',
    'cwd: F:\\proj\\copilot-demo',
    'name: copilot fixture',
  ].join('\n') + '\n');
  const rows = [
    line('session.start', { sessionId: 'sess-copilot-1', context: { cwd: 'F:\\proj\\copilot-demo' } }, '2026-09-18T06:00:00.000Z'),
    line('user.message', { content: '第一轮 Copilot 提问', turnId: '0' }, '2026-09-18T06:00:01.000Z'),
    line('assistant.message', { content: '第一轮 Copilot 回复', model: 'mai-code-1.1-flash', turnId: '0', toolRequests: [{ id: 'tool-1', name: 'powershell', arguments: { command: 'Get-ChildItem' } }] }, '2026-09-18T06:00:02.000Z'),
    line('assistant.turn_end', { turnId: '0' }, '2026-09-18T06:00:02.500Z'),
    line('user.message', { content: '第二轮 Copilot 提问', turnId: '1' }, '2026-09-18T06:00:04.000Z'),
    line('assistant.message', { content: '第二轮 Copilot 回复', model: 'mai-code-1.1-flash', turnId: '1' }, '2026-09-18T06:00:05.000Z'),
    line('assistant.turn_end', { turnId: '1' }, '2026-09-18T06:00:05.500Z'),
  ];
  fs.writeFileSync(events, rows.join('\n') + '\n');
}

async function get(base, p) {
  const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) });
  return r.json();
}

let child;
try {
  makeEvents();
  makeDb();
  const env = {
    ...process.env, USERPROFILE: profile, HOME: profile,
    APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
    AGENT_LOG_PORT: String(PORT),
  };
  child = spawn(process.execPath, [SERVER], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const base = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(150); }
  let snap = { entries: [] };
  for (let i = 0; i < 40; i++) {
    snap = await get(base, '/api/snapshot?agent=copilot&limit=100');
    if ((snap.agents?.copilot || 0) >= 2) break;
    await sleep(250);
  }
  const diag = await get(base, '/api/diagnose');
  const row = diag.agents.find(a => a.name === 'copilot');
  check(row?.registered, 'copilot 自动发现并注册', row ? JSON.stringify({ kind: row.kind, state: row.state }) : '无诊断行');
  check(row?.kind === 'copilot', 'kind 是 copilot', row?.kind || '');
  check((snap.entries || []).length === 2, '两轮会话被解析', String(snap.entries?.length || 0));
  const first = (snap.entries || []).find(e => e.preview === '第一轮 Copilot 提问');
  check(!!first, '用户输入进入卡片预览');
  check(first?.tin === 1200 && first?.tout === 40 && first?.tcache === 300, 'SQLite 用量补齐 token', first ? `${first.tin}/${first.tout}/${first.tcache}` : '');
  check(first?.calls === 1 && first?.tools === 1, '调用与工具计数正确', first ? `${first.calls}/${first.tools}` : '');
  const detail = first ? await get(base, '/api/entry?id=' + encodeURIComponent(first.id)) : {};
  check(detail.user === '第一轮 Copilot 提问', '详情用户输入正确', JSON.stringify(detail.user));
  check(String(detail.assistant || '').includes('第一轮 Copilot 回复'), '详情 AI 输出正确');
  check(detail.tools?.[0]?.name === 'powershell', '详情工具名称正确', JSON.stringify(detail.tools?.[0] || null));
  check(detail.calls?.[0]?.model === 'mai-code-1.1-flash', '详情调用模型正确', JSON.stringify(detail.calls?.[0] || null));

  // 尾部半行不应产生新轮；补全后下一次 scan 才出现。
  const partial = line('user.message', { content: '第三轮半行', turnId: '2' }, '2026-09-18T06:00:07.000Z');
  fs.appendFileSync(events, partial.slice(0, Math.floor(partial.length / 2)));
  snap = await get(base, '/api/snapshot?agent=copilot&limit=100&scan=1');
  check((snap.entries || []).length === 2, '尾部半行被忽略');
  fs.appendFileSync(events, partial.slice(Math.floor(partial.length / 2)) + '\n');
  fs.appendFileSync(events, line('assistant.message', { content: '第三轮补全回复', model: 'mai-code-1.1-flash', turnId: '2' }, '2026-09-18T06:00:08.000Z') + '\n');
  fs.appendFileSync(events, line('assistant.turn_end', { turnId: '2' }, '2026-09-18T06:00:08.500Z') + '\n');
  snap = await get(base, '/api/snapshot?agent=copilot&limit=100&scan=1');
  check((snap.entries || []).length === 3, '补全半行后新增一轮', String(snap.entries?.length || 0));
  check(new Set((snap.entries || []).map(e => e.id)).size === 3, '增量扫描不重复');
  await fetch(base + '/api/shutdown', { method: 'POST' });
} catch (e) {
  failures++;
  console.error(e?.stack || e);
} finally {
  try { if (child?.pid) process.kill(child.pid); } catch {}
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
console.log(failures ? `\n✗ ${failures} 项失败` : '\n✓ Copilot 接入测试通过');
process.exit(failures ? 1 : 0);
