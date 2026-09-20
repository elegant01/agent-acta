// /api/daily（按天聚合）+ /api/models（按模型聚合）对账：把「期望值」在本脚本里**重算一遍**，再跟接口逐字段比。
//
//   node daily-parity.mjs                  # 用正在跑的服务（默认 127.0.0.1:14570）
//   node daily-parity.mjs --port 14571
//   node daily-parity.mjs --verbose        # 每天一行打出来
//
// 为什么必须另写一遍：直接调服务端的 dailyAgg() 来比自己，等于测试「函数等于它自己」——
// 分组、日界、边界包含关系写错了也照样全绿（gemini / cursor / projKey 那几次都是这么留下的哨兵）。
//
// 对的是这四件事：
//   1. 每天的分桶（条目数 / 输入 / 输出 / 缓存 / 合计 / 耗时 / 最长单轮 / 调用 / 工具）
//   2. 范围边界：快照里留下的条目**每一条**都在区间内，且区间内**一条都没被漏掉**（拿全量快照当底）
//   3. 日轴连续（没有日志的自然日必须补 0，不能跳过去）
//   4. 合计自洽：Σ(total) == Σ(tin+tout+tcache)
import { setTimeout as sleep } from 'node:timers/promises';

const arg = k => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : null; };
const PORT = Number(arg('port') || 14570);
const VERBOSE = process.argv.includes('--verbose');
const BASE = 'http://127.0.0.1:' + PORT;
const LIMIT = 10000;   // 远大于本机条目数：保证快照给的就是全量
const RANGES = ['all', 'today', '7d', '30d'];

let fail = 0;
const bad = msg => { fail++; console.log('  ✗ ' + msg); };
const day = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const day0 = n => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (n - 1)); return d.getTime(); };  // 本地自然日，与 rangeBounds 同口径但独立写

async function get(path) {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error(path + ' → HTTP ' + r.status);
  return await r.json();
}

// ---- 期望值：从全量快照自己分桶 ----
function expect(all, range) {
  const from = range === 'all' ? null : day0({ today: 1, '7d': 7, '30d': 30 }[range]);
  const list = from == null ? all : all.filter(e => e.time >= from);
  const map = new Map();
  for (const e of list) {
    const k = day(e.time);
    let o = map.get(k);
    if (!o) { o = { day: k, count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, maxDur: 0, calls: 0, tools: 0 }; map.set(k, o); }
    o.count++; o.tin += e.tin || 0; o.tout += e.tout || 0; o.tcache += e.tcache || 0;
    o.dur += e.dur || 0; o.maxDur = Math.max(o.maxDur, e.dur || 0);
    o.calls += e.calls || 0; o.tools += e.tools || 0;
  }
  for (const o of map.values()) o.total = o.tin + o.tout + o.tcache;
  // 日轴补 0：从区间起点（或最早一条）到（今天/最后一条）
  const lastT = Date.now();
  const firstT = from != null ? from : (list.length ? Math.min(...list.map(e => e.time)) : lastT);
  const cur = new Date(firstT); cur.setHours(0, 0, 0, 0);
  const stop = new Date(lastT); stop.setHours(0, 0, 0, 0);
  const days = [];
  while (cur.getTime() <= stop.getTime()) { const k = day(cur.getTime()); days.push(map.get(k) || { day: k, count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, maxDur: 0, calls: 0, tools: 0 }); cur.setDate(cur.getDate() + 1); }
  const totals = days.reduce((a, o) => ({ count: a.count + o.count, tin: a.tin + o.tin, tout: a.tout + o.tout, tcache: a.tcache + o.tcache, total: a.total + o.total, dur: a.dur + o.dur, calls: a.calls + o.calls, tools: a.tools + o.tools }), { count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, calls: 0, tools: 0 });
  totals.maxDur = days.reduce((a, o) => Math.max(a, o.maxDur), 0);   // 总计里的 maxDur 是「这些天里最长的那一轮」，不是求和
  return { days, totals, list };
}

const FIELDS = ['count', 'tin', 'tout', 'tcache', 'total', 'dur', 'maxDur', 'calls', 'tools'];

(async () => {
  const t0 = Date.now();
  const snapAll = await get('/api/snapshot?limit=' + LIMIT);
  const all = snapAll.entries;
  console.log('全量快照 ' + all.length + ' 条（服务端 total=' + snapAll.total + '，耗时 ' + (Date.now() - t0) + 'ms）');
  if (all.length !== snapAll.total) console.log('  ⚠ 快照被条/页截断（' + all.length + ' < ' + snapAll.total + '），对账只覆盖窗口内的部分');

  // 合计自洽：这一条与聚合无关，但它坏了上面所有的数都不可信
  const s = k => all.reduce((a, e) => a + (e[k] || 0), 0);
  if (s('total') !== s('tin') + s('tout') + s('tcache')) bad('快照里 Σtotal ≠ Σtin+Σtout+Σtcache（' + s('total') + ' vs ' + (s('tin') + s('tout') + s('tcache')) + '）');
  else console.log('✓ 合计自洽：Σtotal == Σtin+Σtout+Σtcache == ' + s('total'));

  for (const range of RANGES) {
    const exp = expect(all, range);
    const got = await get('/api/daily?range=' + range);
    let badDays = 0;
    if (got.days.length !== exp.days.length) bad('range=' + range + ' 天数不符：接口 ' + got.days.length + ' / 期望 ' + exp.days.length);
    const n = Math.min(got.days.length, exp.days.length);
    for (let i = 0; i < n; i++) {
      const g = got.days[i], x = exp.days[i];
      if (g.day !== x.day) { bad('range=' + range + ' 第 ' + i + ' 天日期不符：' + g.day + ' vs ' + x.day); continue; }
      const diffs = FIELDS.filter(f => (g[f] || 0) !== (x[f] || 0));
      if (diffs.length) { badDays++; bad('range=' + range + ' ' + g.day + ' 字段不符：' + diffs.map(f => f + ' 接口=' + g[f] + ' 期望=' + x[f]).join('、')); }
      if (VERBOSE) console.log('    ' + g.day + '  n=' + g.count + '  合计=' + g.total + '  dur=' + Math.round(g.dur / 1000) + 's');
    }
    const tDiffs = FIELDS.filter(f => (got.totals[f] || 0) !== (exp.totals[f] || 0));
    if (tDiffs.length) bad('range=' + range + ' 总计不符：' + tDiffs.map(f => f + ' 接口=' + got.totals[f] + ' 期望=' + exp.totals[f]).join('、'));
    // 范围边界：接口返回的是「全部时间」聚合，用它对齐快照的 range= 过滤
    const snap = await get('/api/snapshot?limit=' + LIMIT + '&range=' + range);
    const ids = new Set(exp.list.map(e => e.id)), gotIds = new Set(snap.entries.map(e => e.id));
    const extra = [...gotIds].filter(x => !ids.has(x)).length, missing = [...ids].filter(x => !gotIds.has(x)).length;
    if (extra || missing) bad('range=' + range + ' 快照窗口与期望集不一致：多了 ' + extra + ' 条、少了 ' + missing + ' 条');
    // 日轴连续：相邻两天的日期必须正好差一天（补 0 有没有真的补上）
    for (let i = 1; i < got.days.length; i++) {
      const a = new Date(got.days[i - 1].day + 'T00:00:00'), b = new Date(got.days[i].day + 'T00:00:00');
      if (Math.round((b - a) / 86400000) !== 1) { bad('range=' + range + ' 日轴不连续：' + got.days[i - 1].day + ' → ' + got.days[i].day); break; }
    }
    const emptyDays = got.days.filter(d => !d.count).length;
    if (badDays || tDiffs.length) continue;
    console.log('✓ range=' + range.padEnd(6) + ' 天数 ' + String(got.days.length).padStart(3) + '（无日志 ' + emptyDays + '）· 条目 ' + got.totals.count
      + ' · 合计 ' + got.totals.total + ' · 与独立重算逐字段一致');
  }

  // agent / 时间范围交叉：聚合必须跟着 agent 也收窄
  const agents = [...new Set(all.map(e => e.agent))].slice(0, 4);
  for (const a of agents) {
    const exp = expect(all.filter(e => e.agent === a), 'all');
    const got = await get('/api/daily?range=all&agent=' + encodeURIComponent(a));
    const tDiffs = FIELDS.filter(f => (got.totals[f] || 0) !== (exp.totals[f] || 0));
    if (tDiffs.length || got.totals.count !== exp.totals.count) bad('agent=' + a + ' 总计不符：' + tDiffs.map(f => f + ' 接口=' + got.totals[f] + ' 期望=' + exp.totals[f]).join('、'));
    else console.log('✓ agent=' + a.padEnd(10) + ' 条目 ' + String(got.totals.count).padStart(4) + ' · 合计 ' + got.totals.total + ' · 一致');
  }

  // ---- /api/models：按模型聚合 ----
  // 期望值从快照重算：小写归一后的 models[0] 分桶；没模型的条目单列
  function expectModels(list) {
    const map = new Map();
    let noModel = 0, multi = 0;
    for (const e of list) {
      const ms = e.models || [];
      if (!ms.length) { noModel++; continue; }
      if (ms.length > 1) multi++;
      const k = String(ms[0]).toLowerCase();
      let o = map.get(k);
      if (!o) { o = { key: k, count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, calls: 0, tools: 0 }; map.set(k, o); }
      o.count++; o.tin += e.tin || 0; o.tout += e.tout || 0; o.tcache += e.tcache || 0;
      o.dur += e.dur || 0; o.calls += e.calls || 0; o.tools += e.tools || 0;
    }
    for (const o of map.values()) o.total = o.tin + o.tout + o.tcache;
    return { map, noModel, multi };
  }
  const M_FIELDS = ['count', 'tin', 'tout', 'tcache', 'total', 'dur', 'calls', 'tools'];
  for (const range of RANGES) {
    const exp = expectModels(expect(all, range).list);
    const got = await get('/api/models?range=' + range);
    let diffs = 0;
    if (got.models.length !== exp.map.size) bad('models range=' + range + ' 模型数不符：接口 ' + got.models.length + ' / 期望 ' + exp.map.size);
    for (const g of got.models) {
      const x = exp.map.get(g.key);
      if (!x) { bad('models range=' + range + ' 多出模型 ' + g.key); continue; }
      const d = M_FIELDS.filter(f => (g[f] || 0) !== x[f]);
      if (d.length) { diffs++; bad('models range=' + range + ' ' + g.key + ' 不符：' + d.map(f => f + ' 接口=' + g[f] + ' 期望=' + x[f]).join('、')); }
    }
    if (got.noModel !== exp.noModel) bad('models range=' + range + ' noModel 不符：' + got.noModel + ' vs ' + exp.noModel);
    if (got.multi !== exp.multi) bad('models range=' + range + ' multi 不符：' + got.multi + ' vs ' + exp.multi);
    // 口径：Σ(各模型) + 无模型 == totals.count；Σ(各模型 token) == totals.total
    const cSum = got.models.reduce((a, m) => a + m.count, 0) + got.noModel;
    const tSum = got.models.reduce((a, m) => a + m.total, 0);
    if (cSum !== got.totals.count) bad('models range=' + range + ' 条数不闭合：Σ模型+无模型=' + cSum + ' ≠ 合计 ' + got.totals.count);
    if (tSum !== got.totals.total) bad('models range=' + range + ' token 不闭合：Σ模型=' + tSum + ' ≠ 合计 ' + got.totals.total);
    // 与 /api/daily 的合计必须相等（同一屏里两个「共 N 条」不能对不上）
    const daily = await get('/api/daily?range=' + range);
    if (daily.totals.count !== got.totals.count) bad('models range=' + range + ' 与 /api/daily 的条目总数不等：' + got.totals.count + ' vs ' + daily.totals.count);
    if (daily.totals.total !== got.totals.total) bad('models range=' + range + ' 与 /api/daily 的合计 token 不等：' + got.totals.total + ' vs ' + daily.totals.total);
    if (!diffs) console.log('✓ models range=' + range.padEnd(6) + ' 模型 ' + String(got.models.length).padStart(2) + ' 个 · 有模型 ' + (got.totals.count - got.noModel)
      + ' 条 · 无模型 ' + got.noModel + ' 条 · 合计 ' + got.totals.total + ' · 逐字段一致、与 /api/daily 相等');
  }

  console.log(fail ? '\n✗ ' + fail + ' 项不一致' : '\n✓ 全部一致');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('跑挂了：' + e.message); process.exit(1); });
