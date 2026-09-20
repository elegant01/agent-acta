// 项目归一化的**对账哨兵**：确认「项目」筛选窗口两端算的是同一个 key。
//
//   node proj-parity.mjs            # 需要服务已在 14570 跑着
//
// 为什么需要它：点「项目」时，页面把 projKey(项目名) 算出来的归一化 key 传给服务端，
// 服务端按同一个 key 过滤窗口。R12 之后这份口径**只剩一处实现**：agent-acta-server.mjs 的
// SHARED_JS 由服务端自己 eval 用、并在 GET / 时注入页面（__AGENT_LOG_SHARED__ 占位符），
// 页面文件里没有本地副本。本脚本于是改成**从服务端吐出的 / 里把注入后的 projNorm / projKey
// 原样抠出来执行**（测的正是浏览器实际跑到的那份），再拿它跟 `?project=` 逐组对账：
//   1) 每组：把该组应有的条目 id 与服务端返回的 id 逐个比对；
//   2) 交叉：agent × project，确认两个条件同时生效、互不串味；
//   3) 老日志：整组落在全局窗口外的项目，点进去应拿到它的全部条目而不是 0。
import fs from 'node:fs';

const U = process.env.AGENT_LOG_URL || 'http://127.0.0.1:14570';
const PAGE = new URL('../agent-acta-page.html', import.meta.url);

// 页面文件侧只验证「单一来源」成立：占位符在、本地副本不在（防漂移的另一半在 shared-snippet-test.mjs）
{
  const src = fs.readFileSync(PAGE, 'utf8');
  if (!src.includes('__AGENT_LOG_SHARED__') || /const projNorm = /.test(src)) {
    console.error('页面文件不是「占位符 + 无本地副本」的形态 —— R12 单一来源被破坏，先跑 node shared-snippet-test.mjs 看细节。');
    process.exit(1);
  }
}
// 注入后的页面（浏览器拿到的真实形态）里抠实现
const html = await (await fetch(U + '/')).text();
const norm = html.match(/const projNorm = [^;]+;/);
const key = html.match(/const projKey = [^;]+;/);
if (!norm || !key) {
  console.error('服务端吐出的 / 里没找到注入的 projNorm / projKey —— 共享片段没注入？查服务端启动日志的 R12 自检。');
  process.exit(1);
}
const { projKey } = eval(norm[0] + key[0] + '; ({ projKey })');
console.log('取自服务端注入页面的实现：' + (norm[0] + key[0]).replace(/\s+/g, ' '));

const get = async q => (await (await fetch(U + '/api/snapshot?' + q)).json());
const g = await get('limit=10000');
const projs = Object.keys(g.projects);
console.log('全量 ' + g.entries.length + ' 条 / ' + projs.length + ' 种项目写法\n');

// 1) 逐组对账
const groups = new Map();
for (const [name, cnt] of Object.entries(g.projects)) {
  const k = projKey(name);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(name);
}
let bad = 0;
for (const k of groups.keys()) {
  const expect = g.entries.filter(e => projKey(e.project) === k).map(e => e.id).sort();
  const got = (await get('project=' + encodeURIComponent(k) + '&limit=10000')).entries.map(e => e.id).sort();
  if (expect.length !== got.length || !expect.every((id, i) => id === got[i])) {
    bad++;
    console.log('  ✗ 「' + k + '」页面口径 ' + expect.length + ' 条，服务端 ' + got.length + ' 条');
  }
}
console.log('逐组对账 ' + groups.size + ' 个项目：不一致 ' + bad + ' 组 ' + (bad ? '✗' : '✓'));

// 2) agent × project
const biggest = projs.slice().sort((a, b) => g.projects[b] - g.projects[a])[0];
const bk = projKey(biggest);
let comboBad = 0;
for (const agent of Object.keys(g.agents)) {
  const expect = g.entries.filter(e => e.agent === agent && projKey(e.project) === bk).length;
  const j = await get('agent=' + agent + '&project=' + encodeURIComponent(bk) + '&limit=10000');
  const wrong = j.entries.filter(e => e.agent !== agent || projKey(e.project) !== bk).length;
  if (j.entries.length !== expect || wrong) { comboBad++; console.log('  ✗ agent=' + agent + '：期望 ' + expect + ' 条，服务端 ' + j.entries.length + ' 条（串味 ' + wrong + '）'); }
}
console.log('agent × project 交叉（' + JSON.stringify(biggest) + ' × ' + Object.keys(g.agents).length + ' 个 agent）：不一致 ' + comboBad + ' 个 ' + (comboBad ? '✗' : '✓'));

// 3) 整组落在全局窗口外的项目，点进去应当拿到全部
const winKeys = new Set(g.entries.slice(0, 2000).map(e => projKey(e.project)));
const hidden = projs.filter(p => !winKeys.has(projKey(p))).sort((a, b) => g.projects[b] - g.projects[a]);
let hiddenBad = 0;
for (const p of hidden) {
  const got = (await get('project=' + encodeURIComponent(projKey(p)) + '&limit=10000')).entries.length;
  if (got !== g.projects[p]) { hiddenBad++; console.log('  ✗ ' + p + '：全量 ' + g.projects[p] + ' 条，点进去只给 ' + got + ' 条'); }
}
console.log('整组落在最近 2000 条之外的项目 ' + hidden.length + ' 个（点进去应当全拿得到）：不一致 ' + hiddenBad + ' 个 ' + (hiddenBad ? '✗' : '✓'));

process.exit(bad + comboBad + hiddenBad ? 1 : 0);
