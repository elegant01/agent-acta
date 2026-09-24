// I6 工具失败画像回归 + I13 三分类扩展：验证「搜索分片顺带落的逐轮失败分类 → /api/analyze 的 toolFails」这条链。
//
// 为什么值得单独一个测试：这条链最容易造**假绿** —— 三态（未索引 / 核对过没失败 / 有失败）里只要
// 把「没数据」当成「没失败」，页面就会显示「这个 agent 一次都没错过」。所以断言的重点不是数字，
// 而是三态各就各位、以及分母只算「核对过的那批轮」。
//
// I13 又添了两层同款的假绿，一并钉在这里：
//   · **超时被读反**：claude 的超时写在记录级 `toolUseResult.timedOutAfterMs` 上，而那批
//     `tool_result.is_error` 是**显式 false** ⇒ 只读 is_error 会把它记成"这一跑没问题"。
//   · **软失败被读成故障**：`returnCodeInterpretation: 'No matches found'`（rg 没搜到）是正常结果，
//     进 `s` 单列一档，**不并进 fail / 不进失败率**。
//   · **没这一层的来源不许印 0**：gemini 有 `tools[].error`（signal 档）但源里没有超时/软失败 ⇒
//     它的行 `timeout`/`soft` 必须是 null（页面据此不印 0，而不是印成"一次没超时"）。
//
// 验收点：
//   1. 索引没建时（阶段 A）：known=0、unknown=4、rows 空 —— **不是** failTurns=0 那种假绿；
//   2. 分片落盘（阶段 B）：v3、tf 逐轮 = {Bash:{e:2,t:0,s:0}} / {Grep:{e:1,…}} / 超时 / 软失败；
//   3. /api/analyze 的 toolFails：行按失败次数倒序、**fail = error + timeout**、分母取同批已核对轮的
//      toolNames、率与 lowDenom（分母 < minTotal）两档都对；
//   4. 只有软失败的工具（WebFetch）**不占失败排行**，但进 totals.soft；那一轮另计 softTurns；
//   5. 时间范围筛选同时收窄分子与分母（不是只砍分子）；
//   6. 覆盖度按 agent×kind 出一档：claude tier=signal / tsSig=1，gemini tsSig=0 —— 这一层是
//      按 kind 静态给的能力口径，不逐轮编码；
//   7. I6/I13 都没动落盘解析口径：PARSER_REV.claude 没被本功能 bump（8 是 I14 会话命名那次 bump 的，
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
// 各轮分在不同自然日：阶段 B 那条「时间范围同时收窄分子与分母」的断言要按天切（customBounds 只收 YYYY-MM-DD）
const DAY0 = '2026-09-15', DAY1 = '2026-09-16', DAY2 = '2026-09-17', DAY3 = '2026-09-18', DAY4 = '2026-09-19';
const T0 = DAY0 + 'T10:00:00.000Z', T1 = DAY1 + 'T10:00:00.000Z',
      T2 = DAY2 + 'T10:00:00.000Z', T3 = DAY3 + 'T10:00:00.000Z', T4 = DAY4 + 'T10:00:00.000Z';

// 第 0 轮：11 次 Bash（其中 2 次的 tool_result 带 is_error）；第 1 轮：Grep（失败）+ Read（成功）。
// 工具名与次数分母都来自 assistant 行的 tool_use，is_error 来自只有 tool_result 的 user 行 ——
// 后者在**扫描侧被整行跳过**（claude.mjs 的 claudeIsToolResultOnly 分支），只有详情读得出来，
// 这正是 I6 必须走「详情侧 + 搜索分片」而不是「条目字段」的原因。
// 第 2 / 3 轮是 I13 的两层，信号在**记录级** `toolUseResult` 上，且 is_error 都是 **显式 false**。
const lines = [];
const push = (o, ts) => lines.push(L({ ...o, timestamp: ts }));
const toolUse = (ts, id, name, input) => push({ type: 'assistant',
  message: { id: 'm_' + id, model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: 'tool_use', id, name, input }] } }, ts);
// tur 只在需要时给（超时 / 软失败）：不给就是老口径那批「没有这一层」的结果行
const toolResult = (ts, id, content, isError, tur) => push({ type: 'user', toolUseResult: tur,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } }, ts);

push({ type: 'user', cwd: CWD, message: { content: [{ type: 'text', text: '第一轮：跑一堆 Bash' }] } }, T0);
for (let i = 0; i < 11; i++) {
  const bad = i === 2 || i === 5;
  toolUse(T0, 'b' + i, 'Bash', { command: 'npm run case-' + i });
  toolResult(T0, 'b' + i, bad ? 'exit status 1' : 'ok', bad);
}
push({ type: 'assistant', message: { id: 'm0_end', model: 'claude-sonnet-4-5',
  usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: '第一轮回答' }] } }, T0);

push({ type: 'user', message: { content: [{ type: 'text', text: '第二轮：一次 Grep 一次 Read' }] } }, T1);
toolUse(T1, 'g1', 'Grep', { pattern: 'zzz' });
toolUse(T1, 'r1', 'Read', { file_path: 'a.txt' });
push({ type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: 'g1', content: 'No files found', is_error: true },
  { type: 'tool_result', tool_use_id: 'r1', content: 'file body' }] } }, T1);

// 第 2 轮（I13 超时）：`is_error` 显式 false —— 这就是旧口径「被读反」的那一批，只读 is_error 会记成没问题
push({ type: 'user', message: { content: [{ type: 'text', text: '第三轮：Bash 跑到超时' }] } }, T2);
toolUse(T2, 't1', 'Bash', { command: 'npm run slow' });
toolResult(T2, 't1', 'Command timed out after 1m 0s', false, { timedOutAfterMs: 60000 });

// 第 3 轮（I13 软失败）：只有一个 WebFetch，且只有软失败 ⇒ 这一轮不该出现在失败排行里，只该计 softTurns
push({ type: 'user', message: { content: [{ type: 'text', text: '第四轮：搜了个空' }] } }, T3);
toolUse(T3, 'w1', 'WebFetch', { url: 'https://example.invalid' });
toolResult(T3, 'w1', 'No matches found', false, { returnCodeInterpretation: 'No matches found' });

const claudeProj = path.join(profile, '.claude', 'projects', '-Work-FailDemo');
fs.mkdirSync(claudeProj, { recursive: true });
fs.writeFileSync(path.join(claudeProj, 'f-001.jsonl'), lines.join('\n') + '\n');

// gemini 会话（I13 的「源里没这一层」那一档）：有 `tools[].error`（signal 档），但没有超时/软失败字段。
// 拿它验的是**能力口径**：那一行必须出 timeout=null / soft=null，而不是 0。
const gemChats = path.join(profile, '.gemini', 'tmp', 'faildemo', 'chats');
fs.mkdirSync(gemChats, { recursive: true });
fs.writeFileSync(path.join(gemChats, 'session-2026-09-19T10-00-0000dead.jsonl'), [
  L({ sessionId: '0000dead-0000-0000-0000-000000000000', projectHash: 'x', startTime: T4, lastUpdated: T4, kind: 'main' }),
  L({ id: 'g0', timestamp: T4, type: 'user', content: [{ text: 'gemini 这边：读两次文件，错一次' }] }),
  L({ id: 'g1', timestamp: T4, type: 'gemini', content: '', thoughts: [],
    tokens: { input: 100, output: 20, cached: 0, thoughts: 0, tool: 0, total: 120 }, model: 'gemini-3-flash-preview',
    toolCalls: [
      { id: 'c1', name: 'read_file', args: { path: 'a.txt' }, status: 'error', resultDisplay: 'ENOENT' },
      { id: 'c2', name: 'read_file', args: { path: 'b.txt' }, status: 'success', resultDisplay: 'ok' },
    ] }),
].join('\n') + '\n');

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
    entries = (s.body.entries || []).length >= 4 ? s.body.entries : false;
    return !!entries;
  });
  ok('A · claude 自动发现扫到 4 轮', !!entries && entries.length === 4, entries ? String(entries.length) : '0');
  const bashTurn = entries.find(e => (e.preview || '').includes('第一轮'));
  const grepTurn = entries.find(e => (e.preview || '').includes('第二轮'));
  ok('A · 工具计数与 toolNames 本来就在条目上（分母是免费的）',
    bashTurn.tools === 11 && grepTurn.tools === 2 && bashTurn.toolNames.Bash === 11 && grepTurn.toolNames.Grep === 1,
    JSON.stringify({ b: bashTurn.tools, bt: bashTurn.toolNames, g: grepTurn.tools, gt: grepTurn.toolNames }));

  const tA = (await get('/api/analyze?top=10')).body.toolFails;
  ok('A · 没建索引时 rows 是空的', Array.isArray(tA.rows) && tA.rows.length === 0, JSON.stringify(tA.rows));
  const covA = tA.agents.find(c => c.agent === 'claude');
  ok('A · 那 4 轮记的是 unknown，不是 known=0/fail=0（防假绿）',
    !!covA && covA.turns === 4 && covA.known === 0 && covA.unknown === 4 && covA.failTurns === 0, JSON.stringify(covA));
  ok('A · 覆盖度档由 kind 静态给定（claude = signal / tsSig=1，gemini = signal / tsSig=0）',
    covA && covA.tier === 'signal' && covA.tsSig === 1
      && (tA.agents.find(c => c.agent === 'gemini') || {}).tsSig === 0,
    JSON.stringify(tA.agents.map(c => c.agent + ':' + c.tier + ':' + c.tsSig)));
  ok('A · 率在这一档是 null（没核对过就不给数）', covA && covA.turnRate === null, JSON.stringify(covA && covA.turnRate));
  ok('A · 没索引时三分类总数是 0（不是未知被算成 0）',
    !!tA.totals && tA.totals.err === 0 && tA.totals.timeout === 0 && tA.totals.soft === 0, JSON.stringify(tA.totals));

  // ---------- 阶段 B：建完索引 → 分片落 tf，聚合出排行 ----------
  await stopServer(child);
  child = await startServer('B', 500);
  const built = await waitFor(async () => {
    const st = await get('/api/search/status');
    return st.body.entries >= 5 && !st.body.building;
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
  ok('B · 分片格式 v3（I13 把 tf 的值从 {名:次数} 改成 {名:{e,t,s}}；结构变了才 +1）', shardV === 3, 'v=' + shardV);
  ok('B · tf 三态：有失败的轮记成 {名字:{e,t,s}}',
    tf && JSON.stringify(tf['0']) === '{"Bash":{"e":2,"t":0,"s":0}}', JSON.stringify(tf && tf['0']));
  ok('B · 第二轮只记失败的那个工具（Grep 失败、Read 成功）',
    tf && JSON.stringify(tf['1']) === '{"Grep":{"e":1,"t":0,"s":0}}', JSON.stringify(tf && tf['1']));
  ok('B · 超时进 t 不进 e（那行 is_error 是显式 false，只有这一层读得出超时）',
    tf && JSON.stringify(tf['2']) === '{"Bash":{"e":0,"t":1,"s":0}}', JSON.stringify(tf && tf['2']));
  ok('B · 软失败进 s（单列一档，不并进 e/t）',
    tf && JSON.stringify(tf['3']) === '{"WebFetch":{"e":0,"t":0,"s":1}}', JSON.stringify(tf && tf['3']));

  const tB = (await get('/api/analyze?top=10')).body.toolFails;
  const covB = tB.agents.find(c => c.agent === 'claude');
  ok('B · 4 轮都变成「已核对」，unknown 归零',
    !!covB && covB.turns === 4 && covB.known === 4 && covB.unknown === 0, JSON.stringify(covB));
  ok('B · 含失败工具的轮 = 3（超时那轮算）、仅软失败轮 = 1（单列，不进 failTurns）',
    covB && covB.failTurns === 3 && covB.softTurns === 1, JSON.stringify(covB));
  const rows = tB.rows;
  ok('B · 排行按绝对失败次数倒序（Bash 2+1超时=3 → Grep 1 → gemini read_file 1）',
    rows.length === 3 && rows[0].name === 'Bash' && rows[0].fail === 3
      && rows[1].name === 'Grep' && rows[1].fail === 1
      && rows[2].agent === 'gemini' && rows[2].name === 'read_file' && rows[2].fail === 1,
    JSON.stringify(rows.map(r => r.agent + '/' + r.name + ':' + r.fail)));
  ok('B · fail = error + timeout（Bash 的 3 = 2 出错 + 1 超时），软失败不进 fail',
    rows[0].err === 2 && rows[0].timeout === 1 && rows[0].soft === 0
      && rows.every(r => r.fail === r.err + r.timeout),
    JSON.stringify(rows.map(r => r.err + '+' + r.timeout + '=' + r.fail + ' soft=' + r.soft)));
  ok('B · 分母 = 同批已核对轮的 toolNames（Bash 11+1超时那轮=12 / Grep 1 / read_file 2）',
    rows[0].total === 12 && rows[1].total === 1 && rows[2].total === 2, JSON.stringify(rows.map(r => r.total)));
  ok('B · 率 = fail/total；一次没失败的 Read 不占行',
    Math.abs(rows[0].rate - 3 / 12) < 1e-9 && rows.every(r => r.name !== 'Read'), JSON.stringify(rows.map(r => r.rate)));
  ok('B · 分母不足 minTotal 标 lowDenom=1，够的标 0',
    tB.minTotal === 10 && rows[0].lowDenom === 0 && rows[1].lowDenom === 1 && rows[2].lowDenom === 1,
    JSON.stringify(rows.map(r => r.lowDenom)));
  ok('B · 只有软失败的工具不占失败排行（WebFetch 不在 rows）',
    rows.every(r => r.name !== 'WebFetch'), JSON.stringify(rows.map(r => r.name)));
  ok('B · 三分类总数按全量行算（err 4 / timeout 1 / soft 1）—— 含不占排行的那些',
    !!tB.totals && tB.totals.err === 4 && tB.totals.timeout === 1 && tB.totals.soft === 1, JSON.stringify(tB.totals));
  ok('B · 源里没这一层的（gemini）出 null 而不是 0 —— 否则会被读成「这个 agent 一次没超时」',
    rows[2].timeout === null && rows[2].soft === null, JSON.stringify(rows[2]));

  // 时间范围要同时砍掉分子与分母：只取第 0 轮那天，Grep 连分母都不该出现
  const only0 = (await get('/api/analyze?from=' + DAY0 + '&to=' + DAY0 + '&top=10')).body.toolFails;
  ok('B · 按天筛选后只剩 Bash 一行、且 Grep 不在任何分母里',
    only0.rows.length === 1 && only0.rows[0].name === 'Bash' && only0.rows[0].total === 11
      && only0.agents.length === 1 && only0.agents[0].turns === 1,
    JSON.stringify(only0.rows) + ' cov=' + JSON.stringify(only0.agents));

  // 超时那天单独取：这一行的失败**全部**来自超时（err=0），说明超时是跟着同一套筛选走的
  const only2 = (await get('/api/analyze?from=' + DAY2 + '&to=' + DAY2 + '&top=10')).body.toolFails;
  ok('B · 只取超时那天：Bash fail=1 且 err=0（这一分全是超时挣来的）',
    only2.rows.length === 1 && only2.rows[0].fail === 1 && only2.rows[0].err === 0 && only2.rows[0].timeout === 1
      && only2.totals.timeout === 1 && only2.totals.err === 0,
    JSON.stringify(only2.rows) + ' tot=' + JSON.stringify(only2.totals));

  // I6/I13 只动了搜索分片（SHARD_V），没动落盘解析口径 —— 从复现包 meta 里读出进程那份 parserRev 证实。
  // **值不写死**：claude 那一档属于别人的条目（2026-09-23 有会话为 I14 会话命名把它 7→8），
  // 写死等于让本测试替无关的 bump 报警。这里钉的是「进程报的 = 模块里那份」；
  // "改落盘口径有没有记得 bump" 归 parser-rev-test 与 git diff 把关。
  const meta = (await get('/api/repro?id=' + encodeURIComponent(bashTurn.id))).body.meta;
  ok('B · 进程报的 parserRev 与 parsers/shared.mjs 那份一致（I6/I13 没另造口径）',
    !!meta && JSON.stringify(meta.parserRev) === JSON.stringify(PARSER_REV), JSON.stringify(meta && meta.parserRev));
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message);
} finally {
  if (child) await stopServer(child);
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败'
  : '\n✓ I6/I13 工具失败画像：三态各就各位、分母只算核对过的轮、超时算失败、软失败单列、没信号的来源不印 0');
process.exit(fail ? 1 : 0);
