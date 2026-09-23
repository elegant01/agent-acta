// 异常巡检（R9）的回归：三条规则（单轮 token / 单轮耗时 / 失败率）的命中判定 + API 接线 + 配置持久化。
//
// R9 的验收是「设置阈值后，新产生的异常条目无需人工翻找即可被提示」，所以这里后端要守的就是：
//   · POST /api/alert 保存规则后，命中集合立刻按当前条目算出来、GET 能拿回；
//   · 三条规则各按自己的口径命中（token 超阈值的是那轮、耗时超阈值的是那轮、失败率超阈值时命中
//     构成失败的那几轮）—— 最怕「全命中 / 全不命中」的一锅端，那样页面「只看异常」就筛不出边界；
//   · 规则随 config.json 落盘——重启服务仍在（同 scanMs 那套机制）；
//   · 默认全关不回默认，绝不凭空提醒。
//
//   node alert-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14598;

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

const work = path.join(os.tmpdir(), 'al-alert-' + Date.now());
const profile = path.join(work, 'profile');
const DATA = path.join(profile, '.agent-acta');
const logsDir = path.join(work, 'codearts-logs');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const pad = n => String(n).padStart(2, '0');
const today = (() => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); })();
const line = (hh, mm, ss, s) => `${today} ${hh}:${mm}:${ss}.000 [info] ${s}`;
// 一条 codearts 轮 = 一个 question 行开头的新 turn；tokens 累计进 tin/tout/tcache；turn complete 收轮。
// ⚠ 单条轮必须是**字符串**（多个日志行以 \n 拼接）——不能用数组嵌进 FIXTURE 再 join，那会把
//    行与行逗号拼到同一行，Date 与 JSON 全解析不出来（踩过一次）。
const turn = (sess, tin, tout, cache, opts = {}) => [
  line('10', '00', '00', `【AgentCore question】partsInfo {"sessionID":"${sess}","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"${opts.text || sess}"}]}`),
  line('10', '00', '02', `【AgentCore updated tokens】 tokens:[],"input":${tin},"output":${tout},"reasoning":0,"cache":{"write":${cache},"read":0}`),
  // 失败轮：session.error 必须**单独成行**且不带 turn complete —— codearts 解析器里它是 else-if，
  // 混在同一行会被「turn complete」分支吃掉，err 永远不置位（轮就变成 ok 了）。
  opts.error ? line('10', '00', '03', `【AgentCore turn complete】`) + '\n' + line('10', '00', '04', `"session.error" 故障：上游 500`) : line('10', '00', '03', `【AgentCore turn complete】`),
].join('\n');
// 慢轮：首条→末条间隔 300 秒，触发耗时规则
const slowTurn = (sess) => [
  line('09', '00', '00', `【AgentCore question】partsInfo {"sessionID":"${sess}","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"慢轮"}]}`),
  line('09', '05', '02', `【AgentCore turn complete】`),
].join('\n');
// 6 失败 + 4 成功 + 1 高 token + 1 慢轮。失败轮占比 6/10 = 60%（只看最近 N 轮，N 足够大时）。
const FIXTURE = [
  turn('08', 'fail-1', 10, 5, 0, { error: true, text: '失败1' }),
  turn('ok-1', 10, 5, 0, { error: false, text: '成功1' }),
  turn('fail-2', 10, 5, 0, { error: true, text: '失败2' }),
  turn('ok-2', 10, 5, 0, { error: false, text: '成功2' }),
  turn('fail-3', 10, 5, 0, { error: true, text: '失败3' }),
  turn('ok-3', 10, 5, 0, { error: false, text: '成功3' }),
  turn('fail-4', 10, 5, 0, { error: true, text: '失败4' }),
  turn('ok-4', 10, 5, 0, { error: false, text: '成功4' }),
  turn('fail-5', 10, 5, 0, { error: true, text: '失败5' }),
  turn('fail-6', 10, 5, 0, { error: true, text: '失败6' }),
  // 高 token 轮：total = 120+30+0 = 150（触发 tokens>100）
  turn('bigtok', 120, 30, 0, { error: false, text: '高 token 轮' }),
  slowTurn('slow'),
].join('\n') + '\n';
fs.writeFileSync(path.join(logsDir, 'CodeArts Agent-1.log'), FIXTURE);
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  v: 3, scanMs: 0, idleExitMs: 0,
  agents: { codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' } },
}, null, 2));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
  HERMES_HOME: path.join(profile, 'hermes-home'),
};

const get = async (url, body) => {
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const r = await fetch('http://127.0.0.1:' + PORT + url, opts);
  const b = await r.text();
  let j = null; try { j = JSON.parse(b); } catch {}
  return { status: r.status, body: b, j };
};
const shutdown = async () => { try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {} };
async function killStale() {
  for (let i = 0; i < 20; i++) {
    let up = false;
    try { up = (await get('/api/ping')).body === 'ok'; } catch {}
    if (!up) return;
    if (i === 0) console.log('  （端口 ' + PORT + ' 上有旧实例，先停掉它）');
    await shutdown();
    await sleep(500);
  }
  throw new Error('端口 ' + PORT + ' 被别的进程占着且停不下来');
}
async function serve() {
  await killStale();
  // 直接裸起服务（不用 --ensure —— 那是给常驻 hook 用的，扫描时序与裸起不同），持久跑
  const logF = fs.openSync(path.join(work, 'server.log'), 'w');
  const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', logF, logF], windowsHide: true });
  child.unref();
  for (let i = 0; i < 60; i++) {
    try { if ((await get('/api/ping')).body === 'ok') return child; } catch {}
    await sleep(500);
  }
  throw new Error('服务没起来');
}
async function stop(child) {
  await shutdown();
  await sleep(800);
}

try {
  const child = await serve();
  const waitE = async (pred, n = 40) => { for (let i = 0; i < n; i++) { try { const j = (await get('/api/alert')).j; if (pred(j)) return j; } catch {} await sleep(250); } throw new Error('等待条件超时'); };
  // 先等首扫完成、条目落到内存（否则规则刚开时命中的是空集）
  await waitE(async () => true, 1); // noop keep structure
  let ready = false;
  let snapDebug = '';
  let agDebug = '';
  let diagDebug = '';
  for (let i = 0; i < 80; i++) {
    try {
      // scan=1 强制扫一轮（暂停定时扫描时也要真的扫到新日志，与「手动刷新」同路径）
      const s = (await get('/api/snapshot?limit=200&scan=1')).j;
      agDebug = JSON.stringify((await get('/api/agents')).j.map(x => [x.name, x.kind, x.enabled, x.missing]));
      const dl = (await get('/api/daily?agent=codearts')).j;
      diagDebug = JSON.stringify(dl && { days: (dl.days || []).map(b => b.count), total: dl.totals && dl.totals.count });
      snapDebug = JSON.stringify(s && { total: s.total, n: (s.entries || []).length, agents: s.agents });
      if (s && Array.isArray(s.entries) && s.entries.length > 0) { ready = true; break; }
    } catch {}
    await sleep(300);
  }
  ok('首扫完成且条目已进入内存（至少 1 条）', ready, snapDebug + '  agents=' + agDebug + '  daily=' + diagDebug);

  try {
    console.log('[1] 默认全关：不提醒');
    let j = await waitE(x => x && x.summary);
    ok('规则默认全关（tokens/durMs/fail.on 都为 false）',
      j.rules.tokens.on === false && j.rules.durMs.on === false && j.rules.fail.on === false,
      JSON.stringify(j.rules));
    ok('默认无命中', j.summary.count === 0, 'count=' + j.summary.count);

    console.log('[2] 单轮 token 超阈值：只有高 token 那一轮命中');
    j = await get('/api/alert', { rules: { tokens: { on: true, val: 100 }, durMs: { on: false, val: 0 }, fail: { on: false, val: 0, window: 50 } } }).then(x => x.j);
    ok('POST 返回 ok', j.ok === true);
    const idsTok = j.summary && j.summary.count, hitsTok = (await get('/api/alert')).j.hits || [];
    const bigtok = hitsTok.filter(h => h.rules.includes('tokens'));
    ok('token 规则命中 1 条且就是高 token 轮', bigtok.length === 1 && /高 token 轮/.test((bigtok[0] || {}).preview || ''), bigtok.length + ' 条，preview=' + JSON.stringify(bigtok[0] && bigtok[0].preview));
    ok('token 命中轮 total > 100', (bigtok[0] || {}).total > 100, 'total=' + (bigtok[0] || {}).total);

    console.log('[3] 单轮耗时超阈值：慢轮命中');
    j = await get('/api/alert', { rules: { tokens: { on: false, val: 0 }, durMs: { on: true, val: 300000 }, fail: { on: false, val: 0, window: 50 } } }).then(x => x.j);
    const hitsDur = (await get('/api/alert')).j.hits || [];
    const slow = hitsDur.filter(h => /慢轮/.test(h.preview || ''));
    ok('耗时规则命中慢轮', slow.length === 1 && (slow[0].dur || 0) > 300000, slow.length + ' 条，dur=' + (slow[0] && slow[0].dur));

    console.log('[4] 失败率超阈值：失败率 50% > 40% → 命中 5 条失败轮');
    j = await get('/api/alert', { rules: { tokens: { on: false, val: 0 }, durMs: { on: false, val: 0 }, fail: { on: true, val: 40, window: 50 } } }).then(x => x.j);
    const g = (await get('/api/alert')).j;
    const failHits = (g.hits || []).filter(h => h.rules.includes('fail'));
    ok('命中数为 5（= 5 条失败轮 / 最近 10 轮的 50% 失败率 > 40%）', g.summary.count === 5, 'count=' + g.summary.count);
    ok('命中的都是 status=error 的失败轮', failHits.length === 5 && failHits.every(h => h.status !== 'ok'), failHits.length + ' 条失败轮');

    console.log('[5] 失败率低于阈值：不命中');
    j = await get('/api/alert', { rules: { tokens: { on: false, val: 0 }, durMs: { on: false, val: 0 }, fail: { on: true, val: 80, window: 50 } } }).then(x => x.j);
    ok('失败率 50% < 80% → 0 命中', (await get('/api/alert')).j.summary.count === 0);

    console.log('[6] 规则回读一致 + 关闭全部规则回到不提醒');
    j = await get('/api/alert', { rules: { tokens: { on: true, val: 100 }, durMs: { on: true, val: 300000 }, fail: { on: true, val: 40, window: 50 } } }).then(x => x.j);
    ok('三条规则同时开也能保存回读', j.ok === true);
    const rr = (await get('/api/alert')).j.rules;
    ok('回读的规则与提交一致', rr.tokens.on && rr.tokens.val === 100 && rr.durMs.val === 300000 && rr.fail.val === 40 && rr.fail.window === 50, JSON.stringify(rr));
    const cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
    ok('[7] config.json 写入了 alert 块', cfg.alert && cfg.alert.tokens.val === 100 && cfg.alert.fail.window === 50, JSON.stringify(cfg.alert));
    j = await get('/api/alert', { rules: { tokens: { on: false, val: 0 }, durMs: { on: false, val: 0 }, fail: { on: false, val: 0, window: 50 } } }).then(x => x.j);
    ok('全部关闭后 count 回到 0', (await get('/api/alert')).j.summary.count === 0);

  } finally {
    await stop(child);
  }
  console.log(fail ? '✗ 失败 ' + fail + ' 项' : '✓ 全部通过');
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.error('✗ 测试执行异常：' + (e && e.stack || e));
  process.exit(2);
}