// I11 批 2 的「面板递送」回归哨兵：入口 HTML + 静态资产的引用改写。
//
//   node test/plugin-delivery-test.mjs
// 注意它**会 import `plugin/plugin.mjs`**（core 因此被加载成 lib 模式）—— 与 test/cli-behavior-guard.mjs
// 的 [5] 同一姿势，那边已有「零副作用」门守着：不起服务、不 listen、不碰用户数据目录。
//
// 为什么要有它：宿主前端在 dsh-app://app 下**只把 /api/* 代理到 webServer**，面板里那 31 处
// `/page/…`、`/vendor/…` 绝对引用在 iframe 里一律到不了（curl 打宿主 http 口却是 200，容易骗人）。
// 插件壳的办法是「入口直接递 HTML + 把引用翻译成 /api/agent-acta/asset?p=…」。
// 这类改写的失效方式很难看：漏掉一种引用形状就是**白屏或图标全空**，而且没有报错，
// 所以这里守着三件事 —— ① 该改的（含运行时拼接）一处不漏；② 改写产物每一条真的打得开；
// ③ 不该改的（注释与报错文案里的路径字样）保持原样。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteRefs, assetTarget, ASSET_PATH } from '../plugin/plugin.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .filter(e => !e.name.startsWith('.'))
  .flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.relative(ROOT, path.join(dir, e.name)).replace(/\\/g, '/')]);

const TEXT_EXT = /\.(js|css|html)$/;
const assets = [...walk(path.join(ROOT, 'page')), ...walk(path.join(ROOT, 'vendor'))];
const html = fs.readFileSync(path.join(ROOT, 'agent-acta-page.html'), 'utf8');
const REFS = /(["'])\/(page|vendor)\//g;

console.log('\n[1] 改写覆盖：源文件里每一处「引号紧跟的 /page/ 或 /vendor/」都被翻译掉');
{
  const before = (html.match(REFS) || []).length;
  const after = (rewriteRefs(html).match(REFS) || []).length;
  ok('主 HTML 确实有绝对引用可改（防空判据）', before > 0, before + ' 处');
  ok('改写之后主 HTML 里不再残留任何 /page/、/vendor/ 引用', after === 0, '残留 ' + after + ' 处');

  // 组件与样式里也有（page/shared.js 的 '/vendor/svg/' + name 是运行时拼出来的，最容易漏的一类）
  const perFile = {};
  for (const rel of assets.filter(r => TEXT_EXT.test(r))) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const n = (src.match(REFS) || []).length;
    if (!n) continue;
    perFile[rel] = [(src.match(REFS) || []).length, (rewriteRefs(src).match(REFS) || []).length];
  }
  ok('资产文本里的引用也全部改完', Object.values(perFile).every(([, left]) => left === 0),
    Object.entries(perFile).map(([f, [a, b]]) => f + ' ' + a + '→' + b).join(' ; ') || '（无引用）');
  ok('page/shared.js 在名单里（它带运行时拼接的图标前缀）', !!perFile['page/shared.js'],
    perFile['page/shared.js'] ? perFile['page/shared.js'][0] + ' 处' : '没扫到 —— 要么改了写法要么扫描漏了');
}

console.log('\n[2] 改写产物必须真的可达：每条 ?p= 都要过资产路由那道白名单');
{
  const urls = [...rewriteRefs(html).matchAll(/["']\/api\/agent-acta\/asset\?p=([^"'\s]+)/g)].map(m => m[1]);
  const targets = urls.map(p => assetTarget({ url: ASSET_PATH + '?p=' + p }));
  ok('主 HTML 改写后产出 ' + urls.length + ' 条资产 URL（不是 0）', urls.length > 0);
  ok('每一条都能被 assetTarget 收下（文件名里有空格/#/未编码字符就会在这里红）',
    urls.length > 0 && targets.every(Boolean), targets.map((t, i) => t ? '' : urls[i]).filter(Boolean).join(' '));
  ok('每一条 ?p= 都对应盘上真实文件', urls.every(p => fs.existsSync(path.join(ROOT, p))), urls.filter(p => !fs.existsSync(path.join(ROOT, p))).join(' '));

  // 组件里运行时拼出来的图标前缀：改写后拼出来的 URL 也要落在白名单内
  const shared = fs.readFileSync(path.join(ROOT, 'page', 'shared.js'), 'utf8');
  const iconPre = [...rewriteRefs(shared).matchAll(/["'](\/api\/agent-acta\/asset\?p=vendor\/svg\/)[^"']*/g)].map(m => m[1]);
  ok('运行时拼接的图标前缀改写后仍合法（assetTarget 收得下）',
    iconPre.length > 0 && iconPre.every(p => assetTarget({ url: p + 'claude.svg' }) === '/vendor/svg/claude.svg'), iconPre.join(' '));
}

console.log('\n[3] 不该动的没动（改写只在引号后面那一处）');
{
  const out = rewriteRefs(html);
  ok('注释/文案里的路径字样保持原样（不随改写漂移）',
    out.includes('页面缺少 /page/shared.js') && out.includes('// /page/shared.js 没到'),
    '这两处不是 URL，改了就等于往文案里塞新路径');
  ok('非文本资产（svg）改写是 no-op',
    assets.filter(r => r.endsWith('.svg')).every(r => {
      const s = fs.readFileSync(path.join(ROOT, r), 'utf8');
      return rewriteRefs(s) === s;
    }));
  ok('改写没改变正文字节数以外的东西：长度只增不减', out.length >= html.length);
}

console.log('\n[4] 资产路由那道白名单：真文件全放了，怪形状全挡掉');
{
  const rejected = ['../core/service.mjs', '/page/x.js', 'page/../../agent-acta-server.mjs', '', 'vendors/x.js',
    'core/service.mjs', 'page/x.js?raw=1', 'page//x.js', 'PAGE/x.js', 'page/%2e%2e/x'];
  ok('盘上 ' + assets.length + ' 个资产路径全部通过白名单',
    assets.every(r => assetTarget({ url: ASSET_PATH + '?p=' + r }) === '/' + r),
    assets.filter(r => assetTarget({ url: ASSET_PATH + '?p=' + r }) !== '/' + r).slice(0, 4).join(' '));
  ok('穿越与怪形状一律挡掉', rejected.every(p => assetTarget({ url: ASSET_PATH + '?p=' + encodeURIComponent(p) }) === null),
    rejected.filter(p => assetTarget({ url: ASSET_PATH + '?p=' + encodeURIComponent(p) }) !== null).join(' '));
  ok('缺 p 参数时也是挡（不是当成 /）', assetTarget({ url: ASSET_PATH }) === null);
}

console.log('\n[5] 客户端垫片的形状（这条坏了不是「面板不出现」，是**整个 DSH 起不来**）');
{
  const client = fs.readFileSync(path.join(ROOT, 'plugin', 'client.js'), 'utf8');
  // 宿主把插件 client **原样字符串拼接**成普通 <script>（不打包、不是 ESM）：顶层 import/export 会让
  // combo 脚本抛 `Cannot use import statement outside a module`，宿主重试后报 web boot 失败并弹「应用无法启动」。
  const topESM = client.split('\n').filter(l => /^[ \t]*(import|export)[ \t]/.test(l));
  ok('client.js 没有顶层 import/export', topESM.length === 0, topESM.slice(0, 2).join(' | '));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  ok('client.js 是 window.__ModuleLoader__.load({ id: 包名 }) 那个形状',
    /window\.__ModuleLoader__\.load\(\{/.test(client) && client.includes("id: '" + pkg.name + "'"));
  ok('load 的 id 与包名相等（不等就静默不加载）', new RegExp("id:\\s*['\"]" + pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "['\"]").test(client), pkg.name);
  ok('bundle patch 的 name 也是包名（id 是短名，两回事）',
    fs.readFileSync(path.join(ROOT, 'plugin', 'cordis.patch.yml'), 'utf8').includes("name: '" + pkg.name + "'"));
  // inject 要覆盖所有被注册槽位的宿主包：sidebar/layout（面板）+ chat/conversation（R34 两个分析入口）。
  const needInject = [
    '@deepseek-ai/dsh-client-ui-sidebar', '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-chat', '@deepseek-ai/dsh-client-ui-conversation',
  ];
  const inject = pkg.dsh.client.inject || [];
  ok('装载契约三字段齐：exports["."] / dsh.bundle.patch / dsh.client.inject（4 个宿主包）',
    pkg.exports['.'] === './plugin/plugin.mjs' && !!pkg.dsh.bundle.patch
      && inject.length === needInject.length && needInject.every(n => inject.includes(n)),
    inject.join(' '));
  ok('入口两条危险文件在 client.js 里没被写死成 http 绝对地址（跨源会被拦）',
    !/["']http:\/\/127\.0\.0\.1:/.test(client));
}

console.log(bad ? '\n❌ 面板递送守卫：' + bad + ' 条红' : '\n✅ 面板递送守卫：引用改写 / 可达性 / 白名单 / 垫片形状 四类不变式成立');
process.exit(bad ? 1 : 0);
