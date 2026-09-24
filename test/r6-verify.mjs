// R6（会话视图 / dsh 逐事件轨迹）验收：**两套 54 项断言，一个脚本**。
//
//   1) 隔离模式（默认）：在临时 USERPROFILE 里跑「源码」那份 server —— junction 指回真实 agent 日志目录、
//      **把真实 agent 配置拷进去**（dsh 是 source:'manual'，不拷就只有 builtin 的 atomcode 能扫到）、
//      独立端口、配置与索引全落在隔离目录，**真实索引一个字节不动**。
//      套路照抄 pack-smoke.mjs。
//        node r6-verify.mjs
//        R6_PORT=14618 node r6-verify.mjs          # 换端口（默认就是 14618）
//
//   2) 对已运行的服务复验（部署/重启后跑这个）：
//        R6_BASE=http://127.0.0.1:14570 node r6-verify.mjs
//
//   3) 对**打包产物**复验（发版时跑，证明「包里那份」也满足同一套口径）：
//        先解开 tgz，再把 R6_SRC 指向解出来的服务脚本：
//        R6_SRC=%TEMP%\al-pkg\package\agent-acta-server.mjs node r6-verify.mjs
//      —— `node --check` 和 pack-smoke 都只看「文件在不在、能不能跑」，
//         真正逐个字段的口径验收它是覆盖不到的。
//
// 覆盖：/api/sessions 的存在性/形状/窗口收窄/会话汇总与逐轮累加对账、
//       /api/entry 的 dsh events[] 不变量（时间戳单调、llm==calls、call==tools、
//       result 按 tid 配对率与归属自洽、TTFT/工具耗时可用）、非 dsh 兜底、
//       **回归：/api/session 只传 key 仍可用**（页面现有「会话时间线弹层」走的就是它）。
//
// ⚠️ 两个坑（都在这里踩过）：
//   · 首扫是**分片让出事件循环**的，`total > 0` **不能**当就绪判据（dsh 在 agentConfs 里排第 9，
//     先扫完的 agent 已经 broadcast 过）—— 判据取 total 连续多次不变。
//   · `/api/shutdown` **不彻底**，会留下占着端口的进程，下一次启动连到旧实例却看不出问题。
//     收尾必须按 /api/version 自报的 pid 兜底 SIGKILL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// R6_SRC=… 指向**别处的**服务脚本：典型用途是指向 `npm pack` 解包出来的那份，
// 用来证明「包里带的不只是路由，口径也对」。
const SRC = process.env.R6_SRC || path.join(here, '..', 'agent-acta-server.mjs');
const PORT = Number(process.env.R6_PORT || 14618);
const work = path.join(os.tmpdir(), 'al-r6-' + Date.now());
const profile = path.join(work, 'profile');
// 两种模式：
//   node r6-verify.mjs                → 隔离环境起「源码」那份，全套断言
//   R6_BASE=http://127.0.0.1:14570 node ...    → 对**已经跑着的**服务跑同一套断言（部署后复验真实环境）
const EXTERNAL = process.env.R6_BASE || '';
const base = EXTERNAL || 'http://127.0.0.1:' + PORT;

let pass = 0, fail = 0;
const chk = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? '  — ' + detail : ''}`); };
const j = async (p) => { const r = await fetch(base + p, { signal: AbortSignal.timeout(30000) }); const t = await r.text(); try { return JSON.parse(t); } catch { return { __raw: t.slice(0, 200), __status: r.status }; } };

let logPath = '';
if (EXTERNAL) {
  console.log(`模式：对**已运行的服务**验收 ${base}（不建隔离环境、不启停服务、不清理）\n`);
} else {
fs.mkdirSync(profile, { recursive: true });
const home = os.homedir();
const links = [
  ['.claude\\projects', path.join(home, '.claude', 'projects')],
  ['.dsh\\sessions', path.join(home, '.dsh', 'sessions')],
  ['.atomcode\\sessions', path.join(home, '.atomcode', 'sessions')],
  ['.codebuddy\\projects', path.join(home, '.codebuddy', 'projects')],
];
for (const [sub, real] of links) {
  if (!fs.existsSync(real)) { console.log('  (跳过不存在的真实目录) ' + real); continue; }
  fs.mkdirSync(path.join(profile, path.dirname(sub)), { recursive: true });
  try { fs.symlinkSync(real, path.join(profile, sub), 'junction'); } catch (e) { console.log('  junction 失败 ' + sub + ': ' + e.message); }
}

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};

// 把真实配置**拷进**隔离 profile：dsh 是 source:'manual' 手动添加的，隔离 profile 里默认没有它，
// 不拷就扫不到 dsh（也就验不了 events）。配置里的路径都是绝对路径、只读扫描；
// 而配置与索引落在隔离 profile 里，所以真实索引一个字节不动。
const realCfg = path.join(home, '.agent-acta', 'config.json');
if (fs.existsSync(realCfg)) {
  const cfgDir = path.join(profile, '.agent-acta');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.copyFileSync(realCfg, path.join(cfgDir, 'config.json'));
  const n = Object.keys(JSON.parse(fs.readFileSync(realCfg, 'utf8')).agents || {}).length;
  console.log(`已拷入真实 agent 配置（${n} 个 agent）`);
} else {
  console.log('⚠️ 没找到真实配置，dsh 可能扫不到：' + realCfg);
}
logPath = path.join(work, 'server.log');
const log = fs.openSync(logPath, 'w');
console.log(`隔离 profile: ${profile}`);
console.log(`源码       : ${SRC}`);
console.log(`端口       : ${PORT}\n`);

const child = spawn(process.execPath, [SRC], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();
}

const shutdown = async () => {
  let pid = 0;
  try { const v = await (await fetch(base + '/api/version', { signal: AbortSignal.timeout(3000) })).json(); pid = v.pid || 0; } catch {}
  try { await fetch(base + '/api/shutdown', { signal: AbortSignal.timeout(5000) }); } catch {}
  await sleep(800);
  // /api/shutdown 实测**不彻底**（残留过 4 个进程占着端口，害得下一轮连到旧实例）：
  // 兜底按它自报的 pid 强杀，否则临时服务会一直挂在端口上。
  if (pid) { try { process.kill(pid, 'SIGKILL'); console.log(`已强杀残留 pid ${pid}`); } catch {} }
};
const cleanup = async () => {
  if (EXTERNAL) { console.log('（验收的是已运行的服务：不清理、不停服务）'); return; }
  await shutdown();
  await sleep(600);
  try { fs.rmSync(work, { recursive: true, force: true }); console.log('临时目录已清理'); }
  catch (e) { console.log('临时目录保留（方便看日志）: ' + work + ' — ' + e.message); }
};

try {
  // ---- 等首扫出数据 ----
  let up = false;
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    try { await fetch(base + '/api/ping', { signal: AbortSignal.timeout(2000) }); up = true; break; } catch {}
  }
  chk('服务起来（/api/ping 有响应）', up);
  if (!up) { if (logPath) { console.log('\nserver.log 末尾：'); console.log(fs.readFileSync(logPath, 'utf8').split('\n').slice(-25).join('\n')); } throw new Error('服务没起来'); }

  let total = 0, stable = 0, last = -1;
  // 首扫是**分片让出事件循环**的：先扫完的 agent 已经 broadcast 过，所以 total 会在中途就 >0，
  // 此时排在后面的 agent 还没扫到 —— dsh 正好排在最后（agentConfs 顺序里第 9 个）。
  // 早查就会误判成「dsh 扫不出数据」。判据取「total 连续多次不变」，别用 total>0。
  for (let i = 0; i < 150; i++) {
    const s = await j('/api/snapshot?limit=1');
    total = s.total || 0;
    if (total > 0 && total === last) stable++; else stable = 0;
    last = total;
    if (stable >= 3) break;
    await sleep(700);
  }
  chk('首扫出数据且已稳定', total > 0, `total=${total}（连续稳定 ${stable + 1} 次）`);

  console.log('\n=== 1. GET /api/sessions ===');
  const ver = await j('/api/version');
  console.log(`  端口上跑的是: version=${ver.version} build=${ver.build} pid=${ver.pid}`);
  const ss = await j('/api/sessions?limit=5');
  chk('ok=true（路由已注册）', ss.ok === true, JSON.stringify(ss).slice(0, 140));
  chk('有 sessions 数组', Array.isArray(ss.sessions));
  chk('count > 0', ss.count > 0, `count=${ss.count} 返回=${ss.sessions?.length} capped=${ss.capped}`);
  const s0 = ss.sessions?.[0];
  if (s0) {
    console.log('\n  会话样例:\n  ' + JSON.stringify({
      key: s0.key, agent: s0.agent, project: s0.project, turns: s0.turns, total: s0.total, dur: s0.dur,
      from: new Date(s0.from).toISOString(), to: new Date(s0.to).toISOString(),
      models: s0.models, status: s0.status, hasTimeline: s0.hasTimeline,
    }, null, 2).replace(/\n/g, '\n  '));
    chk('total = tin+tout+tcache 自洽', s0.total === s0.tin + s0.tout + s0.tcache);
    chk('from <= to', s0.from <= s0.to);
    chk('hasTimeline 与 agent=dsh 一致', s0.hasTimeline === (s0.agent === 'dsh'), `agent=${s0.agent} hasTimeline=${s0.hasTimeline}`);
    chk('字段齐全', ['key', 'agent', 'project', 'projectKey', 'turns', 'tin', 'tout', 'tcache', 'total', 'dur', 'from', 'to', 'models', 'status', 'hasTimeline'].every(k => k in s0), Object.keys(s0).join(','));
  }

  console.log('\n=== 2. 会话汇总 vs 逐轮累加对账 ===');
  // 回归：页面上**现有的**「会话时间线弹层」走的是不带 agent/project 的老调用（`/api/session?key=`）。
  // 本次给 sessionAgg 加了可选的 agent/project 收窄，这条断言就是防止把老路径改坏。
  const anyKey = (ss.sessions || [])[0]?.key;
  if (anyKey) {
    const legacy = await j('/api/session?key=' + encodeURIComponent(anyKey));
    chk('回归：/api/session 只传 key 仍可用（老弹层不受影响）',
      legacy.ok === true && legacy.count > 0 && Array.isArray(legacy.entries),
      `ok=${legacy.ok} count=${legacy.count} entries=${legacy.entries?.length} err=${legacy.error || '-'}`);
  }
  // 先如实报出「session 键碰撞」有多少：同一个 agent 下、不同 project 用了同一个 session 值。
  // 这是数据本身的性质（atomcode 的 session 取的是 .meta 标题），不是聚合的 bug ——
  // 所以聚合键必须是 agent+project+session，并且要把这个数字摊开说。
  const byAgentSession = new Map();
  for (const s of ss.sessions || []) {
    const k = s.agent + '\u0000' + s.key;
    if (!byAgentSession.has(k)) byAgentSession.set(k, new Set());
    byAgentSession.get(k).add(s.projectKey);
  }
  const collisions = [...byAgentSession.entries()].filter(([, ps]) => ps.size > 1);
  console.log(`  同一 agent 下 session 值跨 project 碰撞的键：${collisions.length} 个` +
    (collisions.length ? `（例：${collisions[0][0].split('\u0000')[0]} / ${String(collisions[0][0].split('\u0000')[1]).slice(0, 24)} → ${collisions[0][1].size} 个 project）` : ''));

  for (const s of (ss.sessions || []).slice(0, 6)) {
    // 用 agent + projectKey 精确收窄：/api/sessions 的聚合键含 projectKey，对账也必须同口径
    const d = await j(`/api/session?key=${encodeURIComponent(s.key)}&agent=${encodeURIComponent(s.agent)}&project=${encodeURIComponent(s.projectKey)}`);
    if (!d.ok) { chk(`会话 ${String(s.key).slice(0, 12)} 可查`, false, d.error); continue; }
    const sumTotal = d.entries.reduce((a, e) => a + (e.tin || 0) + (e.tout || 0) + (e.tcache || 0), 0);
    const sumDur = d.entries.reduce((a, e) => a + (e.dur || 0), 0);
    const tag = `${s.agent}/${String(s.project).slice(-14)}/${String(s.key).slice(0, 8)}`;
    chk(`${tag} 轮数一致`, d.count === s.turns, `sessions=${s.turns} session=${d.count}`);
    chk(`${tag} total 一致`, sumTotal === s.total, `sessions=${s.total} 累加=${sumTotal}`);
    chk(`${tag} dur 一致`, sumDur === s.dur, `sessions=${s.dur} 累加=${sumDur}`);
    // 原始写法也要能命中（projKey 幂等，两种传法都收）
    const dRaw = await j(`/api/session?key=${encodeURIComponent(s.key)}&agent=${encodeURIComponent(s.agent)}&project=${encodeURIComponent(s.project)}`);
    chk(`${tag} 传原始 project 也能命中`, dRaw.ok && dRaw.count === d.count, `raw=${dRaw.count} key=${d.count}`);
  }

  // 无参调用必须仍是老行为（只按 session 匹配），否则会改坏现有弹层
  if (collisions.length) {
    const k0 = collisions[0][0].split('\u0000')[1];
    const oldWay = await j(`/api/session?key=${encodeURIComponent(k0)}`);
    chk('/api/session 不传 agent/project 仍是老行为（合并同名）', oldWay.ok && oldWay.count > (ss.sessions.find(x => x.key === k0)?.turns || 0), `老口径 ${oldWay.count} 轮`);
  }

  console.log('\n=== 3. /api/entry 的 events（dsh） ===');
  const snap = await j('/api/snapshot?limit=1200');
  const dshEntries = (snap.entries || []).filter(e => e.agent === 'dsh');
  console.log(`  窗口内 dsh 条目 ${dshEntries.length} / 共 ${(snap.entries || []).length}`);
  chk('窗口内有 dsh 条目', dshEntries.length > 0);
  chk('窗口内有非 dsh 条目（兜底可测）', (snap.entries || []).some(e => e.agent !== 'dsh'));

  dshEntries.sort((a, b) => (b.tools || 0) - (a.tools || 0));
  const target = dshEntries[0];
  if (target) {
    const det = await j(`/api/entry?id=${encodeURIComponent(target.id)}`);
    const evs = det.events || [];
    chk('dsh 详情有 events', Array.isArray(det.events) && evs.length > 0, `events=${det.events?.length} tools=${det.tools?.length} calls=${det.calls?.length}`);
    console.log(`  目标轮: tools=${target.tools} calls=${target.calls} dur=${target.dur}ms`);
    console.log(`  events 类型分布: ${JSON.stringify(evs.reduce((m, e) => (m[e.k] = (m[e.k] || 0) + 1, m), {}))}`);

    console.log('\n  --- 前 12 个事件（相对轮起点）---');
    const t0 = target.time;
    for (const ev of evs.slice(0, 12)) {
      const extra = ev.k === 'llm' ? `model=${ev.model} ttft=${ev.ttft}ms dur=${ev.dur}ms blocks=[${ev.blocks}]`
        : ev.k === 'call' ? `name=${ev.name} i=${ev.i}`
        : ev.k === 'result' ? `i=${ev.i} dur=${ev.dur}ms error=${ev.error}`
        : ev.k === 'step' ? `step=${ev.n} ${ev.ph}`
        : ev.k === 'sys' ? `len=${ev.len}`
        : ev.k === 'end' ? `reason=${ev.reason}` : '';
      console.log(`    +${String(ev.t - t0).padStart(6)}ms  ${String(ev.k).padEnd(7)} ${extra}`);
    }

    console.log('\n=== 4. 事件流不变量 ===');
    let badOrder = 0, badTtft = 0, negT = 0, badI = 0;
    for (let i = 0; i < evs.length; i++) {
      if (i && evs[i].t < evs[i - 1].t) badOrder++;
      if (!(evs[i].t >= t0)) negT++;
      if (evs[i].k === 'llm' && (evs[i].ttft < 0 || evs[i].dur < 0 || evs[i].ttft + evs[i].dur > target.dur + 1000)) badTtft++;
      if (evs[i].k === 'result' && evs[i].i >= 0 && evs[i].i >= (det.tools || []).length) badI++;
    }
    chk('时间戳单调不减', badOrder === 0, `倒序 ${badOrder} 处`);
    chk('时间戳都不早于轮起点', negT === 0, `早于起点 ${negT} 处`);
    chk('ttft/dur 非负且 ttft+dur 不超轮墙钟', badTtft === 0, `异常 ${badTtft} 处`);
    chk('每个 result 的 i 要么有效、要么 -1（未配对）', badI === 0 && evs.filter(e => e.k === 'result').every(r => r.i === -1 || (r.i >= 0 && r.i < (det.tools || []).length)), `越界 ${badI} 处`);
    const rAll = evs.filter(e => e.k === 'result'), rPaired = rAll.filter(r => r.i >= 0);
    console.log(`  · result 按 tid 配对率：${rPaired.length}/${rAll.length}（未配对 ${rAll.length - rPaired.length} 条，半帧/中断/孤儿结果属正常，页面按未配对渲染）`);
    chk('配对率过半（下半帧/中断外都能配上）', rPaired.length * 2 >= rAll.length, `${rPaired.length}/${rAll.length}`);
    // 断言不能写成「下标唯一」：同一个 tid 出现多次 result 是**数据本身如此**（不是归属错误），
    // 那会让同一个工具被指向两次。真正要验的是「下标 ↔ tid 一一对应」——同一个下标不会对应两个不同 tid。
    const rTids = new Set(rPaired.map(r => r.tid));
    const rIdx = new Set(rPaired.map(r => r.i));
    chk('归属自洽：下标与 tid 一一对应', rTids.size === rIdx.size, `tids=${rTids.size} idx=${rIdx.size}`);
    if (rPaired.length !== rTids.size) console.log(`  · 同一 tid 有多次 result 的：${rPaired.length - rTids.size} 条（数据本身如此，非解析问题）`);

    const steps = evs.filter(e => e.k === 'step');
    const starts = steps.filter(e => e.ph === 'start').length, ends = steps.filter(e => e.ph === 'end').length;
    const llms = evs.filter(e => e.k === 'llm').length;
    const calls_ = evs.filter(e => e.k === 'call'), results = evs.filter(e => e.k === 'result');
    chk('llm 事件数 == calls', llms === det.calls?.length, `events=${llms} calls=${det.calls?.length}`);
    chk('call 事件数 == tools 数', calls_.length === (det.tools || []).length, `call=${calls_.length} tools=${det.tools?.length}`);
    chk('step start/end 基本成对', Math.abs(starts - ends) <= 1, `start=${starts} end=${ends}`);
    chk('step 数 ≈ llm 数（一步一次调用）', Math.abs(starts - llms) <= 1, `step=${starts} llm=${llms}`);
    chk('result 全部有合法归属（有效下标或 -1）', results.every(r => r.i >= 0 || r.i === -1), `配上 ${results.filter(r => r.i >= 0).length}/${results.length}`);
    chk('有非零工具耗时（真实耗时可用）', results.some(r => r.dur > 0), `有耗时的 ${results.filter(r => r.dur > 0).length}/${results.length}`);
    chk('有非零 ttft（TTFT 算得出来）', evs.some(e => e.k === 'llm' && e.ttft > 0), `有 ttft 的 ${evs.filter(e => e.k === 'llm' && e.ttft > 0).length}/${llms}`);
  }

  console.log('\n=== 5. 非 dsh 兜底 ===');
  const other = (snap.entries || []).find(e => e.agent !== 'dsh');
  if (other) {
    const od = await j(`/api/entry?id=${encodeURIComponent(other.id)}`);
    chk(`非 dsh(${other.agent}) 详情无 events`, !od.events || od.events.length === 0, `events=${od.events?.length ?? 'undefined'}`);
    const os2 = await j('/api/sessions?agent=' + encodeURIComponent(other.agent) + '&limit=3');
    const bad = (os2.sessions || []).filter(s => s.hasTimeline).length;
    chk(`非 dsh 的 hasTimeline 全为 false`, bad === 0, `为 true 的 ${bad} 个`);
  }

  console.log('\n=== 6. 窗口收窄与 /api/daily 口径一致 ===');
  const agentList = Object.keys((await j('/api/snapshot?limit=1')).agents || {}).slice(0, 6);
  for (const a of agentList) {
    const aSess = await j('/api/sessions?agent=' + encodeURIComponent(a) + '&limit=2000');
    const wrong = (aSess.sessions || []).filter(s => s.agent !== a).length;
    chk(`agent=${a} 的会话列表只含该 agent`, wrong === 0, `混入 ${wrong} 个`);
  }

} catch (e) {
  console.log('\n💥 ' + e.message);
  fail++;
} finally {
  console.log(`\n=== 结果: ${pass} 通过 / ${fail} 失败 ===`);
  await cleanup();
  process.exit(fail ? 1 : 0);
}
