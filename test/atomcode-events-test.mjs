// atomcode 两代落盘格式的回归测试（2026-10-12 起 atomcode 自己换了盘上格式）。
//
//   老一代：<uuid>.meta（轮统计）+ <uuid>.jsonl（一行一轮）
//   新一代：<uuid>.index（≡.meta，只多 format_version）+ <uuid>.events（事件流，一轮摊成多个事件）
//
// 覆盖：
//   A. 新一代出条目：轮时间取 turn_start.at（全项目口径＝轮起点）、预览取 user_message、
//      工具名计数取 tool_started，token/时长仍来自 .index 的 turn_stats。
//   B. 详情：assistant 逐 round 累加、工具按 call.id 回填 output/error、
//      没有配对发起的孤零回执也要留下（名字标 '?'，不静默丢）。
//   C. 逐次明细：10-12 起 atomcode 不再写 datalog ⇒ 用 .events 自己的逐轮账顶上，
//      且 tin 口径＝prompt − cached，与 .index 的 model_usage 对账必须逐项相等。
//   D. 两代并存：同一 hash 目录里老会话不被新会话挤掉。
//   E. 增量：追加一轮后重扫，旧条目不重发、新轮出现。
//
// 不启服务端 —— 全部走库级入口（同 droid-test 的取向）。
//   node atomcode-events-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanAtomcodeDir, atomcodeEntryContent } from '../parsers/atomcode.mjs';
import { entries, srcs, files } from '../parsers/shared.mjs';

const work = path.join(os.tmpdir(), 'al-ac-events-' + Date.now());
const DIR = path.join(work, 'sessions', 'a1b2c3d4');
fs.mkdirSync(DIR, { recursive: true });

const U_NEW = '11111111-2222-4333-8444-555555555555';
const U_OLD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const T0 = 1792000000000;

let fail = 0;
const ok = (label, cond, detail) => {
  console.log((cond ? '  ✓ ' : '  ✗ ') + label + (cond || !detail ? '' : '  → ' + detail));
  if (!cond) fail++;
};
const w = (name, text) => fs.writeFileSync(path.join(DIR, name), text);
const ev = (at, event) => JSON.stringify({ seq: 0, at, event });

// ---- 新一代：.index + .events ----
const idx = {
  v: 1, id: U_NEW, name: '新一代会话', owner: 'native', working_dir: 'F:\\work\\demo',
  created_at: T0, updated_at: T0 + 9000, turn_count: 2, message_count: 4, format_version: 13,
  turn_stats: [
    { turn_id: 1, duration_ms: 1000, total_tokens: 1350, used_tokens: 1350, ctx_window: 200000, round_count: 2, tool_call_count: 1, errored: false, model_usage: [{ model_id: 'glm5.3-flash', provider_id: 'p', tokens: { input: 300, output: 50, cached_input: 1000 } }] },
    { turn_id: 2, duration_ms: 2000, total_tokens: 1500, used_tokens: 1500, ctx_window: 200000, round_count: 1, tool_call_count: 0, errored: true, model_usage: [{ model_id: 'glm5.3-flash', provider_id: 'p', tokens: { input: 500, output: 100, cached_input: 900 } }] },
  ],
};
const evLines = [
  JSON.stringify({ header: { version: 1, id: U_NEW, created_at: T0, cwd: 'F:\\work\\demo' } }),
  ev(T0, { kind: 'turn_start', turn: 1 }),
  ev(T0 + 10, { kind: 'user_message', turn: 1, text: '第一行\n第二行' }),
  ev(T0 + 20, { kind: 'injected', turn: 1, text: '注入的上下文', origin: 'memory' }),
  ev(T0 + 100, { kind: 'request_header', turn: 1, round: 1, model: 'glm5.3-flash', reason: 'series' }),
  ev(T0 + 400, { kind: 'assistant_message', turn: 1, round: 1, text: '答复一', reasoning: '想了一下', tool_calls: [{ id: 'c1', name: 'edit_file', arguments: '{"p":1}' }], meta: { elapsed_ms: 300 } }),
  ev(T0 + 410, { kind: 'usage', turn: 1, round: 1, usage: { prompt: 900, completion: 30, cached: 800 } }),
  ev(T0 + 420, { kind: 'tool_started', turn: 1, round: 1, call: { id: 'c1', name: 'edit_file', arguments: '{"path":"a.ts"}' } }),
  ev(T0 + 500, { kind: 'tool_result_logged', turn: 1, round: 1, call_id: 'c1', content: '改好了', is_error: false }),
  ev(T0 + 600, { kind: 'request_header', turn: 1, round: 2, model: 'glm5.3-flash', reason: 'series' }),
  ev(T0 + 700, { kind: 'assistant_message', turn: 1, round: 2, text: '答复二', meta: { elapsed_ms: 100 } }),
  ev(T0 + 710, { kind: 'usage', turn: 1, round: 2, usage: { prompt: 400, completion: 20, cached: 200 } }),
  ev(T0 + 800, { kind: 'tool_result_logged', turn: 1, round: 2, call_id: 'c-孤儿', content: '没配对的结果', is_error: true }),
  ev(T0 + 1000, { kind: 'turn_end', turn: 1, stop: 'end_turn' }),
  ev(T0 + 5000, { kind: 'turn_start', turn: 2 }),
  ev(T0 + 5010, { kind: 'user_message', turn: 2, text: '再来一轮' }),
  ev(T0 + 5200, { kind: 'request_header', turn: 2, round: 1, model: 'glm5.3-flash', reason: 'series' }),
  ev(T0 + 5900, { kind: 'usage', turn: 2, round: 1, usage: { prompt: 1400, completion: 100, cached: 900 } }),
  ev(T0 + 7000, { kind: 'turn_end', turn: 2, stop: 'error' }),
];
w(U_NEW + '.index', JSON.stringify(idx));
w(U_NEW + '.events', evLines.join('\n') + '\n');

// ---- 老一代：.meta + .jsonl（同一目录，验两代并存）----
w(U_OLD + '.meta', JSON.stringify({
  v: 1, id: U_OLD, name: '老一代会话', working_dir: 'F:\\work\\demo', created_at: T0 - 9e6, updated_at: T0 - 8e6,
  turn_count: 1, message_count: 2,
  turn_stats: [{ turn_id: 1, duration_ms: 800, total_tokens: 900, ctx_window: 200000, round_count: 1, tool_call_count: 1, errored: false, model_usage: [{ model_id: 'deepseek-v4', tokens: { input: 100, output: 20, cached_input: 300 } }] }],
}));
w(U_OLD + '.jsonl', JSON.stringify({ turn_id: 1, ts: T0 - 8e6, started_at: T0 - 8000800, user: '老格式提问', assistant: '老格式答复', tools: [{ name: 'read_file', args: '{}', result: '内容', is_error: false }] }) + '\n');

try {
  scanAtomcodeDir('atomcode', fs.readdirSync(DIR), DIR);
  const byTurn = t => [...entries.values()].find(e => srcs.get(e.id)?.turn === t && srcs.get(e.id)?.file.endsWith('.events'));
  const e1 = byTurn(1), e2 = byTurn(2);

  // A.
  ok('A1 · 新一代两行轮都出了条目', !!e1 && !!e2, `e1=${!!e1} e2=${!!e2}`);
  ok('A2 · 轮时间取 turn_start.at（轮起点，不是 turn_end）', e1?.time === T0, String(e1?.time));
  ok('A3 · 预览取 user_message 且换行折成空格', e1?.preview === '第一行 第二行', JSON.stringify(e1?.preview));
  ok('A4 · injected 不开预览也不计工具', e1?.preview === '第一行 第二行' && e1?.toolNames?.edit_file === 1, JSON.stringify(e1?.toolNames));
  ok('A5 · token/时长仍走 .index 的 turn_stats', e1?.tin === 300 && e1?.tout === 50 && e1?.tcache === 1000 && e1?.dur === 1000,
    `${e1?.tin}/${e1?.tout}/${e1?.tcache}/${e1?.dur}`);
  ok('A6 · errored 轮照常出条目并标成 error', e2?.status === 'error', String(e2?.status));
  ok('A7 · 会话名取 .index 的 name', e1?.session === '新一代会话', String(e1?.session));

  // B.
  const det = e1 && atomcodeEntryContent(srcs.get(e1.id), false, e1);
  ok('B1 · assistant 逐 round 累加（不覆盖）', det?.assistant === '答复一\n\n---\n\n答复二', JSON.stringify(det?.assistant));
  ok('B2 · 工具按 call.id 回填 output/error', det?.tools?.[0]?.output === '改好了' && det?.tools?.[0]?.name === 'edit_file',
    JSON.stringify(det?.tools?.[0] || null));
  ok('B3 · 没配对的孤零回执也留下，名字标 ?、错误保住', det?.tools?.length === 2 && det.tools[1].name === '?' && det.tools[1].error === true,
    JSON.stringify(det?.tools?.[1] || null));

  // C.
  const c = det?.calls || [];
  ok('C1 · datalog 缺席时用 .events 的逐轮账顶上', c.length === 2, `calls=${c.length}`);
  ok('C2 · tin 口径＝prompt − cached', c[0]?.tin === 100 && c[0]?.tcache === 800 && c[0]?.tout === 30, JSON.stringify(c[0] || null));
  ok('C3 · 逐轮账加总与 .index 轮统计对得上',
    c.reduce((a, x) => a + x.tin, 0) === e1.tin && c.reduce((a, x) => a + x.tout, 0) === e1.tout && c.reduce((a, x) => a + x.tcache, 0) === e1.tcache,
    `events=${c.reduce((a, x) => a + x.tin, 0)}/${c.reduce((a, x) => a + x.tout, 0)}/${c.reduce((a, x) => a + x.tcache, 0)} index=${e1.tin}/${e1.tout}/${e1.tcache}`);
  ok('C4 · 有明细时不再挂 callsNote', det?.callsNote === undefined, String(det?.callsNote));
  ok('C5 · 模型名从 request_header 取', c[0]?.model === 'glm5.3-flash', String(c[0]?.model));

  // D.
  const old = [...entries.values()].find(e => srcs.get(e.id)?.file.endsWith('.jsonl'));
  ok('D1 · 同目录的老会话照样出条目', !!old && old.session === '老一代会话', String(old?.session));
  ok('D2 · 老会话详情仍按 .jsonl 读', old && atomcodeEntryContent(srcs.get(old.id), false, old).user === '老格式提问', '');
  ok('D3 · 新一代的状态 kind 与老一代分开',
    files.get(path.join(DIR, U_NEW + '.events'))?.kind === 'events' && files.get(path.join(DIR, U_NEW + '.index'))?.kind === 'index'
    && files.get(path.join(DIR, U_OLD + '.jsonl'))?.kind === 'jsonl' && files.get(path.join(DIR, U_OLD + '.meta'))?.kind === 'meta',
    JSON.stringify([files.get(path.join(DIR, U_NEW + '.events'))?.kind, files.get(path.join(DIR, U_NEW + '.index'))?.kind]));

  // E. 增量：追加第三轮
  const nBefore = [...entries.values()].filter(e => srcs.get(e.id)?.file.endsWith('.events')).length;
  const evPath = path.join(DIR, U_NEW + '.events');
  fs.appendFileSync(evPath, ev(T0 + 20000, { kind: 'turn_start', turn: 3 }) + '\n'
    + ev(T0 + 20010, { kind: 'user_message', turn: 3, text: '第三轮' }) + '\n'
    + ev(T0 + 20300, { kind: 'usage', turn: 3, round: 1, usage: { prompt: 10, completion: 5, cached: 0 } }) + '\n');
  idx.turn_count = 3;
  idx.turn_stats.push({ turn_id: 3, duration_ms: 400, total_tokens: 15, ctx_window: 200000, round_count: 1, tool_call_count: 0, errored: false, model_usage: [{ model_id: 'glm5.3-flash', tokens: { input: 10, output: 5, cached_input: 0 } }] });
  w(U_NEW + '.index', JSON.stringify(idx));
  scanAtomcodeDir('atomcode', fs.readdirSync(DIR), DIR);
  const allEv = [...entries.values()].filter(e => srcs.get(e.id)?.file.endsWith('.events'));
  const e3 = allEv.find(e => srcs.get(e.id)?.turn === 3);
  ok('E1 · 追加的一轮被扫出来', !!e3 && e3.time === T0 + 20000, `e3=${!!e3} time=${e3?.time}`);
  ok('E2 · 旧条目没被重发（同 id 覆盖，条数只 +1）', allEv.length === nBefore + 1, `${nBefore} → ${allEv.length}`);
  ok('E3 · 增量偏移推进后不重复解析', files.get(evPath).off > 0 && files.get(evPath).s === fs.statSync(evPath).size, JSON.stringify({ off: files.get(evPath).off, s: files.get(evPath).s }));
} catch (e) {
  fail++;
  console.log('  ✗ 执行异常：' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
} finally {
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ atomcode 两代格式通过');
process.exit(fail ? 1 : 0);
