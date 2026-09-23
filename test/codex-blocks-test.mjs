// 日志值渲染回归：**任何日志字段都不许变成 `[object Object]`**。
//
// 起因是同事 Mac 上的一张截图：codex 卡片展开后，「工具调用」区的工具名与输入都正常，
// **输出**只有一串 `[object Object],[object Object]`（另一条三个）。日志本身完全正常，
// 症状却像整条记录坏了。根因是较新版本的 codex 把 function_call_output 的 output（以及
// user_message 的 message）写成**内容块数组** `[{type:'text',text:…}, …]`，
// 而 trunc() 里是一句 `String(s)` —— 两块 → 两个 [object Object]，三块 → 三个。
// 同类坑还有 models：某个 agent 的某个版本把模型名写成对象，卡片标题就成了
// `[object Object], [object Object]…`（见服务端 modelName 的注释）。
//
// 这个脚本造一份**这两种形态的真日志**（隔离 HOME，不动真实数据），把真服务跑起来，
// 直接问 /api/snapshot 与 /api/entry —— 走的是解析器本尊，不是复刻逻辑。
//
// 第二份 fixture 是同一个同事后来的另一张截图：轮次/token/AI 输出都在，**只有「用户输入」是空的**。
// 根因不是渲染而是**事件口径**——他那份 rollout 里 `event_msg/user_message` 一条都没有
// （cli_version 与本机同为 0.153.4，却换了落点），用户输入搬到了
// `event_msg/item_completed` 的 `item`（type=UserMessage）的 `content`。解析器只认老的那支，
// 所以用户输入恒为空。下面这两条断言就是钉死这件事的（样本取自真文件）。
//
//   node codex-blocks-test.mjs
//
// 有没有牙：把 server 里 trunc 第一行改回 `String(s ?? '')` 再跑，工具输出那几条会立刻变红，
// 打出来的正是截图里那两串（已实测）；把扫描/详情侧的 codexUserText 拆掉，
// 后两条「用户输入」断言会变红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, "..", "agent-acta-server.mjs");
const PORT = 14589;

const work = path.join(os.tmpdir(), 'al-codex-verify-' + Date.now());
const profile = path.join(work, 'profile');
const sessDir = path.join(profile, '.codex', 'sessions', '2026', '09', '15');
fs.mkdirSync(sessDir, { recursive: true });

// —— 一份「新版 codex」形态的 rollout ——
const L = o => JSON.stringify(o);
const lines = [
  L({ timestamp: '2026-09-15T10:00:00.000Z', type: 'session_meta', payload: { id: 'vtest-0001', cwd: '/Users/liuwenjie/Documents/Develop/dify-sop', cli_version: '0.9x' } }),
  L({ timestamp: '2026-09-15T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', started_at: 1789000001, model_context_window: 200000 } }),
  // user_message 也是内容块数组 —— 卡片副行（preview）同样会被它带出 [object Object]
  L({ timestamp: '2026-09-15T10:00:01.100Z', type: 'event_msg', payload: { type: 'user_message', message: [{ type: 'text', text: '把策略里的固定工作时间抽出来' }] } }),
  // 模型名也可能是对象 —— 卡片标题就是 models.join(', ')，同样会渲成 [object Object]
  L({ timestamp: '2026-09-15T10:00:01.900Z', type: 'turn_context', payload: { turn_id: 't1', cwd: '/Users/liuwenjie/Documents/Develop/dify-sop', model: { slug: 'gpt-5.4-mini' } } }),
  L({ timestamp: '2026-09-15T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec', call_id: 'call_1', arguments: JSON.stringify({ cmd: 'apply_patch' }) } }),
  // ★ 问题的根源：output 是**两块**内容块
  L({ timestamp: '2026-09-15T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'text', text: 'Done! 已新增 build_fixed_time.py' }, { type: 'text', text: 'Success. Updated the following files: A build_fixed_time.py' }] } }),
  L({ timestamp: '2026-09-15T10:00:04.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec', call_id: 'call_2', arguments: JSON.stringify({ cmd: 'ls' }) } }),
  // ★ 三块
  L({ timestamp: '2026-09-15T10:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_2', output: [{ type: 'text', text: 'a.py' }, { type: 'text', text: 'b.py' }, { type: 'text', text: 'c.py' }] } }),
  L({ timestamp: '2026-09-15T10:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1200, output_tokens: 300, cached_input_tokens: 800 } } } }),
  L({ timestamp: '2026-09-15T10:00:07.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
];
const fp = path.join(sessDir, 'rollout-2026-09-15T10-00-00-vtest-0001.jsonl');
fs.writeFileSync(fp, lines.join('\n') + '\n');

// —— 「Codex Desktop 方言」的一份 rollout（取自同事 Mac 的真文件，逐行原样）——
// 特征：整份没有 user_message，用户输入只在 event_msg/item_completed 的 item 里。
const dSessDir = path.join(profile, '.codex', 'sessions', '2026', '09', '16');
fs.mkdirSync(dSessDir, { recursive: true });
const desktopLines = [
  L({ timestamp: '2026-09-16T08:04:16.650Z', ordinal: 0, type: 'session_meta', payload: { session_id: '01a0a93e-bc88-75c0-92da-e9e7fdd4011b', id: '01a0a93e-bc88-75c0-92da-e9e7fdd4011b', timestamp: '2026-09-16T08:04:16.137Z', cwd: '/Users/liuwenjie/Documents/Codex/2026-09-16/hi', originator: 'Codex Desktop', cli_version: '0.153.4', source: 'vscode' } }),
  L({ timestamp: '2026-09-16T08:04:16.651Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: '01a0a93e-be41-7061-86cb-798f85321aa0', started_at: 1789545856, model_context_window: 258400, collaboration_mode_kind: 'default' } }),
  // 注入物同样挂在 role=user 上 —— 这就是不能拿 response_item 兜底的原因
  L({ timestamp: '2026-09-16T08:04:16.700Z', ordinal: 5, type: 'response_item', payload: { type: 'message', id: 'msg_env', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/Users/liuwenjie/Documents/Codex/2026-09-16/hi</cwd>\n</environment_context>' }] } }),
  L({ timestamp: '2026-09-16T08:04:16.750Z', ordinal: 7, type: 'turn_context', payload: { turn_id: '01a0a93e-be41-7061-86cb-798f85321aa0', cwd: '/Users/liuwenjie/Documents/Codex/2026-09-16/hi', model: 'gpt-5.6-sol' } }),
  // ★ 用户输入在这里。老口径的 event_msg/user_message 整份不存在。
  L({ timestamp: '2026-09-16T08:04:16.880Z', ordinal: 9, type: 'event_msg', payload: { type: 'item_completed', thread_id: '01a0a93e-bc88-75c0-92da-e9e7fdd4011b', turn_id: '01a0a93e-be41-7061-86cb-798f85321aa0', item: { type: 'UserMessage', id: '01a0a93e-bf70-7080-a5aa-9e50299fd655', client_id: '5c62c38c-849f-4e67-a94f-e6e02180e8ac', content: [{ type: 'text', text: 'hi\n', text_elements: [] }] }, started_at_ms: 1789545856880, completed_at_ms: 1789545856880 } }),
  // item_completed 里也夹着 AgentMessage：它不该被当成用户输入（codexUserText 对它是空串）
  L({ timestamp: '2026-09-16T08:04:20.135Z', ordinal: 10, type: 'event_msg', payload: { type: 'item_completed', thread_id: '01a0a93e-bc88-75c0-92da-e9e7fdd4011b', turn_id: '01a0a93e-be41-7061-86cb-798f85321aa0', item: { type: 'AgentMessage', id: 'msg_075398d7646491b9', content: [{ type: 'Text', text: 'Hi! What can I help you with?' }], phase: 'final_answer' }, started_at_ms: 1789545859919, completed_at_ms: 1789545860135 } }),
  L({ timestamp: '2026-09-16T08:04:20.200Z', ordinal: 11, type: 'response_item', payload: { type: 'message', id: 'msg_075398d7646491b9', role: 'assistant', content: [{ type: 'output_text', text: 'Hi! What can I help you with?' }] } }),
  L({ timestamp: '2026-09-16T08:04:20.900Z', ordinal: 13, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 19447, cached_input_tokens: 0, output_tokens: 13, reasoning_output_tokens: 0 }, last_token_usage: { input_tokens: 19447, cached_input_tokens: 0, output_tokens: 13, reasoning_output_tokens: 0 } } } }),
  L({ timestamp: '2026-09-16T08:04:20.950Z', ordinal: 14, type: 'event_msg', payload: { type: 'task_complete', turn_id: '01a0a93e-be41-7061-86cb-798f85321aa0', last_agent_message: 'Hi! What can I help you with?', started_at: 1789545856, completed_at: 1789545860, duration_ms: 4020 } }),
];
fs.writeFileSync(path.join(dSessDir, 'rollout-2026-09-16T16-04-16-01a0a93e-bc88-75c0-92da-e9e7fdd4011b.jsonl'), desktopLines.join('\n') + '\n');

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (name, cond, extra = '') => { if (!cond) fail++; console.log((cond ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + extra : '')); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  let snap = { entries: [] };
  // 等两份 fixture 都扫到（老方言 1 条 + Desktop 方言 1 条）
  for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?agent=codex&limit=10'); if ((snap.entries || []).length >= 2) break; await sleep(500); }
  ok('扫到两份 codex 日志', (snap.entries || []).length >= 2, (snap.entries || []).length + ' 条');

  const entries = snap.entries || [];
  // 按模型名取，不按下标 —— 两份 fixture 的扫描顺序不该影响断言
  const e = entries.find(x => (x.models || [])[0] === 'gpt-5.4-mini') || {};
  const eD = entries.find(x => (x.models || [])[0] === 'gpt-5.6-sol') || {};
  ok('卡片副行（preview）是用户原话', e.preview === '把策略里的固定工作时间抽出来', JSON.stringify(e.preview));

  const d = await get('/api/entry?id=' + encodeURIComponent(e.id));
  ok('详情有 2 个工具调用', (d.tools || []).length === 2, (d.tools || []).length + ' 个');

  const t0 = (d.tools || [])[0] || {}, t1 = (d.tools || [])[1] || {};
  // 修复前：这两处正是 "[object Object],[object Object]" 和 "[object Object],[object Object],[object Object]"
  ok('两块输出的工具', t0.output === 'Done! 已新增 build_fixed_time.py\nSuccess. Updated the following files: A build_fixed_time.py', JSON.stringify(t0.output));
  ok('三块输出的工具', t1.output === 'a.py\nb.py\nc.py', JSON.stringify(t1.output));
  ok('整份详情里没有 [object Object]', !JSON.stringify(d).includes('object Object'), '');

  // 同一类坑的另一面：models 是对象时，快照里也必须是字符串（页面拿它 join 成卡片标题）
  ok('卡片标题的模型名是字符串', Array.isArray(e.models) && e.models.length === 1 && e.models[0] === 'gpt-5.4-mini', JSON.stringify(e.models));
  ok('快照整份没有 [object Object]', !JSON.stringify(snap).includes('object Object'), '');

  // ---- Codex Desktop 方言：用户输入在 item_completed 里，不在 user_message 里 ----
  ok('Desktop 方言的轮次扫到了', !!eD.id, JSON.stringify(eD.models));
  ok('Desktop 方言卡片副行是用户原话', (eD.preview || '').trim() === 'hi', JSON.stringify(eD.preview));
  const dD = await get('/api/entry?id=' + encodeURIComponent(eD.id));
  ok('Desktop 方言「用户输入」= hi', (dD.user || '').trim() === 'hi', JSON.stringify(dD.user));
  // AgentMessage 也走 item_completed，绝不能被当成用户输入落到 user 上
  ok('Desktop 方言的用户输入不是 AI 回复', !(dD.user || '').includes('What can I help'), JSON.stringify(dD.user));
  ok('Desktop 方言 AI 输出没丢', dD.assistant === 'Hi! What can I help you with?', JSON.stringify(dD.assistant));
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (fail) console.log('  （临时目录保留：' + work + '）');
  else { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 内容块形态的 codex 输出能正常渲染，不再出现 [object Object]');
process.exit(fail ? 1 : 0);
