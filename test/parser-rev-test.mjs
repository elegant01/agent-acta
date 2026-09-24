// 守住一条约定：**OFF_KINDS 里某个 kind 的「落盘 turns 口径」变了，PARSER_REV[kind] 必须 +1**。
//
// 这条约定为什么值钱：那些 kind 的文件偏移与解析结果都落盘在 `~/.agent-acta/index/<kind>.json`，
// 服务启动时 loadIndex() 会把它恢复回来。口径改了却不 bump，恢复出来的就是旧口径条目，
// 而**重扫也救不回来** —— 文件 mtime/size 都没变，`off` 又已经推到文件尾，
// 走的是 scanXxxFile 开头那句「m/s 相等就直接 return」的短路。用户看到的是
// 「升级了、重启了，页面还是老样子」，且永远不会自愈。
// 2026-09-16 codex「用户输入恒为空」就是这么踩的：口径改了、rev 没加，装完还是空。
//
// 两条断言各管一半，缺一不可：
//   A. 预置一份**没有 rev 的 index**（正是老版本写出来的样子，turns 是旧口径）再启动，
//      断言条目被丢弃并重扫 —— 证明「rev 检查对 codex 真的生效」，也证明 codex 在 PARSER_REV 里。
//   B. 把当前代码解析 fixtures 得到的条目规范化成一个指纹，与 GOLDEN 比 ——
//      **口径一变指纹就变**，于是「改了口径忘了 bump」当场变红。A 拦不住这种，只有 B 能。
//
// 红了怎么办（B 的提示里也会再写一遍）：把 PARSER_REV.codex +1，再把下面 GOLDEN 的
// rev / sha 一起改成新值。若你确认只是无害重构、落盘内容其实没变，那指纹也不会变、不会红。
//
//   node parser-rev-test.mjs
//
// 有没有牙（两个场景都已实测，正是为什么两条都要）：
//   ① 把 server 里 PARSER_REV 的 `codex: 1` 删掉 —— A 的第二条立刻红（preview 回落到 ""，就是同事那症状），
//      B 跟着红（条目内容变了）。
//   ② 只把 codexUserText 的 item_completed 那支改成 `if (false)`、rev 不动 —— **A 的前三条仍然全绿**
//      （rev 机制没坏，它管不着「该不该 bump」），只有「Desktop 方言」那条和 B 红。
//      这就是「改了口径忘了 bump」唯一能被抓住的地方。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14614;

// —— 口径指纹的金标准 ——
// sha 变了 = 落盘 turns 的内容变了 = 口径变了 = 必须 bump PARSER_REV 并更新这里。
const GOLDEN = {
  codex: { rev: 3, sha: 'a5b4baa6abaf' },
};

const work = path.join(os.tmpdir(), 'al-parserrev-' + Date.now());
const profile = path.join(work, 'profile');
const home = path.join(profile, '.codex', 'sessions', '2026', '09', '15');
fs.mkdirSync(home, { recursive: true });

const L = o => JSON.stringify(o);

// —— fixture 1：老方言（event_msg/user_message）——
const oldLines = [
  L({ timestamp: '2026-09-15T10:00:00.000Z', type: 'session_meta', payload: { id: 'olde-0001', cwd: '/Users/liuwenjie/OldDialect', cli_version: '0.153.4' } }),
  L({ timestamp: '2026-09-15T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', started_at: 1789000001, model_context_window: 200000 } }),
  L({ timestamp: '2026-09-15T10:00:01.100Z', type: 'event_msg', payload: { type: 'user_message', message: '老方言的提问' } }),
  L({ timestamp: '2026-09-15T10:00:01.900Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.4-mini' } }),
  L({ timestamp: '2026-09-15T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec', call_id: 'c1', arguments: JSON.stringify({ cmd: 'ls' }) } }),
  L({ timestamp: '2026-09-15T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: [{ type: 'text', text: 'a.py' }, { type: 'text', text: 'b.py' }] } }),
  L({ timestamp: '2026-09-15T10:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '老方言的回复' }] } }),
  L({ timestamp: '2026-09-15T10:00:05.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1200, output_tokens: 300, cached_input_tokens: 800 } } } }),
  L({ timestamp: '2026-09-15T10:00:06.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
];
const oldFp = path.join(home, 'rollout-2026-09-15T10-00-00-olde-0001.jsonl');
fs.writeFileSync(oldFp, oldLines.join('\n') + '\n');

// —— fixture 2：Codex Desktop 方言（event_msg/item_completed）——
const dskLines = [
  L({ timestamp: '2026-09-15T11:00:00.000Z', type: 'session_meta', payload: { id: 'dsk-0001', cwd: '/Users/liuwenjie/DesktopDialect', originator: 'Codex Desktop', cli_version: '0.153.4' } }),
  L({ timestamp: '2026-09-15T11:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't9', started_at: 1789003601, model_context_window: 258400 } }),
  L({ timestamp: '2026-09-15T11:00:02.000Z', type: 'turn_context', payload: { turn_id: 't9', model: 'gpt-5.6-sol' } }),
  L({ timestamp: '2026-09-15T11:00:03.000Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: 'dsk-0001', turn_id: 't9', item: { type: 'UserMessage', id: 'i1', client_id: 'c1', content: [{ type: 'text', text: 'desktop 方言的提问', text_elements: [] }] }, started_at_ms: 1789003603000, completed_at_ms: 1789003603000 } }),
  L({ timestamp: '2026-09-15T11:00:04.000Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: 'dsk-0001', turn_id: 't9', item: { type: 'AgentMessage', id: 'm1', content: [{ type: 'Text', text: 'desktop 方言的回复' }], phase: 'final_answer' }, started_at_ms: 1789003604000, completed_at_ms: 1789003605000 } }),
  L({ timestamp: '2026-09-15T11:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'desktop 方言的回复' }] } }),
  L({ timestamp: '2026-09-15T11:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 19447, output_tokens: 13, cached_input_tokens: 0 } } } }),
  L({ timestamp: '2026-09-15T11:00:07.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'desktop 方言的回复', started_at: 1789003601, completed_at: 1789003607 } }),
];
fs.writeFileSync(path.join(home, 'rollout-2026-09-15T11-00-00-dsk-0001.jsonl'), dskLines.join('\n') + '\n');

// —— 预置一份「老版本写出来的」index：没有 rev 键，turns 是旧口径（preview 空）——
// 目的就是让 loadIndex 的 `need != null && rev !== need` 这句来决定命运：
// 有 rev（且与盘上不符）→ 丢弃重扫；没有 rev 这一项 → 旧条目被原样恢复出来。
const st = fs.statSync(oldFp);
const indexPath = path.join(profile, '.agent-acta', 'index', 'codex.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = {
  idx: 0, time: 1789000001000, lastTs: 1789000006000, tin: 1200, tout: 300, tcache: 800,
  tools: 1, calls: 1, ctx: 200000, models: ['gpt-5.4-mini'], mids: [], err: false, preview: '', user: '',
};
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2,   // ⚠️ 故意不写 rev —— 老版本（PARSER_REV 里还没有 codex）落盘就是这个样子
  files: [[oldFp, { agent: 'codex', kind: 'codex', m: st.mtimeMs, s: st.size, off: st.size, data: { cwd: '/Users/liuwenjie/OldDialect', sessionId: 'olde-0001', turns: [staleTurn], emitted: 1 } }]],
}));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

// 只取「解析器算出来的」字段。**不含 id** —— 它内嵌了隔离 HOME 的绝对路径，每次跑都不同。
function fingerprint(entries) {
  const norm = entries.map(e => ({
    project: e.project, session: e.session, time: e.time, dur: e.dur, status: e.status,
    tin: e.tin, tout: e.tout, tcache: e.tcache, total: e.total, ctx: e.ctx,
    rounds: e.rounds, tools: e.tools, calls: e.calls, models: e.models, preview: e.preview,
  })).sort((a, b) => (a.project + a.time) < (b.project + b.time) ? -1 : 1);
  return crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex').slice(0, 12);
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  let snap = { entries: [] };
  for (let i = 0; i < 24; i++) {
    snap = await get('/api/snapshot?agent=codex&limit=50');
    if ((snap.entries || []).length >= 2) break;
    await sleep(500);
  }
  const entries = snap.entries || [];
  const oldE = entries.find(e => e.project === '/Users/liuwenjie/OldDialect') || {};
  const dskE = entries.find(e => e.project === '/Users/liuwenjie/DesktopDialect') || {};

  // ---- A. 预置的旧 index 必须被丢弃重扫（PARSER_REV.codex 存在且生效）----
  ok('两份 fixture 都扫到', !!oldE.project && !!dskE.project, entries.length + ' 条');
  ok('A · 旧 index（无 rev）里的空 preview 没被沿用', oldE.preview === '老方言的提问', JSON.stringify(oldE.preview));
  ok('A · 旧 index 是被丢弃重扫的（模型来自日志而非 index）', JSON.stringify(oldE.models) === '["gpt-5.4-mini"]', JSON.stringify(oldE.models));
  ok('A · 老方言的工具/token 仍是重扫出来的', oldE.tools === 1 && oldE.tin === 1200 && oldE.tout === 300, `tools=${oldE.tools} tin=${oldE.tin}`);
  ok('A · Desktop 方言的用户输入解析正常', (dskE.preview || '').trim() === 'desktop 方言的提问', JSON.stringify(dskE.preview));

  // ---- B. 口径指纹（改了口径没 bump rev，就靠这条变红）----
  const sha = fingerprint(entries);
  const g = GOLDEN.codex;
  if (sha === g.sha) {
    ok('B · codex 口径指纹与 GOLDEN 一致', true, sha);
  } else {
    fail++;
    console.log('  ✗ B · codex 口径指纹变了  ' + sha + '  ≠ GOLDEN ' + g.sha);
    console.log('');
    console.log('    你改动了 codex 的**落盘内容**。请依次做完：');
    console.log('      ① agent-acta-server.mjs 里 PARSER_REV.codex 从 ' + g.rev + ' 改成 ' + (g.rev + 1) + '  ← 漏了这步，');
    console.log('         老用户升级后会照旧 index 恢复出旧口径条目，且重扫补不回来（这次就是这个坑）');
    console.log('      ② 把本文件 GOLDEN.codex 改成 { rev: ' + (g.rev + 1) + ", sha: '" + sha + "' }");
    console.log('      ③ 若确认只是无害重构：也照上面做一遍 —— 落盘内容变了就该让老 index 失效');
    console.log('');
  }
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ PARSER_REV 约定成立：旧 index 会失效重扫，口径指纹未漂移');
process.exit(fail ? 1 : 0);
