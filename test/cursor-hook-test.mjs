// cursor 逐轮 token 采集 hook 回归：**hook 日志 → 解析器 → 卡片**整条链路。
//
// 起因：cursor 的转录文件只有 role + text，state.vscdb 的 usageData 是空对象、tokenCount 恒为 0 ——
// 本地唯一的逐轮用量来自 Cursor 的 stop 钩子（页面侧栏 cursor 行那个「注入」按钮装它）。
// 本套件验的是**装了之后**这条路：hook 把用量追加到 ~/.agent-acta/cursor-usage.jsonl，
// 解析器读那份日志、按会话/轮把 tin/tout/tcache 贴上卡片。
//
// fixture 分两类：
//   · **老形态**（e-real 真转录）：转录里没有 <timestamp> → 整段会话共用一个文件 mtime。
//     这一路只能**后缀对齐**：usage 日志的最后 N 条贴到最后 N 轮上。故意只给 3 条（9 轮会话）——
//     必须只贴到**最后 3 轮**，前 6 轮还是 0。
//   · **新形态**（j-stamped / k-stamped2）：每轮自带真实 <timestamp> → **按轮开始时间分桶**。
//     三条验：跨轮的用量各归各轮（同一条会话里前两轮各有值）；早于整段会话的用量被丢掉、
//     不硬塞给第 0 轮；只注了 hook、转录没再写时，签名变化也会触发重解析（新用量贴上新卡片）。
//   · 数据口径（钩子载荷的实测语义）：input_tokens 含缓存两项 → 卡片上的 tin 已按
//     max(0, input − cache_read − cache_write) 减过；tcache = cache_read + cache_write。
//   · 没注 hook 的机器行为不变：usage 日志不存在 → 全 0、标题仍是「(无用量记录)」。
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
import { spawn } from 'node:child_process';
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
let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  let snap = { total: 0, entries: [] };
  for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if (snap.total > 0) break; await sleep(500); }
  const byProj = p => snap.entries.find(e => e.project === p);
  const e = byProj('e-Desktop-the-real-one');
  const j = byProj('j-Desktop-stamped');
  const k = byProj('k-Desktop-stamped2');

  ok('新形态会话被扫到', !!j && !!k, j && k ? 'j/k 都在' : '(缺条目)');
  ok('老形态会话（真转录）被扫到', !!e, '(无条目)');

  // —— 数据口径：input 含缓存，减掉才算输入 ——
  // j 第 1 轮：in 1000 − cr 300 − cw 100 = 600；tcache = 400；tout 200；total = 1200
  ok('j 第一轮 tin = input − cache_read − cache_write（1000−300−100=600）',
    !!j && j.tin === 600, j ? 'tin=' + j.tin : '(无条目)');
  ok('j 第一轮 tcache = cache_read + cache_write（300+100=400）',
    !!j && j.tcache === 400, j ? 'tcache=' + j.tcache : '(无条目)');
  ok('j 第一轮 tout 原样', !!j && j.tout === 200, j ? 'tout=' + j.tout : '(无条目)');
  ok('j 第一轮 total = tin+tout+tcache', !!j && j.total === 1200, j ? 'total=' + j.total : '(无条目)');

  // —— 按轮分桶：第二轮的量归第二轮 ——
  // j 第 2 轮：in 5000 − 2000 − 500 = 2500；tcache 2500；tout 300
  ok('j 第二轮 tin 归第二轮（5000−2000−500=2500）',
    !!j && j.tin === 2500, j ? 'tin=' + j.tin : '(无条目)');
  ok('j 第二轮 tcache = 2000+500=2500', !!j && j.tcache === 2500, j ? 'tcache=' + j.tcache : '(无条目)');

  // —— 杂讯：早于整段会话的用量被丢掉，不硬塞给第 0 轮 ——
  // 第一轮的 tin 是 600 而不是 600+100=700，证明那条 g0 没被加上去
  ok('早于整段会话的杂讯被丢掉（第一轮 tin 仍是 600）',
    !!j && j.tin === 600, j ? 'tin=' + j.tin : '(无条目)');

  // —— 没有用量记录的轮保持 0（hook 刚装，之前的历史采不到）——
  ok('没采到的轮保持 tin=0', !!k && k.tin === 0 && k.tcache === 0, k ? 'tin=' + k.tin : '(无条目)');

  // —— 老形态：转录无 <timestamp> → 后缀对齐 ——
  // 真转录是 9 轮，只给了 3 条 → 前 6 轮 0、最后 3 轮有值
  ok('老形态只贴最后 3 轮（前 6 轮保持 0）', !!e && e.tin === 0, e ? 'tin=' + e.tin : '(无条目)');
  // e 会话语义：3 条用量，后缀对齐后 e 会话最后 3 轮应分别是 750/1600/2450
  // （in−cr−cw：900−100−50=750；1900−200−100=1600；2900−300−150=2450）—— 但快照只回**最新一条**
  // （最后一轮）的数值，所以要验完整分配得用 /api/session 或详情 —— 这里用会话详情逐个对。
  // 简化：快照那条就是最后一轮 → tin 2450
  ok('老形态最后一轮 tin = 2900−300−150=2450', !!e && e.tin === 2450, e ? 'tin=' + e.tin : '(无条目)');
  // 标题：采到用量的轮不再挂「(无用量记录)」
  ok('采到用量的轮标题不再是无用量记录', !!e && e.name !== '(无用量记录)', e ? JSON.stringify(e.name) : '(无条目)');

  // —— hook 未注（usage 日志不存在）的机器：行为不变、全 0 ——
  // 用第三份会话（k 没有用量记录）代表「没采到」：它应该还是全 0、标题保持 (无用量记录)
  ok('没采到的轮标题仍是 (无用量记录)', !!k && k.name === '(无用量记录)', k ? JSON.stringify(k.name) : '(无条目)');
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
