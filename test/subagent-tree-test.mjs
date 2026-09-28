// I16 子 agent / 并行轮拓扑回归：**按显式谱系**认父子，并把它上卷成「子树合计」。
//
// 为什么这份测试值得存在（也是它与 I16 原始设想唯一的共同点）：这条链最容易退化成
// 「按时间区间套嵌套」—— 那正是 2026-09-28 前置闸证伪的路子（atomcode 那 11047 对嵌套 100% 是
// 「time 取轮终点」+「时间未知回落 updated_at」两处缺陷叠出来的噪声）。所以本文件的 A 组专门钉住
// **时间重叠但无谱系 → 不许成父子**，C 组钉住 **atomcode 的 time 取起点 + 时间未知如实标注**。
//
// 验收点：
//   A. claude：`subagents/agent-*.jsonl` 被扫到，父子按**目录层级 + .meta.json** 认，
//      时间上故意做成与父轮**重叠**（重叠不是判据）；子树合计含自身。
//   B. 认不出父的（父不在当前窗口）→ 如实降级成根，**不硬造父节点**；无子会话的行不带 children。
//   C. atomcode：`time` 取**起点**（started_at），不是 jsonl 的 ts（轮结束）；
//      轮在 jsonl 里找不到时落 `timeUnknown`，**不回落 updated_at**（D1/D2）。
//   D. rev=12 老 index → 被丢弃重扫（忘了 bump 就整组红）；`PARSER_REV.claude === 14`。
//      口径号用过两次：13 = I16 本体（新增扫 subagents/），14 = I16 收口（子转录项目跟父走）。
//   E. dsh：会话头的 parentSession / delegationDepth 是显式谱系（本机真机没有 fixture 之外的第二形态，
//      这里用手写 fixture 钉口径：子会话 depth=1、parent 指到父会话 id）。
//
// 隔离 HOME，不动真实数据。    node subagent-tree-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14703;
const BASE = 'http://127.0.0.1:' + PORT;
const work = path.join(os.tmpdir(), 'al-subtree-' + Date.now());
const profile = path.join(work, 'profile');

const L = o => JSON.stringify(o);
const CWD = '/Work/TreeDemo';
const T0 = Date.parse('2026-09-15T10:00:00.000Z');
const tsOf = i => new Date(T0 + i * 60000).toISOString();

// ---------------- claude fixture：父会话 + 2 个子 agent ----------------
const PARENT = 'aaaaaaaa-1111-2222-3333-444444444444';
const SUB1 = 'agent-a0275681bdf59a0d4';
const SUB2 = 'agent-a37f5be1f6c41637b';
const projDir = path.join(profile, '.claude', 'projects', '-Work-TreeDemo');
const subDir = path.join(projDir, PARENT, 'subagents');
fs.mkdirSync(subDir, { recursive: true });

// 父会话：2 轮。⚠️ 时间**故意**横跨子会话的时段（父轮 0 从 T0 起、跨到 T0+10min），
// 子会话落在 T0+1..T0+3min ⇒ 「时间嵌套」成立，但父子关系**只由目录/meta 给出**。
const tline = i => [
  L({ type: 'user', cwd: CWD, timestamp: tsOf(i), sessionId: PARENT, message: { content: [{ type: 'text', text: '父会话第 ' + i + ' 问' }] } }),
  L({ type: 'assistant', timestamp: tsOf(i + 0.5), sessionId: PARENT, message: {
    id: 'pm' + i, model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 20 },
    content: [{ type: 'text', text: '父回答 ' + i }] } }),
];
fs.writeFileSync(path.join(projDir, PARENT + '.jsonl'),
  [...tline(0), ...tline(10), L({ type: 'ai-title', aiTitle: '父会话标题', sessionId: PARENT })].join('\n') + '\n');

// 子转录：1 轮，带 isSidechain/agentId（真实形状），旁边一份 .meta.json。
// ⚠️ cwd **故意**填父项目的**子目录** —— 这是真机形状（claude 子 agent 的 cwd 常是
// `F:\centos\agentLog\agent-log-plugin` 这类子目录），也是本文件曾经漏掉的那半个模型：
// 从前这里写 `cwd: CWD`（与父相同），于是 projectKey 天然相等、认父怎么都不会失败，
// 绿测把「子转录照抄自己的 cwd ⇒ 落到另一个项目 ⇒ 认父查不到」这条整段罩住了
// （2026-09-28 真机实测：27 份子转录只挂上 17 份）。现在项目必须**跟父走**。
const SUB_CWD = CWD + '/sub-dir';
const subLine = (i, agentId, sid, tag) => [
  L({ parentUuid: null, isSidechain: true, promptId: 'p-' + agentId, agentId, type: 'user', cwd: SUB_CWD,
      sessionId: PARENT, timestamp: tsOf(i), message: { role: 'user', content: [{ type: 'text', text: tag + '的派活提问' }] } }),
  L({ parentUuid: 'u-' + agentId, isSidechain: true, agentId, type: 'assistant', cwd: SUB_CWD, sessionId: PARENT,
      timestamp: tsOf(i + 0.5), message: { id: 'sm' + agentId, model: 'claude-sonnet-4-5',
        usage: { input_tokens: 50, output_tokens: 10 }, content: [{ type: 'text', text: tag + '的子回答' }] } }),
];
fs.writeFileSync(path.join(subDir, SUB1 + '.jsonl'), subLine(1, 'a0275681bdf59a0d4', PARENT, '前端分析').join('\n') + '\n');
fs.writeFileSync(path.join(subDir, SUB1 + '.meta.json'),
  L({ agentType: 'Explore', description: 'Find docs referencing data dir', toolUseId: 'call_01', spawnDepth: 1 }));
fs.writeFileSync(path.join(subDir, SUB2 + '.jsonl'), subLine(3, 'a37f5be1f6c41637b', PARENT, '服务分析').join('\n') + '\n');
fs.writeFileSync(path.join(subDir, SUB2 + '.meta.json'),
  L({ agentType: 'general-purpose', description: '分析 agentLog 服务端', toolUseId: 'call_02', spawnDepth: 1 }));
// —— 孤儿子转录（B 组）：它的「父目录」是另一个会话 uuid，而那个父会话**不在盘上** ——
const ORPHAN_PARENT = 'bbbbbbbb-1111-2222-3333-444444444444';
const orphanDir = path.join(projDir, ORPHAN_PARENT, 'subagents');
fs.mkdirSync(orphanDir, { recursive: true });
fs.writeFileSync(path.join(orphanDir, 'agent-cccccccccccccccc.jsonl'),
  subLine(20, 'cccccccccccccccc', ORPHAN_PARENT, '孤儿').join('\n') + '\n');

// ---------------- atomcode fixture：D1/D2 ----------------
// 会话 A：jsonl 里**同时**有 started_at（起点）与 ts（终点），meta 的 duration_ms = ts − started_at。
// 断言 time === started_at（取起点），而不是 ts。
const ATOM_A = 'sess-tree-a';
const atomDir = path.join(profile, '.atomcode', 'sessions', 'hashone');
fs.mkdirSync(atomDir, { recursive: true });
const TA_START = T0 + 3600000, TA_DUR = 77000;   // 起点、时长
const atomLine = (turnId, start, dur, user) => L({
  v: 1, started_at: start, ts: start + dur, iso: new Date(start).toISOString(),
  session_id: ATOM_A, turn_id: turnId, undone: false, user, assistant: '好', reasoning: '',
  tools: [], usage: { prompt: 10, completion: 2, cached: 0 },
});
fs.writeFileSync(path.join(atomDir, ATOM_A + '.jsonl'),
  [atomLine(1, TA_START, TA_DUR, '第一问'), atomLine(2, TA_START + 600000, 3000, '第二问')].join('\n') + '\n');
// 会话 B：jsonl **0 字节**（本机 21% 的会话如此），meta 有 2 轮 ⇒ 时间未知，不许回落 updated_at。
const ATOM_B = 'sess-tree-b';
fs.writeFileSync(path.join(atomDir, ATOM_B + '.jsonl'), '');
const atomMeta = (id, name, turns, updated) => L({
  v: 1, id, name, working_dir: CWD, created_at: T0, updated_at: updated,
  turn_count: turns.length, message_count: 4,
  turn_stats: turns.map(t => ({
    after_message: 4, position_valid: true, turn_id: t.id, round_count: 1, tool_call_count: 0,
    duration_ms: t.dur, total_tokens: 12, errored: false, used_tokens: 10, ctx_window: 200000,
    model_usage: [{ provider_id: 'p', model_id: 'qwen3.8-27b', tokens: { input: 10, output: 2, cached_input: 0 } }],
  })), origin: 'manual',
});
fs.writeFileSync(path.join(atomDir, ATOM_A + '.meta.json'.replace('.json', '')),
  atomMeta(ATOM_A, '时间起点会话', [{ id: 1, dur: TA_DUR }, { id: 2, dur: 3000 }], TA_START + 1000000));
fs.writeFileSync(path.join(atomDir, ATOM_B + '.meta'),
  atomMeta(ATOM_B, '时间未知会话', [{ id: 1, dur: 5000 }, { id: 2, dur: 6000 }], T0 + 7200000));

// ---------------- dsh fixture：会话头的显式谱系 ----------------
// 真实形状是逐帧 zstd；这里用 Node 的 zstd 压缩一帧（Node 22.15+ 才有，缺了就整组跳过 E）。
// dsh 的扫描是「整份重解析」，所以一帧就够 —— 不测它的多帧解码（那是 dsh-test 的活）。
const DSH_OK = typeof (await import('node:zlib')).zstdCompressSync === 'function';
const DSH_SLUG = '--Work-TreeDemo--';
const DSH_PARENT = 'session-11111111-2222-3333-4444-555555555555';
const DSH_SUB = '99999999-8888-7777-6666-555555555555';
if (DSH_OK) {
  const zlib = await import('node:zlib');
  const enc = (lines, slug, sess) => {
    const text = lines.join('\n') + '\n';
    const dir = path.join(profile, '.dsh', 'sessions', DSH_SLUG, sess);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v3.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
  };
  enc([
    L({ type: 'session', version: 3, id: DSH_PARENT, createdAt: T0, cwd: CWD }),
    L({ type: 'turn/start', seq: 1, time: T0 + 1000, data: { turn: 1 } }),
    L({ type: 'user/message', seq: 2, time: T0 + 1100, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '父会话提问' }] } }),
    L({ type: 'turn/end', seq: 3, time: T0 + 2000, data: { turn: 1, reason: { kind: 'completed' } } }),
    L({ type: 'session/title', seq: 4, time: T0 + 2100, data: { title: 'dsh 父会话' } }),
  ], DSH_SLUG, DSH_PARENT);
  enc([
    L({ type: 'session', version: 3, id: DSH_SUB, createdAt: T0 + 3000, cwd: CWD, isSeeded: false,
        delegationDepth: 1, parentSession: DSH_PARENT, origin: 'subagent' }),
    L({ type: 'subagent/descriptor', seq: 0, time: T0 + 3000, data: { version: 3, mode: 'continuable', provider: 'spawn', label: '分析子任务' } }),
    L({ type: 'turn/start', seq: 1, time: T0 + 3100, data: { turn: 1 } }),
    L({ type: 'user/message', seq: 2, time: T0 + 3200, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: '子会话提问' }] } }),
    L({ type: 'turn/end', seq: 3, time: T0 + 4000, data: { turn: 1, reason: { kind: 'completed' } } }),
  ], DSH_SLUG, 'sub-' + DSH_SUB);
}

// ---------------- 预置 rev=12 老 index（D 组） ----------------
// m/s 与磁盘**完全一致**、off 已在文件尾：不 bump 到 13 的话重扫只会走 m/s 相等短路，
// 子转录那一层**永远不会**被扫进来（父会话的 m/s 也没变）。
const parentFp = path.join(projDir, PARENT + '.jsonl');
const stP = fs.statSync(parentFp);
const indexPath = path.join(profile, '.agent-acta', 'index', 'claude.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, rev: 12,   // ⚠️ 故意写老 rev —— 当前代码是 13，这份必须被判失效
  files: [[parentFp, { agent: 'claude', kind: 'claude', m: stP.mtimeMs, s: stP.size, off: stP.size,
    data: { cwd: CWD, title: '', lastPrompt: '', turns: [
      { idx: 0, time: T0, lastTs: T0 + 1000, tin: 1, tout: 1, tcache: 0, tools: 0, calls: 1, ctxUsed: 2,
        credits: 0, ctxRatio: 0, compacts: 0, compPre: 0, compPost: 0, models: [], mids: [], err: false,
        aborted: false, preview: 'STALE-旧口径', toolNames: {} },
    ], emitted: 1 } }]],
}));
// ⚠️ **故意不写 config.json**：atomcode 是 DEFAULT_AGENTS 里的**预置项**，而预置只在「没有配置」时
// 注入（v2/v3 配置是用户意图的完整快照，删过的 agent 不会被塞回来）。写一份 `agents:{}` 的空配置
// 会把 atomcode 一起关掉 —— 那不是解析器的问题，却会让 D 组整组假红（本文件的 D 组就是踩了这个）。
// 不写配置 ⇒ 预置生效（atomcode 指向 $HOME/.atomcode/sessions）+ 自动发现（claude / dsh 靠嗅探）。

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
const get = async p => { const r = await fetch(BASE + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // 等三个 claude 会话（父 + 2 子）+ 1 个孤儿都进列表
  let sessions = [];
  for (let i = 0; i < 30; i++) {
    const j = await get('/api/sessions?agent=claude&limit=50');
    sessions = j.sessions || [];
    if (sessions.length >= 4) break;
    await sleep(500);
  }
  const byKey = k => sessions.find(s => String(s.key).includes(k)) || {};

  console.log('[1] claude 子 agent：扫到、认父、子树合计');
  const P = byKey(PARENT), S1 = byKey('a0275681bdf59a0d4'), S2 = byKey('a37f5be1f6c41637b');
  ok('A · 子转录被扫到（subagents/agent-*.jsonl 以前整个没读）', !!(S1.key && S2.key),
    sessions.map(s => String(s.key).slice(0, 18)).join(', '));
  ok('A · 父子关系来自目录层级（不是时间区间）：两个子会话的 parent 都指到父会话 uuid',
    S1.parent === PARENT && S2.parent === PARENT, JSON.stringify([S1.parent, S2.parent]));
  ok('A · parentKey 落成了父会话在列表里的 key', S1.parentKey === P.key, JSON.stringify(S1.parentKey));
  ok('A · depth=1、派活描述来自 <同名>.meta.json 的 description',
    S1.depth === 1 && S1.sub === 'Find docs referenceing data dir'.replace('referenceing', 'referencing'),
    JSON.stringify({ depth: S1.depth, sub: S1.sub }));
  // 时间上确实是嵌套的（父轮 0 起于 T0，子会话在 T0+1min）—— 钉住「我们没用时间判父子」
  ok('A · 父轮与子轮时间上重叠（若按区间套嵌套，这个 fixture 会成父子；但判据是显式谱系）',
    !!(P.from <= S1.from && S1.to <= P.to), JSON.stringify({ p: [P.from, P.to], s: [S1.from, S1.to] }));
  ok('A · 父会话行带 children、子树合计含自身（父 2 轮 + 两个子各 1 轮 = 4 轮）',
    Array.isArray(P.children) && P.children.length === 2 && P.subTurns === 4 && P.subKids === 2,
    JSON.stringify({ kids: (P.children || []).length, subTurns: P.subTurns, subKids: P.subKids }));
  ok('A · 没有子会话的行 subSelf=true（页面据此不显示「合计」那一格）',
    S1.subSelf === true && P.subSelf === false, JSON.stringify([S1.subSelf, P.subSelf]));
  // 这一条是 2026-09-28 收口时补的：子转录的 cwd 是父项目的**子目录**（SUB_CWD），
  // 若照抄自己的 cwd 就落到另一个 projectKey，服务端按 (agent, projectKey, key) 认父直接查不到 ——
  // 真机上 27 份子转录因此只挂上 17 份。判据是「项目跟父走」，不是「碰巧 cwd 相同」。
  ok('A · 子转录的项目跟父一致（源里的 cwd 是子目录 SUB_CWD，落盘不许照抄它）',
    S1.project === CWD && S2.project === CWD && S1.projectKey === P.projectKey,
    JSON.stringify({ subCwdInSource: SUB_CWD, s1: S1.project, s2: S2.project, pkEq: S1.projectKey === P.projectKey }));
  ok('A · 只有「认不出父」的那档才退回自己的 cwd（认得父的子转录不许另立项目）',
    sessions.filter(s => String(s.project || '').includes('sub-dir')).every(s => !s.parentKey && s.parent === ORPHAN_PARENT),
    JSON.stringify(sessions.map(s => ({ p: s.project, pk: !!s.parentKey, par: !!s.parent }))));

  console.log('\n[2] 认不出父的 → 如实降级成根，不硬造父节点');
  const ORPH = sessions.find(s => String(s.key).includes('cccccccccccccccc')) || {};
  ok('B · 孤儿子转录也被扫到（有条目）', !!ORPH.key, JSON.stringify(ORPH.key));
  ok('B · 源里有 parent，但父会话不在盘上 ⇒ 没有 parentKey、不当任何人的孩子',
    ORPH.parent === ORPHAN_PARENT && !ORPH.parentKey, JSON.stringify({ parent: ORPH.parent, parentKey: ORPH.parentKey }));
  ok('B · 也没有凭空的父节点冒出来（列表里不存在那个 uuid 的会话）',
    !sessions.some(s => s.key === ORPHAN_PARENT), 'count=' + sessions.length);

  console.log('\n[3] /api/session：父会话能看到子清单，子会话能看到父链接');
  const oneP = await get('/api/session?key=' + encodeURIComponent(P.key) + '&agent=claude&project=' + encodeURIComponent(P.projectKey || ''));
  ok('C · 父会话 children 两条、subTurns 含自身 = 4', oneP.ok && (oneP.children || []).length === 2 && oneP.subTurns === 4,
    JSON.stringify({ kids: (oneP.children || []).length, subTurns: oneP.subTurns }));
  ok('C · 子清单每行带 name/turns/total（页面点着就能跳）',
    (oneP.children || []).every(c => c.key && c.turns >= 1 && typeof c.total === 'number'),
    JSON.stringify((oneP.children || []).map(c => c.key)));
  const oneS = await get('/api/session?key=' + encodeURIComponent(S1.key) + '&agent=claude&project=' + encodeURIComponent(S1.projectKey || ''));
  ok('C · 子会话 agg.parent = 父会话 id、agg.children 为空（它自己没挂子）',
    oneS.ok && oneS.parent === PARENT && (oneS.children || []).length === 0,
    JSON.stringify({ parent: oneS.parent, kids: (oneS.children || []).length }));
  ok('C · 单会话也带 agent/projectKey（页面从子链跳过去要这三样，不能从计数对象猜）',
    oneS.agent === 'claude' && !!oneS.projectKey, JSON.stringify({ a: oneS.agent, pk: oneS.projectKey }));

  console.log('\n[4] atomcode：D1 time 取起点、D2 时间未知如实标注');
  const atom = await get('/api/snapshot?agent=atomcode&limit=50');
  const aTurns = (atom.entries || []).filter(e => (e.session || '') === '时间起点会话');
  const bTurns = (atom.entries || []).filter(e => (e.session || '') === '时间未知会话');
  ok('D · 两个 atomcode 会话都被扫到', aTurns.length === 2 && bTurns.length === 2,
    JSON.stringify({ a: aTurns.length, b: bTurns.length }));
  const t1 = aTurns.find(e => (e.preview || '').includes('第一问')) || aTurns[0] || {};
  ok('D · time 取**起点** started_at（不是 jsonl 的 ts=轮结束）：' + new Date(TA_START).toISOString(),
    t1.time === TA_START, JSON.stringify({ got: t1.time, want: TA_START, end: TA_START + TA_DUR }));
  ok('D · 第二轮同样取起点（起点 + 10min）', (aTurns.find(e => (e.preview || '').includes('第二问')) || {}).time === TA_START + 600000,
    JSON.stringify(aTurns.map(e => e.time)));
  ok('D · jsonl 0 字节的会话：time=0 且带 timeUnknown，**不回落 updated_at**',
    bTurns.length === 2 && bTurns.every(e => e.time === 0 && e.timeUnknown === true),
    JSON.stringify(bTurns.map(e => ({ t: e.time, u: e.timeUnknown }))));
  ok('D · 那个 updated_at（T0+7200000）没被当成轮时间',
    bTurns.every(e => e.time !== T0 + 7200000), JSON.stringify(bTurns.map(e => e.time)));

  // 时间未知的轮**不能进按天分桶**：它们 time=0，落下去就是 1970-01-01 一个巨桶，
  // 会把柱状图横轴从几个月拉成 56 年。口径是「如实标注 + 不参与按天统计」，并在返回里报出少算了多少。
  const daily = await get('/api/daily?range=all&agent=atomcode');
  const has1970 = (daily.days || []).some(d => String(d.day).startsWith('1970'));
  ok('D · 按天分桶里没有 1970 那个假桶（时间未知的轮不进按天统计）', !has1970 &&
    (daily.totals || {}).count === 2,
    JSON.stringify({ days: (daily.days || []).map(d => d.day + ':' + d.count), total: (daily.totals || {}).count }));
  ok('D · /api/daily 如实报出「有几轮时间未知、没计入」', daily.timeUnknown === 2, JSON.stringify(daily.timeUnknown));

  if (DSH_OK) {
    console.log('\n[5] dsh：会话头的显式谱系（parentSession / delegationDepth / subagent 描述符）');
    let ds = [];
    for (let i = 0; i < 20; i++) {
      const j = await get('/api/sessions?agent=dsh&limit=50');
      ds = j.sessions || [];
      if (ds.length >= 2) break;
      await sleep(500);
    }
    const DP = ds.find(s => s.key === DSH_PARENT) || {};
    const DS = ds.find(s => String(s.key).includes(DSH_SUB)) || {};
    ok('E · 父子两个 dsh 会话都在列表里', !!(DP.key && DS.key), ds.map(s => s.key).join(', '));
    ok('E · 子会话 parent = 父会话 id（会话头 parentSession，显式字段）', DS.parent === DSH_PARENT, JSON.stringify(DS.parent));
    ok('E · depth=1（delegationDepth）', DS.depth === 1, JSON.stringify(DS.depth));
    ok('E · 父会话认下了这个孩子（children=1、subKids=1）',
      Array.isArray(DP.children) && DP.children.length === 1 && DP.subKids === 1,
      JSON.stringify({ kids: (DP.children || []).length, subKids: DP.subKids }));
    const oneD = await get('/api/session?key=' + encodeURIComponent(DS.key) + '&agent=dsh&project=' + encodeURIComponent(DS.projectKey || ''));
    ok('E · 子会话带派活描述（subagent/descriptor 的 label）与 mode=continuable',
      oneD.ok && oneD.sub === '分析子任务' && oneD.subMode === 'continuable',
      JSON.stringify({ sub: oneD.sub, mode: oneD.subMode }));
  } else {
    console.log('\n[5] dsh 谱系：跳过（本机 Node 没有 zstdCompressSync，造不出 fixture）');
  }

  console.log('\n[6] 忘了 bump 就红：老 index（rev=12）必须被丢弃重扫 + 口径号');
  const snap = await get('/api/snapshot?agent=claude&limit=200');
  const pTurns = (snap.entries || []).filter(e => (e.session || '') === PARENT);
  ok('F · 老 index 的 STALE 轮没被沿用（rev 生效、整文件重扫）',
    pTurns.length === 2 && !pTurns.some(e => e.preview === 'STALE-旧口径'),
    pTurns.length + ' 轮 · ' + JSON.stringify(pTurns[0] && pTurns[0].preview));
  ok('F · 重扫后父会话的每一轮都带 parent/children 判据所需的谱系字段（根会话 parent 为空）',
    pTurns.length === 2 && pTurns.every(e => !e.parent), JSON.stringify(pTurns.map(e => e.parent)));
  const sTurns = (snap.entries || []).filter(e => (e.session || '').includes('a0275681bdf59a0d4'));
  ok('F · 子会话的轮带 parent/depth/sub（谱系落在**每一轮**上，聚合任取一轮即可）',
    sTurns.length === 1 && sTurns[0].parent === PARENT && sTurns[0].depth === 1 && !!sTurns[0].sub,
    JSON.stringify(sTurns.map(e => ({ p: e.parent, d: e.depth, s: e.sub }))));
  ok('F · 子会话的**每一轮** project 也是父项目（老 index 里这一位是子目录，必须重扫才自愈）',
    sTurns.length === 1 && sTurns[0].project === CWD, JSON.stringify(sTurns.map(e => e.project)));
  const meta = (await get('/api/repro?id=' + encodeURIComponent(sTurns[0].id))).meta;
  ok('F · PARSER_REV.claude = 14（I16 本体用掉 13、收口「子转录项目跟父走」用掉 14；忘了它本组就红）',
    meta && meta.parserRev && meta.parserRev.claude === 14, JSON.stringify(meta && meta.parserRev));
  const ameta = (await get('/api/repro?id=' + encodeURIComponent(t1.id))).meta;
  ok('F · PARSER_REV.jsonl = 2（D1/D2 改了 atomcode 落盘 turns 的 time 口径）',
    ameta && ameta.parserRev && ameta.parserRev.jsonl === 2, JSON.stringify(ameta && ameta.parserRev));
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message + '\n' + (e.stack || ''));
} finally {
  try { await fetch(BASE + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ I16 子 agent 拓扑：按显式谱系认父子、子树合计、时间面不再冒充');
process.exit(fail ? 1 : 0);
