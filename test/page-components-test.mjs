// R25「页面组件化」结构契约哨兵（批 0 建好，批批复用）。
//
//   node page-components-test.mjs
//
// 页面拆多文件之后，一类错在浏览器里**完全无声**（prod Vue 无警告）：
//   · 两个经典 script 顶层声明同名 → 共享同一个全局词法作用域 → 整页 SyntaxError（白屏）
//     —— 单文件内部的重名由 page-syntax 的编译兜住，跨文件的只有这里能拦；
//   · 组件 name / app.component 注册名撞了 → 静默覆盖，谁赢看加载顺序；
//   · 文件没被 html 引用 → 代码白写，页面根本看不见它；
//   · 模板搬进反引号字符串时混进 `${` → 变成 JS 插值（轻则渲染错，重则加载即抛）。
//
// 批 0 只有 page/shared.js（唯一的非组件文件），组件相关的检查对 0 个文件空转 ——
// 但机器已经架好，批 1 加文件就自动生效。底部 fixture 自测证明这些检查**真的会红**，
// 不是空转的摆设（没自测的检查 = 没写）。
//
// 契约（与 page/shared.js 头部注释、page-check.mjs 三处一致，改契约要同步改）：
//   · 组件文件的形态：顶层恰好一处 `AACTA.<ID> = { name: 'aa-…', template: \`…\`, setup() { … } }`
//   · name 一律 `aa-` 前缀（全局注册防撞 + 检查器识别锚点）
//   · page/*.js 的顶层声明一律**顶格**（不缩进）—— 检查器靠顶格正则收名字，缩进的一律漏收
//   · 除 shared.js 外，page/*.js 都是组件文件（真有第三种文件时改这里并写明理由）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 服务端源码 = 入口 + core/*.mjs（I11 Step 1 起服务侧拆进了 core/）。别自己拼，见 lib/server-src.mjs。
import { serviceSource } from './lib/server-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const PAGE = path.join(ROOT, 'agent-acta-page.html');

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

// ---------------- 检查器本体（纯函数，好喂 fixture） ----------------
// 顶格声明收集：const/let/var/function/class（含 async function）与顶格解构。
// 只认顶格是**故意的**：缩进声明必在函数里，跨文件不可能撞；少收只会更严，不会放走。
function collectTopDecls(src) {
  const out = [];
  for (const line of src.split('\n')) {
    let m = line.match(/^(?:async\s+)?(const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[2], kind: m[1] }); continue; }
    m = line.match(/^(const|let|var)\s*\{([^}]*)\}/);
    if (m) { for (const p of m[2].replace(/[:=][^,]*/g, ' ').split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) out.push({ name: p, kind: m[1] }); continue; }
    m = line.match(/^(const|let|var)\s*\[([^\]]*)\]/);
    if (m) for (const p of m[2].split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) out.push({ name: p, kind: m[1] });
  }
  return out;
}

// 读一个反引号模板字面量：src[fromIdx] 必须是 '`'，返回 {text, end}（end = 收尾反引号的索引）。
// 不处理 `${}` 嵌套 —— 契约就禁止模板里出现 `${`，出现了由 check 3 单独报（这里只管找收尾）。
function readTemplate(src, fromIdx) {
  if (src[fromIdx] !== '`') return null;
  let i = fromIdx + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '`') return { text: src.slice(fromIdx + 1, i), end: i };
    i++;
  }
  return null;
}

// audit(universe) → 问题字符串数组（空 = 全过）。
// universe = { html, pageFiles: [{f, src}], sharedJs }
function audit(u) {
  const problems = [];
  const comps = u.pageFiles.filter(x => x.f !== 'shared.js');

  // ---- 1. 跨来源顶层词法重名 ----
  const sources = [{ label: 'SHARED_JS 注入段', src: u.sharedJs }];
  [...u.html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .forEach((m, i) => sources.push({ label: `html 内联 #${i + 1}`, src: m[1] }));
  for (const x of u.pageFiles) sources.push({ label: 'page/' + x.f, src: x.src });
  const byName = new Map();
  for (const s of sources) for (const d of collectTopDecls(s.src)) {
    if (!byName.has(d.name)) byName.set(d.name, []);
    byName.get(d.name).push({ ...d, label: s.label });
  }
  for (const [name, ds] of byName) {
    // const/let/class（词法）撞任何来源的任何声明 = SyntaxError；两个 var/function 之间 JS 容许（后写覆盖），不报。
    const lex = ds.filter(d => d.kind === 'const' || d.kind === 'let' || d.kind === 'class');
    if (!lex.length) continue;
    const labels = new Set(ds.map(d => d.label));
    if (labels.size > 1)
      problems.push('顶层重名「' + name + '」：' + ds.map(d => d.label + '(' + d.kind + ')').join(' × ') + ' —— 经典 script 共享词法作用域，页面会整页 SyntaxError');
  }

  // ---- 2. 组件契约：恰一处 AACTA 赋值、name 前缀、名字不重复 ----
  const names = [];
  for (const x of comps) {
    const asg = [...x.src.matchAll(/^AACTA\.[A-Za-z_$][\w$]*\s*=\s*\{/gm)];
    if (asg.length !== 1) {
      problems.push('page/' + x.f + '：顶层 `AACTA.<ID> = {` 出现 ' + asg.length + ' 处（契约：恰好 1 处）');
      continue;
    }
    const nm = x.src.match(/name:\s*['"]([^'"]+)['"]/);
    if (!nm) { problems.push('page/' + x.f + '：找不到 name: \'aa-…\' 字段'); continue; }
    if (!nm[1].startsWith('aa-')) problems.push('page/' + x.f + '：组件名 "' + nm[1] + '" 没有 aa- 前缀');
    names.push({ f: x.f, name: nm[1] });
  }
  const dup = names.map(n => n.name).filter((n, i, a) => a.indexOf(n) !== i);
  if (dup.length) problems.push('组件名重复：' + [...new Set(dup)].join(', ') + '（app.component 重复注册是静默覆盖）');

  // ---- 3. 模板反引号里混进 ${ ----
  for (const x of comps) {
    const ti = x.src.search(/\btemplate:\s*`/);
    if (ti < 0) { if (x.src.match(/^AACTA\./m)) problems.push('page/' + x.f + '：找不到 template: \`…\`（字符串模板是方案 C 的形态）'); continue; }
    const t = readTemplate(x.src, x.src.indexOf('`', ti));
    if (!t) { problems.push('page/' + x.f + '：template 的反引号没有收尾'); continue; }
    const unesc = t.text.match(/(^|[^\\])\$\{/);
    if (unesc) problems.push('page/' + x.f + '：template 里出现未转义的 `${` —— 会变成 JS 插值（要写字面量请用 \\${ 或拼接）');
  }

  // ---- 4. 文件被 html 引用 / 组件名被用作标签 ----
  const refs = new Set([...u.html.matchAll(/\bsrc="\/page\/([^"]+)"/g)].map(m => m[1]));
  for (const x of u.pageFiles)
    if (!refs.has(x.f)) problems.push('page/' + x.f + ' 没有被 html 的 <script src="/page/…"> 引用 —— 代码白写');
  const allText = u.html + '\n' + comps.map(x => x.src).join('\n');
  for (const n of names)
    if (!new RegExp('<' + n.name + '[\\s/>]').test(allText))
      problems.push('组件 ' + n.name + '（page/' + n.f + '）在 html ∪ 组件模板里没有标签使用点 —— 注册了也没人渲染');

  // ---- 5. app.component 注册名：不重复、且对得上组件文件 ----
  const regs = [];
  for (const s of [{ label: 'html', src: u.html }, ...u.pageFiles.map(x => ({ label: 'page/' + x.f, src: x.src }))])
    for (const m of s.src.matchAll(/app\.component\(\s*['"]([^'"]+)['"]/g)) regs.push({ name: m[1], label: s.label });
  const rdup = regs.map(r => r.name).filter((n, i, a) => a.indexOf(n) !== i);
  if (rdup.length) problems.push('app.component 重复注册：' + [...new Set(rdup)].join(', '));
  for (const r of regs)
    if (!names.some(n => n.name === r.name))
      problems.push('app.component(\'' + r.name + '\')（' + r.label + '）找不到同名组件文件 —— 注册到 undefined 是 prod 静默空白');

  return problems;
}

// ---------------- 真文件 ----------------
const html = fs.readFileSync(PAGE, 'utf8');
const serverSrc = serviceSource();
const mShared = serverSrc.match(/const SHARED_JS = `([\s\S]*?)`;\n/);
if (!mShared) { console.error('✗ 服务端找不到 SHARED_JS；先修 shared-snippet-test 里的同类断言'); process.exit(1); }
const sharedJs = eval('`' + mShared[1] + '`');

const pageDir = path.join(ROOT, 'page');
const pageFiles = fs.existsSync(pageDir)
  ? fs.readdirSync(pageDir).filter(f => f.endsWith('.js')).sort().map(f => ({ f, src: fs.readFileSync(path.join(pageDir, f), 'utf8') }))
  : [];
const comps = pageFiles.filter(x => x.f !== 'shared.js');

console.log('=== 1. 真实文件（html + page/*.js + SHARED_JS） ===');
const real = audit({ html, pageFiles, sharedJs });
ok('结构契约全过', real.length === 0,
  `扫了 ${pageFiles.length} 个 page/*.js（组件 ${comps.length} 个）`);
for (const p of real) console.log('      ✗ ' + p);

// ---------------- 2. fixture 自测：坏样本必须被抓到（不红 = 检查器失灵） ----------------
console.log('\n=== 2. fixture 自测（检查器真的会红） ===');
const FX_HTML = `<!doctype html><div id="app"></div>
<script src="/page/shared.js"></script>
<script>const app = {};</script>`;
const fxBase = { html: FX_HTML, sharedJs: 'const projNorm = p => String(p || "");' };

function fxCheck(name, universe, expectSubstr, wantClean = false) {
  const got = audit({ html: FX_HTML, sharedJs: fxBase.sharedJs, pageFiles: [], ...universe });
  if (wantClean) ok('fixture「' + name + '」不误报', got.length === 0, got.join(' ; '));
  else ok('fixture「' + name + '」被抓到', got.some(p => p.includes(expectSubstr)), got.join(' ; ') || '（没抓到！）');
}

// 跨文件词法重名（两个文件都顶格 const）
fxCheck('两文件重名 const', { pageFiles: [
  { f: 'a.js', src: 'const NAME = 1;\n' }, { f: 'b.js', src: 'const NAME = 2;\n' },
] }, '顶层重名「NAME」');
// var × const 跨来源也算撞（JS 规则如此）
fxCheck('var × const 跨来源', { pageFiles: [
  { f: 'a.js', src: 'var NAME = 1;\n' }, { f: 'b.js', src: 'const NAME = 2;\n' },
] }, '顶层重名「NAME」');
// html 内联段 × page/*.js
fxCheck('html 段 × page 文件重名', { pageFiles: [
  { f: 'a.js', src: 'const app = {};\n' },
] }, '顶层重名「app」');
// 组件名没前缀
fxCheck('组件名缺 aa- 前缀', { pageFiles: [
  { f: 'x.js', src: "AACTA.X = { name: 'log-card', template: `<div>x</div>`, setup() { return {}; } };\n" },
] }, '没有 aa- 前缀');
// 组件名重复
fxCheck('组件名重复', { pageFiles: [
  { f: 'x.js', src: "AACTA.X = { name: 'aa-card', template: `<div>x</div>`, setup() { return {}; } };\n" },
  { f: 'y.js', src: "AACTA.Y = { name: 'aa-card', template: `<div>y</div>`, setup() { return {}; } };\n" },
] }, '组件名重复');
// 模板里混进 ${
fxCheck('template 里有未转义 ${', { pageFiles: [
  { f: 'x.js', src: 'AACTA.X = { name: \'aa-card\', template: `<div>${x}</div>`, setup() { return {}; } };\n' },
] }, '未转义的');
// 文件没被引用
fxCheck('文件没被 html 引用', { pageFiles: [
  { f: 'orphan.js', src: "AACTA.X = { name: 'aa-x', template: `<aa-x/>`, setup() { return {}; } };\n" },
] }, '没有被 html 的');
// 注册名对不上组件文件
fxCheck('app.component 注册名对不上', { pageFiles: [
  { f: 'x.js', src: "AACTA.X = { name: 'aa-x', template: `<div>x</div>`, setup() { return {}; } };\n" },
], html: '<div><aa-x></aa-x></div>\n<script src="/page/x.js"></script>\n<script>app.component("aa-nope", {});</script>' }, '找不到同名组件文件');
// 干净组件：一处 AACTA、aa- 前缀、模板无 ${、被引用、有使用点（含自闭合形态）、注册对得上 —— 必须零问题
fxCheck('干净组件（不误报）', { pageFiles: [
  { f: 'x.js', src: "AACTA.X = { name: 'aa-x', template: `<div>x</div>`, setup() { return {}; } };\n" },
], html: '<div><aa-x/></div>\n<script src="/page/x.js"></script>\n<script>app.component("aa-x", AACTA.X);</script>' }, '', true);

console.log(`\n${bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过'} —— R25 结构契约成立（跨文件重名 / 组件名 / 模板 ${'`'} 扫描 / 引用与使用点）`);
process.exit(bad ? 1 : 0);
