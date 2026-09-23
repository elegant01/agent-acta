// 页面脚本语法自检：node --check 只吃得下 .mjs/.js 文件，管不到 HTML 里那几段内联脚本，
// 而它们一旦有语法错，整页白屏（比服务端报错难查得多——服务端至少还有 stderr）。
//
//   node page-syntax.mjs                    # 默认查 agent-acta/agent-acta-page.html
//   node page-syntax.mjs <别的.html>
//
// 三块：
//   1) 每段内联 <script> 用 new vm.Script 只编译不执行（不需要 Vue / DOM 这些浏览器全局）
//   2) page/ 下的每个 .js 也编译一遍（R25 批 0 起它们是独立文件，不在内联块里了）
//   3) 页面引用的每个 /page/ 文件都得在磁盘上（少一个 = 白屏或样式全丢，而浏览器只会静默 404）
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.join(here, '..', 'agent-acta-page.html');
const pageDir = path.join(path.dirname(file), 'page');
const html = fs.readFileSync(file, 'utf8');

// 内联 = 没有 src 属性的 <script>；带 src 的是 vendor，不归这里管
const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
if (!blocks.length) { console.error('没找到内联 <script>：' + file); process.exit(1); }

let bad = 0;
blocks.forEach((m, i) => {
  const code = m[1];
  const line = html.slice(0, m.index).split('\n').length;   // 内联脚本在 HTML 里的起始行，报错时好定位
  try {
    new vm.Script(code, { filename: file + ':inline#' + (i + 1) });
    console.log('  ok   内联 #' + (i + 1) + '  ' + code.split('\n').length + ' 行（HTML 第 ' + line + ' 行起）');
  } catch (e) {
    bad++;
    console.error('  FAIL 内联 #' + (i + 1) + '（HTML 第 ' + line + ' 行起）：' + e.message);
  }
});

// ---- page/*.js（独立文件，R25 批 0 起）----
const pageJs = fs.existsSync(pageDir)
  ? fs.readdirSync(pageDir).filter(f => f.endsWith('.js')).sort() : [];
pageJs.forEach(f => {
  const full = path.join(pageDir, f);
  try {
    new vm.Script(fs.readFileSync(full, 'utf8'), { filename: full });
    console.log('  ok   page/' + f + '  ' + fs.readFileSync(full, 'utf8').split('\n').length + ' 行');
  } catch (e) {
    bad++;
    console.error('  FAIL page/' + f + '：' + e.message);
  }
});

// ---- 页面引用的 /page/ 资源必须在 ----
const refs = [...html.matchAll(/(?:src|href)="\/page\/([^"]+)"/g)].map(m => m[1]);
const miss = refs.filter(r => !fs.existsSync(path.join(pageDir, r)));
refs.forEach(r => console.log((miss.includes(r) ? '  FAIL' : '  ok  ') + ' 引用 /page/' + r + (miss.includes(r) ? ' —— 文件不存在' : '')));
if (miss.length) bad += miss.length;

console.log((bad ? '✗ ' + bad + ' 项有错' : '✓ ' + blocks.length + ' 段内联 + ' + pageJs.length + ' 个 page/*.js + ' + refs.length + ' 个引用全部通过') + '  —— ' + path.relative(process.cwd(), file));
process.exit(bad ? 1 : 0);
