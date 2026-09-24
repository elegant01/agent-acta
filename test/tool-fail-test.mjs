// I6 工具失败画像回归：验证「搜索分片顺带落的逐轮失败计数 → /api/analyze 的 toolFails」这条链。
//
// 为什么值得单独一个测试：这条链最容易造**假绿** —— 三态（未索引 / 核对过没失败 / 有失败）里只要
// 把「没数据」当成「没失败」，页面就会显示「这个 agent 一次都没错过」。所以断言的重点不是数字，
// 而是三态各就各位、以及分母只算「核对过的那批轮」。
//
// 验收点：
//   1. 索引没建时（阶段 A）：known=0、unknown=2、rows 空 —— **不是** failTurns=0 那种假绿；
//   2. 分片落盘（阶段 B）：search/claude.json 里 tf 逐轮 = {0:{Bash:2},1:{Grep:1}}；
//   3. /api/analyze 的 toolFails：行按失败次数倒序、分母取同批已核对轮的 toolNames、
//      率与 lowDenom（分母 < minTotal）两档都对；
//   4. 时间范围筛选同时收窄分子与分母（不是只砍分子）；
//   5. 覆盖度按 agent×kind 出一档，tier=signal；
//   6. I6 没动落盘解析口径：PARSER_REV.claude 没被本功能 bump（8 是 I14 会话命名那次 bump 的，
//      哪天又被别人动过，这里是第一眼能看到的地方）。
//
// 隔离 HOME，不动真实数据。    node tool-fail-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PARSER_REV } from '../parsers/shared.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14690;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-toolfail-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/FailDemo';
// 两轮分在两个自然日：阶段 B 那条「时间范围同时收窄分子与分母」的断言要按天切（customBounds 只收 YYYY-MM-DD）
const DAY0 = '2026-09-15', DAY1 = '2026-09-16';
const T0 = DAY0 + 'T10:00:00.000Z', T1 = DAY1 + 'T10:00:00.000Z';

// 第 0 轮：11 次 Bash（其中 2 次的 tool_result 带 is_error）；第 1 轮：Grep（失败）+ Read（成功）。
// 工具名与次数分母都来自 assistant 行的 tool_use，is_error 来自只有 tool_result 的 user 行 ——
// 后者在**扫描侧被整行跳过**（claude.mjs 的 claudeIsToolResultOnly 分支），只有详情读得出来，
// 这正是 I6 必须走「详情侧 + 搜索分片」而不是「条目字段」的原因。
const lines = [];
const push = (o, ts) => lines.push(L({ ...o, timestamp: ts }));
push({ type: 'user', cwd: CWD, message: { content: [{ type: 'text', text: '第一轮：跑一堆 Bash' }] } }, T0);
for (let i = 0; i < 11; i++) {
  const bad = i === 2 || i === 5;
  push({ type: 'assistant', message: { id: 'm0_' + i, model: 'claude-sonnet-4-5',
    usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: 'tool_use', id: 'b' + i, name: 'Bash', input: { command: 'npm run case-' + i } }] } }, T0);
  push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b' + i,
    content: bad ? 'exit status 1' : 'ok', is_error: bad }] } }, T0);
}
push({ type: 'assistant', message: { id: 'm0_end', model: 'claude-sonnet-4-5',
  usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: '第一轮回答' }] } }, T0);
push({ type: 'user', message: { content: [{ type: 'text', text: '第二轮：一次 Grep 一次 Read' }] } }, T1);
push({ type: 'assistant', message: { id: 'm1_a', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 5 },
  content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'zzz' } }] } }, T1);
push({ type: 'assistant', message: { id: 'm1_b', model: 'claude-sonnet-4-5', usage: { input_tokens: 20, output_tokens: 5 },
  content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'a.txt' } }] } }, T1);
push({ type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: 'g1', content: 'No files found', is_error: true },
  { type: 'tool_result', tool_use_id: 'r1', content: 'file body' }] } }, T1);

const claudeProj = path.join(profile, '.claude', 'projects', '-Work-FailDemo');
fs.mkdirSync(claudeProj, { recursive: true });
fs.writeFileSync(path.join(claudeProj, 'f-001.jsonl'), lines.join('\n') + '\n');
const configPath = path.join(profile, '.agent-acta', 'config.json');
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({ v: 3, scanMs: 1000, idleExitMs: 0, agents: {} }, null, 2));

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
const get = async p => { const r = await fetch(BASE + p, { signal: AbortSignal.timeout(20000) }); return { status: r.status, body: await r.json() }; };

// 两阶段的差别只有一个环境变量：后台自建索引是立刻跑还是远在当前测试时间之外。
// 阶段 A 那个「拿不到索引」的形态是真会发生的（刚重启、首轮 60s 延迟内），不是造出来的。
async function startServer(tag, searchDelayMs) {
  const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
    APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
    AGENT_LOG_SEARCH_DELAY_MS: String(searchDelayMs) };
  const log = fs.openSync(path.join(work, 'server-' + tag + '.log'), 'w');
  const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/api/ping')).ok) return child; } catch {} await sleep(400); }
  throw new Error('server (' + tag + ') 未在 16s 内就绪');
}
async function stopServer(child) {
  try { await fetch(BASE + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(600);
  try { process.kill(child.pid); } catch {}
  await sleep(300);
}
async function waitFor(predicate, tries = 60, ms = 500) {
  for (let i = 0; i < tries; i++) { if (await predicate()) return true; await sleep(ms); }
  return false;
}

let child = null;
try {
  // ---------- 阶段 A：索引没建 → 必须是「未知」，不能是「零失败」 ----------
  child = await startServer('A', 1200000);
  let entries = false;
  await waitFor(async () => {
    const s = await get('/api/snapshot?agent=claude&limit=20');
    entries = (s.body.entries || []).length >= 2 ? s.body.entries : false;
    return !!entries;
  });
  ok('A · claude 自动发现扫到 2 轮', !!entries && entries.length === 2, entries ? String(entries.length) : '0');
  const bashTurn = entries.find(e => (e.preview || '').includes('第一轮'));
  const grepTurn = entries.find(e => (e.preview || '').includes('第二轮'));
  ok('A · 工具计数与 toolNames 本来就在条目上（分母是免费的）',
    bashTurn.tools === 11 && grepTurn.tools === 2 && bashTurn.toolNames.Bash === 11 && grepTurn.toolNames.Grep === 1,
    JSON.stringify({ b: bashTurn.tools, bt: bashTurn.toolNames, g: grepTurn.tools, gt: grepTurn.toolNames }));

  const tA = (await get('/api/analyze?top=10')).body.toolFails;
  ok('A · 没建索引时 rows 是空的', Array.isArray(tA.rows) && tA.rows.length === 0, JSON.stringify(tA.rows));
  const covA = tA.agents.find(c => c.agent === 'claude');
  ok('A · 那 2 轮记的是 unknown，不是 known=0/fail=0（防假绿）',
    !!covA && covA.turns === 2 && covA.known === 0 && covA.unknown === 2 && covA.failTurns === 0, JSON.stringify(covA));
  ok('A · 覆盖度档由 kind 静态给定（claude = signal）', covA && covA.tier === 'signal', covA && covA.tier);
  ok('A · 率在这一档是 null（没核对过就不给数）', covA && covA.turnRate === null, JSON.stringify(covA && covA.turnRate));

  // ---------- 阶段 B：建完索引 → 分片落 tf，聚合出排行 ----------
  await stopServer(child);
  child = await startServer('B', 500);
  const built = await waitFor(async () => {
    const st = await get('/api/search/status');
    return st.body.entries >= 2 && !st.body.building;
  });
  const sStat = (await get('/api/search/status')).body;
  ok('B · 后台自建跑完（首轮不限量）', built, JSON.stringify({ e: sStat.entries, b: sStat.building, u: sStat.unreadable }));

  const shardFp = path.join(profile, '.agent-acta', 'search', 'claude.json');
  let tf = null, shardV = null;
  try {
    const j = JSON.parse(fs.readFileSync(shardFp, 'utf8'));
    shardV = j.v;
    const rec = (j.files || []).find(f => /f-001\.jsonl$/.test(f.f));
    tf = rec && rec.tf;
  } catch {}
  ok('B · 分片格式 v2（结构变了才 +1，与 PARSER_REV 管的是两件事）', shardV === 2, 'v=' + shardV);
  ok('B · tf 三态：有失败的轮记成 {名字:次数}', tf && JSON.stringify(tf['0']) === '{"Bash":2}', JSON.stringify(tf && tf['0']));
  ok('B · 第二轮只记失败的那个工具（Grep 失败、Read 成功）', tf && JSON.stringify(tf['1']) === '{"Grep":1}', JSON.stringify(tf && tf['1']));

  const tB = (await get('/api/analyze?top=10')).body.toolFails;
  const covB = tB.agents.find(c => c.agent === 'claude');
  ok('B · 两轮都变成「已核对」，unknown 归零', !!covB && covB.turns === 2 && covB.known === 2 && covB.unknown === 0, JSON.stringify(covB));
  ok('B · 含失败工具的轮 = 2', covB && covB.failTurns === 2, covB && String(covB.failTurns));
  const rows = tB.rows;
  ok('B · 排行按绝对失败次数倒序（Bash 2 在前、Grep 1 在后）',
    rows.length === 2 && rows[0].name === 'Bash' && rows[0].fail === 2 && rows[1].name === 'Grep' && rows[1].fail === 1,
    JSON.stringify(rows.map(r => r.name + ':' + r.fail)));
  ok('B · 分母 = 同批已核对轮的 toolNames（Bash 11 / Grep 1）',
    rows[0].total === 11 && rows[1].total === 1, JSON.stringify(rows.map(r => r.total)));
  ok('B · 率 = fail/total；一次没失败的 Read 不占行',
    Math.abs(rows[0].rate - 2 / 11) < 1e-9 && rows.every(r => r.name !== 'Read'), JSON.stringify(rows.map(r => r.rate)));
  ok('B · 分母不足 minTotal 标 lowDenom=1，够的标 0',
    tB.minTotal === 10 && rows[0].lowDenom === 0 && rows[1].lowDenom === 1, JSON.stringify(rows.map(r => r.lowDenom)));

  // 时间范围要同时砍掉分子与分母：只取第 0 轮那天，Grep 连分母都不该出现
  const only0 = (await get('/api/analyze?from=' + DAY0 + '&to=' + DAY0 + '&top=10')).body.toolFails;
  ok('B · 按天筛选后只剩 Bash 一行、且 Grep 不在任何分母里',
    only0.rows.length === 1 && only0.rows[0].name === 'Bash' && only0.rows[0].total === 11
      && only0.agents.length === 1 && only0.agents[0].turns === 1,
    JSON.stringify(only0.rows) + ' cov=' + JSON.stringify(only0.agents));

  // I6 只动了搜索分片（SHARD_V），没动落盘解析口径 —— 从复现包 meta 里读出进程那份 parserRev 证实。
  // **值不写死**：claude 那一档属于别人的条目（2026-09-23 有会话为 I14 会话命名把它 7→8），
  // 写死等于让本测试替无关的 bump 报警。这里钉的是「进程报的 = 模块里那份」；
  // "改落盘口径有没有记得 bump" 归 parser-rev-test 与 git diff 把关。
  const meta = (await get('/api/repro?id=' + encodeURIComponent(bashTurn.id))).body.meta;
  ok('B · 进程报的 parserRev 与 parsers/shared.mjs 那份一致（I6 没另造口径）',
    !!meta && JSON.stringify(meta.parserRev) === JSON.stringify(PARSER_REV), JSON.stringify(meta && meta.parserRev));
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message);
} finally {
  if (child) await stopServer(child);
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I6 工具失败画像：三态各就各位、分母只算核对过的轮、排行与样本下限都对');
process.exit(fail ? 1 : 0);
