// R18 generic-jsonl（受限声明式解析器）回归。
//
// 核心验收（需求 R18 验收第 1 条）：**同一份 claude 型转录**，内置 scanClaude 与 generic-jsonl
// 声明接入各扫一遍，逐轮 diff 必须为空 —— 轮次/token/模型/耗时/工具/错误状态全一致。
// fixture 里埋了 claude 口径里所有不直观的点，任何一处规则写错都会变红：
//   1. 同一个 message.id 分多条记录（正文一条、tool_use 一条）—— 去重要把 token 只算一次，
//      但 tool_use 是独立调用、工具数不能被去重吞掉；
//   2. user 行只有 tool_result —— 不开轮；
//   3. <command-name> / <local-command 前缀 —— 命令消息不开轮（skipIf 黑名单）；
//   4. isApiErrorMessage —— 收轮标 error（turnClose）；
//   5. [Request interrupted by user] —— claude 标 aborted，generic 无此规则（diff 显式排除该字段）。
//
// 另覆盖（验收第 3 条 + 降级诊断）：
//   * 半行增量（无换行符的尾巴不算数，补全后才成轮）；
//   * flat 目录摆法 + fileGlob（.txt 不吃）；
//   * 坏规则 loadConfig 即回落 enabled:false，诊断能说出是哪条 rule 坏了；
//   * rules 变更（没 bump 版本）→ 旧 index 状态整份丢弃、整文件重扫，不出现「半新半旧」。
//
// 隔离 HOME，不动真实数据。zcode 不做标的（R18 状态更新：zcode 数据在 SQLite，验收第 2 条
// 等下一个 claude 同族 jsonl agent 出现再验）。   node generic-jsonl-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14592;
const work = path.join(os.tmpdir(), 'al-generic-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/DemoProj';
// —— claude 型转录：claude 与 genfix 两棵树各放一份**一模一样**的（避免同目录被判占用互相抢）——
const claudeLines = [
  // 第 1 轮：正文与 tool_use 分属同 mid（m1）的两条记录
  L({ type: 'user', timestamp: '2026-09-15T10:00:00.000Z', cwd: CWD, message: { content: [{ type: 'text', text: '第一个问题' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:00:02.000Z', message: { id: 'm1', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 },
    content: [{ type: 'text', text: '回答一' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:00:03.000Z', message: { id: 'm1', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 },
    content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { cmd: 'ls' } }] } }),
  // 只有 tool_result 的 user 行：不开轮
  L({ type: 'user', timestamp: '2026-09-15T10:00:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } }),
  // 命令消息：不开轮
  L({ type: 'user', timestamp: '2026-09-15T10:00:05.000Z', message: { content: [{ type: 'text', text: '<command-name>/clear</command-name>\n<local-command-stdout>ok</local-command-stdout>' }] } }),
  // 第 2 轮：API 错误收轮（isApiErrorMessage 在 assistant 行上）
  L({ type: 'user', timestamp: '2026-09-15T10:01:00.000Z', message: { content: [{ type: 'text', text: '第二个问题' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:01:03.000Z', message: { id: 'm2', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 300, output_tokens: 80 }, content: [{ type: 'text', text: '回答二' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T10:01:04.000Z', isApiErrorMessage: true, message: { id: 'm2', model: 'claude-sonnet-4-5',
    usage: { input_tokens: 300, output_tokens: 80 }, content: [{ type: 'text', text: 'API Error: 500' }] } }),
  // 第 3 轮：用户中断 —— claude 标 aborted，generic 无此规则（diff 排除 aborted）
  L({ type: 'user', timestamp: '2026-09-15T10:02:00.000Z', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
];
// 与 claude 同款规则的声明式配置（R18 schema）。textPath 是数组：块数组形态在先、字符串 content 兜底。
const claudeParityRules = {
  turnOpen: { lineType: 'user', textPath: ['message.content[].text', 'message.content'], skipIf: ['<command-name>', '<local-command'] },
  usage: { on: 'assistant', path: 'message.usage', in: 'input_tokens', out: 'output_tokens',
    cacheRead: 'cache_read_input_tokens', cacheCreate: 'cache_creation_input_tokens',
    ctxUsed: 'in + cacheRead + cacheCreate', dedupeBy: 'message.id' },
  model: { path: 'message.model' },
  tools: { on: 'assistant', count: 'message.content[type=tool_use]' },
  turnClose: { on: 'assistant', setFlag: 'isApiErrorMessage' },
  ts: { path: 'timestamp' },
  cwd: { path: 'cwd', capture: 'first' },
  assistantText: { on: 'assistant', path: 'message.content[].text' }, // 扩展项：仅详情页正文用
};

const claudeProj = path.join(profile, '.claude', 'projects', '-Work-DemoProj');
const genProj = path.join(profile, '.generic-x', 'projects');   // claude 摆法：sessions = projects 根
const flatDir = path.join(profile, '.generic-flat', 'data');
const badDir = path.join(profile, '.generic-bad', 'data');
fs.mkdirSync(claudeProj, { recursive: true });
fs.mkdirSync(path.join(genProj, '-Work-DemoProj'), { recursive: true });
fs.mkdirSync(flatDir, { recursive: true });
fs.writeFileSync(path.join(claudeProj, 'a-001.jsonl'), claudeLines.join('\n') + '\n');
fs.writeFileSync(path.join(genProj, '-Work-DemoProj', 'a-001.jsonl'), claudeLines.join('\n') + '\n');
// flat 摆法：会话文件直接躺在根目录；旁边放一个 .txt 噪声（fileGlob 不该吃它）
fs.writeFileSync(path.join(flatDir, 'sess-b.jsonl'), [
  L({ type: 'user', timestamp: '2026-09-15T11:00:00.000Z', cwd: '/Work/FlatProj', message: { content: [{ type: 'text', text: 'flat 第一问' }] } }),
  L({ type: 'assistant', timestamp: '2026-09-15T11:00:02.000Z', message: { id: 'f1', model: 'gpt-5.6-sol',
    usage: { input_tokens: 42, output_tokens: 7 }, content: [{ type: 'text', text: 'flat 回答' }] } }),
].join('\n') + '\n');
fs.writeFileSync(path.join(flatDir, 'notes.txt'), 'not a session\n');

const genConf = (sessions, sniff, rules) => ({
  kind: 'generic-jsonl', sessions, enabled: true, source: 'manual', sniff, rules,
});
const configPath = path.join(profile, '.agent-acta', 'config.json');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  v: 3, scanMs: 1000, idleExitMs: 0,
  agents: {
    genfix: genConf(genProj, { dirLayout: 'claude', fileGlob: '*.jsonl' }, claudeParityRules),
    genflat: genConf(flatDir, { dirLayout: 'flat', fileGlob: '*.jsonl' }, claudeParityRules),
    // 坏规则：路径段不合法 + 表达式用了白名单外的运算 —— loadConfig 就该回落禁用并给出诊断
    genbad: genConf(badDir, { dirLayout: 'flat', fileGlob: '*.jsonl' },
      { turnOpen: { lineType: 'user', textPath: 'message.content[.text' },
        usage: { on: 'assistant', path: 'message.usage', ctxUsed: 'in * cacheRead' } }),
  },
}, null, 2));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
const get = async p => { const r = await fetch('http://127.0.0.1:' + PORT + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };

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
    if ((s.entries || []).length > 0) return s;
    await sleep(500);
  }
  return { entries: [] };
}
// 逐轮 diff 的规范化：白名单取「解析器算出来的」字段（id/agent 必然不同，claude 独有的 aborted 显式排除）
function norm(list) {
  const keys = ['session', 'project', 'time', 'dur', 'status', 'tin', 'tout', 'tcache', 'total', 'ctx', 'ctxUsed',
    'rounds', 'tools', 'calls', 'models', 'preview', 'toolNames', 'finished'];
  return list.map(e => { const o = {}; for (const k of keys) o[k] = e[k] === undefined ? null : e[k]; return o; })
    .sort((a, b) => (a.session + ':' + a.time) < (b.session + ':' + b.time) ? -1 : 1);
}

let child = null;
try {
  child = await startServer('p1');

  // ---- 1. claude fixture：scanClaude 与 generic-jsonl 逐轮 diff 为空（验收第 1 条）----
  const sClaude = await snap('claude');
  const sGen = await snap('genfix');
  ok('claude（自动发现）扫到 3 轮', sClaude.entries.length === 3, String(sClaude.entries.length));
  ok('genfix（声明式）扫到 3 轮', sGen.entries.length === 3, String(sGen.entries.length));
  const dClaude = JSON.stringify(norm(sClaude.entries), null, 1);
  const dGen = JSON.stringify(norm(sGen.entries), null, 1);
  ok('逐轮 diff 为空（轮次/token/模型/耗时/工具/错误全一致）', dClaude === dGen,
    dClaude === dGen ? '' : '\n--- claude ---\n' + dClaude + '\n--- generic ---\n' + dGen);

  const t1 = sGen.entries.find(e => (e.preview || '').includes('第一个问题')) || {};
  const t2 = sGen.entries.find(e => (e.preview || '').includes('第二个问题')) || {};
  ok('同 mid 多条记录：token 只计一次（tin=100 非 200）', t1.tin === 100 && t1.tout === 50, `${t1.tin}/${t1.tout}`);
  ok('cache 口径（read+create=230）与 ctxUsed（in+cacheRead+cacheCreate=330）', t1.tcache === 230 && t1.ctxUsed === 330, `cache=${t1.tcache} ctxUsed=${t1.ctxUsed}`);
  ok('去重不吞工具：tools=1、toolNames={Bash:1}、calls=1', t1.tools === 1 && t1.calls === 1 && JSON.stringify(t1.toolNames) === '{"Bash":1}', JSON.stringify(t1.toolNames));
  ok('模型过 modelName（claude-sonnet-4-5），窗口查表 200000', JSON.stringify(t1.models) === '["claude-sonnet-4-5"]' && t1.ctx === 200000, JSON.stringify(t1.models));
  ok('命令消息不开轮（无 <command-name> 预览条目）', !sGen.entries.some(e => /command-name/.test(e.preview || '')));
  ok('isApiErrorMessage 收轮标 error（t2 status=error）', t2.status === 'error', String(t2.status));
  ok('error 行同 mid 去重：t2 token 不翻倍', t2.tin === 300 && t2.tout === 80, `${t2.tin}/${t2.tout}`);
  ok('用户中断轮照常出条目（aborted 为 claude 专属、diff 已排除）', !!sGen.entries.some(e => /interrupted/i.test(e.preview || '')));

  ok('flat 摆法 + fileGlob：genflat 只吃 .jsonl（notes.txt 不算）', (await snap('genflat')).entries.length === 1);
  ok('坏规则回落 enabled:false：genbad 扫出 0 条', (await get('/api/snapshot?agent=genbad&limit=10')).entries.length === 0);
  const diag = await get('/api/diagnose');
  const badRow = (diag.agents || []).find(a => a.name === 'genbad') || {};
  const errText = JSON.stringify(badRow.ruleErrors || []);
  ok('诊断说出哪条 rule 坏了（turnOpen + usage）', badRow.state === 'disabled' && errText.includes('turnOpen') && errText.includes('usage') && errText.includes('ctxUsed'), errText.slice(0, 200));

  // 详情：同一套 rules 重建正文
  const det = await get('/api/entry?id=' + encodeURIComponent(t1.id) + '&full=1');
  ok('详情：user 正文', det.user === '第一个问题', JSON.stringify(det.user));
  ok('详情：assistant 正文与 calls（按 mid 归并）', (det.assistant || '').includes('回答一') && det.calls.length === 1 && det.calls[0].tin === 100,
    JSON.stringify({ a: (det.assistant || '').slice(0, 20), calls: det.calls.length }));

  // rules / 口径版本随 config 落盘
  const cfg1 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  ok('rules/sniff/rulesRev/rulesHash 随 config 落盘（首轮 rulesRev=1）',
    !!cfg1.agents.genfix.rules && cfg1.agents.genfix.rulesRev === 1 && !!cfg1.agents.genfix.rulesHash && cfg1.agents.genfix.sniff.dirLayout === 'claude',
    `rev=${cfg1.agents.genfix.rulesRev}`);

  // ---- 2. 半行增量：无换行符的尾巴不算数，补全后才成轮 ----
  await stopServer(child); child = null;
  const flatFp = path.join(flatDir, 'sess-b.jsonl');
  fs.appendFileSync(flatFp, L({ type: 'user', timestamp: '2026-09-15T11:01:00.000Z', message: { content: [{ type: 'text', text: '半行的提问' }] } }));
  child = await startServer('p2');
  await sleep(2500);   // 至少过一个扫描周期：半行不该产生条目
  const half = await get('/api/snapshot?agent=genflat&limit=10');
  ok('半行不解析（仍 1 条）', half.entries.length === 1, String(half.entries.length));
  fs.appendFileSync(flatFp, '\n' + L({ type: 'assistant', timestamp: '2026-09-15T11:01:02.000Z', message: { id: 'f2', model: 'gpt-5.6-sol',
    usage: { input_tokens: 50, output_tokens: 9 }, content: [{ type: 'text', text: '半行回答' }] } }) + '\n');
  let grown = null;
  for (let i = 0; i < 20; i++) { grown = await get('/api/snapshot?agent=genflat&limit=10'); if (grown.entries.length === 2) break; await sleep(500); }
  ok('补全后半行成轮（2 条，新轮 token 正确）', grown.entries.length === 2 && (grown.entries.find(e => /半行的提问/.test(e.preview || '')) || {}).tin === 50,
    String(grown.entries.length));

  // ---- 3. rules 变更（不 bump 版本）→ 旧 index 整份丢弃、整文件重扫，无「半新半旧」（验收第 3 条）----
  await stopServer(child); child = null;
  const indexFp = path.join(profile, '.agent-acta', 'index', 'generic-jsonl.json');
  ok('generic-jsonl 的 index 分片已落盘（OFF_KINDS 生效）', fs.existsSync(indexFp));
  const cfg2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  cfg2.agents.genfix.rules.usage.in = 'input_token';   // 改成不存在的字段：新口径下 tin 应为 0
  fs.writeFileSync(configPath, JSON.stringify(cfg2, null, 2));
  child = await startServer('p3');
  const s3 = await snap('genfix');
  const n1 = s3.entries.find(e => (e.preview || '').includes('第一个问题')) || {};
  const n2 = s3.entries.find(e => (e.preview || '').includes('第二个问题')) || {};
  ok('rules 变更后整文件重扫：新口径生效（tin=0，不是旧值的 100/300）', n1.tin === 0 && n2.tin === 0, `t1=${n1.tin} t2=${n2.tin}`);
  ok('重扫没有半新半旧：模型/工具等未受影响字段仍是新扫出的', JSON.stringify(n1.models) === '["claude-sonnet-4-5"]' && n1.tools === 1);
  const cfg3 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  ok('rules 变更自动 bump rulesRev（1 → 2）', cfg3.agents.genfix.rulesRev === 2, String(cfg3.agents.genfix.rulesRev));

  // ---- 4. 改回正确口径：再 bump 一次，数据恢复 ----
  await stopServer(child); child = null;
  cfg3.agents.genfix.rules.usage.in = 'input_tokens';
  fs.writeFileSync(configPath, JSON.stringify(cfg3, null, 2));
  child = await startServer('p4');
  const s4 = await snap('genfix');
  const r1 = s4.entries.find(e => (e.preview || '').includes('第一个问题')) || {};
  ok('改回口径后数据恢复（tin=100），rulesRev=3', r1.tin === 100 && JSON.parse(fs.readFileSync(configPath, 'utf8')).agents.genfix.rulesRev === 3, `tin=${r1.tin}`);
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message);
} finally {
  if (child) await stopServer(child);
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ generic-jsonl 声明式解析：claude 逐轮 diff 为空，降级/重扫/增量语义正确');
process.exit(fail ? 1 : 0);
