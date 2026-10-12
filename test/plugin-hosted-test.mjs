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
// 探针在**驱动 apply() 之前**就要定好：装载那一刻那一次探测决定走本机 hosted 还是代理，
// 收尾时 setCliProbe(null) 会把它还原成默认实现（守卫里跑完不该把模块状态留给下一家）。
mod.setCliProbe(async () => null);            // 强制走本机模式那一支（守卫不该看「用户有没有开着 14570」）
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

console.log('\n[6] 代理那一支：把请求原样转给「CLI 服务」，并把递出来的文本改写完');
{
  const http = await import('node:http');
  const seen = {};
  const up = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      seen.host = req.headers.host; seen.method = req.method; seen.body = body;
      if (req.url === '/api/version') { res.setHeader('content-type', 'application/json'); res.end('{"ok":true,"version":"9.9.9","build":"fake-up"}'); return; }
      if (req.url === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end('<html><link href="/page/style.css"><script src="/vendor/vue.global.prod.js"></script></html>'); return; }
      if (req.url === '/page/shared.js') { res.setHeader('content-type', 'text/javascript; charset=utf-8'); res.end("const agentIcon = n => '/vendor/svg/' + n;"); return; }
      if (req.url === '/api/settings') { res.setHeader('content-type', 'application/json'); res.end(body || '{}'); return; }
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('event: hello\ndata: {"a":1}\n\n');
        const t = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(t); } }, 60);
        req.on('close', () => clearInterval(t));
        return;
      }
      res.statusCode = 404; res.end('up 404');
    });
  });
  const UP_PORT = PORT + 1;
  await new Promise(r => up.listen(UP_PORT, '127.0.0.1', r));
  mod.setCliPort(UP_PORT);
  // 前端：宿主注册进来的 handler 就是这个形状 —— 直接把 proxy 挂上去，不经过 apply()（apply 已经在本机模式跑过了）
  // inflight 数的是「proxy 那条 promise 还没落地的请求」：finish() 漏跑就会一直挂着，宿主那条路由永远等不到收尾。
  let inflight = 0;
  const front = http.createServer((req, res) => {
    inflight++;
    mod.proxy(req, res).then(() => { inflight--; },
      (e) => { inflight--; try { res.statusCode = 500; res.end('proxy 抛：' + e.message); } catch {} });
  });
  await new Promise(r => front.listen(PORT + 2, '127.0.0.1', r));
  const via = async (p, opt) => {
    const res = await fetch('http://127.0.0.1:' + (PORT + 2) + p, { ...opt, signal: AbortSignal.timeout(8000) });
    return { status: res.status, type: res.headers.get('content-type') || '', len: res.headers.get('content-length'), text: await res.text() };
  };
  try {
    const v = await via('/api/version');
    ok('GET 透传状态与正文', v.status === 200 && v.text.includes('fake-up'), v.status + ' ' + v.text.slice(0, 40));
    const h = await via('/');
    ok('上游 HTML 里的 /page/、/vendor/ 一样被改写（否则面板在 iframe 里就是白屏）',
      h.text.includes('/api/agent-acta/asset?p=page/style.css') && h.text.includes('/api/agent-acta/asset?p=vendor/vue.global.prod.js')
      && !/["']\/(page|vendor)\//.test(h.text), h.text.slice(0, 90));
    ok('改写后 content-length 不残留旧值（长度变了，留着就会截断或挂住）',
      !h.len || Number(h.len) === Buffer.byteLength(h.text), '头=' + h.len + ' 实=' + Buffer.byteLength(h.text));
    const j = await via('/page/shared.js');
    ok('JS 连锁改写（运行时拼的图标前缀）', j.text.includes('/api/agent-acta/asset?p=vendor/svg/'), j.text.slice(0, 70));
    const p = await via('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"scanMs":1234}' });
    ok('POST 的 body 转得出去（写操作在代理模式下要能用）', p.status === 200 && p.text.includes('1234'), p.text.slice(0, 40));
    ok('转出去时 host 换成上游（留着 dsh-app 会被上游的同源闸拒）', seen.host === '127.0.0.1:' + UP_PORT, String(seen.host));
    // SSE：首条事件要在流还没结束时就到（缓冲整条流就会做成假实时）
    const t0 = Date.now();
    const sres = await fetch('http://127.0.0.1:' + (PORT + 2) + '/api/events', { signal: AbortSignal.timeout(5000) }).catch(() => null);
    let firstEvent = '';
    if (sres && sres.body) {
      const rd = sres.body.getReader();
      const { value } = await rd.read();
      firstEvent = Buffer.from(value || new Uint8Array()).toString('utf8');
      rd.cancel().catch(() => {});
    }
    ok('SSE 是流式透传（首条 hello 在 end 之前就到）。', /event: hello/.test(firstEvent) && Date.now() - t0 < 3000,
      '耗时 ' + (Date.now() - t0) + 'ms，收到 ' + JSON.stringify(firstEvent.slice(0, 24)));
    ok('SSE 的 content-type 没被改写掉', sres && /text\/event-stream/.test(sres.headers.get('content-type') || ''), String(sres && sres.headers.get('content-type')));

    mod.setCliPort(1);   // 没人听的端口：上游没了要回 502，不能挂死也不能抛
    const dead = await via('/api/version');
    ok('上游不在时回 502（不是 500、也不是把插件弄崩）', dead.status === 502, dead.status + ' ' + dead.text.slice(0, 50));
    mod.setCliPort(UP_PORT);

    // 上面那条 502 只覆盖了「连不上、响应头还没递出去」。真崩的那一种是**头已经 flush 之后**上游才没的
    // （SSE 走到一半 CLI 被 kill ⇒ socket 吃 RST ⇒ up 的 error 监听器被叫醒）：这时再 setHeader 就是
    // ERR_HTTP_HEADERS_SENT，抛在 error 监听器里没人接 = 未捕获异常 = 宿主整个退，弹「应用无法启动或已意外停止」。
    const drop = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': hi\n\n');
      setTimeout(() => { try { res.socket.resetAndDestroy(); } catch {} }, 40);
    });
    const DROP_PORT = PORT + 3;
    await new Promise(r => drop.listen(DROP_PORT, '127.0.0.1', r));
    const savedUncaught = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    let boom = null;
    const spy = (e) => { boom = e; };
    process.on('uncaughtException', spy);
    const inflight0 = inflight;
    mod.setCliPort(DROP_PORT);
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      const done = () => { clearTimeout(t); resolve(); };
      const rq = http.get('http://127.0.0.1:' + (PORT + 2) + '/api/events', (res) => {
        res.on('data', () => {}); res.on('end', done); res.on('error', done);
      });
      rq.on('error', done);
    });
    await new Promise(r => setTimeout(r, 300));
    process.removeListener('uncaughtException', spy);
    for (const l of savedUncaught) process.on('uncaughtException', l);
    ok('半路断流不许冒出未捕获异常（冒出来就是宿主整个退）', !boom, boom ? boom.code + ' ' + boom.message : '');
    ok('半路断流这条要落地（finish 跑到，宿主路由不挂着）', inflight === inflight0, '还挂着 ' + (inflight - inflight0) + ' 条');
    mod.setCliPort(UP_PORT);
    try { drop.close(); } catch {}
  } finally { try { front.close(); } catch {} try { up.close(); } catch {} }
}

console.log('\n[7] 回收：effect 收尾要把注册的路由撤干净');
{
  for (const off of disposers) { try { off(); } catch {} }
  ok('注册表清空（卸载不给宿主留野路由）', routes.size === 0, '还剩 ' + routes.size + ' 条');
}

try { srv.close(); } catch {}
mod.setCliProbe(null);   // 还原默认探针：子进程马上要退，但别把「永远说 CLI 在跑」的桩留在模块里
setTimeout(() => {
  try { fs.rmSync(prof, { recursive: true, force: true, maxRetries: 2 }); } catch {}
  console.log(bad ? '\n❌ 插件 hosted 端到端：' + bad + ' 条红' : '\n✅ 插件 hosted 端到端：递送 / 资产改写 / 白名单 / Origin 闸 / 载体语义 / 代理透传 / 回收 七类成立');
  process.exit(bad ? 1 : 0);
}, 400);
