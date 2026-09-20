// 页面模板 ↔ setup() 的**静态一致性**检查 —— 这是 page-syntax.mjs 管不到的那一半。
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
// 三个检查：
//   1) 每段内联 <script> 用 new vm.Script 编译（只编译不执行，所以不需要 Vue / DOM 这些浏览器全局）
//   2) 抠出 setup() 结尾 return {...} 的键
//   3) 扫模板里所有 {{ }} 与指令绑定表达式的**根标识符**，确认都在 (2) 里
//
// 实测踩到、已经排除的假阳性（都别再加回去）：
//   · v-for 的循环变量、#slot 的解构、**内联箭头函数的形参**（既有代码里的 @change="v => toggleAgentUI(name, v)"）
//   · **对象字面量的键**（:class="{active: …}" 里的 active 不是变量引用）
//   · Vue 内建（$event / $index）、JS 内建与全局、el-* / El* 全局组件
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const file = process.argv[2] || path.join(here, '..', 'agent-acta-page.html');
const html = fs.readFileSync(file, 'utf8');

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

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

// ---------- 2. setup() return 的键 ----------
console.log('\n=== 2. setup() return 的键 ===');
const ri = html.lastIndexOf('\n    return {');
if (ri < 0) { ok('定位 return {', false); process.exit(1); }
let depth = 0, end = -1;
for (let i = html.indexOf('{', ri); i < html.length; i++) {
  if (html[i] === '{') depth++;
  else if (html[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
}
// 键有两种写法：`key: value` 和**裸名逗号结尾**（`all, booting, agents,`）。
// 所以不能只认 `key:`，得按**顶层逗号**切开逐段取键（字符串/括号里的逗号不算）。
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
const keys = new Set();
for (const seg of splitTop(stripComments(html.slice(html.indexOf('{', ri) + 1, end)))) {
  const t = seg.trim();
  if (!t || t.startsWith('...')) continue;
  const m = t.match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/);
  if (m) keys.add(m[1]);
}
ok('解析出 return 键', keys.size > 20, `${keys.size} 个`);

// ---------- 3. 模板标识符 ⊆ return 键 ----------
console.log('\n=== 3. 模板引用检查 ===');
const tplStart = html.indexOf('<div id="app"');
const tplEnd = html.indexOf('</div>', html.lastIndexOf('</el-config-provider>'));
const tpl = html.slice(tplStart, tplEnd > 0 ? tplEnd : html.indexOf('<script', tplStart));

const locals = new Set(['$event', '$index', 'true', 'false', 'null', 'undefined', 'in', 'of', 'typeof', 'new']);
for (const f of tpl.matchAll(/v-for\s*=\s*"([^"]*)"/g)) {
  const lhs = f[1].split(/\s+in\s+|\s+of\s+/)[0] || '';
  for (const p of lhs.replace(/[(){}[\]]/g, ' ').split(/[\s,]+/)) if (p) locals.add(p.trim());
}
for (const f of tpl.matchAll(/#\w+\s*=\s*"([^"]*)"/g)) {
  for (const p of f[1].replace(/[{}]/g, ' ').split(/[\s,]+/)) if (/^[A-Za-z_$][\w$]*$/.test(p)) locals.add(p);
}

const exprs = [];
for (const f of tpl.matchAll(/\{\{([\s\S]*?)\}\}/g)) exprs.push(f[1]);
for (const f of tpl.matchAll(/\s(?::|v-bind:|@|v-on:|v-if|v-else-if|v-show|v-model|v-for|v-html|v-text)[\w.:-]*\s*=\s*"([^"]*)"/g)) exprs.push(f[1]);
// 内联箭头函数的**形参**也是局部的（不收集会把 v 报成缺失）
for (const e of exprs) for (const f of e.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) locals.add(f[1]);

const GLOBALS = new Set(Object.getOwnPropertyNames(globalThis));
const missing = new Map();
for (const e of exprs) {
  const cleaned = e
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, ' ')
    // 去掉**对象字面量的键**（:class="{active: …}"）；副作用是三元的 `? a : b` 里 a 也会被抹掉 ——
    // 只会漏报、不会误报，可以接受。
    .replace(/([A-Za-z_$][\w$]*)\s*:/g, ' ');
  for (const m of cleaned.matchAll(/(^|[^.\w$'"])([A-Za-z_$][\w$]*)/g)) {
    const id = m[2];
    if (locals.has(id) || keys.has(id) || GLOBALS.has(id)) continue;
    if (/^(el|El)[A-Z]/.test(id)) continue;                 // 全局组件
    missing.set(id, (missing.get(id) || 0) + 1);
  }
}
if (!missing.size) ok(`模板里没有「用了但不在 return 里」的标识符`, true, `扫了 ${exprs.length} 处表达式`);
else {
  ok('模板里没有「用了但不在 return 里」的标识符', false, `${missing.size} 个`);
  for (const [k, v] of [...missing.entries()].sort((a, b) => b[1] - a[1])) console.log(`      ? ${k}  (${v} 处)`);
}

console.log(`\n${bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过'}  —— ${path.relative(process.cwd(), file)}`);
process.exit(bad ? 1 : 0);
