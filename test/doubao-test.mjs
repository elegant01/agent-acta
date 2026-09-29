// doubao（豆包 Work 智能体，trajectory.jsonl）解析器回归测试。
//
// 覆盖（对应 R26 接入全流程）：
//   A. 自动发现：`%LOCALAPPDATA%\DoubaoWork\User Data\Default\.doubaowork\agent_mode\workspace`
//      这层真路径被 candidateBases 铺出来、sniffBase 沿 .sessions 认成 doubao 并注册；
//   B. 解析：user 开轮 / assistant 累加（calls）/ tool_calls 计数（tools+toolNames）/
//      tool 行按 tool_call_id 回填详情；project = .sessions 上级 workspace（非空、不造项目名）；
//   C. assignment.md 时间戳：按规范化文本（剥 markdown 链接差异）对齐到每轮 time/dur；
//      没有 assignment.md 的会话 → time=0（页面显示「—」，不编造）；
//   D. 详情：重读转录按 src.turn 过滤，正文分段、工具出入参回填、calls 逐次明细 + callsNote；
//   E. 增量：文件追加新轮后下一轮扫描续读（off 语义），旧条目不被重发也不漂移；
//      E2 连着追加并拿「条目数 == 源里非空 user 行数」对账 —— 守住 off 的字节/字符错位
//      （错位是累积的，单次追加测不出来，见 E2 段注释）；
//   F. PARSER_REV：预置一份「无 rev」的旧 index（m/s 与磁盘一致），断言被丢弃重扫——
//      证明 doubao 在 PARSER_REV 与 OFF_KINDS 里，老 index 不会以旧口径复活；
//   G. 手动添加（R16 关闭点）：POST /api/agents 指定 workspace 路径应识别成功。
//
//   node doubao-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14615;

const work = path.join(os.tmpdir(), 'al-doubao-' + Date.now());
const profile = path.join(work, 'profile');
// 生产路径摆法（Windows 实测）：%LOCALAPPDATA%\DoubaoWork\User Data\Default\.doubaowork\agent_mode\workspace\.sessions
const sessRoot = path.join(profile, 'AppData', 'Local', 'DoubaoWork', 'User Data', 'Default', '.doubaowork', 'agent_mode', 'workspace', '.sessions');
const T1 = path.join(sessRoot, '10000000000000001', 'agents', 'main', 'system');
const T2 = path.join(sessRoot, '20000000000000002', 'agents', 'sub', 'system');
fs.mkdirSync(T1, { recursive: true });
fs.mkdirSync(T2, { recursive: true });

const L = o => JSON.stringify(o);
const iso = (t) => '2026-09-20T' + t + ':00.000Z';

// —— fixture 1：两轮，带工具调用；用户消息带 markdown skill 链接（与 assignment 的 skill:// 写法不同，
//    正是 normText 要剥掉的差异）——
const lines1 = [
  L({ role: 'user', content: '[系统清理与优化助手](<C:\\tools\\SKILL.md>) 看下磁盘空间' }),
  L({ role: 'assistant', content: '正在检查磁盘。', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'PowerShell', arguments: { command: 'Get-PSDrive C' } } }] }),
  L({ role: 'tool', content: 'Used: 120GB', tool_call_id: 'c1' }),
  L({ role: 'assistant', content: 'C 盘已用 120GB。' }),
  L({ role: 'user', content: '清理临时文件' }),
  L({ role: 'assistant', content: '清理完成。' }),
];
const fp1 = path.join(T1, 'trajectory.jsonl');
fs.writeFileSync(fp1, lines1.join('\n') + '\n');
const assign1 = [
  '# Assignment',
  '- Agent ID: main',
  '- Role: main',
  '',
  '> append-only: 每个 turn 的需求按时间戳追加在下方，最新在末尾。',
  '',
  '## [' + iso('01:00') + '] 需求',
  '[系统清理与优化助手](skill://doubao-pc-optimizer?type=2&id=350711851010) 看下磁盘空间',
  '## [' + iso('01:02') + '] 需求',
  '清理临时文件',
];
fs.writeFileSync(path.join(T1, 'assignment.md'), assign1.join('\n') + '\n');

// —— fixture 2：没有 assignment.md 的会话（time 应为 0）——
const lines2 = [
  L({ role: 'user', content: '没有 assignment 的轮' }),
  L({ role: 'assistant', content: 'ok' }),
];
fs.writeFileSync(path.join(T2, 'trajectory.jsonl'), lines2.join('\n') + '\n');

// —— 预置一份「老版本写出来的」doubao index：无 rev 键、m/s 与磁盘一致、turns 是旧口径（preview=STALE）。
//    若 PARSER_REV.doubao 没生效，loadIndex 会原样恢复它 → 条目 preview 变 STALE，下面 F 断言立刻红。——
const st = fs.statSync(fp1);
const indexPath = path.join(profile, '.agent-acta', 'index', 'doubao.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = {
  idx: 0, time: 0, lastTs: 0, tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, ctxUsed: 0,
  models: [], err: false, aborted: false, preview: 'STALE-PREVIEW', toolNames: {},
};
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, // ⚠️ 故意不写 rev —— 老版本（PARSER_REV 里还没有 doubao）落盘就是这个样子
  files: [[fp1, {
    agent: 'doubao', kind: 'doubao', m: st.mtimeMs, s: st.size, off: st.size,
    data: { turns: [staleTurn], emitted: 1, session: '10000000000000001/main', project: path.dirname(sessRoot) },
  }]],
}));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile, APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

async function waitEntries(min) {
  for (let i = 0; i < 24; i++) {
    const snap = await get('/api/snapshot?agent=doubao&limit=50');
    if ((snap.entries || []).length >= min) return snap.entries;
    await sleep(500);
  }
  return (await get('/api/snapshot?agent=doubao&limit=50')).entries || [];
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'doubao');
  ok('A · doubao 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · 真路径被认成 doubao（sessions = .sessions 根）', !!drow && drow.registered && drow.kind === 'doubao' && drow.sessions === sessRoot, drow ? drow.sessions : '');

  // ---- B/C/F. 解析 + assignment 对齐 + 旧 index 丢弃 ----
  const entries = await waitEntries(3);
  ok('B · 两个会话都扫到（共 3 轮）', entries.length === 3, entries.length + ' 条');
  const t0 = entries.find(e => e.preview === '[系统清理与优化助手](<C:\\tools\\SKILL.md>) 看下磁盘空间');
  const t1 = entries.find(e => e.preview === '清理临时文件');
  const t2 = entries.find(e => e.preview === '没有 assignment 的轮');
  ok('B · 预览文本规范化正确（空白折叠）', !!t0 && !!t1 && !!t2, t0 ? JSON.stringify(t0.preview) : '');
  ok('C · 轮时间来自 assignment.md（含链接写法差异的对齐）', !!t0 && t0.time === Date.parse(iso('01:00')), t0 ? String(new Date(t0.time).toISOString()) : '');
  ok('C · dur = 下一轮时间 − 本轮时间', !!t0 && t0.dur === 120000, String(t0 && t0.dur));
  ok('C · 第二轮时间是 01:02', !!t1 && t1.time === Date.parse(iso('01:02')), t1 ? String(new Date(t1.time).toISOString()) : '');
  ok('C · 没有 assignment.md 的轮 time=0（不编造）', !!t2 && t2.time === 0, String(t2 && t2.time));
  ok('B · calls = assistant 行数、tools = tool_calls 数', !!t0 && t0.calls === 2 && t0.tools === 1, t0 ? `calls=${t0.calls} tools=${t0.tools}` : '');
  ok('B · toolNames 逐行累计（R20）', !!t0 && t0.toolNames && t0.toolNames.PowerShell === 1, JSON.stringify(t0 && t0.toolNames));
  ok('B · 第二轮无工具', !!t1 && t1.calls === 1 && t1.tools === 0, t1 ? `calls=${t1.calls} tools=${t1.tools}` : '');
  ok('B · 模型/token 恒 0（源头不落盘，不编造）', !!t0 && t0.tin === 0 && t0.tout === 0 && JSON.stringify(t0.models) === '[]');
  ok('B · 首轮 finished=true、末轮 finished=false', !!t0 && t0.finished === true && !!t1 && t1.finished === false);
  ok('B · project = .sessions 上级 workspace（真实目录、非空）', !!t0 && t0.project === path.dirname(sessRoot), t0 ? t0.project : '');
  ok('B · session = 会话id/agentid（每个 trajectory 一行）', !!t0 && t0.session === '10000000000000001/main' && !!t2 && t2.session === '20000000000000002/sub');
  ok('F · 无 rev 的旧 index 被丢弃重扫（PARSER_REV.doubao 生效）', entries.every(e => e.preview !== 'STALE-PREVIEW'));

  // ---- D. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('D · 详情用户输入 = 原始文本（不剥链接原文）', det.user.includes('看下磁盘空间') && det.user.includes('系统清理与优化助手'), JSON.stringify(det.user));
  ok('D · assistant 分段拼接', det.assistant === '正在检查磁盘。\n\n---\n\nC 盘已用 120GB。', JSON.stringify(det.assistant));
  ok('D · 工具按 tool_call_id 回填出入参', det.tools.length === 1 && det.tools[0].name === 'PowerShell' && det.tools[0].output === 'Used: 120GB' && det.tools[0].input.includes('Get-PSDrive'), JSON.stringify(det.tools));
  ok('D · calls 逐次明细（含工具名列表）', det.calls.length === 2 && det.calls[0].text === '正在检查磁盘。' && JSON.stringify(det.calls[0].tools) === '["PowerShell"]' && det.calls[0].tin === 0, `calls=${det.calls.length}`);
  ok('D · callsNote 说明 token/模型为何为 0（不自欺）', typeof det.callsNote === 'string' && det.callsNote.includes('trajectory.jsonl') && det.callsNote.includes('assignment.md'), det.callsNote || '');

  // ---- E. 增量续读（off 语义）----
  fs.appendFileSync(fp1, L({ role: 'user', content: '再清理浏览器缓存' }) + '\n' +
    L({ role: 'assistant', content: '已清理。', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'PowerShell', arguments: { command: 'Clear-BrowserCache' } } }] }) + '\n' +
    L({ role: 'tool', content: 'OK', tool_call_id: 'c2' }) + '\n');
  fs.appendFileSync(path.join(T1, 'assignment.md'), '## [' + iso('01:05') + '] 需求\n再清理浏览器缓存\n');
  let t3 = null;
  for (let i = 0; i < 24 && !t3; i++) {
    await sleep(500);
    const es = await get('/api/snapshot?agent=doubao&limit=50');
    t3 = (es.entries || []).find(e => e.preview === '再清理浏览器缓存');
  }
  ok('E · 追加的新轮被续读出来', !!t3 && t3.calls === 1 && t3.tools === 1, t3 ? `calls=${t3.calls} tools=${t3.tools}` : '');
  ok('E · 新轮时间对齐到 assignment 新增记录', !!t3 && t3.time === Date.parse(iso('01:05')), t3 ? String(new Date(t3.time).toISOString()) : '');
  const es2 = await get('/api/snapshot?agent=doubao&limit=50');
  const t0b = (es2.entries || []).find(e => e.preview === '[系统清理与优化助手](<C:\\tools\\SKILL.md>) 看下磁盘空间');
  ok('E · 旧条目未被重发/漂移（首轮 time 不变、共 4 轮）', !!t0b && t0b.time === Date.parse(iso('01:00')) && (es2.entries || []).length === 4, String((es2.entries || []).length));
  ok('E · 新轮详情工具回填', (await get('/api/entry?id=' + encodeURIComponent(t3.id) + '&full=1')).tools[0].output === 'OK');

  // ---- E2. 连续追加：off 的「字节 vs 字符」错位是累积的，只有连着追加才暴露 ----
  // 旧写法把**字符**下标当**字节**推进（一个汉字 3 字节 1 字符），于是 off 每轮少走 (字节数 − 字符数)，
  // 而它解析到的内容却一直到「最后一个换行」为止 —— 中间那段（长度 = 少走的字节数）会被下一轮再吃一遍。
  // 只要那一段里含整行的 user 消息，就会攒出一个幽灵轮次（idx 递增 → 条目 id 也递增，永不复用），
  // 且随 index 永久落盘。线上病征正是这个差值：源里 9 行用户消息 → 页面 12 张卡片，
  // 多出来的那几张点开用户输入是空的（详情侧按真实转录数轮，压根数不到那么远）。
  // 所以这里连着追加**长 CJK 正文**的轮（错位量要攒得过一行才看得见，短 ASCII 行测不出来），
  // 并拿「条目数 == 源里非空 user 行数」这条不变量来对账。
  const longBody = '解析口径涉及到多个模块之间的协作关系，扫描、增量续读与详情回填三者必须一致。'.repeat(20);
  for (const [txt, at] of [['清理下载目录', '01:08'], ['再看下启动项', '01:11'], ['顺手清空回收站', '01:14']]) {
    fs.appendFileSync(fp1, L({ role: 'user', content: txt }) + '\n' +
      L({ role: 'assistant', content: longBody + '已完成：' + txt }) + '\n');
    fs.appendFileSync(path.join(T1, 'assignment.md'), '## [' + iso(at) + '] 需求\n' + txt + '\n');
    for (let i = 0; i < 24; i++) { // 每轮都等到卡片出现，保证三次追加落在三个扫描周期里
      await sleep(500);
      const es = await get('/api/snapshot?agent=doubao&limit=50');
      if ((es.entries || []).some(e => e.preview === txt)) break;
    }
  }
  const srcUsers = fs.readFileSync(fp1, 'utf8').split('\n').filter(l => {
    try { const j = JSON.parse(l); return j.role === 'user' && String(j.content || '').trim(); } catch { return false; }
  }).length;
  const s1 = (await get('/api/snapshot?agent=doubao&limit=50')).entries.filter(e => e.session === '10000000000000001/main');
  ok('E2 · 条目数 == 源里非空 user 行数（没攒出幽灵轮次）', s1.length === srcUsers, `条目 ${s1.length} / 源 ${srcUsers}`);
  // 幽灵轮次必然没有自己的用户输入（它只是被重复解析的旧行），所以这条从用户视角再钉一遍：
  // 「列表里有内容、点开却是空的」就是这次的报障现象。
  const dets = [];
  for (const e of s1) dets.push(await get('/api/entry?id=' + encodeURIComponent(e.id) + '&full=1'));
  const emptyUser = s1.filter((e, i) => !dets[i].user).map(e => e.preview);
  ok('E2 · 每张卡片的详情用户输入都非空', emptyUser.length === 0, JSON.stringify(emptyUser));
  const wrongTurn = s1.filter((e, i) => dets[i].user && e.preview && !dets[i].user.replace(/\s+/g, ' ').startsWith(e.preview.slice(0, 20)));
  ok('E2 · 详情与卡片是同一轮（不串轮）', wrongTurn.length === 0, JSON.stringify(wrongTurn.map(e => e.preview)));

  // ---- G. 手动添加（R16 关闭点：原来「仅图标、手动添加也失败」）----
  // 拆两问：本 fixture 的 doubao 是自动发现的，直接填同一个根现在会被 addAgent 拦住
  // （条目 id 只由路径+轮决定，再加一条是把归属抢走、不是多出一份数据）。
  const D0 = await import('../parsers/discovery.mjs');
  const sn = D0.sniffBase(path.dirname(sessRoot));
  ok('G · 手动指定 workspace 路径能解析成 doubao', !!sn && sn.kind === 'doubao', sn ? String(sn.sessions) : 'null');
  const addDup = await post('/api/agents', { name: 'dbdup', path: path.dirname(sessRoot) });
  ok('G · 已被 doubao 占着的根：明确拒绝并点名归属',
    !addDup.ok && addDup.ownedBy === 'doubao' && /不能再加一遍/.test(addDup.error || ''), JSON.stringify(addDup).slice(0, 120));
  const DB_COPY = path.join(work, 'dbmanual', 'workspace');
  fs.cpSync(path.dirname(sessRoot), DB_COPY, { recursive: true });
  const add = await post('/api/agents', { name: 'db2', path: DB_COPY });
  ok('G · 指到一个没被占的同格式目录仍然能加', !!add.ok && add.kind === 'doubao', JSON.stringify(add).slice(0, 120));
  await fetch(base + '/api/agents?name=db2', { method: 'DELETE' }); // 清理（404/报错忽略，最后统一清理临时目录）
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ doubao 解析器全流程通过');
process.exit(fail ? 1 : 0);
