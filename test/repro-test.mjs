// I8 单轮「复现包」回归：端到端验证 GET /api/repro 的形状与原始片段提取口径。
//
// 验收点：
//   1. /api/repro 返回 ok + meta（含 version/build/pageBuild/parserRev/generatedAt/entry/src/filters）
//      + parsed（entryContent full=1）+ raw；
//   2. claude 这类单文件 JSONL kind，raw.extractable=true 且 lines 正好是「按开轮判定切出」的那一段
//      （首轮 = 第 0 条 user 行，且不含紧随的 assistant 行）；
//   3. filters 参数被原样回显进 meta.filters（服务端无筛选态、必须由调用方贡献）；
//   4. 不存在的 id 返回 ok:false + 404。
//
// 隔离 HOME，不动真实数据。    node repro-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14609;
const work = path.join(os.tmpdir(), 'al-repro-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/DemoProj';
// claude 型转录：第 0 轮 = 首条 user；中间夹 assistant；第 1 轮 = 第二条 user。
// 只有 tool_result 的 user 行不开轮（用于验证「切片段」不含它）。
const claudeLines = [
  L({ type: 'user', timestamp: '2026-09-15T10:00:00.000Z', cwd: CWD, message: { content: [{ type: 'text', text: '第一个问题' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:00:02.000Z', message: { id: 'm1', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: '回答一' }] } }),
  // 只有 tool_result 的 user 行：不开轮，且不应被归进第 0 轮
  L({ type: 'user', timestamp: '2026-09-15T10:00:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } }),
  L({ type: 'user', timestamp: '2026-09-15T10:01:00.000Z', message: { content: [{ type: 'text', text: '第二个问题' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:01:03.000Z', message: { id: 'm2', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 300, output_tokens: 80 }, content: [{ type: 'text', text: '回答二' }] } }),
];

const claudeProj = path.join(profile, '.claude', 'projects', '-Work-DemoProj');
fs.mkdirSync(claudeProj, { recursive: true });
fs.writeFileSync(path.join(claudeProj, 'a-001.jsonl'), claudeLines.join('\n') + '\n');
// 空 config（claude 自动发现即可，无需手动 agent）
const configPath = path.join(profile, '.agent-acta', 'config.json');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({ v: 3, scanMs: 1000, idleExitMs: 0, agents: {} }, null, 2));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
const get = async (p, opt) => { const r = await fetch('http://127.0.0.1:' + PORT + p, { signal: AbortSignal.timeout(20000), ...(opt || {}) }); return { status: r.status, body: await r.json() }; };

async function startServer(tag) {
  const log = fs.openSync(path.join(work, 'server-' + tag + '.log'), 'w');
  const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  for (let i = 0; i < 40; i++) { try { if ((await fetch('http://127.0.0.1:' + PORT + '/api/ping')).ok) return child; } catch {} await sleep(400); }
  throw new Error('server (' + tag + ') 未在 16s 内就绪');
}
async function stopServer(child) {
  try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(600);
  try { process.kill(child.pid); } catch {}
  await sleep(300);
}
async function snap(agent) {
  for (let i = 0; i < 40; i++) {
    const s = await get('/api/snapshot?agent=' + agent + '&limit=100');
    if ((s.body.entries || []).length > 0) return s.body;
    await sleep(500);
  }
  return { entries: [] };
}

let child = null;
try {
  child = await startServer('p1');

  const s = await snap('claude');
  ok('claude 自动发现扫到 2 轮', s.entries.length === 2, String(s.entries.length));
  const t0 = s.entries.find(e => (e.preview || '').includes('第一个问题'));
  const t1 = s.entries.find(e => (e.preview || '').includes('第二个问题'));
  ok('两条轮都能定位（含首轮用户正文）', !!t0 && !!t1);

  // ① /api/repro 基本形状 + ② 原始片段提取
  const filters = ['时间: 全部', 'agent: claude', '项目: 全部', '状态: 全部', '关键字: （无）', '显示档位: 2000 条/页'];
  const r0 = await get('/api/repro?id=' + encodeURIComponent(t0.id) + '&filters=' + encodeURIComponent(JSON.stringify(filters)));
  ok('① /api/repro 返回 200 + ok=true', r0.status === 200 && r0.body.ok === true, 'status=' + r0.status);
  ok('① meta 含全部 build 指纹', !!(r0.body.meta && r0.body.meta.version && r0.body.meta.build && r0.body.meta.pageBuild && r0.body.meta.parserRev && r0.body.meta.generatedAt),
    JSON.stringify(r0.body.meta && { v: r0.body.meta.version, b: r0.body.meta.build, pb: r0.body.meta.pageBuild, pr: r0.body.meta.parserRev }));
  ok('① meta.src 带回 file/turn/kind', !!(r0.body.meta.src && r0.body.meta.src.file && r0.body.meta.src.kind === 'claude' && r0.body.meta.src.turn === 0));
  ok('① filters 被原样回显', JSON.stringify(r0.body.meta.filters) === JSON.stringify(filters));
  ok('① parsed 是完整解析结果（含 assistant 正文）', !!(r0.body.parsed && (r0.body.parsed.assistant || '').includes('回答一')), JSON.stringify((r0.body.parsed || {}).assistant).slice(0, 20));
  ok('② claude 原始片段 extractable=true', r0.body.raw && r0.body.raw.extractable === true, JSON.stringify(r0.body.raw && { k: r0.body.raw.kind, ex: r0.body.raw.extractable }));
  const joined0 = (r0.body.raw.lines || []).join('\n');
  ok('② 首轮片段恰含「第一个问题」那一行（轮起点）', joined0.includes('第一个问题'), '');
  ok('② 首轮片段含同轮完整交互：assistant 响应（回答一）', joined0.includes('回答一'), '');
  ok('② 首轮片段含同轮的 tool_result 行（a.txt，未另开轮）', joined0.includes('a.txt'), '');
  ok('② 首轮片段不含第 1 轮（第二个问题）', !joined0.includes('第二个问题'), '');

  // 第 1 轮片段应含「第二个问题」、且不含首轮「第一个问题」（边界恰好切在下一轮用户行）
  const r1 = await get('/api/repro?id=' + encodeURIComponent(t1.id));
  const joined1 = (r1.body.raw.lines || []).join('\n');
  ok('② 第 1 轮片段含「第二个问题」、且不含首轮「第一个问题」', joined1.includes('第二个问题') && !joined1.includes('第一个问题'), '');

  // ④ 不存在的 id
  const r404 = await get('/api/repro?id=__no_such_id__');
  ok('④ 不存在的 id 返回 404 + ok=false', r404.status === 404 && r404.body.ok === false, 'status=' + r404.status);

  // ③ filters 缺省时回显 null（不抛错）
  const r0no = await get('/api/repro?id=' + encodeURIComponent(t0.id));
  ok('③ filters 缺省回显 null', r0no.body.meta.filters === null, JSON.stringify(r0no.body.meta.filters));
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message);
} finally {
  if (child) await stopServer(child);
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I8 复现包 /api/repro：形状正确、claude 原始片段按开轮判定精准切出');
process.exit(fail ? 1 : 0);
