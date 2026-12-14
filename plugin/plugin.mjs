// AgentActa 的 DSH 插件壳（I11 批 2）。
//
// 形状是「URL 转接 + 逐条注册」，不是第二套服务：handler 要么转给 14570 上那一个已在跑的服务（代理），
// 要么在 Electron 宿主里拉起同一个 CLI 子进程再代理（2026-12-14 起，扫描永远不留在宿主进程里），
// 非 Electron 载体才退回 core 的 handle(req,res)（本机 hosted）。
// 静态文件也走 core 原有的 routePageFile / routeVendor（那套 path.resolve + 前缀校验防逃逸只有一份）。
// 装配层的生命周期（扫描 / 落索引 / SSE 心跳 / 归档轮）由 start({mode:'hosted'}) 开，
// 但**不监听端口、不写 pid、不挂空闲自停、不退出宿主进程** —— 见 core/service.mjs 的 MODE 三态。
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  ROUTES, PAGE_DIR, ROOT, PORT, VERSION, BUILD,
  handle, start, stop,
} from '../core/service.mjs';

// 插件声明名 = 包名（cordis 按这个键装配；09-30 因为 npm 上 `agentacta` 已被别人的同名项目占了，
// 包名换成作用域名 `@yxzpro/agent-acta` —— 产品名、CLI 命令 `agentacta`、面板 key 与 URL 都不跟着改）。
export const name = '@yxzpro/agent-acta';
export const inject = ['webServer'];

// 宿主里不该存在的五条：抢认证兜底的 `/`、退进程、起 Electron 壳、弹 UAC 抓密钥、悬浮球壳。
// 它们在 core 的路由表里照旧存在（CLI 要用），只是不给宿主注册。顶栏「悬浮卡片」那颗按钮打的是
// /api/client：hosted 那支压根没这条，代理那支虽能打通，但把桌面悬浮壳开在宿主外头也不是插件该做的事
// ⇒ 页面按入口 src 上的 ?dsh=1 把它藏掉（两支一致，见 client.js 与 page/topbar.js）。
// 导出是给守卫对的：test/cli-behavior-guard.mjs 断言「插件实际注册的集合 ≡ ROUTES − DENY + EXTRA」。
// 不导出的话，「插件悄悄少挂一条 API」这条红线只守住了 core 那半边。
//
// '/' 也必须让出去：宿主 webServer 的兜底位（dsh-host-frontend-static）在上面挂的是
// authorizeIndex —— 壳启动时拿 GET /?token=… 换 303 + set-cookie 才算认证过。
// exact 路由优先于兜底位，插件一旦把 '/' 挂成 exact，这一问就由面板 HTML 200 应答（无 cookie），
// 壳直接判「Desktop Host authentication failed」⇒ DSH 每次开机都起不来（2026-09-30 实测）。
export const HOSTED_DENY = ['/', '/api/shutdown', '/api/client', '/api/trae/capture-key', '/widget'];
// 面板的唯一入口路径：两支（本机 hosted 递 HTML / 代理上游递 HTML）都挂在这一条上，
// client.js 的 iframe src 就是它 —— 两支换路不换路径，才不会出现「图标点了但 404」。
// src 上带的 ?dsh=1 是给页面读的载体标记（页面据此藏掉「悬浮卡片」那颗按钮，见 client.js 与 page/topbar.js）：
// iframe 的文档 URL 就是这个 src，所以递 HTML 那两支都不必把查询串转给上游。
export const ENTRY_PATH = '/api/agent-acta/entry';
// 静态资产的中转路径：`?p=page/x.js`。宿主前端在 `dsh-app://app` 下**只把 /api/* 代理到 webServer**，
// 所以面板里那些 `/page/…`、`/vendor/…` 引用在浏览器侧一律 404（curl 打宿主 http 口却是 200，别被骗）。
// 只能把它们收进 /api 命名空间，见下面的 rewriteRefs。
export const ASSET_PATH = '/api/agent-acta/asset';
export const HOSTED_EXTRA = [ENTRY_PATH, ASSET_PATH];

// 双载体探测在测试里要能换掉（守卫不能依赖「用户有没有开着 14570」这种环境状态）。
let cliProbe = probeCliService;
export function setCliProbe(fn) { cliProbe = typeof fn === 'function' ? fn : probeCliService; }
// 上游端口也要能换：代理那一支的测试靠它指向一个假上游，不能去碰用户真在跑的 14570。
let cliPort = PORT;
export function setCliPort(p) { const n = Number(p); cliPort = Number.isFinite(n) && n > 0 ? n : PORT; }

// PLAN §8.8 的 A/B 之择，09-30 由 A 改判成 **B（代理转发）**：A 的体感是「装了个不能用」——
// 常驻服务才是常态，于是点开面板永远只看到一页说教，而给出的处置（停服务 + 重启整个 DSH）比看日志本身贵得多。
// B 之后：CLI 在跑就把它的面板原样递进来（本机仍然只有一个扫描器），没在跑才由插件自己起 hosted。
// 「在不在跑」改成**每次请求现判**（环回探测约 1ms，结果缓存 2 秒），所以说明页上那个假版本号也一并消了。
function probeCliService() {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: cliPort, timeout: 600 });
    s.on('connect', () => {
      s.write('GET /api/version HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      let buf = '';
      s.on('data', (d) => { buf += d; });
      s.on('end', () => {
        const m = buf.match(/\{[\s\S]*\}/);
        try { const j = m ? JSON.parse(m[0]) : null; resolve(j && j.ok ? j : null); } catch { resolve(null); }
      });
      s.on('error', () => resolve(null));
    });
    s.on('timeout', () => { s.destroy(); resolve(null); });
    s.on('error', () => resolve(null));
  });
}

let cliCache = { at: -1e9, up: null };
const CLI_TTL = 2000;
async function cliServiceUp(force) {
  const now = Date.now();
  if (!force && now - cliCache.at < CLI_TTL) return cliCache.up;
  const up = await cliProbe();
  cliCache = { at: now, up: up || null };
  return cliCache.up;
}

// 静态资源白名单：启动时递归列目录，而不是抄一份常量表 ——
// 抄来的清单会随页面加组件/图标而过期（vendor/svg 下 54 个图标正是先前漏掉的那批）。
function staticFiles() {
  const out = [];
  for (const dir of [PAGE_DIR, path.join(ROOT, 'vendor')]) {
    if (!fs.existsSync(dir)) continue;
    const walk = (d, pre) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const abs = path.join(d, e.name);
        if (e.isDirectory()) walk(abs, pre + e.name + '/');
        else out.push(pre + e.name);
      }
    };
    const base = path.basename(dir);
    walk(dir, '/' + base + '/');
  }
  return out;
}

// 插件到底该往宿主注册哪些路由 —— **纯函数**，不 start、不起扫描、不碰数据目录。
// 守卫要的就是这一份：拿 apply() 去数注册条式意味着在测试里真起一个 hosted 服务，
// 那会在用户的机器上多出第二个索引写者（2026-09-29 我这么试过一次，2 秒，事后无法归因）。
export function hostedRouteSpecs() {
  const deny = new Set(HOSTED_DENY);
  const specs = ROUTES.filter(r => !deny.has(r.path)).map(r => ({ kind: 'exact', path: r.path }));
  for (const p of staticFiles()) specs.push({ kind: 'exact', path: p });
  for (const p of HOSTED_EXTRA) specs.push({ kind: 'exact', path: p });
  return specs;
}

// 面板引用改写：只认「紧跟引号的那个 /page/ 或 /vendor/」，换成资产路由的形式。
// 收窄到引号后面这一处有两个理由：① 注释和报错文案里的 `/page/` 不是 URL，跟着改会让人以为是新路径；
// ② 运行时拼出来的图标（`'/vendor/svg/' + name`，page/shared.js:234）也是引号开头，所以这一条规则同时覆盖静态标签和动态拼接。
// 已核过 vendor/ 内部没有任何绝对引用（Element Plus 的 url() 全是 data:/#fragment），改写不会漏掉二跳引用。
const ASSET_URL = ASSET_PATH + '?p=';
const REWRITEABLE = /^text\/(html|javascript|css)/;
export function rewriteRefs(text) {
  return text.replace(/(["'])\/(page|vendor)\//g, '$1' + ASSET_URL + '$2/');
}

// 借 core 的手把文件发出去，插件只在中间加一层「URL 前缀翻译」：
// 防穿越、MIME、no-store、`__AGENT_LOG_BUILD__` / `__AGENT_LOG_SHARED__` 注入全都还是那一份实现
//（顶注那条纪律 —— 装配层不另起一套服务）。
function deliver(req, res, urlPath) {
  const cap = { statusCode: 200, headers: {}, body: null };
  const push = (chunk) => {
    if (chunk == null) return;
    cap.body = Buffer.concat([cap.body || Buffer.alloc(0), Buffer.from(chunk)]);
  };
  const shim = {
    get statusCode() { return cap.statusCode; },
    set statusCode(v) { cap.statusCode = v; },
    setHeader(k, v) { cap.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return cap.headers[String(k).toLowerCase()]; },
    hasHeader(k) { return String(k).toLowerCase() in cap.headers; },
    write: push,
    end(chunk) {
      push(chunk);
      const type = String(cap.headers['content-type'] || '');
      let out = cap.body || Buffer.alloc(0);
      if (cap.statusCode === 200 && REWRITEABLE.test(type)) out = Buffer.from(rewriteRefs(out.toString('utf8')), 'utf8');
      res.statusCode = cap.statusCode;
      for (const [k, v] of Object.entries(cap.headers)) { try { res.setHeader(k, v); } catch {} }
      res.end(out);
    },
  };
  // 那三条目标路由（'/'、/page/*、/vendor/*）都是同步 readFileSync + 同步 end，所以改 req.url、调用、再改回来是安全的；
  // 若哪天它们改成异步流式输出，这里要换成复制一个 req。
  const orig = req.url;
  req.url = urlPath;
  try { handle(req, shim); }
  catch (e) { res.statusCode = 500; res.end('agent-acta: 递送失败 ' + (e && e.message)); }
  finally { req.url = orig; }
}

// ?p= 只收裸相对路径（page/x.js、vendor/svg/y.svg）。带前导斜杠、带 .. 的一律不收 ——
// core 里那套 resolve + 前缀比对仍作第二层，这两层不是重复：那层防文件穿越，这层防「把资产路由当成任意路径的口子」。
const ASSET_REL = /^(?:page|vendor)\/[\w.-]+(?:\/[\w.-]+)*$/;
export function assetTarget(req) {
  let p = '';
  try { p = new URL(req.url, 'http://agent-acta.local').searchParams.get('p') || ''; } catch { return null; }
  if (!ASSET_REL.test(p) || p.includes('..')) return null;
  return '/' + p;
}

// 上游递出来的 HTML / JS / CSS 里那些 `/page/`、`/vendor/` 一样到不了浏览器（iframe 在 dsh-app:// 下），
// 所以代理这一支也必须过同一遍改写 —— 复用 rewriteRefs，不另写第二套规则。
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length']);

export function proxy(req, res, upstreamPath) {
  return new Promise((resolve) => {
    const finish = () => resolve();
    const up = http.request(
      {
        host: '127.0.0.1', port: cliPort, path: upstreamPath || req.url, method: req.method,
        headers: { ...req.headers, host: '127.0.0.1:' + cliPort },
      },
      (ur) => {
        const type = String(ur.headers['content-type'] || '');
        const rewrite = ur.statusCode === 200 && REWRITEABLE.test(type);
        const copyHeaders = () => {
          res.statusCode = ur.statusCode;
          for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k.toLowerCase())) { try { res.setHeader(k, v); } catch {} }
        };
        if (!rewrite) {
          // 原样透传：SSE（/api/events）靠这一支才能一段段 flush 出去，缓冲整条流等于把实时推送做成轮询
          copyHeaders();
          ur.on('data', (c) => { try { res.write(c); } catch {} });
          ur.on('end', () => { try { res.end(); } catch {}; finish(); });
          ur.on('error', () => { try { res.end(); } catch {}; finish(); });
          return;
        }
        const chunks = [];
        ur.on('data', (c) => chunks.push(c));
        ur.on('end', () => {
          try {
            copyHeaders();
            res.end(Buffer.from(rewriteRefs(Buffer.concat(chunks).toString('utf8')), 'utf8'));
          } catch {}
          finish();
        });
        ur.on('error', () => { try { res.statusCode = 502; res.end('agent-acta: 上游断流'); } catch {}; finish(); });
      });
    up.on('error', () => {
      // 响应头已经 flush 给浏览器之后才断（SSE 半路上游被 kill，socket 吃 RST）：这时再 setHeader 就是
      // ERR_HTTP_HEADERS_SENT，而它抛在 error 监听器里没人接 = 未捕获异常 = 整个宿主进程被带走（2026-10-10 那次崩的就是这）。
      // 所以这一支只收尾不改口，res.end() 顺带把浏览器那条 fetch 流了结，别让它挂着。
      try {
        if (res.headersSent) res.end();
        else plain(res, 502, '连不上 127.0.0.1:' + cliPort + '（命令行服务刚好退了？下一条请求插件会自己接手）');
      } catch {}
      finish();
    });
    if (req.method === 'GET' || req.method === 'HEAD') up.end(); else req.pipe(up);   // POST 的 body 要转出去，写操作才有效
  });
}

const plain = (res, code, msg) => { res.statusCode = code; res.setHeader('content-type', 'text/plain; charset=utf-8'); res.end('agent-acta: ' + msg); };

export function apply(ctx) {
  let web = null;
  const registered = [];

  const reg = (kind, p, h) => {
    try {
      web.effect(() => {
        const off = web.webServer.register({ kind, path: p, handler: h });
        registered.push(p);
        return () => { try { if (typeof off === 'function') off(); } catch (e) { /* 卸载不该拖垮宿主 */ } };
      });
    } catch (e) {
      console.error('[agent-acta] 路由注册失败 ' + p + '：' + (e && e.message));
    }
  };

  // 把 inject 的 promise 交回去：宿主（和测试）要能 await 到「注册真的挂完」，
  // 否则 apply() 只是「发起」了装配 —— 测试里就会看见注册表还是空的、断言空跑。
  return ctx.inject(['webServer'], async (webCtx) => {
    web = webCtx;
    // local = hosted 是否已在本进程起来。装载时探一次：CLI 在跑就先走代理，一个扫描器都不多起。
    let local = false;
    // 上游中途退了就直接接手 —— 装载那一刻做的本来是同一件事（探不到 CLI 就起服务），这里只是把
    // 它推迟到第一次真的需要数据的请求，不再拦一道「先点按钮」。并发的请求（SSE 重连 + 快照轮询 + 资产）
    // 会一起撞进来，所以用在途 promise 收口成一次启动。
    //
    // 2026-12-14：**在 Electron 宿主里不再本进程 hosted**，改成拉起独立的 CLI 子进程再代理。
    // 那天 DSH 0.3 宿主连环崩（priv 1.5GB→13.6GB、commit 打满）的根因是 dsh 解析器在 Node 24 上
    // 的 O(帧数²) 解压（已在 parsers/dsh.mjs 修掉），但宿主本身的 V8 堆很小（13:43 那轮 1.74GB 就崩）：
    // 40 多秒的首扫 + 1.5GB 峰值本来就贴着上限，再把扫描留在宿主里等于每次开机走钢丝。
    // 子进程是独立地址空间：它自己 OOM 只死自己，DSH 主进程不受牵连；CLI 先 listen 再首扫，
    // 所以「拉起后几秒内 /api/version 就能应答」，页面不必等扫描完。
    // 非 Electron 载体（测试 / 其它宿主）的语义不变，仍走本进程 hosted。
    let taking = null;
    const startHosted = () => {
      if (!taking) {
        taking = start({ mode: 'hosted', listen: false })
          .then(() => {
            local = true;
            webCtx.logger?.info?.('[agent-acta] hosted 就绪（本进程扫描）v' + VERSION + ' (' + BUILD + ')');
          })
          .catch((e) => { taking = null; throw e; });
      }
      return taking;
    };
    const inElectron = !!process.versions.electron;
    let spawning = null;
    const spawnCli = () => {
      if (spawning) return spawning;
      spawning = new Promise((resolve, reject) => {
        let child;
        try {
          // process.execPath 在宿主里就是 Electron 本体；ELECTRON_RUN_AS_NODE 让它以 Node 身份跑 CLI。
          child = spawn(process.execPath, [path.join(ROOT, 'agent-acta-server.mjs')], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENT_LOG_PORT: String(cliPort) },
            detached: true, stdio: 'ignore', windowsHide: true,
          });
        } catch (e) { reject(e); return; }
        child.on('error', reject);
        // 子进程死了要把在途标记清掉，否则后续请求会一直代理到一个没人监听的端口。
        child.on('exit', () => {
          spawning = null;
          webCtx.logger?.info?.('[agent-acta] 本地服务子进程已退出，下次请求重拉');
        });
        child.unref();
        const t0 = Date.now();
        const tick = async () => {
          const up = await cliServiceUp(true);
          if (up) return resolve(up);
          if (Date.now() - t0 > 15000) return reject(new Error('本地服务 15s 内没有应答'));
          setTimeout(tick, 300);
        };
        tick();
        webCtx.logger?.info?.('[agent-acta] 已拉起本地服务子进程 pid=' + child.pid + '（' + cliPort + '）v' + VERSION);
      }).catch((e) => { spawning = null; throw e; });
      return spawning;
    };
    // 装载期**不**预起扫描器（0.3 回归修复）：DSH 0.3 的桌面壳等不到 host「就绪」就按超时把整个宿主
    // 杀掉（0xE0002008）。这里只探一次 CLI（用于日志与代理判定），真正的启动推迟到第一次要数据的请求。
    const cliUp = await cliServiceUp(true);

    // 每支请求都现判：本机 hosted 已起 → 直接用；CLI 在跑 → 代理过去；都没有 → Electron 里拉起子进程、
    // 其它载体才在本进程接手。
    const sourceOf = async () => {
      if (local) return 'local';
      if (await cliServiceUp()) return 'proxy';
      if (inElectron) { await spawnCli(); return 'proxy'; }
      await startHosted();
      return 'local';
    };

    const api = async (req, res) => {
      let src; try { src = await sourceOf(); } catch { return plain(res, 503, '插件起本地服务失败，看宿主日志'); }
      return src === 'local' ? handle(req, res) : proxy(req, res);
    };
    const entry = async (req, res) => {
      let src; try { src = await sourceOf(); } catch { return plain(res, 503, '插件起本地服务失败，看宿主日志'); }
      return src === 'local' ? deliver(req, res, '/') : proxy(req, res, '/');
    };
    const asset = async (req, res) => {
      const target = assetTarget(req);
      if (!target) return plain(res, 400, '资产请求的 p 参数不在白名单（要形如 page/x.js）');
      let src; try { src = await sourceOf(); } catch { return plain(res, 503, '插件起本地服务失败，看宿主日志'); }
      return src === 'local' ? deliver(req, res, target) : proxy(req, res, target);
    };

    // EXTRA 那几条有自己的 handler，不能让 passthrough 先占位：core 没这些路由，passthrough 会答 404；
    // 而重复的 (kind,path) 在宿主里是 throw + **先注册的那条赢** ⇒ 真 handler 永远挂不上（302 那次就是这么坏的）。
    const extraHandlers = { [ENTRY_PATH]: entry, [ASSET_PATH]: asset };

    for (const s of hostedRouteSpecs()) {
      if (extraHandlers[s.path]) continue;
      reg(s.kind, s.path, api);
    }
    for (const p of HOSTED_EXTRA) reg('exact', p, extraHandlers[p]);

    // 面板入口不 302 到宿主 http 口：iframe 从 dsh-app:// 跳 http://127.0.0.1 是跨源，实测被拦（空白）。
    // 由 ENTRY_PATH 同源递 HTML（本机 hosted 那份或代理上游那份），页面里的静态引用统一翻译成 ASSET_PATH。
    webCtx.logger?.info?.('[agent-acta] 就绪 v' + VERSION + ' (' + BUILD + ')，路由 ' + registered.length + ' 条，'
      + (local ? '本机 hosted' : cliUp ? '代理 127.0.0.1:' + cliPort
        : inElectron ? '惰性：首请求拉起子进程（' + cliPort + '）' : '惰性 hosted（首请求接手）') + '，入口 ' + ENTRY_PATH);

    // 只有真起了 hosted 才需要收尾停掉它（代理那一支没起任何东西）
    web.effect(() => () => { if (local) stop('DSH 插件卸载'); });
  });
}
