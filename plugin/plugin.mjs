// AgentActa 的 DSH 插件壳（I11 批 2）。
//
// 形状是「URL 转接 + 逐条注册」，不是第二套服务：所有 handler 一律转给 core 的 handle(req,res)，
// 静态文件也走 core 原有的 routePageFile / routeVendor（那套 path.resolve + 前缀校验防逃逸只有一份）。
// 装配层的生命周期（扫描 / 落索引 / SSE 心跳 / 归档轮）由 start({mode:'hosted'}) 开，
// 但**不监听端口、不写 pid、不挂空闲自停、不退出宿主进程** —— 见 core/service.mjs 的 MODE 三态。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

import {
  ROUTES, PAGE_DIR, ROOT, PORT, VERSION, BUILD,
  handle, start, stop,
} from '../core/service.mjs';

export const name = 'agent-acta';
export const inject = ['webServer'];

// 宿主里不该存在的三条：退进程 / 起 Electron 壳 / 弹 UAC 抓密钥。
// 它们在 core 的路由表里照旧存在（CLI 要用），只是不给宿主注册。
// 导出是给守卫对的：test/cli-behavior-guard.mjs 断言「插件实际注册的集合 ≡ ROUTES − DENY + EXTRA」。
// 不导出的话，「插件悄悄少挂一条 API」这条红线只守住了 core 那半边。
export const HOSTED_DENY = ['/api/shutdown', '/api/client', '/api/trae/capture-key', '/widget'];
// 面板的唯一入口路径：两支（A 说明页 / hosted 的 302）都挂在这一条上，
// client.js 的 iframe src 就是它 —— 两支换路不换路径，才不会出现「图标点了但 404」。
export const ENTRY_PATH = '/api/agent-acta/entry';
export const HOSTED_EXTRA = [ENTRY_PATH];

// 双载体探测在测试里要能换掉（守卫不能依赖「用户有没有开着 14570」这种环境状态）。
let cliProbe = probeCliService;
export function setCliProbe(fn) { cliProbe = typeof fn === 'function' ? fn : probeCliService; }

// 暂定 A（PLAN §8.8）：老 CLI 服务在跑时**不另起一份扫描器**，面板如实说明并给出退出办法。
// 选 B（代理转发）时换掉这一支即可 —— 所以它是个开关，不是一处重构。
function probeCliService() {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: PORT, timeout: 600 });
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

const NOTICE = (cli) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>AgentActa</title><style>body{font:14px/1.7 ui-monospace,Consolas,monospace;background:#12161d;color:#dfe6ef;padding:22px;max-width:46rem}
code{background:#ffffff14;padding:2px 6px;border-radius:4px}</style>
<body><h3>AgentActa 面板没起来 —— 命令行那版服务正在跑</h3>
<p>端口 <code>127.0.0.1:${PORT}</code> 上有一个 AgentActa 服务（版本 <code>${cli && cli.version}</code> / 指纹 <code>${cli && cli.build}</code>）。
它和插件是同一套数据目录，两个扫描器同时跑会互相抢着写索引与归档，所以插件这次<b>没有起自己的服务</b>。</p>
<p>想看面板：直接开 <a href="http://127.0.0.1:${PORT}/">http://127.0.0.1:${PORT}/</a>（就是它）；
想让插件接手：先跑 <code>agentacta --stop</code>，再重开这个面板。</p></body></html>`;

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

  ctx.inject(['webServer'], async (webCtx) => {
    web = webCtx;
    const cli = await cliProbe();

    if (cli) {
      // A 分支：不起 hosted、不挂业务路由，只留一条说明页。
      reg('exact', ENTRY_PATH, (req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(NOTICE(cli));
      });
      webCtx.logger?.info?.('[agent-acta] 检测到命令行服务在跑，插件只提供说明页');
      return;
    }

    await start({ mode: 'hosted', listen: false });

    const passthrough = (req, res) => handle(req, res);

    for (const s of hostedRouteSpecs()) {
      // 入口那条不能走 passthrough：core 没有这条路由，passthrough 会答 404；
      // 而且重复的 (kind,path) 在宿主里是 throw + 先注册的那条赢 ⇒ 下面那条 302 永远轮不到。
      if (s.path === ENTRY_PATH) continue;
      reg(s.kind, s.path, passthrough);
    }

    // 面板入口：iframe 的 src 用这个，而不是直接写 http 口。
    // 理由：宿主页面在 dsh-app://app 下，iframe 写相对路径只到得了 /api/*，写绝对又不知道端口
    //（宿主端口每次启动都不同，且浏览器侧拿不到）。所以这里让服务端自己 302 到本机 http 口 ——
    // 这样面板里那 78 个 /page/、/vendor/ 引用一行都不用改写（改写会变成第二套逻辑）。
    const port = web.webServer.port || web.webServer.listenedPort || null;
    reg('exact', ENTRY_PATH, (req, res) => {
      if (!port) { res.statusCode = 503; res.end('agent-acta: 拿不到宿主 webServer 端口'); return; }
      res.statusCode = 302;
      res.setHeader('location', 'http://127.0.0.1:' + port + '/');
      res.end();
    });

    webCtx.logger?.info?.('[agent-acta] hosted 就绪 v' + VERSION + ' (' + BUILD + ')，路由 ' + registered.length + ' 条，面板 http://127.0.0.1:' + port + '/');

    web.effect(() => () => stop('DSH 插件卸载'));
  });
}
