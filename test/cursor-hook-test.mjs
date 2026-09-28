// cursor 逐轮 token 采集 hook 回归：**hook 日志 → 解析器 → 卡片**整条链路，外加注入/卸载接口本身。
//
// 起因：cursor 的转录文件只有 role + text，state.vscdb 的 usageData 是空对象、tokenCount 恒为 0 ——
// 本地唯一的逐轮用量来自 Cursor 的 stop 钩子（页面侧栏 cursor 行那个「注入」按钮装它）。
// 本套件验的是**装了之后**这条路：hook 把用量追加到 ~/.agent-acta/cursor-usage.jsonl，
// 解析器读那份日志、按会话/轮把 tin/tout/tcache 贴上卡片。
//
// fixture 分两类：
//   · **老形态**（e-real 真转录）：转录里没有 <timestamp> → 整段会话共用一个文件 mtime。
//     这一路只能**后缀对齐**：usage 日志的最后 N 条贴到最后 N 轮上。故意只给 3 条 ——
//     必须只贴到**最后 3 轮**，前面的轮还是 0。
//   · **新形态**（j-stamped / k-stamped2）：每轮自带真实 <timestamp> → **按轮开始时间分桶**。
//     三条验：跨轮的用量各归各轮（同一条会话里前两轮各有值）；早于整段会话的用量被丢掉、
//     不硬塞给第 0 轮；只注了 hook、转录没再写时，签名变化也会触发重解析（新用量贴上新卡片）。
//   · 数据口径（钩子载荷的实测语义）：input_tokens 含缓存两项 → 卡片上的 tin 已按
//     max(0, input − cache_read − cache_write) 减过；tcache = cache_read + cache_write。
//   · 没注 hook 的机器行为不变：usage 日志不存在 → 全 0、标题仍是「(无用量记录)」。
//
// ⚠️ 两个取值口径上的坑（写断言时踩过，别再按直觉写）：
//   · **快照每个项目只回最新一轮**：/api/snapshot 的 entries 按时间新→旧，`find` 拿到的就是最新
//     那条。要验「第 1 轮 vs 第 2 轮」这种逐轮分配，必须走 /api/session，不能拿快照当第 1 轮。
//   · /api/session 的 entries **不能按数组下标当轮序**：老形态整段会话共用一个 time，排序稳定
//     ⇒ 顺序就是插入顺序，而 cursor 是**倒序插入**的（见 emitCursorTurns），于是 entries[0] 是
//     最后一轮。这里统一从 entry.id 末尾的 `#<ord>` 取真实轮序。
//   · 采到用量的轮，解析器把 title 清成**空串**（页面 titleOf 再退回模型名），所以快照里
//     name 是 `''` 而不是那句「(无用量记录)」—— 断言只能按「不等于那句」写。
//
// ⚠️ 本套件还**顺手守着两个已发生过的真实回归**：
//   ① discovery.mjs 里 hasCursorTranscripts 调 cursorTranscriptFiles 却漏了 import，异常被外层
//      try{}catch{} 吞掉 → 判据恒 false → cursor 自动发现整条路瞎（侧栏恒 0 条）。本机那条 cursor
//      是历史手动项，所以在本机看不出来，只有隔离 profile 才会暴露 —— 下面 [1] 那两条断言就是它。
//   ② hook 脚本没剥 stdin 的 UTF-8 BOM → JSON.parse 抛 "Unexpected token '\uFEFF'" → 静默不落盘。
//      症状极具误导性：Cursor 自己的 hooks 日志写着「exit code 0 / executed successfully」，页面却
//      永远没 token。只喂 payload 给**解析器**是测不出来的（解析器只读日志文件），所以 [6] 必须把
//      hook 当子进程真跑一遍、喂带 BOM 的 stdin。
//
// 隔离 HOME，不动真实数据；真转录那份是从本机 .cursor 复制来的**真文件**。
//
//   node cursor-hook-test.mjs
//
// 前提（仓库外/本机特定位置，缺了会说明并 exit 1，不抛原始栈）：
//   · 本机 `~/.cursor/...` 里那份真转录（与 cursor-detect-test.mjs 同一个样本）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const REAL_TRANSCRIPT = path.join(os.homedir(), '.cursor', 'projects', 'f-centos-next-admin',
  'agent-transcripts', '001cdbba-8d3b-43d6-985a-3680d7cfb389', '001cdbba-8d3b-43d6-985a-3680d7cfb389.jsonl');
const missing = [];
if (!fs.existsSync(REAL_TRANSCRIPT)) missing.push({
  what: '本机真转录（老形态 fixture 的样本）', p: REAL_TRANSCRIPT,
  how: '在这台机器的 Cursor 里对 `f-centos-next-admin` 这个项目跑一次对话，或把本文件顶部的 REAL_TRANSCRIPT 指到别的真转录',
});
if (missing.length) {
  console.log('✗ 前提缺失：真转录样本不在本机 —— 不是解析器坏了，也不是并发/端口问题。');
  for (const m of missing) console.log('  · 缺：' + m.what + '\n    路径：' + m.p + '\n    补齐：' + m.how);
  process.exit(1);
}

const work = path.join(os.tmpdir(), 'al-cursor-hook-' + Date.now());
const profile = path.join(work, 'profile');
const P = path.join(profile, '.cursor', 'projects');
const USAGE = path.join(profile, '.agent-acta', 'cursor-usage.jsonl');
const HOOKS = path.join(profile, '.cursor', 'hooks.json');

function mkTranscript(slug, sid, lines) {
  const dir = path.join(P, slug, 'agent-transcripts', sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines.join('\n') + '\n');
}
const rec = o => JSON.stringify(o);
const usr = (ts, text) => rec({ role: 'user', message: { content: [{ type: 'text', text: '<timestamp>' + ts + '</timestamp>\n<user_query>\n' + text + '\n</user_query>' }] } });
const asst = text => rec({ role: 'assistant', message: { content: [{ type: 'text', text }] } });
const ended = st => rec({ type: 'turn_ended', status: st });

// —— 老形态：真转录（无 <timestamp>）+ 只给 3 条用量 → 后缀对齐到最后 3 轮 ——
(() => {
  const dir = path.join(P, 'e-Desktop-the-real-one', 'agent-transcripts', '001cdbba-8d3b-43d6-985a-3680d7cfb389');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(REAL_TRANSCRIPT, path.join(dir, '001cdbba-8d3b-43d6-985a-3680d7cfb389.jsonl'));
})();
// —— 新形态：带 <timestamp> 的两份会话 ——
// j-stamped：两轮，各带一条用量；再灌一条早于整段会话的杂讯（ts 在会话开始之前）→ 必须被丢掉。
mkTranscript('j-Desktop-stamped', 'jsess', [
  usr('Tuesday, Sep 15, 2026, 3:04 PM (UTC+8)', '第一轮'),
  asst('第一轮回复'),
  ended('success'),
  usr('Tuesday, Sep 15, 2026, 3:09 PM (UTC+8)', '第二轮'),
  asst('第二轮回复'),
  ended('success'),
]);
// k-stamped2：单轮，但**没有对应用量**（hook 刚装、只采到后面）→ 这轮保持 0。
mkTranscript('k-Desktop-stamped2', 'ksess', [
  usr('Tuesday, Sep 15, 2026, 3:20 PM (UTC+8)', '没采到的一轮'),
  asst('回复'),
  ended('success'),
]);

function usageLine(conv, gen, ts, model, status, in_, out, cr, cw) {
  return JSON.stringify({ v: 1, ev: 'stop', conv, gen, ts, model, status, in: in_, out, cr, cw });
}
// 注意三个会话共用**同一份** usage 日志（真实场景就是这样：一个文件、所有会话追加着写）
fs.mkdirSync(path.dirname(USAGE), { recursive: true });
fs.writeFileSync(USAGE, [
  // j 会话：第一轮 15:04 开始、用量 15:05 落盘；第二轮 15:09、用量 15:10 落盘。input 含缓存 → 减掉
  usageLine('jsess', 'g1', Date.parse('2026-09-15T15:05:00+08:00'), 'grok-4.6', 'completed', 1000, 200, 300, 100),
  usageLine('jsess', 'g2', Date.parse('2026-09-15T15:10:00+08:00'), 'claude-4.5-sonnet', 'completed', 5000, 300, 2000, 500),
  // 早于整段会话的杂讯（会话 15:04 才开始，这条 15:00 落盘）→ 不硬塞给第 0 轮
  usageLine('jsess', 'g0', Date.parse('2026-09-15T15:00:00+08:00'), 'old-model', 'completed', 100, 100, 0, 0),
  // e 会话（老形态）：三条，后缀对齐到真转录的最后 3 轮
  usageLine('001cdbba-8d3b-43d6-985a-3680d7cfb389', 'e1', Date.now() - 3000, 'grok-4.6', 'completed', 900, 90, 100, 50),
  usageLine('001cdbba-8d3b-43d6-985a-3680d7cfb389', 'e2', Date.now() - 2000, 'grok-4.6', 'completed', 1900, 190, 200, 100),
  usageLine('001cdbba-8d3b-43d6-985a-3680d7cfb389', 'e3', Date.now() - 1000, 'grok-4.6', 'completed', 2900, 290, 300, 150),
].join('\n') + '\n');

const env = { ...process.env, AGENT_LOG_PORT: '14593', USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();
const base = 'http://127.0.0.1:14593';
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}), signal: AbortSignal.timeout(20000) });
  return await r.json();
};
let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };

// 逐轮取值：/api/session 的 entries 按 entry.id 末尾的 `#<ord>` 归位（不能按下标 —— 见文件头注释）
async function turnsOf(project, key) {
  const r = await get('/api/session?key=' + encodeURIComponent(key) + '&agent=cursor&project=' + encodeURIComponent(project));
  const out = [];
  for (const it of r.entries || []) {
    const m = String(it.id).match(/#(\d+)$/);
    if (m) out[Number(m[1])] = it;
  }
  return out;
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  let snap = { total: 0, entries: [] };
  for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if (snap.total > 0) break; await sleep(500); }
  const byProj = p => snap.entries.find(e => e.project === p);
  const e = byProj('e-Desktop-the-real-one');
  const j = byProj('j-Desktop-stamped');
  const k = byProj('k-Desktop-stamped2');

  console.log('[1] 自动发现（顺带守 discovery 里那条漏 import 的回归）');
  ok('新形态会话被扫到', !!j && !!k, j && k ? 'j/k 都在' : '(缺条目)');
  ok('老形态会话（真转录）被扫到', !!e, e ? '' : '(无条目)');

  console.log('\n[2] 数据口径（快照那条 = 每个项目最新一轮）');
  // j 第 2 轮：in 5000 − cr 2000 − cw 500 = 2500；tcache = 2500；tout 300；total = 5300
  ok('j 最新一轮 tin = input − cache_read − cache_write（5000−2000−500=2500）',
    !!j && j.tin === 2500, j ? 'tin=' + j.tin : '(无条目)');
  ok('j 最新一轮 tcache = cache_read + cache_write（2000+500=2500）',
    !!j && j.tcache === 2500, j ? 'tcache=' + j.tcache : '(无条目)');
  ok('j 最新一轮 tout 原样（300）', !!j && j.tout === 300, j ? 'tout=' + j.tout : '(无条目)');
  ok('j 最新一轮 total = tin+tout+tcache（5300）', !!j && j.total === 5300, j ? 'total=' + j.total : '(无条目)');

  console.log('\n[3] 按轮分桶 / 后缀对齐（走 /api/session 拿全轮）');
  const jt = await turnsOf('j-Desktop-stamped', 'jsess');
  ok('j 会话 2 轮都在', jt.length === 2 && !!jt[0] && !!jt[1], '轮数=' + jt.length);
  // j 第 1 轮：in 1000 − cr 300 − cw 100 = 600；tcache = 400；tout 200；total = 1200
  ok('j 第 1 轮 tin = input − cache_read − cache_write（1000−300−100=600）',
    !!jt[0] && jt[0].tin === 600, jt[0] ? 'tin=' + jt[0].tin : '(无轮)');
  ok('j 第 1 轮 tcache = cache_read + cache_write（300+100=400）',
    !!jt[0] && jt[0].tcache === 400, jt[0] ? 'tcache=' + jt[0].tcache : '(无轮)');
  ok('j 第 1 轮 tout 原样（200）', !!jt[0] && jt[0].tout === 200, jt[0] ? 'tout=' + jt[0].tout : '(无轮)');
  ok('j 第 1 轮 total = tin+tout+tcache（1200）', !!jt[0] && jt[0].total === 1200, jt[0] ? 'total=' + jt[0].total : '(无轮)');
  // 第 1 轮 tin 是 600 而不是 600+100=700 → 那条 15:00 的杂讯 g0 没被硬塞给第 0 轮
  ok('早于整段会话的杂讯被丢掉（第 1 轮 tin 仍是 600，不是 700）',
    !!jt[0] && jt[0].tin === 600, jt[0] ? 'tin=' + jt[0].tin : '(无轮)');
  // 分桶：第二轮的量大条归第二轮（2500，而不是 600+2500）
  ok('j 第 2 轮 tin 归第二轮（5000−2000−500=2500）',
    !!jt[1] && jt[1].tin === 2500, jt[1] ? 'tin=' + jt[1].tin : '(无轮)');
  ok('j 第 2 轮 tcache = 2000+500=2500', !!jt[1] && jt[1].tcache === 2500, jt[1] ? 'tcache=' + jt[1].tcache : '(无轮)');

  // 老形态：转录无 <timestamp> → 后缀对齐。真转录 N 轮，只给 3 条 → 最后 3 轮有值、前面全是 0
  const et = await turnsOf('e-Desktop-the-real-one', '001cdbba-8d3b-43d6-985a-3680d7cfb389');
  const n = et.length;
  ok('老形态会话轮数 ≥ 3（后缀对齐至少贴得下 3 条）', n >= 3, '轮数=' + n);
  if (n >= 3) {
    ok('老形态前 ' + (n - 3) + ' 轮保持 tin/tcache = 0',
      et.slice(0, n - 3).every(t => t && t.tin === 0 && t.tcache === 0),
      'tin=' + et.slice(0, n - 3).map(t => t && t.tin).join(','));
    // 三条用量按后缀对齐：750 / 1600 / 2450（in−cr−cw），tcache 150 / 300 / 450
    ok('老形态倒数第 3 轮 tin=750 / tcache=150',
      !!et[n - 3] && et[n - 3].tin === 750 && et[n - 3].tcache === 150,
      et[n - 3] ? 'tin=' + et[n - 3].tin + ' tcache=' + et[n - 3].tcache : '(无轮)');
    ok('老形态倒数第 2 轮 tin=1600 / tcache=300',
      !!et[n - 2] && et[n - 2].tin === 1600 && et[n - 2].tcache === 300,
      et[n - 2] ? 'tin=' + et[n - 2].tin + ' tcache=' + et[n - 2].tcache : '(无轮)');
    ok('老形态最后一轮 tin=2450 / tcache=450',
      !!et[n - 1] && et[n - 1].tin === 2450 && et[n - 1].tcache === 450,
      et[n - 1] ? 'tin=' + et[n - 1].tin + ' tcache=' + et[n - 1].tcache : '(无轮)');
  }

  console.log('\n[4] 标题口径（采到用量就不再挂「(无用量记录)」）');
  // 采到用量的轮 title 被清成空串（页面 titleOf 会退回模型名）；没采到的轮仍是那句
  ok('采到用量的轮不再挂 (无用量记录)', !!j && j.name !== '(无用量记录)', j ? JSON.stringify(j.name) : '(无条目)');
  ok('采到用量的轮带上了模型名（钩子的 model_id 顶上）', !!j && (j.models || []).length > 0,
    j ? JSON.stringify(j.models) : '(无条目)');
  ok('没采到的轮标题仍是 (无用量记录)', !!k && k.name === '(无用量记录)', k ? JSON.stringify(k.name) : '(无条目)');
  ok('没采到的轮保持 tin/tcache = 0', !!k && k.tin === 0 && k.tcache === 0, k ? 'tin=' + k.tin : '(无条目)');

  console.log('\n[5] 注入 / 卸载接口（页面 cursor 行那个按钮的服务端）');
  // 先塞一份「用户自己的」hooks.json：装完/卸完都必须原样还在（这是三条硬约束里最要紧的一条）
  const seed = { version: 1, hooks: {
    stop: [{ command: 'echo someone-else' }],
    beforeSubmitPrompt: [{ command: 'echo other-event' }],
  } };
  fs.mkdirSync(path.dirname(HOOKS), { recursive: true });
  fs.writeFileSync(HOOKS, JSON.stringify(seed, null, 2) + '\n');
  const readHooks = () => JSON.parse(fs.readFileSync(HOOKS, 'utf8'));
  const isOurs = h => !!h && typeof h.command === 'string' && h.command.includes('cursor-usage-hook.mjs');

  const st0 = await get('/api/cursor-hook');
  ok('安装里带着 hooks/cursor-usage-hook.mjs（script=true）', st0.script === true, JSON.stringify(st0.script));
  ok('未注入时 GET 报 injected=false', st0.injected === false, JSON.stringify(st0.injected));

  const ins = await post('/api/cursor-hook', { action: 'install' });
  ok('注入返回 ok', ins.ok === true && ins.injected === true, JSON.stringify(ins.error || ''));
  const h1 = readHooks();
  const mine = (h1.hooks.stop || []).find(isOurs);
  ok('注入后我们那条进了 hooks.stop', !!mine, JSON.stringify(h1.hooks.stop));
  ok('用户原有的 stop 钩子没被覆盖', (h1.hooks.stop || []).some(h => h.command === 'echo someone-else'), '');
  ok('其它事件（beforeSubmitPrompt）原样保留',
    JSON.stringify(h1.hooks.beforeSubmitPrompt) === JSON.stringify(seed.hooks.beforeSubmitPrompt), '');
  ok('命令 = 绝对 node 路径 + 脚本路径，两段都加引号',
    !!mine && /^".+" ".+"$/.test(mine.command) && mine.command.includes('cursor-usage-hook.mjs'),
    mine ? mine.command : '(无)');
  ok('注入后 GET 报 injected=true', (await get('/api/cursor-hook')).injected === true, '');
  const again = await post('/api/cursor-hook', { action: 'install' });
  ok('重复注入幂等（already=true 且不重复追加）',
    again.already === true && (readHooks().hooks.stop || []).filter(isOurs).length === 1, JSON.stringify(again.already));

  const un = await post('/api/cursor-hook', { action: 'uninstall' });
  const h2 = readHooks();
  ok('卸载 removed=1', un.ok === true && un.removed === 1, JSON.stringify(un.removed));
  ok('卸载后我们那条没了、用户的还在',
    !(h2.hooks.stop || []).some(isOurs) && (h2.hooks.stop || []).some(h => h.command === 'echo someone-else'), '');
  ok('卸载不删已采集的 cursor-usage.jsonl', fs.existsSync(USAGE), '');
  ok('卸载后 GET 报 injected=false', (await get('/api/cursor-hook')).injected === false, '');

  // 硬约束 1：hooks.json 坏掉时**拒绝改动**，绝不「重置成默认」（那等于静默删掉用户自己的钩子）
  fs.writeFileSync(HOOKS, '{ 这不是合法 json');
  const bad = await post('/api/cursor-hook', { action: 'install' });
  ok('hooks.json 坏掉时拒绝注入、且文件一个字节没动',
    bad.ok === false && fs.readFileSync(HOOKS, 'utf8') === '{ 这不是合法 json', JSON.stringify(bad.error || ''));

  console.log('\n[6] hook 脚本自身的 stdin 解析（守 BOM 那条回归）');
  // 真把 hook 当子进程跑：Cursor 就是这么调它的（把载荷写进 stdin、读 stdout）。只喂解析器测不出来。
  const HOOK = path.join(ROOT, '..', 'hooks', 'cursor-usage-hook.mjs');
  const before = fs.readFileSync(USAGE, 'utf8');
  const bom = '\uFEFF' + JSON.stringify({
    conversation_id: 'bom-conv', generation_id: 'bom-gen', model: 'cursor-grok-4.6-medium',
    model_id: 'grok-4.6', status: 'completed', hook_event_name: 'stop',
    input_tokens: 12646, output_tokens: 71, cache_read_tokens: 3200, cache_write_tokens: 0,
  });
  const runHook = input => spawnSync(process.execPath, [HOOK],
    { input, encoding: 'utf8', env: { ...process.env, USERPROFILE: profile, HOME: profile } });
  const r1 = runHook(bom);
  ok('带 BOM 的载荷：exit 0 且 stdout 是 {}（协议通道没被污染）',
    r1.status === 0 && r1.stdout.trim() === '{}', 'exit=' + r1.status + ' stdout=' + JSON.stringify(r1.stdout));
  const added = fs.readFileSync(USAGE, 'utf8').slice(before.length).trim();
  let brec = null;
  try { brec = JSON.parse(added); } catch {}
  ok('带 BOM 的载荷被落盘（不是被 JSON.parse 静默丢弃）',
    !!brec && brec.conv === 'bom-conv', added || '(没有新增行)');
  // 落盘的是**钩子原始口径**：减法是解析器的事，hook 不预减
  ok('落盘字段原样：in=12646 / cr=3200 / cw=0 / model=grok-4.6（不预减、model_id 优先）',
    !!brec && brec.in === 12646 && brec.cr === 3200 && brec.cw === 0 && brec.model === 'grok-4.6',
    brec ? JSON.stringify(brec) : '(无)');

  // 对照：没有 BOM 的载荷也必须照常落盘（别为了剥 BOM 把正常路径搞坏）
  const r2 = runHook(JSON.stringify({ conversation_id: 'plain-conv', generation_id: 'g2',
    model_id: 'claude-4.5-sonnet', status: 'completed', input_tokens: 10, output_tokens: 2,
    cache_read_tokens: 0, cache_write_tokens: 0, hook_event_name: 'stop' }));
  const plain = fs.readFileSync(USAGE, 'utf8').trim().split('\n').pop();
  let prec = null;
  try { prec = JSON.parse(plain); } catch {}
  ok('无 BOM 的载荷照常落盘（回归修复没伤到正常路径）',
    r2.status === 0 && !!prec && prec.conv === 'plain-conv', prec ? JSON.stringify(prec) : plain);

  // 没有用量字段（老版本 Cursor）→ 不落盘，避免往日志里灌空行
  const r3 = runHook(JSON.stringify({ conversation_id: 'no-token-conv', hook_event_name: 'stop' }));
  const tail = fs.readFileSync(USAGE, 'utf8').trim().split('\n').pop();
  ok('没有 token 字段时不落盘（老版本行为）', r3.status === 0 && !tail.includes('no-token-conv'), tail);
} catch (e2) {
  console.log('  ✗ 测试流程异常：' + e2.message);
  fail++;
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch { try { process.kill(child.pid); } catch {} }
  await sleep(600);
  try { process.kill(child.pid); } catch {}
}

if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} } else console.log('  （临时目录保留：' + work + '）');
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ cursor token 采集 hook 链路正常');
process.exit(fail ? 1 : 0);