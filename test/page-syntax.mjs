// 页面内联 <script> 语法自检：node --check 只吃得下 .mjs/.js 文件，管不到 HTML 里那两段内联脚本，
// 而它们一旦有语法错，整页白屏（比服务端报错难查得多——服务端至少还有 stderr）。
//
//   node page-syntax.mjs                    # 默认查 agent-acta/agent-acta-page.html
//   node page-syntax.mjs <别的.html>
//
// 做的是 new vm.Script(code)：**只编译不执行**，所以不需要 Vue / Element Plus 这些浏览器全局，
// 也不会因为跑了半截 DOM 代码而误报。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const file = process.argv[2] || path.join(here, '..', 'agent-acta-page.html');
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
console.log((bad ? '✗ ' + bad + ' 段有语法错' : '✓ ' + blocks.length + ' 段内联脚本全部通过') + '  —— ' + path.relative(process.cwd(), file));
process.exit(bad ? 1 : 0);
