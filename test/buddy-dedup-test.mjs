// buddy（codebuddy / workbuddy）开轮去重回归：同一条用户消息被源重写一次，只能出一张卡。
//
// 为什么要单独钉这一条：jsonl 是只追加的，CodeBuddy 改写同一条用户消息时会**再落一行**、
// `id` 与时间戳都相同（第二行把同一段话包进 <user_query>）。开轮只看 role 的话一张卡变两张 ——
// 本机 149 份会话实测 7 对，且这是**源的行为**，跟 off 那个字节错位 bug 无关（全量重扫后仍在）。
//
// 三条断言各守一个方向：
//   A. 重复行不开新轮（条目数 == 源里不同用户消息 id 数），且跳过重写行不影响后续正文归轮；
//   B. 详情侧与扫描侧同一判据：轮序号两边必须数得一样，否则点开的「用户输入」会串到别轮；
//   C. 反向情形：第一行是纯注入（抽取后为空，本就不开轮）→ 不能把 id 记成「已见过」，
//      否则第二行的真实正文会被一起吞掉，这一轮直接从页面上消失。
//
//   node buddy-dedup-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buddyUserText } from '../parsers/buddy.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14594;

const work = path.join(os.tmpdir(), 'al-buddydedup-' + Date.now());
const profile = path.join(work, 'profile');
const projDir = path.join(profile, '.codebuddy', 'projects', 'f-demo-proj');
fs.mkdirSync(projDir, { recursive: true });

const L = o => JSON.stringify(o);
const T0 = 1789000000000;
const user = (id, ts, text) => L({ id, timestamp: ts, type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
// CodeBuddy 的「重写」形态：同 id、同时间戳，正文换成 <user_query> 包裹
const userRewritten = (id, ts, text) => L({ id, timestamp: ts, type: 'message', role: 'user',
  content: [{ type: 'input_text', text: '<system-reminder>IDE 注入的上下文</system-reminder>\n<user_query>' + text + '</user_query>' }] });
const asst = (mid, ts, text) => L({ id: mid, timestamp: ts, type: 'message', role: 'assistant',
  providerData: { messageId: mid, requestModelName: 'glm-4.7' },
  message: { usage: { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 400 } },
  content: [{ type: 'output_text', text }] });
const call = (mid, ts, name) => L({ id: mid, timestamp: ts, type: 'function_call',
  providerData: { messageId: mid, requestModelName: 'glm-4.7' }, name, arguments: { p: 1 }, callId: 'cid-' + ts });
const metrics = (ts, dur) => L({ id: 'tm' + ts, timestamp: ts, type: 'turn-metrics', durationMs: dur, tokenDelta: 1020 });

// —— fixture：三轮真实对话，其中第二轮被源重写了一次（同 id 两行）——
const lines = [
  user('u1', T0, '第一个问题'),
  asst('a1', T0 + 1000, '回答一'),
  metrics(T0 + 2000, 2000),
  user('u2', T0 + 10000, '第二个问题'),
  L({ id: 'snap2', timestamp: T0 + 10001, type: 'file-history-snapshot' }),
  userRewritten('u2', T0 + 10000, '第二个问题'),   // ← 同 id 的重写行，不该开新轮
  call('a2', T0 + 11000, 'Read'),
  L({ id: 'a2r', timestamp: T0 + 11500, type: 'function_call_result', callId: 'cid-' + (T0 + 11000), output: 'file body' }),
  asst('a2', T0 + 12000, '回答二'),
  metrics(T0 + 13000, 3000),
  user('u3', T0 + 20000, '第三个问题'),            // 紧随其后：去重错了就会整体串一轮
  asst('a3', T0 + 21000, '回答三'),
  metrics(T0 + 22000, 2000),
];
const fp = path.join(projDir, 'sess-dedup.jsonl');
fs.writeFileSync(fp, lines.join('\n') + '\n');

// —— fixture 2（C 段）：第一行是纯注入（抽取后为空 → 本就不开轮），第二行才是同 id 的真实正文 ——
const lines2 = [
  user('v1', T0 + 100000, '<system-reminder>只有注入，没有用户正文</system-reminder>'),
  user('v1', T0 + 100000, '这条才是真实提问'),
  asst('b1', T0 + 101000, '回答'),
  metrics(T0 + 102000, 2000),
];
const fp2 = path.join(projDir, 'sess-inject-first.jsonl');
fs.writeFileSync(fp2, lines2.join('\n') + '\n');

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
// 不变量用解析器自己的抽取函数算（口径单一来源，别在测试里抄一份判据）
const openableUserIds = text => new Set(text.split('\n').filter(l => {
  try { const j = JSON.parse(l); return j.type === 'message' && j.role === 'user' && !!buddyUserText(j.content); } catch { return false; }
}).map(l => JSON.parse(l).id)).size;

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  let es = { entries: [] };
  for (let i = 0; i < 24; i++) {
    es = await get('/api/snapshot?agent=codebuddy&limit=50');
    if ((es.entries || []).length >= 4) break;
    await sleep(500);
  }
  const e1 = (es.entries || []).filter(e => e.session === 'sess-dedup');
  const e2 = (es.entries || []).filter(e => e.session === 'sess-inject-first');
  const byTime = [...e1].sort((a, b) => a.time - b.time); // snapshot 是时间倒序，按轮顺序比对要自己排

  // ---- A. 重复行不开新轮 ----
  ok('A · 三轮对话出三张卡（重写行没多开一轮）', e1.length === 3, e1.length + ' 张');
  ok('A · 条目数 == 源里不同用户消息 id 数', e1.length === openableUserIds(lines.join('\n')), e1.length + ' / ' + openableUserIds(lines.join('\n')));
  ok('A · 卡片按序是 u1/u2/u3', JSON.stringify(byTime.map(x => x.preview)) === '["第一个问题","第二个问题","第三个问题"]', JSON.stringify(byTime.map(x => x.preview)));
  const t2 = e1.find(x => x.preview === '第二个问题') || {};
  ok('A · 跳过重写行不吞后续内容（第二轮 tools=1、calls=1、token 计一次）',
    t2.tools === 1 && t2.calls === 1 && t2.tin === 600 && t2.tout === 20, `tools=${t2.tools} calls=${t2.calls} tin=${t2.tin} tout=${t2.tout}`);
  ok('A · 第二轮时长来自 turn-metrics', t2.dur === 3000, String(t2.dur));

  // ---- B. 详情与扫描同一判据 ----
  const det3 = await get('/api/entry?id=' + encodeURIComponent(byTime[byTime.length - 1].id) + '&full=1');
  ok('B · 第三轮详情用户输入不串轮', det3.user === '第三个问题', JSON.stringify(det3.user));
  const det2 = await get('/api/entry?id=' + encodeURIComponent(t2.id) + '&full=1');
  ok('B · 第二轮详情取到重写行的正文（<user_query> 抽取一致）', det2.user === '第二个问题', JSON.stringify(det2.user));
  ok('B · 第二轮详情工具与结果回填齐全', det2.tools.length === 1 && det2.tools[0].name === 'Read' && det2.tools[0].output === 'file body', JSON.stringify(det2.tools));

  // ---- C. 纯注入在前、真实正文在后：同一条 id 不能被一起吞掉 ----
  ok('C · 注入行为空时不登记 id（真实正文仍开轮）', e2.length === 1, e2.length + ' 张');
  const detC = e2.length ? await get('/api/entry?id=' + encodeURIComponent(e2[0].id) + '&full=1') : {};
  ok('C · 该轮详情用户输入是真实提问', detC.user === '这条才是真实提问', JSON.stringify(detC.user));

  // ---- D. 增量：重写行稍后才落盘时也不能多开一轮 ----
  fs.appendFileSync(fp, L({ id: 'u3', timestamp: T0 + 20000, type: 'message', role: 'user',
    content: [{ type: 'input_text', text: '<user_query>第三个问题</user_query>' }] }) + '\n');
  await sleep(2500);
  const es2 = await get('/api/snapshot?agent=codebuddy&limit=50');
  const e1b = (es2.entries || []).filter(e => e.session === 'sess-dedup');
  ok('D · 追加重写行后仍三张卡（增量续读同样去重）', e1b.length === 3, e1b.length + ' 张');
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ buddy 开轮去重成立：同 id 的用户消息只开一轮，详情与扫描对齐');
process.exit(fail ? 1 : 0);
