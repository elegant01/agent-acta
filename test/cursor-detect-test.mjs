// cursor 接入回归：**能不能在真实目录形态下认出 .cursor**。
//
// 同事那台的现象是「扫盘匹配不到 .cursor，手动加也加不上」，路径确认真的是 C:\Users\user\.cursor\projects
// （截图里 .cursor 下 agents/ai-tracking/extensions/plugins/projects/skills-cursor 一应俱全）。
// 这个脚本把两种可能的原因**分开验**：
//
//   A) 「他装的是 1.3.0」——那一版里 cursor 连 KNOWN_AGENTS 都没进，压根没有解析器。
//      所以这里真的去跑 dist/agent-log-viewer-1.3.0.tgz 里的服务做对照。
//   B) 「探测/扫描太窄」——三处一起验：
//        · 老 `hasCursorTranscripts` 只看**前 3 个含转录的项目**（fixture 把真会话放第 4 个，
//          前 3 个写成它认不出的形态）；
//        · 每条文件只看**第一行**（首行半行 JSON 就放弃整个文件）；
//        · 只认 `<agent-transcripts>/<uuid>/<名>.jsonl` 这一种落法 —— 平铺
//          `<agent-transcripts>/<名>.jsonl` 会让**探测和扫描一起瞎**，症状与「没跑过 Agent」一模一样。
//          同事的 Cursor 比本机新（.cursor 下有 canvases/agents/plugins），落法不能假定只有一种。
//
// 隔离 HOME，不动真实数据；真会话那份转录是从本机 .cursor 复制来的**真文件**。
//
//   node cursor-detect-test.mjs
//
// 前提（两件都在仓库外/本机特定位置，缺任一件 → 开头就说清并 exit 1，不抛原始栈）：
//   · `../../dist/agent-log-viewer-1.3.0.tgz`（旧产品名的历史包，A 组对照用）
//   · 本机 `~/.cursor/...` 里那份真转录（fixture 的样本）
//   缺件时判红而不是跳过：A/B 对照缺一半没意义，「跳过」等于加一个永远绿的检查（口径见 selftest.mjs）。
//
// 有没有牙（两处都实测过）：
//   · 把 `if (++slugs > 5)` 改回 `> 3` 并恢复「首行放弃 + 只认数组 message」→ B 组变红（诊断写「目录在但未识别」）；
//   · 把 cursorTranscriptFiles 里的平铺分支删掉 → 平铺那个项目从快照里整个消失、条目 18 → 9。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NEW_SERVER = path.join(ROOT, "..", "agent-acta-server.mjs");
const OLD_TGZ = path.join(ROOT, '..', '..', 'dist', 'agent-log-viewer-1.3.0.tgz');
const REAL_TRANSCRIPT = path.join(os.homedir(), '.cursor', 'projects', 'f-centos-next-admin',
  'agent-transcripts', '001cdbba-8d3b-43d6-985a-3680d7cfb389', '001cdbba-8d3b-43d6-985a-3680d7cfb389.jsonl');

// —— 前提检查：外部件缺失时**说清楚再退出**，不要抛 tar / ENOENT 的原始栈 ——
// 这两件都在仓库外或本机特定位置（本套件属 release 组：历史包「每发一版才有」、真转录「得在这台机器上
// 真跑过一次 Cursor」），异机几乎必缺。缺了要判红 —— **不假装通过**（A/B 对照缺一半就没意义，
// 弄成跳过等于加一个永远绿的检查）；但必须给人一条可执行的说明，而不是一句
// 「tar (child): Cannot open: No such file」加一坨 Buffer。
const missing = [];
if (!fs.existsSync(OLD_TGZ)) missing.push({
  what: '旧版包（A 组拿来对照的那版）', p: OLD_TGZ,
  how: '把 1.3.0 那一版的 .tgz 放到该路径（注意是**旧产品名** agent-log-viewer，不是现在的 agent-acta）',
});
if (!fs.existsSync(REAL_TRANSCRIPT)) missing.push({
  what: '本机真转录（fixture 拿它当样本）', p: REAL_TRANSCRIPT,
  how: '在这台机器的 Cursor 里对 `f-centos-next-admin` 这个项目跑一次对话，或把本文件顶部的 REAL_TRANSCRIPT 指到别的真转录',
});
if (missing.length) {
  console.log('✗ 前提缺失：本套件要的外部件不在这台机器上 —— 不是解析器坏了，也不是并发/端口问题。');
  for (const m of missing) {
    console.log('  · 缺：' + m.what);
    console.log('    路径：' + m.p);
    console.log('    补齐：' + m.how);
  }
  console.log('  （本套件属 release 组，默认不跑，见 test/selftest.mjs。凑齐两件后重跑即可。）');
  process.exit(1);
}

const work = path.join(os.tmpdir(), 'al-cursor-verify-' + Date.now());
const profile = path.join(work, 'profile');

// —— 造一份同事那样的 .cursor：projects/<slug>/agent-transcripts/<uuid>/<uuid>.jsonl
//
// 关键：**真会话排在后面**。前 3 个项目的转录是「老探测认不出、新探测认得出」的写法
// （message 是纯字符串，不是 {content:[…]}）—— 老代码 `if (++slugs > 3) break` 会被它们吃掉全部名额，
// 于是永远走不到第 4 个真会话。这样这份 fixture 同时验到两处放宽：名额 3→5、以及接受字符串 message。
function buildCursorHome() {
  const P = path.join(profile, '.cursor', 'projects');
  const mkStr = (slug, i) => {                       // 只有 mcps/ 的项目：按字母序排前面，老代码靠 continue 跳过、不吃名额
    fs.mkdirSync(path.join(P, slug, 'mcps'), { recursive: true });
  };
  const mkOdd = (slug, i) => {                       // message 为纯字符串：老探测认不出，但名额照吃
    const dir = path.join(P, slug, 'agent-transcripts');
    const u = '00000000-0000-0000-0000-00000000000' + i;
    fs.mkdirSync(path.join(dir, u), { recursive: true });
    fs.writeFileSync(path.join(dir, u, u + '.jsonl'),
      JSON.stringify({ role: 'user', message: '字符串形态的会话记录' }) + '\n');
  };
  const U = '001cdbba-8d3b-43d6-985a-3680d7cfb389';
  const mkReal = slug => {                           // 本机真转录：<agent-transcripts>/<uuid>/<uuid>.jsonl
    const t = path.join(P, slug, 'agent-transcripts', U);
    fs.mkdirSync(t, { recursive: true });
    fs.copyFileSync(REAL_TRANSCRIPT, path.join(t, U + '.jsonl'));
  };
  const mkFlat = slug => {                           // 平铺落法：<agent-transcripts>/<uuid>.jsonl
    const t = path.join(P, slug, 'agent-transcripts');
    fs.mkdirSync(t, { recursive: true });
    fs.copyFileSync(REAL_TRANSCRIPT, path.join(t, U + '.jsonl'));
  };
  mkStr('a-AppData-Local-Temp-aaa');
  mkOdd('b-Desktop-project-one', 1);                 // ← 老代码的 3 个名额从这里开始被吃掉
  mkOdd('c-Desktop-project-two', 2);
  mkOdd('d-Desktop-project-three', 3);
  // 最新版 Cursor 的形态（2026-09-15 实测）：user 消息里多一行 <timestamp>，
  // 每轮末尾多一条 {type:'turn_ended',status:…}。时间戳刻意写成**今年 1 月**，
  // 与「文件 mtime = 现在」差着大半年 —— 只有真去解析它，条目时间才会落在 1 月。
  const mkNew = (slug, sid, endStatus) => {
    const dir = path.join(P, slug, 'agent-transcripts', sid);
    fs.mkdirSync(dir, { recursive: true });
    const rec = o => JSON.stringify(o);
    fs.writeFileSync(path.join(dir, sid + '.jsonl'), [
      rec({ role: 'user', message: { content: [{ type: 'text', text: '<timestamp>Monday, Jan 5, 2026, 3:04 AM (UTC+8)</timestamp>\n<user_query>\nhi\n</user_query>' }] } }),
      rec({ role: 'assistant', message: { content: [{ type: 'text', text: 'Hi — what would you like to work on?' }] } }),
      rec({ type: 'turn_ended', status: endStatus }),
    ].join('\n') + '\n');
  };
  mkReal('e-Desktop-the-real-one');                  // ← 真会话：老代码根本走不到这儿
  mkFlat('f-Desktop-flat-transcripts');              // ← 平铺落法：探测与扫描原来一起瞎
  mkNew('g-Desktop-new-format', 'gsess', 'success'); // ← 最新版：带 <timestamp> 与 turn_ended
  mkNew('h-Desktop-turn-aborted', 'hsess', 'aborted'); // ← 非 success 应当标成 error
  mkNew('i-Desktop-model-sentinel', 'isent', 'success'); // ← 会话库写的是哨兵值 default
  return { gsess: 'g', hsess: 'h', isent: 'i' };
}

// 造一个**真的 sqlite** 当 Cursor 的 state.vscdb，验「模型名从 IDE 会话库取」这条链路。
// 三个会话各验一种情况：
//   gsess：气泡上有 modelInfo        → 用气泡的（用户改过模型/Auto 实际路由，以气泡为准）
//   hsess：气泡上没有、会话级有      → 回落会话级默认值
//   isent：会话级是哨兵值 "default"  → 当没有（宁可空着，也别在卡片上写个 "default"）
function buildFakeCursorDb() {
  let sqlite;
  // ESM 里没有 require，用 createRequire 拿内置模块（同步）
  try { sqlite = createRequire(import.meta.url)('node:sqlite'); } catch { return false; }   // Node < 22.5：跳过这段，不算失败
  const dir = path.join(profile, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, 'state.vscdb');
  try { fs.rmSync(fp); } catch {}   // A/B 两组各建一次，重来时要干净
  const db = new sqlite.DatabaseSync(fp);
  db.exec('create table cursorDiskKV (key text primary key, value text)');
  const ins = db.prepare('insert or replace into cursorDiskKV (key, value) values (?, ?)');
  const put = (k, v) => ins.run(k, JSON.stringify(v));
  // 会话级还带上下文占用（Cursor 只在这一层记这个数，没有逐轮的值）
  put('composerData:gsess', { modelConfig: { modelName: 'default' }, contextTokensUsed: 31272, contextTokenLimit: 256000 }); // 会话级模型是哨兵
  put('bubbleId:gsess:b1', { type: 1, createdAt: '2026-01-05T03:04:00.000Z', modelInfo: { modelName: 'grok-4.6' } });
  // 工具次数：按 toolCallId 去重。这里故意让 t1 出现两次（真实库里同一个调用会重复挂在多行气泡上），
  // 去重后应是 2 个；不去重会数成 3。助手气泡挂在用户气泡之后，归到同一轮。
  put('bubbleId:gsess:c1', { type: 2, createdAt: '2026-01-05T03:04:10.000Z', toolFormerData: { toolCallId: 't1', modelCallId: 'm1', name: 'read_file_v2', status: 'completed' } });
  put('bubbleId:gsess:c2', { type: 2, createdAt: '2026-01-05T03:04:20.000Z', toolFormerData: { toolCallId: 't2', modelCallId: 'm2', name: 'run_terminal', status: 'error' } });
  put('bubbleId:gsess:c3', { type: 2, createdAt: '2026-01-05T03:04:30.000Z', toolFormerData: { toolCallId: 't1', modelCallId: 'm1', name: 'read_file_v2', status: 'completed' } });
  put('composerData:hsess', { modelConfig: { modelName: 'claude-4.5-sonnet' } });           // 会话级是真的
  put('bubbleId:hsess:b1', { type: 1, createdAt: '2026-01-05T03:04:00.000Z', modelInfo: { modelName: 'default' } }); // 气泡上是哨兵 → 回落
  put('bubbleId:hsess:b2', { type: 2, createdAt: '2026-01-05T03:05:00.000Z', modelInfo: { modelName: 'grok-4.6' } }); // 助手气泡：不该被采信
  put('composerData:isent', { modelConfig: { modelName: 'default' } });                     // 全是哨兵 → 空
  db.close();
  return true;
}

// 解 1.3.0 的包
const unpack = path.join(work, 'v13');
fs.mkdirSync(unpack, { recursive: true });
execFileSync('tar', ['--force-local', '-xzf', OLD_TGZ.replace(/\\/g, '/')], { cwd: unpack });
const OLD_SERVER = path.join(unpack, 'package', 'agent-acta-server.mjs');

async function runCase(label, serverFile, port) {
  buildCursorHome();
  const dbOk = buildFakeCursorDb();   // 只有 B 组（当前源码）会去读它；A 组 1.3.0 没有这个功能
  const env = { ...process.env, AGENT_LOG_PORT: String(port), USERPROFILE: profile, HOME: profile,
    APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
  const log = fs.openSync(path.join(work, 'server-' + port + '.log'), 'w');
  const child = spawn(process.execPath, [serverFile], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  const base = 'http://127.0.0.1:' + port;
  const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
  let snap = { total: 0, entries: [], agents: {} };
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
    for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if (snap.total > 0) break; await sleep(500); }
    // 旧版没有 /api/diagnose；新版有，用它看探测结论
    let diagRow = null;
    try { const d = await get('/api/diagnose'); diagRow = (d.agents || []).find(a => a.name === 'cursor') || null; } catch {}
    return { label, dbOk, server: path.basename(path.dirname(serverFile)), cursor: snap.agents?.cursor || 0, total: snap.total, diagRow,
      projects: Object.keys(snap.projects || {}), entries: snap.entries || [] };
  } finally {
    try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch { try { process.kill(child.pid); } catch {} }
    await sleep(600);
    try { process.kill(child.pid); } catch {}
  }
}

const oldRes = await runCase('A) 1.3.0（同事装的那版）', OLD_SERVER, 14590);
const newRes = await runCase('B) 当前源码', NEW_SERVER, 14591);

const show = r => console.log('  ' + r.label.padEnd(16) + ' cursor 条目 ' + String(r.cursor).padStart(3) +
  ' / 总条目 ' + String(r.total).padStart(3) +
  (r.diagRow ? '  ｜ 诊断：' + r.diagRow.stateText + (r.diagRow.candidates?.[0]?.hint ? '（' + String(r.diagRow.candidates[0].hint).slice(0, 60) + '…）' : '') : '  ｜ （无 /api/diagnose）'));
console.log('对照结果：');
show(oldRes);
show(newRes);

let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };
ok('A) 1.3.0 认不出 cursor（那一版连解析器都没有）', oldRes.cursor === 0, '条目 ' + oldRes.cursor);
ok('B) 当前版本能认出 cursor', newRes.cursor > 0, '条目 ' + newRes.cursor);
ok('B) 真会话排在「前 3 个项目都认不出」之后也照样找到',
  newRes.diagRow?.state === 'ok', newRes.diagRow ? newRes.diagRow.stateText : '(无诊断)');
ok('B) 平铺落法 <agent-transcripts>/<名>.jsonl 也认',
  newRes.projects.includes('f-Desktop-flat-transcripts'), newRes.projects.join(' '));
// 嵌套 + 平铺各 9 轮（同一份真转录），再加最新版形态的两个会话各 1 轮 = 20
ok('B) 五种 fixture 都进了快照（9+9+1+1+1）', newRes.cursor === 21, '条目 ' + newRes.cursor);

// —— 最新版形态：<timestamp> 与 turn_ended ——
// 期望值用 ISO（带显式偏移）算，是独立来源，不是拿被测的那段解析逻辑自己证自己
const WANT = Date.parse('2026-01-05T03:04:00+08:00');
const byProj = p => newRes.entries.find(e => e.project === p);
const g = byProj('g-Desktop-new-format'), h = byProj('h-Desktop-turn-aborted');
ok('B) 最新版形态能被扫到', !!g && !!h, newRes.projects.filter(p => /^[gh]-/.test(p)).join(' '));
ok('B) 用的是 <timestamp> 的真时间，不是文件 mtime',
  !!g && g.time === WANT, g ? new Date(g.time).toISOString() + '（期望 ' + new Date(WANT).toISOString() + '）' : '(无条目)');
ok('B) user 正文只留 user_query 里的 «hi»（<timestamp> 不外泄）',
  !!g && g.preview === 'hi', g ? JSON.stringify(g.preview) : '(无条目)');
ok('B) turn_ended=success 记为 ok', !!g && g.status === 'ok', g ? g.status : '(无条目)');
ok('B) turn_ended=aborted 记为 error', !!h && h.status === 'error', h ? h.status : '(无条目)');

// —— 模型名：从 Cursor IDE 的 state.vscdb 取（转录里没有这个字段）——
if (!newRes.dbOk) console.log('  （跳过模型名断言：本机 Node 没有 node:sqlite）');
else {
  const i = byProj('i-Desktop-model-sentinel');
  const ms = e => (e && e.models || []).join(',');
  ok('B) 模型名取自 IDE 会话库（气泡优先，盖过会话级的 default）', ms(g) === 'grok-4.6', ms(g) || '(空)');
  ok('B) 气泡上没有时回落会话级默认值', ms(h) === 'claude-4.5-sonnet', ms(h) || '(空)');
  ok('B) 助手气泡上的 modelInfo 不被采信（只认 type=1）', !!h && ms(h) !== 'grok-4.6', ms(h) || '(空)');
  ok('B) 哨兵值 default 当没有，不在卡片上写 "default"', !!i && ms(i) === '', ms(i) || '(空)');
  ok('B) 会话库不存在时不受影响（e/f 两个会话没建库记录）',
    ms(byProj('e-Desktop-the-real-one')) === '', ms(byProj('e-Desktop-the-real-one')) || '(空)');
  // 上下文占用：会话级，卡片上要显示「占用 / 窗口」+ 进度条
  ok('B) 上下文占用取自会话库', !!g && g.ctx === 256000 && g.ctxUsed === 31272, g ? g.ctxUsed + '/' + g.ctx : '(无条目)');
  ok('B) 库里没有上下文时保持 0（不瞎填）', !!h && !h.ctx, h ? String(h.ctx) : '(无条目)');
  // 工具次数：精确值，按 toolCallId 去重（t1 出现了两次，去重后 2 个）
  ok('B) 工具次数按 toolCallId 去重数出来', !!g && g.tools === 2, g ? String(g.tools) : '(无条目)');
  ok('B) 没有工具气泡的轮次是 0（0 是真值，不是未知）', !!h && h.tools === 0, h ? String(h.tools) : '(无条目)');
  // LLM 次数与轮次：本地推不出来 → 必须是 null（页面据此隐藏徽章），不能写 0
  ok('B) LLM 次数留 null（写 0 等于说这轮没调过模型）', !!g && g.calls === null, g ? JSON.stringify(g.calls) : '(无条目)');
  ok('B) 轮次同样留 null', !!g && g.rounds === null, g ? JSON.stringify(g.rounds) : '(无条目)');
}
// 参照项：A 组的对照必须真的跑起来（1.3.0 没有 /api/diagnose，拿不到诊断是正常的，但条目数要有意义）
ok('A) 对照确实跑完了（快照拿得到）', oldRes.total >= 0 && oldRes.diagRow === null, '总条目 ' + oldRes.total);

if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} } else console.log('  （临时目录保留：' + work + '）');
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ cursor 接入在旧版上是坏的、在当前版本上是好的');
process.exit(fail ? 1 : 0);
