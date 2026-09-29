// R12「跨端共享逻辑防漂移」的回归哨兵：projNorm / projKey / rangeDayStart 必须只有一处实现。
//
//   node shared-snippet-test.mjs        # 静态检查不需要服务；服务在跑时顺带做在线验证
//
// 机制（单一来源）：agent-acta-server.mjs 的 SHARED_JS 是唯一一份实现 ——
// 服务端自己 eval 用，GET / 时注入页面的 __AGENT_LOG_SHARED__ 占位符。页面文件里只有占位符。
// 漂移要成立只有两种破坏方式，这个脚本各配一条断言拦住：
//   ① 页面里又手写了一份本地实现（老习惯的肌肉记忆）→ 检查 2 红；
//   ② 服务端注入了但页面占位符被改掉/删掉（换页面文件时最容易丢）→ 检查 1 / 4 红，
//      服务端启动时的 R12 自检也会在控制台喊。
// 检查 3 把共享片段抠出来跑行为向量 —— 片段本身改坏（语法错、口径错）时当场红，
// 而不是等用户在页面上看到筛选错位。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 服务端源码 = 入口 + core/*.mjs（I11 Step 1 起服务侧拆进了 core/）。别在这里自己拼文件列表 ——
// 见 lib/server-src.mjs 顶部：漏掉一半的失败方向是「断言意外变绿」。
import { serviceSource } from './lib/server-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(here, '..', 'agent-acta-page.html');
const U = process.env.AGENT_LOG_URL || 'http://127.0.0.1:14570';

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

const serverSrc = serviceSource();
const pageSrc = fs.readFileSync(PAGE, 'utf8');

// ---------- 1. 服务端：SHARED_JS 存在、参与 eval、/ 路由真的注入 ----------
console.log('=== 1. 服务端单一来源 ===');
const mShared = serverSrc.match(/const SHARED_JS = `([\s\S]*?)`;\n/);
ok('服务端定义了 SHARED_JS 模板字符串', !!mShared);
ok('服务端 eval SHARED_JS 得到自己的一份', /new Function\(SHARED_JS/.test(serverSrc));
ok('GET / 把 SHARED_JS 注入页面', /split\('__AGENT_LOG_SHARED__'\)\.join\(SHARED_JS\)/.test(serverSrc));
ok('启动自检：占位符缺失要在启动日志里喊出来', /缺少 __AGENT_LOG_SHARED__ 占位符/.test(serverSrc));

// ---------- 2. 页面：只有占位符，没有本地副本 ----------
console.log('\n=== 2. 页面无本地副本 ===');
const phCount = pageSrc.split('__AGENT_LOG_SHARED__').length - 1;
ok('页面带 __AGENT_LOG_SHARED__ 占位符', phCount >= 1, phCount + ' 处（注释里提到不算，至少要能注入）');
// 注入点必须是 script 块里独占一行的裸占位符，否则替换后不是可执行形态
ok('占位符以「独占一行」形式出现在 <script> 里', /^__AGENT_LOG_SHARED__$/m.test(pageSrc));
ok('页面没有本地 projNorm 定义', !/const projNorm = /.test(pageSrc), '有 = 漂移回退，删了它');
ok('页面没有本地 projKey 定义', !/const projKey = /.test(pageSrc), '有 = 漂移回退，删了它');
ok('页面没有本地 rangeDayStart 定义', !/const rangeDayStart = /.test(pageSrc), '有 = 漂移回退，删了它');
ok('页面有「片段缺失」兜底提示', /shared snippet missing/.test(pageSrc));
// R25 批 0 起共享逻辑的落脚点多了 page/*.js（组件文件会各自抄一份工具函数是迟早的事）——
// 三个名字的**任何**顶层声明形态都算漂移：const/let/var/function/class。
const pageJsFiles = (() => {
  const dir = path.join(path.dirname(PAGE), 'page');
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort().map(f => ({ f, src: fs.readFileSync(path.join(dir, f), 'utf8') })); }
  catch { return []; }
})();
for (const name of ['projNorm', 'projKey', 'rangeDayStart']) {
  const decl = new RegExp('^\\s*(?:const|let|var|function|class)\\s+' + name + '\\b', 'm');
  const hits = pageJsFiles.filter(x => decl.test(x.src)).map(x => 'page/' + x.f);
  ok(`page/*.js 没有本地 ${name} 定义`, hits.length === 0, hits.length ? '有 = 漂移回退，删了它：' + hits.join(', ') : `${pageJsFiles.length} 个文件已扫`);
}

// ---------- 3. 共享片段本身：抠出来跑行为向量（页面文件里那份不算数，以服务端字符串为准） ----------
console.log('\n=== 3. 共享片段行为向量 ===');
let snippet = null;
if (mShared) {
  // mShared[1] 是模板字符串的「源码形态」（含 \` 与 \\ 转义），包回反引号 eval 出真实字符串
  try { snippet = eval('`' + mShared[1] + '`'); } catch (e) { ok('SHARED_JS 模板可求值', false, e.message); }
}
let api = null;
if (snippet) {
  try { api = new Function(snippet + '\nreturn { projNorm, projKey, rangeDayStart };')(); }
  catch (e) { ok('SHARED_JS 可执行（语法错会在服务端启动时炸，这里先拦）', false, e.message); }
}
if (api) {
  const { projNorm, projKey, rangeDayStart } = api;
  ok('导出 projNorm / projKey / rangeDayStart', [projNorm, projKey, rangeDayStart].every(f => typeof f === 'function'));
  // 项目归一：同一个项目的三种写法（大写盘符 / 小写盘符 / cursor 全退化 slug）必须归到同一个 key
  const k1 = projKey('F:\\centos\\Next-Admin'), k2 = projKey('f:\\centos\\next-admin'), k3 = projKey('f-centos-next-admin');
  ok('项目三写法归一（F:\\x / f:\\x / f-x）', k1 === k2 && k2 === k3 && k1 === 'fcentosnextadmin', `${k1} | ${k2} | ${k3}`);
  ok('纯中文名退回原名（不变成空 key）', projKey('中文项目') === '中文项目', projKey('中文项目'));
  ok('空串不炸', projKey('') === '' && projNorm(null) === '');
  // 时间窗口：本地自然日口径，与 daily-parity 的 day0 同一套（那里是故意独立写的交叉验证）
  const day0 = n => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (n - 1)); return d.getTime(); };
  ok("rangeDayStart('today') = 本地今天 0 点", rangeDayStart('today') === day0(1), String(rangeDayStart('today')));
  ok("rangeDayStart('7d') = 今天+前 6 个自然日", rangeDayStart('7d') === day0(7));
  ok("rangeDayStart('30d') = 今天+前 29 个自然日", rangeDayStart('30d') === day0(30));
  ok('没传 / 不认识的符号 = null（不限）', rangeDayStart('') === null && rangeDayStart(undefined) === null && rangeDayStart('nope') === null);
}

// ---------- 4. 在线验证（服务在跑才做）：浏览器拿到的 / 必须是「注入后」形态 ----------
console.log('\n=== 4. 在线验证（GET / 的注入结果） ===');
let served = null;
try { served = await (await fetch(U + '/', { signal: AbortSignal.timeout(3000) })).text(); }
catch { console.log('  （服务没在 ' + U + ' 跑，跳过在线检查；起服务后重跑可补上这一半）'); }
if (served != null) {
  ok('吐出的页面里占位符已被替换干净', !served.includes('__AGENT_LOG_SHARED__'));
  const mNorm = served.match(/const projNorm = [^;]+;/), mKey = served.match(/const projKey = [^;]+;/), mDay = served.match(/const rangeDayStart = /);
  ok('吐出的页面里能找到注入的三个函数', !!(mNorm && mKey && mDay));
  if (mNorm && mKey) {
    const { projKey } = eval(mNorm[0] + mKey[0] + '; ({ projKey })');
    ok('注入后的 projKey 行为正确（浏览器跑的就是这份）',
      projKey('F:\\centos\\Next-Admin') === projKey('f-centos-next-admin'));
  }
  // 在跑的服务与磁盘代码可能不是同一版（忘了重启 / 全局安装是拷贝）——不算失败，但要能看见
  if (snippet && served.includes(snippet)) console.log('  ℹ 在线服务的共享片段与磁盘源码一致');
  else if (snippet) console.log('  ⚠ 在线服务的共享片段与磁盘源码**不一致** —— 在跑的大概率是旧构建（重启或重新全局安装后再看）');
  // 服务端 range 过滤（rangeBounds → rangeDayStart）重构后行为不变：range=today 的条目都在今天窗口内
  try {
    const j = await (await fetch(U + '/api/snapshot?range=today&limit=200', { signal: AbortSignal.timeout(5000) })).json();
    const d0 = new Date(); d0.setHours(0, 0, 0, 0); const lo = d0.getTime();   // 本地今天 0 点
    const out = (j.entries || []).filter(e => e.time < lo);
    ok('range=today 的条目全部落在今天窗口内（服务端 rangeBounds 重构后口径不变）', out.length === 0,
      (j.entries || []).length + ' 条，越界 ' + out.length + ' 条');
  } catch (e) { ok('range=today 在线抽查', false, e.message); }
}

console.log(`\n${bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过'} —— R12 单一来源成立：两端共享逻辑只剩 SHARED_JS 一份`);
process.exit(bad ? 1 : 0);
