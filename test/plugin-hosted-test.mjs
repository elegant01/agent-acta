// I11 批 2 的 hosted 分支端到端：用**假 ctx** 驱动插件的 apply()，把注册到的 handler 架在一个隔离端口上打一遍。
//
//   node test/plugin-hosted-test.mjs
//
// 为什么这里允许驱动 apply()（而 cli-behavior-guard 那边明令禁止）：
// 禁令的真正内容是「别在**用户的数据目录**上多起一个索引写者」。本脚本先把 USERPROFILE / HOME /
// APPDATA 全换进 mkdtemp 的临时目录，再用 AGENT_LOG_PORT 挪开端口，起的是隔离实例 —— 跟
// test/lib/hosted-serve.mjs 在守卫 [7] 里做的事同一个前提。少了这层隔离，这里就是禁止驱动的。
//
// 它守的是纯函数对账（守卫 [5]）看不见的那一半：handler 挂上去之后**到底答什么**。
// 今天坏过的两处都在这一半：入口 302 到跨源 http 口被拦；EXTRA 那条被 passthrough 先占位（重复 (kind,path) 里
// 宿主是 throw + 先注册的赢 ⇒ 真 handler 永远轮不到，表面只是「面板空白」）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.AGENT_LOG_PORT || 14631);   // 守卫用 14611/14623/14699，这里错开
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-plugin-hosted-'));

process.env.AGENT_LOG_PORT = String(PORT);
process.env.USERPROFILE = prof;
process.env.HOME = prof;
process.env.APPDATA = path.join(prof, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(prof, 'AppData', 'Local');
process.env.HERMES_HOME = path.join(prof, 'hermes-home');   // 本机有用户级 HERMES_HOME，会击穿隔离（见记忆）
fs.mkdirSync(process.env.APPDATA, { recursive: true });

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

const mod = await import(pathToFileURL(path.join(ROOT, 'plugin', 'plugin.mjs')).href);
mod.setCliProbe(async () => null);            // 强制走 hosted 那一支（守卫不该看「用户有没有开着 14570」）
const { ENTRY_PATH, ASSET_PATH, HOSTED_EXTRA, hostedRouteSpecs } = mod;

const routes = new Map();
const disposers = [];
const ctx = {
  logger: { info: () => {}, warn: () => {}, error: (m) => console.log('   ! ' + m) },
  effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); return off; },
  inject(_dep, cb) { return cb(ctx); },
  webServer: {
    register: (r) => {
      const key = r.kind + ' ' + r.path;
      if (routes.has(key)) throw new Error('重复注册 ' + key);   // 真宿主就是这个形状：撞了就抛
      routes.set(key, r.handler);
      return () => routes.delete(key);
    },
    port: PORT, listenedPort: PORT,
  },
};

console.log('\n[1] 驱动 apply()（隔离端口 ' + PORT + '，数据目录在临时目录）');
await mod.apply(ctx);
const want = hostedRouteSpecs();
ok('注册的条数 = 纯函数说应有的条数（' + want.length + '）', routes.size === want.length, '实为 ' + routes.size);
ok('入口与资产这两条 EXTRA 各只挂了一份', HOSTED_EXTRA.every(p => routes.has('exact ' + p)), HOSTED_EXTRA.join(' '));
ok('入口挂的不是 passthrough（否则 core 会答 404）',
  routes.get('exact ' + ENTRY_PATH) !== routes.get('exact /api/version'));
// 这条是「DSH 每次开机 authentication failed」的守门：宿主把认证兜底挂在 '/'（GET /?token=… 换 303 + set-cookie），
// 而 exact 优先于兜底 ⇒ 插件只要把 '/' 挂上，那一问就由面板 HTML 200 应答（无 cookie），壳直接起不来。
ok('绝不注册 exact /（宿主认证兜底位要让给它）', !routes.has('exact /'),
  'DENY 里有 / 吗：' + mod.HOSTED_DENY.includes('/'));
ok('入口递 HTML 不靠注册 /（是 deliver 内部改 req.url 借 core 的路由）',
  !routes.has('exact /') && !!routes.get('exact ' + ENTRY_PATH));

const srv = http.createServer((req, res) => {
  const h = routes.get('exact ' + new URL(req.url, 'http://x').pathname);
  if (!h) { res.statusCode = 404; res.end('host 404'); return; }
  try { h(req, res); } catch (e) { res.statusCode = 500; res.end('handler 抛：' + e.message); }
});
await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

const get = async (p, origin = 'dsh-app://app') => {
  const res = await fetch('http://127.0.0.1:' + PORT + p, { headers: origin ? { Origin: origin } : {}, signal: AbortSignal.timeout(10000) });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, body: type.includes('text/event-stream') ? '(stream)' : await res.text() };
};
const post = async (p, body, origin) => {
  const res = await fetch('http://127.0.0.1:' + PORT + p, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  return { status: res.status, text: (await res.text()).slice(0, 60) };
};

console.log('\n[2] 入口递的是真面板（同源，不 302、不跨源）');
{
  const e = await get(ENTRY_PATH);
  const left = (e.body.match(/(["'])\/(page|vendor)\//g) || []).length;
  ok('200 + text/html', e.status === 200 && /text\/html/.test(e.type), e.status + ' ' + e.type);
  ok('不是 302（iframe 在 dsh-app:// 下跳 http 口会被跨源拦）', e.status !== 302 && !/(location|302)/.test(e.body.slice(0, 20)));
  ok('core 的占位符已注入（BUILD 与共享片段都在正文里）',
    !e.body.includes('__AGENT_LOG_BUILD__') && !e.body.includes('__AGENT_LOG_SHARED__') && /"[0-9a-f]{12}"/.test(e.body));
  ok('正文里不再残留裸的 /page/、/vendor/ 引用', left === 0, '残留 ' + left);
}

console.log('\n[3] 改写出来的每条资产 URL 真取到东西');
{
  const e = await get(ENTRY_PATH);
  const ps = [...e.body.matchAll(new RegExp(ASSET_PATH.replace(/[/.]/g, c => '\\' + c) + '\\?p=([^"\'\\s]+)', 'g'))].map(m => m[1]);
  ok('HTML 里有资产引用（防空判据）', ps.length > 0, ps.length + ' 条');
  for (const p of [ps.find(x => x.startsWith('vendor/')), ps.find(x => x.startsWith('page/'))].filter(Boolean)) {
    const r = await get(ASSET_PATH + '?p=' + encodeURIComponent(p));
    ok('取 p=' + p, r.status === 200 && r.body.length > 1000, r.status + ' ' + r.type + ' ' + r.body.length + 'B');
  }
  const icons = fs.readdirSync(path.join(ROOT, 'vendor', 'svg')).filter(f => f.endsWith('.svg'));
  const svg = await get(ASSET_PATH + '?p=' + encodeURIComponent('vendor/svg/' + icons[0]));
  ok('品牌图标（运行时拼出来的那类）也取到', svg.status === 200 && /svg/.test(svg.type), svg.status + ' ' + svg.type);
  ok('资产文本里的引用被连锁改写（shared.js 的图标前缀）',
    (await get(ASSET_PATH + '?p=' + encodeURIComponent('page/shared.js'))).body.includes(ASSET_PATH + '?p=vendor/svg/'));
}

console.log('\n[4] 白名单与闸');
{
  const bads = [];
  for (const p of ['../core/service.mjs', '/page/style.css', 'core/service.mjs', 'page/../../x']) {
    const r = await get(ASSET_PATH + '?p=' + encodeURIComponent(p));
    if (r.status !== 400) bads.push(p + '→' + r.status);
  }
  ok('穿越与怪形状的 p 一律 400', bads.length === 0, bads.join(' '));
  ok('缺 p 也是 400（不当成 /）', (await get(ASSET_PATH)).status === 400);
  ok('/api/version 在 hosted 里可达', (await get('/api/version')).status === 200);
  ok('/api/shutdown 没往宿主注册', (await get('/api/shutdown')).status === 404);
  ok('/api/events 是 event-stream', /text\/event-stream/.test((await get('/api/events')).type));
  // 闸门只管写操作（与 CLI 同口径），所以拿 POST 验才对
  ok('hosted · 外来 Origin 的写请求 403', (await post('/api/settings', { scanMs: 3000 }, 'http://evil.example')).status === 403);
  ok('hosted · dsh-app 的 Origin 放行', (await post('/api/settings', { scanMs: 3000 }, 'dsh-app://app')).status === 200);
  ok('hosted · 无 Origin 放行', (await post('/api/settings', { scanMs: 3000 }, null)).status === 200);
}

console.log('\n[5] hosted 的载体语义（不写 pid、数据只落临时目录）');
{
  const dd = path.join(prof, '.agent-acta');
  ok('数据目录建在临时目录里（用户那份没沾）', fs.existsSync(dd), dd);
  ok('没写 server.pid（hosted 不该声明端口所有权）', !fs.existsSync(path.join(dd, 'server.pid')));
}

console.log('\n[6] 回收：effect 收尾要把注册的路由撤干净');
{
  for (const off of disposers) { try { off(); } catch {} }
  ok('注册表清空（卸载不给宿主留野路由）', routes.size === 0, '还剩 ' + routes.size + ' 条');
}

try { srv.close(); } catch {}
setTimeout(() => {
  try { fs.rmSync(prof, { recursive: true, force: true, maxRetries: 2 }); } catch {}
  console.log(bad ? '\n❌ 插件 hosted 端到端：' + bad + ' 条红' : '\n✅ 插件 hosted 端到端：递送 / 资产改写 / 白名单 / Origin 闸 / 载体语义 / 回收 六类成立');
  process.exit(bad ? 1 : 0);
}, 400);
