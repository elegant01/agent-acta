// 发版冒烟：把 ../dist 里最新的 tgz 解到临时目录跑起来，逐个接口 + 静态资源探一遍。
//   （../dist = 仓库外的同级目录，就是下面 DIST 解析出来的那个 test/../../dist —— 与 .gitignore
//     「pack 的落点是仓库外的 ../dist」一致。在仓库里打包本脚本看不到。）
//   node pack-smoke.mjs                    # 自动挑 ../dist 里最新（mtime）的那个 tgz
//   node pack-smoke.mjs --tgz ../dist/agent-log-viewer-1.4.0.tgz
//   node pack-smoke.mjs --port 14599
//
// 验的是**打包本身**：「包里东西齐不齐」。少一个 vendor 文件、少一个 api 路由、内联脚本被压坏，
// 这些都只有装出来才会暴露——`node --check` 查的是源码目录，跟包里那几份不是一回事。
//
// 环境是**隔离**的：临时 USERPROFILE（配置/索引全落在里面，真实索引一个字节不动）+ 一个 junction
// 把隔离 profile 的 `~/.claude/projects` 指向真实目录，所以能扫到真数据、但只读。
// 结束时会调 /api/shutdown 优雅退出并删掉临时目录（失败时保留，方便进去看 server.log）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const arg = k => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : null; };
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, '..', '..', 'dist');
const PORT = Number(arg('port') || 14599);

// 默认挑最新的那个包：发版时没人愿意记版本号，记错了还会验到上一版（比不验更糟）
function newestTgz() {
  const list = fs.readdirSync(DIST).filter(f => f.endsWith('.tgz')).map(f => ({ f, m: fs.statSync(path.join(DIST, f)).mtimeMs }));
  if (!list.length) throw new Error(DIST + ' 里没有 .tgz，先跑 npm pack --pack-destination ../dist');
  list.sort((a, b) => b.m - a.m);
  return path.join(DIST, list[0].f);
}
const TGZ = arg('tgz') ? path.resolve(arg('tgz')) : newestTgz();

const work = path.join(os.tmpdir(), 'al-smoke-' + Date.now());
const profile = path.join(work, 'profile');
const pkgDir = path.join(work, 'unpacked');
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(pkgDir, { recursive: true });

// 两个 Windows 坑叠在一起，所以这么写：
//   1) **GNU / MSYS 的 tar** 不认 `F:/...`，会把 `F:` 当成**远程主机名**（报 "Cannot connect to F"）→ 要 `--force-local`；
//      **但 Windows 自带的 bsdtar 不认这个参数**（`Option --force-local is not supported`），它本来也不需要。
//      2026-09-16 打 1.8.0 时就是栽在这：本机 PATH 上只有 `C:\Windows\System32\tar.exe`（bsdtar 3.5.2），
//      脚本直接抛错、一条断言都没跑到 —— 所以按 `tar --version` 认口味，两边都不用手改。
//   2) 用 `-C C:\...` 时，反斜杠会被 MSYS 当转义吃掉（`4399` → `#99`）→ 那就解到 cwd 里，别用 `-C`。
const tarFlavor = (() => { try { return /bsdtar/i.test(execFileSync('tar', ['--version'], { encoding: 'utf8' })) ? 'bsd' : 'gnu'; } catch { return 'gnu'; } })();
execFileSync('tar', [...(tarFlavor === 'gnu' ? ['--force-local'] : []), '-xzf', TGZ.replace(/\\/g, '/')], { cwd: pkgDir, stdio: 'inherit' });
const entry = path.join(pkgDir, 'package', 'agent-acta-server.mjs');
if (!fs.existsSync(entry)) throw new Error('解出来没有 agent-acta-server.mjs');
console.log('包：' + path.basename(TGZ) + '（' + (fs.statSync(TGZ).size / 1024).toFixed(0) + ' KB）');

const realClaude = path.join(os.homedir(), '.claude', 'projects');
fs.mkdirSync(path.join(profile, '.claude'), { recursive: true });
fs.symlinkSync(realClaude, path.join(profile, '.claude', 'projects'), 'junction');

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [entry], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
// head = 响应头拼成的一行，给「页面必须 no-store」这类断言用（fetch 的 Headers 不好直接断言）
const get = async p => {
  const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) });
  const head = [...r.headers].map(([k, v]) => k + ': ' + v).join('\n');
  return { status: r.status, body: await r.text(), head };
};
let fail = 0;
const ok = (name, cond, extra = '') => { if (!cond) fail++; console.log((cond ? '  ✓ ' : '  ✗ ') + name + (extra ? '  ' + extra : '')); };

// R31 的 MCP 入口：解包那份真握一次手。只看文件在不在不够 —— 客户端拿到的报错是
// 「spawn agentacta-mcp ENOENT」或「连上就没响应」，前者查得出、后者要跑一遍才知道。
async function mcpProbe(file) {
  const e = { ...env };
  delete e.AGENT_LOG_PORT;    // MCP 不起服务、不抢端口，这个变量与它无关
  const child = spawn(process.execPath, [file], { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', listed = null, err = '';
  child.stderr.on('data', d => { err += d.toString(); });
  child.stdout.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { err += '\nstdout 非 JSON 行：' + line.slice(0, 60); continue; }
      if (m.id === 2) listed = m;
    }
  });
  const w = ms => new Promise(r => setTimeout(r, ms));
  // 三条消息一次性写进去：子进程在读侧挂 handler 之前要先扫一轮（首扫真目录要几秒），
  // 这期间 stdin 由内核缓冲，不会丢 —— 顺序还是 initialize → initialized → tools/list。
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pack-smoke', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  for (let i = 0; i < 60 && !listed; i++) await w(500);
  try { child.stdin.end(); } catch {}
  try { child.kill(); } catch {}
  const names = (listed?.result?.tools || []).map(t => t.name);
  return { hit: names.length >= 6, note: names.length + ' 个工具：' + (names.join(' ') || ('没回包 / ' + err.slice(-200))) };
}

try {
  for (let i = 0; i < 30; i++) { try { if ((await get('/api/ping')).body === 'ok') break; } catch {} await sleep(500); }
  ok('/api/ping', (await get('/api/ping')).body === 'ok');

  const page = await get('/');
  ok('页面 HTML', page.status === 200 && page.body.includes('id="app"'), page.body.length + ' 字节');
  const scripts = [...page.body.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  let syn = true;
  for (const m of scripts) { try { new vm.Script(m[1]); } catch (e) { syn = false; console.log('    内联脚本语法错: ' + e.message); } }
  ok('页面内联脚本可编译', syn, scripts.length + ' 段');

  // 页面引用的每个 vendor 文件都必须真的在包里（经典漏文件）
  const refs = [...page.body.matchAll(/(?:src|href)="(\/vendor\/[^"]+)"/g)].map(m => m[1]);
  const missing = [];
  for (const u of refs) { const r = await get(u); if (r.status !== 200) missing.push(u); }
  ok('页面引用的 vendor 资源', missing.length === 0, refs.length + ' 个' + (missing.length ? ' 缺: ' + missing.join(',') : ''));

  // R25 批 0：page/ 目录的静态资源（组件化后页面只会剩下骨架，代码在这些文件里）。
  // 少一个 = 白屏或样式全丢；charset 漏了 = 中文模板乱码（都是只有装出来才暴露的类型）。
  const pageRefs = [...page.body.matchAll(/(?:src|href)="(\/page\/[^"]+)"/g)].map(m => m[1]);
  const pageBad = [];
  const pageJsBodies = [];
  for (const u of pageRefs) {
    const r = await get(u);
    const ct = (r.head.match(/content-type:\s*([^\n]+)/i) || [])[1] || '';
    if (r.status !== 200) pageBad.push(u + ' → ' + r.status);
    else if (/\.js$/.test(u) && !/text\/javascript;\s*charset=utf-8/i.test(ct)) pageBad.push(u + ' MIME=' + ct);
    else if (/\.css$/.test(u) && !/text\/css;\s*charset=utf-8/i.test(ct)) pageBad.push(u + ' MIME=' + ct);
    if (r.status === 200 && /\.js$/.test(u)) pageJsBodies.push(r.body);
  }
  ok('页面引用的 /page/ 资源（200 + MIME 带 charset）', pageRefs.length > 0 && pageBad.length === 0,
    pageRefs.length + ' 个' + (pageBad.length ? ' 坏: ' + pageBad.join(',') : ''));

  // 品牌图标：上面的正则只认 src=/href= 属性，而图标 URL 是 JS 拼的（'/vendor/svg/' + AGENT_ICONS[x]），
  // 一个属性都匹配不到 —— 少文件、或前缀目录写错，这里全静默（<img> 加载失败只是空白，不报错）。
  // 所以把页面里出现的 .svg 字面量全捞出来，按图标目录逐个探一遍。
  // R25 批 0 起图标表搬进了 page/*.js（页面文件是纯骨架）—— 只扫 html 会捞到 0 个而**静默空转**，
  // 所以 /page/*.js 的正文也要扫（这正是「检查被削弱」最典型的样子：不报错，只是不再拦任何东西）。
  const iconNames = [...new Set([page.body, ...pageJsBodies].flatMap(b => [...b.matchAll(/'([A-Za-z0-9_.-]+\.svg)'/g)].map(m => m[1])))];
  const iconMissing = [];
  for (const n of iconNames) { const r = await get('/vendor/svg/' + n); if (r.status !== 200) iconMissing.push(n); }
  ok('页面用到的品牌图标', iconNames.length > 20 && iconMissing.length === 0,
    iconNames.length + ' 个' + (iconMissing.length ? ' 缺: ' + iconMissing.join(',') : ''));

  // 等首扫把真数据灌进来（冷启动全量扫要几秒，早于它断言会读到 0）
  let snap = { total: 0, entries: [] };
  for (let i = 0; i < 40; i++) { snap = JSON.parse((await get('/api/snapshot?limit=30')).body); if (snap.total > 0) break; await sleep(500); }
  ok('/api/snapshot', Array.isArray(snap.entries) && snap.total > 0, 'total=' + snap.total + ' 取回 ' + snap.entries.length);
  const daily = JSON.parse((await get('/api/daily?range=today')).body);
  ok('/api/daily', daily.ok === true && Array.isArray(daily.days), '今天 ' + (daily.days[0] || {}).count + ' 条');
  const models = JSON.parse((await get('/api/models?range=all')).body);
  ok('/api/models', models.ok === true && models.totals.count > 0, '模型 ' + models.models.length + ' 个 / 有模型 ' + (models.totals.count - models.noModel) + ' 条');
  const diag = JSON.parse((await get('/api/diagnose')).body);
  ok('/api/diagnose', diag.ok === true && Array.isArray(diag.agents), diag.agents.length + ' 项');
  // R30 磁盘占用：新接口 + 新组件文件，最容易「源码里有、包里忘了带」（page/ 整目录都在 files 里，
  // 所以这一条盯的是**路由在不在**，页面文件由下面的「page/ 目录随包发出」一起管）
  const usage = JSON.parse((await get('/api/usage')).body);
  ok('/api/usage', usage.ok === true && Array.isArray(usage.agents) && usage.totals && usage.budget.maxFiles > 0,
    (usage.agents || []).length + ' 个 agent / 日志 ' + usage.totals.logBytes + 'B / 走了 ' + usage.budget.visited + ' 项');
  // 上下文窗口表：新接口最容易「源码里有、包里忘了带」—— 但它就是服务脚本本身，漏不掉；
  // 真正要盯的是**默认表在不在**（内置默认空了，claude 卡片的进度条就全没了）
  const ctxw = JSON.parse((await get('/api/ctxwindows')).body);
  ok('/api/ctxwindows', ctxw.ok === true && Array.isArray(ctxw.windows) && ctxw.windows.some(w => w.builtin),
    ctxw.windows.length + ' 条（含内置 ' + ctxw.windows.filter(w => w.builtin).length + '）/ 待填 ' + (ctxw.unknown || []).length);
  // 断言到具体目录名（1.9.0 起是 <profile>/.agent-log）：原来只断言「以隔离 profile 开头」，
  // 那对新旧两种路径都放行 —— 数据目录搬了家、包却还在写老位置，这条也照过，等于没盯。
  ok('数据目录已隔离', path.join(profile, '.agent-acta') === path.resolve(String(diag.dataDir)), diag.dataDir);

  // ---- R6 会话视图（2026-09-16 新增）----
  // 冒烟只管「包里**有没有**」：新路由在不在、新视图的静态文件在不在。
  // dsh 的数据这里扫不到（隔离环境只 junction 了 ~/.claude/projects），所以不针对 agent 断言，
  // 只断言形状 —— 真正的 54 项口径验收在 r6-verify.mjs（可用 R6_SRC 指向解包后的副本）。
  const sess = JSON.parse((await get('/api/sessions?limit=5')).body);
  ok('/api/sessions', sess.ok === true && Array.isArray(sess.sessions) && sess.sessions.length > 0,
    sess.count + ' 个会话' + (sess.capped ? '（已截断）' : ''));
  ok('/api/sessions 每行带 hasTimeline 布尔', sess.sessions.every(s => typeof s.hasTimeline === 'boolean'));
  const s0 = sess.sessions[0] || {};
  const one = JSON.parse((await get('/api/session?key=' + encodeURIComponent(s0.key || '') + '&agent=' + encodeURIComponent(s0.agent || '') + '&project=' + encodeURIComponent(s0.projectKey || ''))).body);
  ok('/api/session 的 agent/project 收窄参数', one.ok === true && one.count > 0, one.count + ' 轮');
  const sEntry = (one.entries || [])[0];
  ok('/api/entry 仍可按 id 取', !!sEntry);
  // 新视图是打包进去的静态文件：漏了这条只有装出来才发现。
  // ⚠ 扫的是**整个页面包**（html + page/ 下所有 js/css），不是只扫 html：R25 批 3/4 把会话视图与
  // 卡片的模板搬进了 page/*.js，只扫 html 会在搬家之后假红（2026-09-21 实测到两条同时变红）。
  const pageDirInPkg = path.join(pkgDir, 'package', 'page');
  const pageFile = fs.readFileSync(path.join(pkgDir, 'package', 'agent-acta-page.html'), 'utf8');
  const pageBundle = [pageFile, ...fs.readdirSync(pageDirInPkg).filter(n => /\.(js|css)$/.test(n))
    .map(n => fs.readFileSync(path.join(pageDirInPkg, n), 'utf8'))].join('\n');
  // 第二半改查 emit 侧写法：改前这里查字面量 switchView('sess')，批 2 把侧栏拆成组件后它只往外发命令，
  // 那个字面量在整个页面包里都不存在了（查不到不代表功能没了）。挂载点单独查 html —— 它只可能在 html 里。
  ok('页面包含「按会话浏览」视图', pageBundle.includes('sv-main') && pageFile.includes('<aa-sess-view')
    && pageBundle.includes("$emit('switch-view', 'sess')"));
  ok('页面包含 R6 的概览条与事件行', pageBundle.includes('sv-mtrack') && pageBundle.includes('sessEvRows'));

  // ---- R28 归档三接口（2026-09-22）----
  // 隔离 profile 里没有归档（不发 --archive 就没有），所以只断言「路由在、形状对」——
  // 旧包里根本没有这三条路由，会落到 404 兜底，这里就红。
  const aix = JSON.parse((await get('/api/archive/index')).body);
  ok('/api/archive/index', aix.ok === true && !!aix.totals && aix.totals.count === 0 && Array.isArray(aix.skip),
    'totals.count=' + ((aix.totals || {}).count) + ' / skip=' + JSON.stringify(aix.skip));
  const aes = JSON.parse((await get('/api/archive/entries?agent=__none__')).body);
  ok('/api/archive/entries', aes.ok === true && Array.isArray(aes.list) && aes.list.length === 0);
  const ae1 = await get('/api/archive/entry?agent=__none__&day=1970-01-01&id=x');
  ok('/api/archive/entry 查不到 → 404', ae1.status === 404 && JSON.parse(ae1.body).ok === false, 'status=' + ae1.status);
  // 归档模块是根级新文件，**不在 package.json 的 files 里就会漏发**（2026-09-22 打 2.6.0 时实际踩到）——
  // 漏了服务会直接起不来，上面 /api/ping 那条会先红，但那条不告诉你「少了哪个文件」。
  ok('archive.mjs 随包发出', fs.existsSync(path.join(pkgDir, 'package', 'archive.mjs')));

  // ---- R33 全文搜索（2026-09-22）----
  // 隔离 profile 里没有可搜的正文（夹具是空的），所以只断言「路由在、形状对、答得出」——
  // 旧包里没有这两条路由，会落到 404 兜底，这里就红。功能断言在 test/search-test.mjs。
  const sst = JSON.parse((await get('/api/search/status')).body);
  ok('/api/search/status', sst.ok === true && typeof sst.entries === 'number' && typeof sst.total === 'number',
    '可查 ' + sst.entries + '/' + sst.total + ' 条 / 正在建=' + sst.building);
  const sq = JSON.parse((await get('/api/search?q=__nomatch__')).body);
  ok('/api/search 答得出（无命中也是 ok:true，不是 404）',
    sq.ok === true && Array.isArray(sq.entries) && typeof sq.total === 'number', 'total=' + sq.total);
  const sb = await get('/api/search?q=([&re=1');
  ok('/api/search 非法正则 → 400 + ok:false（不能被当成「接口不存在」）',
    sb.status === 400 && JSON.parse(sb.body).ok === false);
  // 与 archive.mjs 同一条护栏：根级新文件漏加进 package.json 的 files 就发不出去，
  // 而漏了的症状是服务**直接起不来**（模块解析失败），报错还不在这一句上。
  ok('search.mjs 随包发出', fs.existsSync(path.join(pkgDir, 'package', 'search.mjs')));

  // ---- R31 MCP 入口（2026-09-22）----
  // 第二个 bin 是「源码里有、包里忘了带」最容易复发的那处（archive.mjs 当初漏发的就是 files 少一行）；
  // 漏了的症状是同事装完 `agentacta-mcp` 根本不存在，而 MCP 客户端只会说 spawn ENOENT。
  const mcpFile = path.join(pkgDir, 'package', 'mcp-server.mjs');
  ok('mcp-server.mjs 随包发出', fs.existsSync(mcpFile));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package', 'package.json'), 'utf8'));
  ok('两个 bin 都在包里', !!(pkgJson.bin && pkgJson.bin.agentacta && pkgJson.bin['agentacta-mcp']),
    Object.keys(pkgJson.bin || {}).join(' / '));
  // 真跑一遍（用的是本冒烟的隔离 profile，里面 junction 了真机 .claude/projects）：
  // 只查「进程起得来 + tools/list 回得出七个工具」，功能断言在 test/mcp-test.mjs。
  const mcp = await mcpProbe(mcpFile);
  ok('MCP 握手 + tools/list（解包那份）', mcp.hit, mcp.note);

  // ---- 版本指纹链路（升级后旧进程占端口那一类事故的护栏，见 server 里 BUILD 的注释）----
  const ver = JSON.parse((await get('/api/version')).body);
  ok('/api/version', ver.ok === true && /^[0-9a-f]{12}$/.test(ver.build || ''), '版本 ' + ver.version + ' / 指纹 ' + ver.build);
  // R32 解析器自检：结果文件跟着 HOME 走，而这里跑在**隔离 profile** 上 —— 所以「还没跑过」才是对的答法。
  // 这条盯两件事：解包那份**有这条路由**（漏了会是 404，页面弹层直接红条），且没跑过时答得诚实
  // （ok:false + hint + 自报当前指纹）。放在这段是因为要比 ver.build —— 上面那些接口断言跑在它之前。
  const sf = JSON.parse((await get('/api/selftest')).body);
  ok('/api/selftest', sf.ok === false && /还没跑过/.test(String(sf.error)) && sf.hint === 'node test/selftest.mjs'
    && sf.server && sf.server.build === ver.build && sf.sameBuild === undefined,
    '隔离 profile 下 ok:false（' + sf.error + '）/ 文件 ' + sf.file);
  // 页面里的 meta 必须**真的被换成了指纹**。只测「接口在」没用：注入漏了页面照样跑，
  // 只是永远显示「本页没有版本标记」，而那正是我们最需要它准确的那条提示。
  const metaTag = (page.body.match(/<meta name="agent-log-build" content="([^"]*)">/) || [])[1];
  ok('页面已注入指纹', metaTag === ver.build, metaTag === '__AGENT_LOG_BUILD__' ? '仍是占位符（没注入）' : String(metaTag));
  // R25 批 0 的第二枚指纹：页面文件（html + page/*.js|css）改过、服务端脚本没改时，BUILD 不变 ——
  // 只看第一枚指纹的话「新页面文件配旧服务」这条会静默漏掉。两个 meta 都要真被注入、且对得上接口自报。
  ok('/api/version 自报 pageBuild', /^[0-9a-f]{12}$/.test(ver.pageBuild || ''), String(ver.pageBuild));
  const metaPageTag = (page.body.match(/<meta name="agent-acta-page-build" content="([^"]*)">/) || [])[1];
  ok('页面已注入 pageBuild 指纹', metaPageTag === ver.pageBuild,
    metaPageTag === '__AGENT_LOG_PAGE_BUILD__' ? '仍是占位符（没注入）' : String(metaPageTag));
  // 占位符在**包里的页面文件**上只能出现一次：服务端是全文替换，多写一处就会被一起换掉，
  // 比对逻辑永远判「不一致」（第一版就栽在这）。要读磁盘上的文件，不能读发出去的 HTML —— 那边已经被换掉了。
  const tokCount = (pageFile.match(/__AGENT_LOG_BUILD__/g) || []).length;
  ok('页面里占位符唯一', tokCount === 1, tokCount + ' 处');
  const ptokCount = (pageFile.match(/__AGENT_LOG_PAGE_BUILD__/g) || []).length;
  ok('pageBuild 占位符唯一', ptokCount === 1, ptokCount + ' 处');
  // 页面文件本身也在包里（package.json 的 files 漏了 "page/" 时，这一条与上面的 /page/ 资源一起红）
  const pkgPageFiles = fs.existsSync(pageDirInPkg) ? fs.readdirSync(pageDirInPkg).filter(f => /\.(js|css)$/.test(f)) : [];
  const refFiles = [...new Set(pageRefs.map(u => u.replace('/page/', '')))];
  const absent = refFiles.filter(f => !pkgPageFiles.includes(f));
  ok('page/ 目录随包发出', refFiles.length > 0 && absent.length === 0,
    pkgPageFiles.length + ' 个文件' + (absent.length ? ' 缺: ' + absent.join(',') : ''));
  ok('页面禁缓存', /cache-control:\s*no-store/i.test(page.head || ''), page.head || '');
  // /page/ 与页面本体同纪律：no-store（组件文件开发期高频变更，缓存住 = 量的不是新版）
  const jsHead = (await get(pageRefs.find(u => /\.js$/.test(u)) || '/page/shared.js')).head;
  ok('/page/ 资源禁缓存', /cache-control:\s*no-store/i.test(jsHead), jsHead.split('\n').filter(l => /cache-control/i.test(l)).join('') || '(无)');
} finally {
  try { await get('/api/shutdown'); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (fail) console.log('  （临时目录保留：' + work + '）');
  else { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 包能跑、接口与静态资源齐全');
process.exit(fail ? 1 : 0);
