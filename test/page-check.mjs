// 页面模板 ↔ 可用面的**静态一致性**检查 —— 这是 page-syntax.mjs 管不到的那一半。
//
// 为什么需要：页面加载的是 vue.global.prod.js，而 **prod 版 Vue 不打印任何警告**。于是
//   · 模板里写了 `{{ foo }}` 但 foo 没进 setup() 的 return；
//   · 用了没注册的组件
// 这两种错在浏览器里**一点声音都没有**，只是那一块空白。**控制台干净 ≠ 没问题** ——
// 静态比对是唯一能在命令行里拦住它的办法。（另一半证据来自真浏览器量 DOM：该渲染的渲染出来没有。）
//
//   node page-check.mjs                    # 默认查 ../agent-acta-page.html
//   node page-check.mjs <别的.html>
//
// 检查：
//   1) 每段内联 <script> 用 new vm.Script 编译（只编译不执行，所以不需要 Vue / DOM 这些浏览器全局）
//   2) 抠出根 setup() 结尾 return {...} 的键
//   3) 扫根模板里所有 {{ }} 与指令绑定表达式的**根标识符**，确认都在 (2) 里
//   4) return 里的**裸名**（`fmtN,` 这种）必须有处可寻：html 内任意深度的声明，或 page/*.js 的顶层声明
//   5) R25 组件文件：按机器可定位契约抠出 template / props / inject / setup return，
//      对「props ∪ inject ∪ return ∪ v-for 变量 ∪ JS 内建/全局组件」跑同一套检查。
//
// 检查 3 与检查 5 的「脸」是**同一套规则**：模板只认 setup() return 的键（prod Vue 的
// _ctx 对未知名字返回 undefined，不查全局）。把 page/*.js 的顶层名加进去会放过「从 return 里删掉但
// 模板还在用」这种错 —— 那就把唯一能拦它的检查放走了。（page 名由检查 4 从另一头兜住。）
//
// R25 组件契约（改契约要同步改 page/shared.js 头部注释与 page-components-test.mjs）：
//   · 组件文件顶层恰好一处 `AACTA.<ID> = { name: 'aa-…', template: \`…\`, props, inject, setup() {…} }`
//   · setup 的 return 是对象字面量且是函数体里**最后一个**顶层 return
//   · page/*.js 顶层声明一律顶格（不缩进）
//
// 实测踩到、已经排除的假阳性（都别再加回去）：
//   · v-for 的循环变量、#slot 的解构、**内联箭头函数的形参**（既有代码里的 @change="v => toggleAgentUI(name, v)"）
//   · **对象字面量的键**（:class="{active: …}" 里的 active 不是变量引用）
//   · Vue 内建（$event / $index）、JS 内建与全局、el-* / El* 全局组件
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.join(here, '..', 'agent-acta-page.html');
const html = fs.readFileSync(file, 'utf8');

// page/*.js：检查 4/5 要用的「另一张脸」—— 顶层声明名（页面靠 <script src> 看见它们）。
// 只认**顶格**的声明（这批文件的风格约束：顶层不缩进），嵌套的一律不算 —— 少收几个名只会
// 让检查更严，不会放走错。（shared.js 的头部注释写明了这条风格约束。）
const pageDir = path.join(path.dirname(file), 'page');
const pageFiles = fs.existsSync(pageDir) ? fs.readdirSync(pageDir).filter(f => f.endsWith('.js')).sort().map(f => ({ f, src: fs.readFileSync(path.join(pageDir, f), 'utf8') })) : [];
const pageTopNames = new Set();
for (const x of pageFiles) {
  for (const line of x.src.split('\n')) {
    const m = line.match(/^(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/);
    if (m) pageTopNames.add(m[1]);
    // 顶格解构：const { a, b } = … / const [a, b] = …
    const d = line.match(/^(?:const|let|var)\s*[{[]([^}\]]*)[}\]]\s*=/);
    if (d) for (const p of d[1].replace(/[:=][^,]*/g, ' ').split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) pageTopNames.add(p);
  }
}

// SHARED_JS 注入的三个函数（projNorm / projKey / rangeDayStart）也是这套全局的一部分，
// 但它们由服务端注入到**根 script** 里，页面文件里只有占位符，读不到实现；template 那边同样看不见，
// 所以这里不需要单独收它们（曾收过一份给组件模板放水，已按实测结果撤掉，见检查 5 的注释）。

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

// ---------- 共用：模板标识符扫描（根与组件同一套） ----------
const BROWSER_GLOBALS = ['Vue', 'ElementPlus', 'ElementPlusIconsVue', 'AACTA', 'window', 'document', 'console',
  'navigator', 'location', 'localStorage', 'sessionStorage', 'fetch', 'EventSource', 'requestAnimationFrame',
  'getComputedStyle', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Intl', 'structuredClone'];
const GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), ...BROWSER_GLOBALS]);

function collectLocals(tpl) {
  const locals = new Set(['$event', '$index', '$slots', '$attrs', '$refs', '$emit', '$props',
    'true', 'false', 'null', 'undefined', 'in', 'of', 'typeof', 'new', 'void', 'instanceof', 'delete']);
  for (const f of tpl.matchAll(/v-for\s*=\s*"([^"]*)"/g)) {
    const lhs = f[1].split(/\s+in\s+|\s+of\s+/)[0] || '';
    for (const p of lhs.replace(/[(){}[\]]/g, ' ').split(/[\s,]+/)) if (p) locals.add(p.trim());
  }
  for (const f of tpl.matchAll(/#\w+\s*=\s*"([^"]*)"/g)) {
    for (const p of f[1].replace(/[{}]/g, ' ').split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) locals.add(p);
  }
  return locals;
}
function collectExprs(tpl, locals) {
  const exprs = [];
  for (const f of tpl.matchAll(/\{\{([\s\S]*?)\}\}/g)) exprs.push(f[1]);
  for (const f of tpl.matchAll(/\s(?::|v-bind:|@|v-on:|v-if|v-else-if|v-show|v-model|v-for|v-html|v-text)[\w.:-]*\s*=\s*"([^"]*)"/g)) exprs.push(f[1]);
  // 内联箭头函数的**形参**也是局部的（不收集会把 v 报成缺失）
  for (const e of exprs) for (const f of e.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) locals.add(f[1]);
  return exprs;
}
// 返回缺失标识符 Map（名字 → 出现次数）
function scanTemplate(tpl, face) {
  const locals = collectLocals(tpl);
  const exprs = collectExprs(tpl, locals);
  const missing = new Map();
  for (const e of exprs) {
    const cleaned = e
      .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, ' ')
      // 去掉**对象字面量的键**（:class="{active: …}"）；副作用是三元的 `? a : b` 里 a 也会被抹掉 ——
      // 只会漏报、不会误报，可以接受。
      .replace(/([A-Za-z_$][\w$]*)\s*:/g, ' ');
    for (const m of cleaned.matchAll(/(^|[^.\w$'"])([A-Za-z_$][\w$]*)/g)) {
      const id = m[2];
      if (locals.has(id) || face.has(id) || GLOBALS.has(id)) continue;
      if (/^(el|El)[A-Z]/.test(id)) continue;                 // 全局组件
      missing.set(id, (missing.get(id) || 0) + 1);
    }
  }
  return { missing, exprCount: exprs.length };
}

// ---------- 共用：字符串/字符级扫描（组件文件抠 template / props / setup 用） ----------
// 跳到字符串或模板字面量的收尾，返回收尾引号索引；处理 \\ 转义与模板里的 ${} 嵌套。
function skipString(src, i) {
  const q = src[i];
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === q) return i;
    if (q === '`' && src[i] === '$' && src[i + 1] === '{') i = matchBracket(src, i + 1);   // ${ … }
    if (i < 0) return -1;
  }
  return -1;
}
function skipComment(src, i) {
  if (src[i + 1] === '/') { const j = src.indexOf('\n', i); return j < 0 ? src.length : j; }
  const j = src.indexOf('*/', i);
  return j < 0 ? src.length : j + 1;
}
function skipRegex(src, i) {   // i 在开头的 '/'
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === '[') { while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } continue; }
    if (src[i] === '/') { i++; while (/[a-z]/i.test(src[i] || '')) i++; return i - 1; }
    if (src[i] === '\n') return i;   // 跨行必不是正则，别吃过头
  }
  return src.length;
}
// 与 src[openIdx] 的括号配对的收尾索引（skip 字符串/模板/注释/正则字面量）。
function matchBracket(src, openIdx) {
  const open = src[openIdx], close = { '{': '}', '(': ')', '[': ']' }[open];
  let d = 0, prev = '';
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = skipComment(src, i); continue; }
    if (c === '/' && src[i + 1] === '*') { i = skipComment(src, i); continue; }
    if (c === '"' || c === "'" || c === '`') { i = skipString(src, i); if (i < 0) return -1; prev = c; continue; }
    // '/' 前面是标识符/右括号 → 除号；否则按正则字面量跳（对 `a / b` 与 `split(/x/)` 都对）
    if (c === '/' && !/[\w$)\]]/.test(prev)) { i = skipRegex(src, i); prev = '/'; continue; }
    if (c === open) d++;
    else if (c === close) { d--; if (d === 0) return i; }
    if (!/\s/.test(c)) prev = c;
  }
  return -1;
}
// setup 函数体里**最后一个顶层 return {** 的 '{' 索引（-1 = 没有）。顶层 = 不在任何嵌套块里。
function lastTopReturnBrace(src, from, to) {
  let last = -1, d = 0, prev = '';
  for (let i = from; i < to; i++) {
    const c = src[i];
    if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { i = skipComment(src, i); continue; }
    if (c === '"' || c === "'" || c === '`') { i = skipString(src, i); if (i < 0) break; prev = c; continue; }
    if (c === '/' && !/[\w$)\]]/.test(prev)) { i = skipRegex(src, i); prev = '/'; continue; }
    if (c === '{' || c === '(' || c === '[') d++;
    else if (c === '}' || c === ')' || c === ']') d--;
    else if (d === 0 && c === 'r' && src.startsWith('return', i) && !/[\w$.]/.test(src[i - 1] || ' ')) {
      const j = i + 6; let k = j;
      while (/\s/.test(src[k])) k++;
      if (src[k] === '{') last = k;
      i = j - 1; continue;
    }
    if (!/\s/.test(c)) prev = c;
  }
  return last;
}

// ---------- 共用：setup return 键（`key: value` 与裸名两种写法，按顶层逗号切） ----------
const stripComments = s => s.replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"`])\/\/[^\n]*/g, '$1');
function splitTop(s) {
  const out = []; let d = 0, cur = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q && s[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; cur += c; continue; }
    if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) d--;
    if (c === ',' && d === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
const isBareName = t => /^[A-Za-z_$][\w$]*$/.test(t);

// ---------- 1. 内联脚本编译（内联 = 没有 src 的 <script>；带 src 的是 vendor） ----------
console.log('=== 1. 内联 <script> 编译 ===');
const scripts = [];
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (/\bsrc\s*=/.test(m[1] || '')) continue;
  scripts.push({ code: m[2], at: html.slice(0, m.index).split('\n').length });
}
ok('找到内联脚本', scripts.length > 0, `${scripts.length} 个（行 ${scripts.map(s => s.at).join(', ')}）`);
scripts.forEach((s, i) => {
  try { new vm.Script(s.code, { filename: `${file}:inline#${i + 1}` }); ok(`内联 #${i + 1}（L${s.at}）编译通过`, true, `${s.code.split('\n').length} 行`); }
  catch (e) { ok(`内联 #${i + 1}（L${s.at}）编译通过`, false, e.message); }
});

// ---------- 2. 根 setup() return 的键 ----------
console.log('\n=== 2. 根 setup() return 的键 ===');
const ri = html.lastIndexOf('\n    return {');
if (ri < 0) { ok('定位 return {', false); process.exit(1); }
let depth = 0, end = -1;
for (let i = html.indexOf('{', ri); i < html.length; i++) {
  if (html[i] === '{') depth++;
  else if (html[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
}
const returnSrc = html.slice(html.indexOf('{', ri) + 1, end);
const keys = new Set();
const bareKeys = [];
for (const seg of splitTop(stripComments(returnSrc))) {
  const t = seg.trim();
  if (!t || t.startsWith('...')) continue;
  const m = t.match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/);
  if (m) keys.add(m[1]);
  if (isBareName(t)) bareKeys.push(t);                 // 裸名：检查 4 用
}
ok('解析出 return 键', keys.size > 20, `${keys.size} 个`);

// ---------- 3. 根模板标识符 ⊆ return 键 ----------
console.log('\n=== 3. 根模板引用检查 ===');
const tplStart = html.indexOf('<div id="app"');
const tplEnd = html.indexOf('</div>', html.lastIndexOf('</el-config-provider>'));
const tpl = html.slice(tplStart, tplEnd > 0 ? tplEnd : html.indexOf('<script', tplStart));
const rootScan = scanTemplate(tpl, keys);
if (!rootScan.missing.size) ok(`根模板里没有「用了但不在 return 里」的标识符`, true, `扫了 ${rootScan.exprCount} 处表达式`);
else {
  ok('根模板里没有「用了但不在 return 里」的标识符', false, `${rootScan.missing.size} 个`);
  for (const [k, v] of [...rootScan.missing.entries()].sort((a, b) => b[1] - a[1])) console.log(`      ? ${k}  (${v} 处)`);
}

// ---------- 4. return 的裸名有处可寻（html 任意深度声明 ∪ page/*.js 顶层声明 ∪ 全局） ----------
// `key: value` 形式的键是现算的表达式，不查；裸名（`fmtN,` / `ElMessage,`）在 return 求值那一刻
// 必须是**在作用域里能找到的标识符**，否则整段 setup 抛 ReferenceError —— 白屏，且 prod Vue 无声。
console.log('\n=== 4. return 裸名可解析 ===');
const declNames = new Set();
for (const m of html.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) declNames.add(m[1]);
for (const m of html.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=/g))
  for (const p of m[1].replace(/[:=][^,]*/g, ' ').split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) declNames.add(p);
for (const m of html.matchAll(/\b(?:const|let|var)\s*\[([^\]]*)\]\s*=/g))
  for (const p of m[1].split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) declNames.add(p);

const unresolved = bareKeys.filter(n => !declNames.has(n) && !pageTopNames.has(n) && !GLOBALS.has(n));
if (!unresolved.length) ok('裸名都有处可寻（html 声明 / page/*.js 顶层 / 全局）', true,
  `${bareKeys.length} 个裸名，页面文件 ${pageFiles.length} 个（提供 ${pageTopNames.size} 个顶层名）`);
else {
  ok('裸名都有处可寻', false, `${unresolved.length} 个找不到定义`);
  for (const n of unresolved) console.log(`      ? ${n} —— 没在 html 里声明，也不在 ${pageFiles.map(x => 'page/' + x.f).join(' / ') || '(无 page/*.js)'} 顶层，更不是全局`);
}

// ---------- 5. R25 组件文件：契约抠键 + 模板标识符 ⊆ 可用面 ----------
// 组件模板与根模板**同一套规则**：只有 props / inject / setup return 里的键（外加 JS 内建与全局组件）看得见。
//
// ⚠ 这里**不能**把 page/*.js 顶层名、SHARED_JS 名放进来（第一版放进来过，是错的）：
//   实测（2026-09-21，Chrome + vue.global.prod.js 3.5.13）模板编译成 `with (_ctx)` 后，
//   `{{ typeof X }}` 的结果是 —— Math/Date/console → 命中；document/window/ElementPlus/Vue（window 属性）、
//   fmtN/copyRaw（shared.js 顶层 const）、pageBuild（根 script 顶层 const）→ **全是 undefined**。
//   也就是说组件文件能写 `fmtN(...)`（普通 JS 作用域），组件**模板**不能 —— 必须 return 出去。
//   放水放进来的直接后果：会话时间线弹层模板用了 fmtN 而 return 里没有 → 渲染期
//   「fmtN is not a function」，弹层点不开，而静态检查全绿。（shared.js 头部注释早就写着这条，
//   是检查器没照做。）下面检查 6 有对应的 fixture 钉住。
console.log('\n=== 5. 组件文件（page/*.js，除 shared.js） ===');
const compFiles = pageFiles.filter(x => x.f !== 'shared.js');
// 组件的「脸」= props ∪ inject ∪ setup return（∪ 组件自己的 name，模板里递归用得上）。
// 与检查 6 的 fixture 共用同一个函数 —— 免得自测证明的是另一套规则。
const componentFace = (c) => new Set([...c.props, ...c.inject, ...c.retKeys, c.name].filter(Boolean));

// 抠一个组件文件：返回 {name, tpl, props, inject, retKeys} 或 {err}
function parseComponent(src) {
  const asg = src.match(/^AACTA\.[A-Za-z_$][\w$]*\s*=\s*\{/m);
  if (!asg) return { err: '找不到顶层 `AACTA.<ID> = {`（契约见 page/shared.js 头部）' };
  const objOpen = src.indexOf('{', asg.index + asg[0].length - 1);
  const objEnd = matchBracket(src, objOpen);
  if (objEnd < 0) return { err: 'AACTA 对象字面量的括号不配对' };
  const body = src.slice(objOpen + 1, objEnd), off = objOpen + 1;

  const ti = body.search(/(?:^|[\s,])template\s*:\s*`/);
  let tpl = '';
  if (ti >= 0) {
    const bt = off + body.indexOf('`', ti);
    const c = skipString(src, bt);
    if (c < 0) return { err: 'template 的反引号没有收尾' };
    tpl = src.slice(bt + 1, c);
  }
  // props / inject：对象字面量（顶格键）或字符串数组两种形态
  const grab = (word) => {
    const m = body.search(new RegExp('(?:^|[\\s,])' + word + '\\s*:\\s*[\\[{]'));
    const out = [];
    if (m < 0) return out;
    const openIdx = off + m + body.slice(m).search(/[\[{]/);
    const closeIdx = matchBracket(src, openIdx);
    if (closeIdx < 0) return out;
    const inner = src.slice(openIdx + 1, closeIdx);
    if (src[openIdx] === '[') {
      for (const q of inner.matchAll(/['"]([^'"]+)['"]/g)) out.push(q[1]);
    } else {
      for (const seg of splitTop(stripComments(inner))) {
        const t = seg.trim();
        const k = t.match(/^['"]?([A-Za-z_$][\w$]*)['"]?\s*:/);
        if (k) out.push(k[1]);
      }
    }
    return out;
  };
  const props = grab('props'), inject = grab('inject');

  const sm = body.search(/(?:^|[\s,])setup\s*\(/);
  if (sm < 0) return { err: '找不到 setup（契约：setup(props, { emit }) { … return { … } }）' };
  const parenOpen = off + sm + body.slice(sm).indexOf('(');
  const parenEnd = matchBracket(src, parenOpen);
  if (parenEnd < 0) return { err: 'setup 参数表括号不配对' };
  let bo = parenEnd + 1;
  while (/\s/.test(src[bo])) bo++;
  if (src[bo] !== '{') return { err: 'setup 后面不是函数体 {' };
  const bodyEnd = matchBracket(src, bo);
  if (bodyEnd < 0) return { err: 'setup 函数体括号不配对' };
  const rb = lastTopReturnBrace(src, bo + 1, bodyEnd);
  if (rb < 0) return { err: 'setup 里找不到顶层 return {' };
  const retEnd = matchBracket(src, rb);
  const retKeys = new Set();
  for (const seg of splitTop(stripComments(src.slice(rb + 1, retEnd)))) {
    const t = seg.trim();
    if (!t || t.startsWith('...')) continue;
    const k = t.match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/);
    if (k) retKeys.add(k[1]);
  }
  const nm = src.match(/name:\s*['"]([^'"]+)['"]/);
  return { name: nm ? nm[1] : '', tpl, props, inject, retKeys };
}

if (!compFiles.length) {
  console.log('  ℹ 还没有组件文件（批 0 只有 shared.js）—— 检查器已就位，批 1 起自动生效；机器本身由 fixture 自测证明');
} else {
  for (const x of compFiles) {
    const c = parseComponent(x.src);
    if (c.err) { ok(`page/${x.f} 契约抠取`, false, c.err); continue; }
    const face = componentFace(c);
    const scan = scanTemplate(c.tpl, face);
    ok(`page/${x.f}（${c.name || 'name 缺失'}）模板标识符 ⊆ 可用面`, scan.missing.size === 0,
      `props ${c.props.length} / inject ${c.inject.length} / return ${c.retKeys.size}，扫了 ${scan.exprCount} 处表达式`);
    for (const [k, v] of scan.missing) console.log(`      ? ${k}  (${v} 处) —— 不在 props ∪ inject ∪ setup return ∪ JS 内建/全局组件里（模板看不见 page/*.js 的顶层名，要 return 出去）`);
  }
}

// ---------- 6. fixture 自测：抠键机器真的能用、真会红 ----------
// 检查器在批 0 对真文件空转，没有自测就等于没写 —— 下面用手搓的组件源码验证：
// 干净样本不误报；模板用了不在 props/return 里的名字必须被报出来。
console.log('\n=== 6. 组件检查器 fixture 自测 ===');
const FX_CLEAN = [
  'AACTA.Demo = {',
  "  name: 'aa-demo',",
  '  template: `<div><span v-for="r in rows" :key="r.k">{{ fmtN(r.n) }} {{ r.k }} <b v-if="loaded">✓</b></span></div>`,',
  '  props: { rows: { type: Array, default: () => [] }, loaded: Boolean },',
  "  inject: ['padLeft'],",
  '  setup(props, { emit }) {',
  '    const fmtN = n => String(n);',
  '    const { padLeft } = Vue.inject ? {} : {};',
  '    return { fmtN, padLeft };',
  '  }',
  '};',
].join('\n');
const fx1 = parseComponent(FX_CLEAN);
ok('fixture 干净组件：契约抠取成功', !fx1.err, fx1.err || `props ${fx1.props.length}(rows,loaded) / inject ${fx1.inject.length}(padLeft) / return ${fx1.retKeys.size}`);
ok('fixture 干净组件：props/inject/return 抠得对',
  !fx1.err && fx1.props.join(',') === 'rows,loaded' && fx1.inject.join(',') === 'padLeft' && [...fx1.retKeys].sort().join(',') === 'fmtN,padLeft',
  fx1.err || `props=[${fx1.props}] inject=[${fx1.inject}] return=[${[...fx1.retKeys]}]`);
const fx1scan = fx1.err ? { missing: new Map([['(抠取失败)', 1]]) } : scanTemplate(fx1.tpl, componentFace(fx1));
ok('fixture 干净组件：不误报（v-for 变量 r / props 键 / return 键都被认）', fx1scan.missing.size === 0,
  [...fx1scan.missing.keys()].join(',') || '扫了 ' + (fx1.err || fx1scan.exprCount) + ' 处表达式');

const FX_BAD = FX_CLEAN.replace('return { fmtN, padLeft };', 'return { padLeft };');   // 模板还在用 fmtN，return 里删了
const fx2 = parseComponent(FX_BAD);
const fx2scan = fx2.err ? { missing: new Map() } : scanTemplate(fx2.tpl, componentFace(fx2));
ok('fixture 坏组件：模板用着 fmtN 但 return 里删了 → 必须报出来', fx2scan.missing.has('fmtN'),
  fx2.err || (fx2scan.missing.size ? [...fx2scan.missing.keys()].join(',') : '（没抓到！）'));

// 「这名字在页面别处真实存在」不是放行的理由：fmtN / copyRaw 都是 page/shared.js 的顶层函数，
// 组件**代码**里能直接调，但组件**模板**里必须是 props/inject/return 里的键。这条 fixture 就是钉这个的
// —— 第一版检查器把 page 顶层名与 SHARED_JS 名并进「脸」，于是这种写法检查全绿、运行时弹层点不开。
const FX_PAGEGLOBAL = FX_CLEAN.replace('{{ fmtN(r.n) }}', '{{ copyRaw(r.n) }}');   // copyRaw 只在 shared.js 顶层，没 return
const fx2c = parseComponent(FX_PAGEGLOBAL);
const fx2cscan = fx2c.err ? { missing: new Map() } : scanTemplate(fx2c.tpl, componentFace(fx2c));
ok('fixture 坏组件：模板用了 shared.js 顶层函数但没 return → 必须报出来', fx2cscan.missing.has('copyRaw'),
  fx2c.err || (fx2cscan.missing.size ? [...fx2cscan.missing.keys()].join(',') : '（没抓到！—— 脸又放水了）'));

const FX_BAD2 = FX_CLEAN.replace('{{ fmtN(r.n) }}', '{{ boom(r.n) }}');   // 模板用了谁都没有的名字
const fx2b = parseComponent(FX_BAD2);
const fx2bscan = fx2b.err ? { missing: new Map() } : scanTemplate(fx2b.tpl, componentFace(fx2b));
ok('fixture 坏组件：模板用了完全未知的名字 → 必须报出来', fx2bscan.missing.has('boom'),
  fx2b.err || (fx2bscan.missing.size ? [...fx2bscan.missing.keys()].join(',') : '（没抓到！）'));

const FX_TPL_TICK = FX_CLEAN.replace('return { fmtN, padLeft };', 'const s = `a${1}b`; \n    return { fmtN, padLeft };');
const fx3 = parseComponent(FX_TPL_TICK);
ok('fixture 含 ${} 的代码不干扰抠键（顶层 return 仍定位到最后那个）', !fx3.err && fx3.retKeys.has('fmtN'),
  fx3.err || [...fx3.retKeys].join(','));

console.log(`\n${bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过'}  —— ${path.relative(process.cwd(), file)}`);
process.exit(bad ? 1 : 0);
