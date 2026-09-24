// mimocode 接入验收脚本（standalone，不与服务共用解析代码）：
//   node mimocode-test.mjs
//
// mimocode 的真源是 SQLite 库（mimocode.db），不是 markdown —— markdown 是库导出的展示层。
// 验收五件事：
//   ① 自动发现：空配置、只有真实的 ~/.local/share/mimocode/memory 时，是否被认成 mimocode（不是 atomcode 兜底）。
//   ② SQLite 真源：用一个合成 mimocode.db（session/message/part 三表 + 真实 token/tool 形态）喂解析器，
//      断言「每个 message 一条 entry」、token 正确映射（tin=tokens.input、tcache=cache.read+write）、
//      tool 碎片数 = calls/tools、error 工具 → 条目 status='error'、model 进 models[]。
//   ③ 时间轴：entry.time = message.data.time.created（毫秒→秒）。
//   ④ 详情分发：mimocodeEntryContent 对 message 返回 reasoning+text 正文、tools[]/calls[] 正确。
//   ⑤ markdown 兜底：库不存在时回退 memory 树（checkpoint/notes/tasks/projects/global）仍出条目。
//
// ② 的合成库不依赖本机真实数据；但 ① 会顺带验证本机真实目录能被嗅探到。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC_DIR = fileURLToPath(new URL('..', import.meta.url));
const HOME = path.join(os.tmpdir(), 'mimocode-test-home');
const DATA = path.join(HOME, '.agent-acta');
const PORT = 14620;
const url = p => pathToFileURL(p).href;

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 合成一个最小可用的 mimocode.db（三表 + 真实 token/tool 形态）----
async function buildSyntheticDb(dbPath) {
  const req = (await import('node:module')).createRequire(import.meta.url);
  const S = req('node:sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const db = new S.DatabaseSync(dbPath);
  // ⚠️ 建表要**照真实库**来：只建 session/message/part/project 的话，⑥ 那两条互斥断言是假绿的
  // —— opencode 探针会因为「没有 event/event_sequence」而返回 false，而不是因为认出了 mimocode。
  // 真实 mimocode.db 同时具备 opencode 那五张表（session/message/part/event/event_sequence）
  // **以及**自己的独有表（history_fts_idx 等），两者只能靠独有表区分。
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE event (id TEXT PRIMARY KEY);
    CREATE TABLE event_sequence (id TEXT PRIMARY KEY);
    CREATE TABLE history_fts_idx (id TEXT PRIMARY KEY);
    CREATE TABLE actor_registry (id TEXT PRIMARY KEY);`);
  db.prepare('INSERT INTO project VALUES (?,?)').run('proj-x', 'C:\\\\proj');
  // ⚠️ 时间戳用**真实量级的毫秒**（13 位），不要图省事写 1000/2000：
  // 全项目统一毫秒（本机实测 claude/dsh/zcode 等 10 家全 13 位），而原实现误写了 /1000，
  // 用 1000/2000 这种小数字当 fixture 时「秒 / 毫秒」根本区分不出来，bug 就这么漏过去了。
  const T1 = 1789000000000;          // user 消息（第 1 轮开始）
  const T2 = T1 + 5000;              // assistant 第 1 步
  const T3 = T2 + 1000;              // assistant 第 2 步（同一轮！）
  const T4 = T3 + 5000;              // 第 2 轮的 user 消息
  const T5 = T4 + 3000;              // 第 2 轮的 assistant
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run('ses-1', 'proj-x', '测试会话', 'C:\\\\proj', T1, T5 + 9000);
  // ---- 第 1 轮：一条 user + **两条** assistant（多步工具循环）----
  // ⚠️ 必须放两条 assistant：轮聚合的核心判据就是「同一轮的多次 LLM 调用并成一条 entry」，
  // 只放一条的话「一条 message 一条 entry」的错误实现也能全绿（这正是原实现的漏洞）。
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg-1', 'ses-1', T1, JSON.stringify({ role: 'user', agent: 'main', time: { created: T1 }, model: { providerID: 'anthropic', modelID: 'kimi-k3' } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-1', 'msg-1', 'ses-1', T1, JSON.stringify({ type: 'text', text: '帮我写个函数' }));
  // message m2: assistant step 1（tokens + 2 tools，其中 1 个 error）
  // ⚠️ 形态必须与**真实库**一致，否则守不住口径（这正是当初漏掉两个 bug 的原因）：
  //   assistant 把模型放在**顶层** modelID / providerID —— 真实库 873/873 条都是这样，
  //     而 `.model` 对象**一个都没有**；fixture 若写成 `.model.{modelID}`，
  //     「assistant 的 models[] 恒为空」这个 bug 就会被测成绿的。
  //   user 才是 `model: {providerID, modelID}`（表示这条消息用的模型）。
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg-2', 'ses-1', T2, JSON.stringify({ role: 'assistant', agent: 'main', time: { created: T2, completed: T2 + 9000 }, modelID: 'kimi-k3', providerID: 'anthropic', finish: 'tool-calls', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-2', 'msg-2', 'ses-1', T2, JSON.stringify({ type: 'reasoning', text: '先看看需求' }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-3', 'msg-2', 'ses-1', T2 + 100, JSON.stringify({ type: 'text', text: '这是函数' }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-4', 'msg-2', 'ses-1', T2 + 200, JSON.stringify({ type: 'tool', callID: 'c1', tool: 'Read', state: { status: 'completed', input: { file_path: 'a' }, output: 'content-a' }, time: { start: T2 + 200, end: T2 + 300 } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-5', 'msg-2', 'ses-1', T2 + 400, JSON.stringify({ type: 'tool', callID: 'c2', tool: 'Bash', state: { status: 'error', input: { cmd: 'x' }, output: 'boom' }, time: { start: T2 + 400, end: T2 + 410 } }));
  // message m3: assistant step 2（同一轮的第二条 assistant，1 个工具）
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg-3', 'ses-1', T3, JSON.stringify({ role: 'assistant', agent: 'main', time: { created: T3 }, modelID: 'kimi-k3', providerID: 'anthropic', finish: 'stop', tokens: { input: 50, output: 10, cache: { read: 5, write: 5 } } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-6', 'msg-3', 'ses-1', T3, JSON.stringify({ type: 'text', text: '再补一句' }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-7', 'msg-3', 'ses-1', T3 + 50, JSON.stringify({ type: 'tool', callID: 'c3', tool: 'Edit', state: { status: 'completed', input: { file_path: 'b' }, output: 'ok' }, time: { start: T3 + 50, end: T3 + 150 } }));

  // ---- 第 2 轮：user 正文里带 <system-reminder> 注入块（真实库的高频形态）----
  // 必须剥掉：本机实测一条 user message 的注入块有 2014 字，真用户输入只有 21 字。
  const T2_USER_RAW = '<system-reminder>\n# Runtime context\nWorking directory: C:\\x\n</system-reminder>\n第二轮的提问';
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg-4', 'ses-1', T4, JSON.stringify({ role: 'user', agent: 'main', time: { created: T4 }, model: { providerID: 'anthropic', modelID: 'kimi-k3' } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-8', 'msg-4', 'ses-1', T4, JSON.stringify({ type: 'text', text: T2_USER_RAW }));
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg-5', 'ses-1', T5, JSON.stringify({ role: 'assistant', agent: 'main', time: { created: T5, completed: T5 + 2000 }, modelID: 'kimi-k3', providerID: 'anthropic', finish: 'stop', tokens: { input: 7, output: 3, cache: { read: 1, write: 1 } } }));
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p-9', 'msg-5', 'ses-1', T5, JSON.stringify({ type: 'text', text: '第二轮的回答' }));
  db.close();
  return { T1, T2, T3, T4, T5 };
}

function clearScan(sh) { sh.entries.clear(); sh.files.clear(); sh.srcs.clear(); }

// ---- 直接用解析器对账（合成库 + markdown 兜底）----
async function scanDirect(root) {
  const sh = await import(url(path.join(SRC_DIR, 'parsers', 'shared.mjs')));
  const m = await import(url(path.join(SRC_DIR, 'parsers', 'mimocode.mjs')));
  clearScan(sh);
  m.scanMimocode('mimocode', root);
  return { list: [...sh.entries.values()].filter(e => e.agent === 'mimocode'), sh, m };
}

// ---- 启动服务（测自动发现与 /api 接口，用真实 mimocode 目录或合成 memory）----
async function boot(root, useReal) {
  const env = { ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local') };
  const realMc = path.join(os.homedir(), '.local', 'share', 'mimocode', 'memory');
  const fakeMc = path.join(HOME, '.local', 'share', 'mimocode', 'memory');
  fs.rmSync(path.join(HOME, '.local'), { recursive: true, force: true });
  if (useReal && fs.existsSync(realMc)) { copyDir(realMc, fakeMc); }
  else {
    fs.mkdirSync(fakeMc, { recursive: true });
    fs.mkdirSync(path.join(fakeMc, 'sessions', 's2'), { recursive: true });
    fs.writeFileSync(path.join(fakeMc, 'sessions', 's2', 'checkpoint.md'), 'Topic: X\n# Session checkpoint\n\n## §1 Active intent\n(none)\n');
    fs.mkdirSync(path.join(fakeMc, 'projects', 'projA'), { recursive: true });
    fs.writeFileSync(path.join(fakeMc, 'projects', 'projA', 'MEMORY.md'), '# Project memory\n## Rules\nkeep it simple\n');
  }
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents: {} }, null, 2));
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(SRC_DIR, 'agent-acta-server.mjs')], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(1500);
  return { U, child };
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const n of fs.readdirSync(src)) { const s = path.join(src, n), d = path.join(dst, n); if (fs.statSync(s).isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d); }
}
const j = async (U, p) => (await fetch(U + p)).json();

try {
  // ---- ② SQLite 真源 ----
  console.log('② SQLite 真源（合成库）');
  const dbDir = path.join(HOME, 'synth-mem');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'mimocode.db');
  const fx = await buildSyntheticDb(dbPath);
  const FIXTURE_T1 = fx.T1, FIXTURE_T2 = fx.T2, FIXTURE_T3 = fx.T3, FIXTURE_T4 = fx.T4, FIXTURE_T5 = fx.T5;
  const { list } = await scanDirect(dbDir);
  // ---- 核心：**按轮聚合**（一条 user message = 一条 entry）----
  // 合成库共 2 轮 / 5 条 message（轮1：1 user + 2 assistant；轮2：1 user + 1 assistant）
  // ⚠️ 这里断言 2 而不是 5：退回「一条 message 一条 entry」时本组立刻全红。
  check(list.length === 2, '2 轮（5 条 message）→ 两条 entry（按 user 开轮聚合）', list.length + '');
  list.sort((a, b) => a.time - b.time);
  const t1 = list[0], t2 = list[1];
  check(!!t1 && !!t2 && t1.time === FIXTURE_T1 && t2.time === FIXTURE_T4, '每轮 time = 轮内**最早** message 的 created（毫秒）', t1 && t2 ? (t1.time + '/' + t2.time) : 'null');
  // ⚠️ 时间单位必须与全项目一致（本机实测 claude/dsh/zcode 等 10 家全是 13 位毫秒）。
  // 原实现写成 /1000（秒），症状是条目全落到 1970-01-22、时间筛选与「用量统计」按天分桶全废。
  check(!!t1 && String(t1.time).length === 13, 'time 是 13 位毫秒时间戳（不是 10 位秒）', t1 ? String(t1.time).length + ' 位' : 'null');
  check(!!t1 && new Date(t1.time).getUTCFullYear() > 2000, 'time 解出来是 2000 年之后的真实日期（不是 1970）', t1 ? new Date(t1.time).toISOString().slice(0, 10) : 'null');
  // dur 与 claude/opencode 同口径：**毫秒**（页面 fmtDur 按毫秒渲染）。
  // 第 1 轮：最早 T1 → 最晚 completed T2+9000 ⇒ 14000ms
  check(!!t1 && t1.dur === (fx.T2 + 9000) - FIXTURE_T1, 'dur 按**毫秒**（轮内 最早created → 最晚completed）', t1 ? t1.dur + '' : 'null');
  // rounds/calls = 轮内 LLM 调用数（= 轮内 assistant message 数）；tools = 轮内 tool 碎片数
  check(!!t1 && t1.rounds === 2 && t1.calls === 2, '第 1 轮 rounds=calls=2（轮内两条 assistant 并成一条 entry）', t1 ? (t1.rounds + '/' + t1.calls) : 'null');
  check(!!t1 && t1.tools === 3, '第 1 轮 tools=3（轮内 tool 碎片总数）', t1 ? t1.tools + '' : 'null');
  // reasoning 计入输出侧：与 opencode / zcode / gemini 同口径（三家都是 output+reasoning），
  // 也被库自己的 tokens.total 佐证（本机实测 total == input+output+reasoning+cache，49/49 条吻合）。
  // 第 1 轮累加：tin=100+50=150；tout=(20+5)+10=35；tcache=(30+10)+(5+5)=50
  // total：msg-2 库自带 165（=100+20+5+30+10）；msg-3 无 total ⇒ 现算 50+10+10=70；合计 235
  check(!!t1 && t1.tin === 150 && t1.tout === 35 && t1.tcache === 50 && t1.total === 235,
    '第 1 轮 token 是**逐次累加**（tout 含 reasoning；total 优先库自带值）',
    t1 ? (t1.tin + '/' + t1.tout + '/' + t1.tcache + '/' + t1.total) : 'null');
  check(!!t1 && t1.status === 'error', '轮内含 error 工具 → 条目 status=error', t1 ? t1.status : 'null');
  check(!!t1 && t1.models.join(',') === 'kimi-k3', 'assistant 顶层 modelID 进 models[]（真实库形态）', t1 ? t1.models.join(',') : 'null');
  check(!!t1 && t1.finished === true, '轮内有 finish/completed → finished=true', t1 ? (t1.finished + '') : 'null');
  check(!!t1 && t1.nollm === false, '有 assistant 的轮 nollm=false', t1 ? String(t1.nollm) : 'null');
  // 第 2 轮：user 正文带 <system-reminder> 注入块，preview 必须是剥完之后的真用户输入
  check(!!t2 && (t2.preview || '').includes('第二轮的提问'), '第 2 轮 preview 用剥掉 system-reminder 后的真用户输入', t2 ? JSON.stringify((t2.preview || '').slice(0, 40)) : 'null');
  check(!!t2 && !(t2.preview || '').includes('Runtime context'), 'preview 里不含注入块正文（Runtime context）', t2 ? JSON.stringify((t2.preview || '').slice(0, 40)) : 'null');

  // ---- ③ 时间轴（已在上面 time 断言覆盖）----
  console.log('\n③ 时间轴 = message time.created（毫秒，原样透传，见 ②）');

  // ---- ④ 详情分发 ----
  console.log('\n④ 详情分发（一轮）');
  const sh = await import(url(path.join(SRC_DIR, 'parsers', 'shared.mjs')));
  const m = await import(url(path.join(SRC_DIR, 'parsers', 'mimocode.mjs')));
  // 取第 1 轮（有 2 次 LLM 调用 / 3 个工具 / 1 个 error 的那轮）
  let t1Key = null;
  for (const [k, e] of sh.entries) if (e.agent === 'mimocode' && e.rounds === 2) { t1Key = k; break; }
  const det = m.mimocodeEntryContent(sh.srcs.get(t1Key), false);
  check(det && det.user === '帮我写个函数', '详情 user = 该轮用户输入', det ? JSON.stringify(det.user.slice(0, 30)) : 'null');
  check(det && det.assistant.includes('这是函数') && det.assistant.includes('先看看需求'), 'assistant 详情 = reasoning+text 合并', det ? det.assistant.slice(0, 30) : 'null');
  check(det && det.tools.length === 3 && det.tools[0].name === 'Read' && det.tools[1].name === 'Bash', 'tools[] = 轮内全部工具（3 个）', det ? det.tools.map(t => t.name).join(',') : 'null');
  // calls = 逐次 LLM 调用明细（轮内 2 条 assistant → 2 次），不是工具数
  check(det && det.calls.length === 2, 'calls[] = 轮内 LLM 调用次数（2 次）', det ? det.calls.length + '' : 'null');
  check(det && det.calls[0].tin === 100 && det.calls[1].tin === 50, '每次调用带自己的 token（逐次明细）', det ? det.calls.map(c => c.tin).join(',') : 'null');
  check(det && det.calls[0].tools && det.calls[0].tools.join(',') === 'Read,Bash', '第 1 次调用带自己发起的工具名', det && det.calls[0].tools ? det.calls[0].tools.join(',') : 'null');
  check(det && /mimocode.db message/.test(det.note), '详情带 token 来源说明', det ? det.note.slice(0, 20) : '');
  // 第 2 轮：user 注入块必须剥掉
  let t2Key = null;
  for (const [k, e] of sh.entries) if (e.agent === 'mimocode' && e.rounds === 1) { t2Key = k; break; }
  const det2 = m.mimocodeEntryContent(sh.srcs.get(t2Key), false);
  check(det2 && det2.user === '第二轮的提问', '详情 user 剥掉 <system-reminder> 注入块', det2 ? JSON.stringify(det2.user) : 'null');

  // ---- ⑤ markdown 兜底（库不存在）----
  console.log('\n⑤ markdown 兜底（库缺失时回退 memory 树）');
  const mdDir = path.join(HOME, 'md-only');
  fs.rmSync(mdDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(mdDir, 'sessions', 'sA'), { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'sessions', 'sA', 'checkpoint.md'), 'Topic: 仅md\n# Session checkpoint\n\n## §1 Active intent\n_doing X_\n');
  fs.writeFileSync(path.join(mdDir, 'sessions', 'sA', 'notes.md'), '# n\n\n## [turn 1 · 2026-09-23T09:11:36Z]\nfirst\n');
  fs.mkdirSync(path.join(mdDir, 'projects', 'P'), { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'projects', 'P', 'MEMORY.md'), '# pm\n## Rules\nx\n');
  const { list: mdList } = await scanDirect(mdDir);
  check(mdList.length === 3, '库缺失时回退出 3 条（checkpoint + note + project）', mdList.length + '');

  // ---- ① 自动发现（真实或合成 memory）----
  console.log('\n① 自动发现（隔离 HOME）');
  const useReal = fs.existsSync(path.join(os.homedir(), '.local', 'share', 'mimocode', 'memory'));
  const { U } = await boot(path.join(HOME, 'synth-mem'), useReal);
  const diag = await j(U, '/api/diagnose');
  const row = (diag.agents || []).find(a => a.name === 'mimocode');
  const snap = await j(U, '/api/snapshot?agent=mimocode&limit=2000');
  console.log('   诊断：', JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered && row.kind === 'mimocode', 'mimocode 被自动发现并认成 mimocode（非 atomcode）', row ? 'kind=' + row.kind : '无该行');
  check((snap.entries || []).length > 0, '自动发现后扫出条目', (snap.entries || []).length + ' 条');
  const pick = (snap.entries || [])[0];
  if (pick) {
    const det2 = await j(U, '/api/entry?id=' + encodeURIComponent(pick.id));
    check(!!det2 && typeof det2.assistant === 'string', '详情接口 /api/entry 可返回 mimocode 条目', det2 ? 'len=' + String(det2.assistant || '').length : 'null');
  }
  await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(800);

  // ---- 嗅探判据 ----
  console.log('\n嗅探判据');
  const disc = await import(url(path.join(SRC_DIR, 'parsers', 'discovery.mjs')));
  // mimocode 的真源判据是「能找到 mimocode.db」：纯 sessions 目录（无 db）不应被 mimocode 接走
  const atomDir = path.join(HOME, 'atom-fake');
  fs.rmSync(atomDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(atomDir, 'sessions', 'hash'), { recursive: true });
  fs.writeFileSync(path.join(atomDir, 'sessions', 'hash', 'x.jsonl'), '{}');
  check(!disc.hasMimocodeSessions(atomDir), 'atomcode 的 sessions 目录不被 mimocode 误认', '');

  // ---- ⑥ 库判据互斥（守住「mimocode.db 不被 opencode/zcode 探针接走」）----
  // 这是**真实事故**的回归：mimocode.db 与 opencode.db 同源 schema（都源自 session/message/part
  // + event/event_sequence），opencode 的判据在 mimocode.db 上全为真 → kind 被反复改写成 opencode、
  // sessions 被改成 opencode.db，mimocode 挂着 opencode 解析器跑 → 恒 0 条且静默。
  // 这里直接用真实库当样本（本机有就用；没有则跳过，不让 CI 依赖用户数据）。
  console.log('\n⑥ 库判据互斥（合成库 + 真实库）');
  const synthDb = path.join(HOME, 'synth-mem', 'mimocode.db');
  check(disc.mimocodeDbVerify(synthDb) === true, '合成 mimocode.db 被 mimocode 判据认下', '');
  check(disc.opencodeDbVerify(synthDb) === false, '合成 mimocode.db **不被** opencode 探针接走', '');
  const realDb = path.join(os.homedir(), '.local', 'share', 'mimocode', 'mimocode.db');
  if (fs.existsSync(realDb)) {
    check(disc.mimocodeDbVerify(realDb) === true, '真实 mimocode.db 被 mimocode 判据认下', '');
    check(disc.opencodeDbVerify(realDb) === false, '真实 mimocode.db **不被** opencode 探针接走（事故回归）', '');
    check(disc.mimocodeRoot(path.dirname(realDb)) === path.dirname(realDb), '应用根嗅探仍返回 mimocode 根（不退化成 opencode）', '');
  } else {
    console.log('  · 跳过真实库断言（本机无 ~/.local/share/mimocode/mimocode.db）');
  }
  // ③ 库缺失时回退到 memory 展示层：这条判据此前**没接进 mimocodeRoot**，
  //    导致库被删/被锁的机器上 memory/ 被 atomcode 兜底接走 → 0 条且静默。
  const mdOnly = path.join(HOME, 'md-fallback-root');
  fs.rmSync(mdOnly, { recursive: true, force: true });
  fs.mkdirSync(path.join(mdOnly, 'memory', 'sessions', 'sX'), { recursive: true });
  fs.writeFileSync(path.join(mdOnly, 'memory', 'sessions', 'sX', 'checkpoint.md'), 'Topic: t\n## §1 Active intent\nx\n');
  const mdSniff = disc.sniffBase(path.join(mdOnly, 'memory'));
  check(mdSniff && mdSniff.kind === 'mimocode', '库缺失时 memory 展示层仍被认成 mimocode（不退化成 atomcode）', mdSniff ? 'kind=' + mdSniff.kind : 'null');

  // ---- ⑦ 被抢配置的自愈（真实事故的完整回归）----
  // 场景：config.json 里 mimocode 被写成 {kind:'opencode', sessions:<opencode.db>} —— 与 opencode 完全同一份。
  // 因为 dirTaken 是**对称**判据，两边互指对方是 owner，谁先判谁先被删（opencode 在 KNOWN_AGENTS 前面
  // → 被删的是 opencode），剩下 mimocode 顶着 opencode 的 kind 跑，**永远不会自愈**。
  // 这里用隔离 HOME 起一个真服务，喂进这份坏配置，断言重启后自己纠正回 mimocode。
  console.log('\n⑦ 被抢配置自愈（坏 config 重启后自动纠正）');
  const healHome = path.join(HOME, 'heal-home');
  const healData = path.join(healHome, '.agent-acta');
  fs.rmSync(healHome, { recursive: true, force: true });
  fs.mkdirSync(healData, { recursive: true });
  // 隔离树里造一份 mimocode 应用根（带 db）+ opencode 目录
  const healMc = path.join(healHome, '.local', 'share', 'mimocode');
  fs.mkdirSync(healMc, { recursive: true });
  await buildSyntheticDb(path.join(healMc, 'mimocode.db'));
  const healOc = path.join(healHome, '.local', 'share', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(healOc), { recursive: true });
  // opencode 侧必须是**真正的 opencode 形态**（五张表、**没有** mimocode 独有表），
  // 否则它会被 mimocode 判据认领，⑦ 测的就不是「被抢自愈」而是「互相认错」了。
  {
    const req = (await import('node:module')).createRequire(import.meta.url);
    const S = req('node:sqlite');
    const odb = new S.DatabaseSync(healOc);
    odb.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE event (id TEXT PRIMARY KEY);
      CREATE TABLE event_sequence (id TEXT PRIMARY KEY);`);
    odb.close();
  }
  // 坏配置：mimocode 指向 opencode.db（正是本机真实配置的样子）
  fs.writeFileSync(path.join(healData, 'config.json'), JSON.stringify({
    v: 3, scanMs: 0, idleExitMs: 0,
    agents: {
      mimocode: { kind: 'opencode', sessions: healOc, traces: null, source: 'auto', enabled: true },
      opencode: { kind: 'opencode', sessions: healOc, traces: null, source: 'auto', enabled: true },
    },
  }, null, 2));
  const { spawn } = await import('node:child_process');
  const HEAL_PORT = PORT + 1;
  const healEnv = { ...process.env, USERPROFILE: healHome, HOME: healHome, AGENT_LOG_PORT: String(HEAL_PORT),
    APPDATA: path.join(healHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(healHome, 'AppData', 'Local') };
  const healChild = spawn(process.execPath, [path.join(SRC_DIR, 'agent-acta-server.mjs')], { env: healEnv, stdio: 'ignore', detached: true, windowsHide: true });
  healChild.unref();
  const HU = 'http://127.0.0.1:' + HEAL_PORT;
  for (let i = 0; i < 400; i++) { try { if ((await fetch(HU + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(2000);
  const hDiag = await j(HU, '/api/diagnose');
  const hRow = (hDiag.agents || []).find(a => a.name === 'mimocode');
  check(!!hRow && hRow.kind === 'mimocode', '坏配置（mimocode 顶着 opencode）重启后自愈成 mimocode', hRow ? 'kind=' + hRow.kind + ' @ ' + hRow.sessions : '无该行');
  check(!!hRow && /mimocode/.test(String(hRow.sessions)), '自愈后 sessions 指回自己的应用根', hRow ? String(hRow.sessions) : 'null');
  const hSnap = await j(HU, '/api/snapshot?agent=mimocode&limit=50');
  check((hSnap.entries || []).length > 0, '自愈后能扫出条目（不再恒 0 条）', (hSnap.entries || []).length + ' 条');
  await fetch(HU + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(800);
} catch (e) {
  failures++;
  console.error('\n脚本异常：' + (e && e.stack || e));
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
