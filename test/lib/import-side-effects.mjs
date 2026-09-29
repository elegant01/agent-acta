// 「import 本包会不会动全局 console」的探针（2026-09-29 拆掉 monkey-patch 之后立的门）。
//
// 为什么要有它：core/service.mjs 在 lib 模式下原有一行 `console.log = (...a) => console.error(...a)` ——
// 它改的是**整个进程**的 console 对象。MCP 里没事（独立进程），但 DSH 插件被加载之后，**宿主自己的**
// console.log 也跟着改道到 stderr，宿主的日志采集器因此少掉全部 info 行。那是越界的副作用：我们的代码
// 一个字节没改，宿主先少了一半日志。拆掉之后得防有人图省事再加回来 —— 所以这里比 import **前后
// 是不是同一个函数对象**，而不是只看「还能不能打印」（改道之后的照样能打印，只是去了另一条流）。
//
// 第二段是**路由**探针，为什么不能省：mcp-test 那条「stdout 只有协议行」的判据在这件事上是**空的** ——
// 它的 fixture 是新数据目录、没有 index/ 分片，而 core 在 lib 模式下真正会打的那几行
//（`[index] loaded N states` / `[discover] …`）都有前置条件，所以那一跑里 core 一行诊断都没出。
// 实测：把 log() 改成无条件走 console.log，mcp-test 照样全绿。所以这里**主动**调一次 log()，
// 直接量它落在哪条流上（把两条流临时换成计数器），这才是有内容的判据。
//
// 为什么是**子进程**：与 routes-of.mjs / hosted-routes-of.mjs 同一套 —— 把 import 本身关在子进程里，
// 守卫进程不沾 core 的模块状态（模式判定、模块级单例都落在子进程）。
//
//   node test/lib/import-side-effects.mjs
//   → {"mode":"lib","sameFn":true,"consoleLogNative":true,"descValueSame":true,
//      "probe":{"stdout":0,"stderr":1}}
const before = console.log;
const mod = await import('../../core/service.mjs');
// 与 core/service.mjs 里那句 `import { log } from './log.mjs'` 是**同一个模块实例**
//（路径写法不同、解析出的 URL 相同），所以拿到的是同一个 toStderr。
const { log } = await import('../../core/log.mjs');
const after = console.log;
const desc = Object.getOwnPropertyDescriptor(console, 'log');

// 路由探针：core/service.mjs 的模块体已经跑完（lib 模式下它把去向定成了 stderr），
// 这里喊一声看它落在哪条流上。比「看输出」可靠：改道之后的照样能打印，只是去了另一条流。
const hit = { stdout: 0, stderr: 0 };
const realLog = console.log, realErr = console.error;
console.log = () => { hit.stdout++; };
console.error = () => { hit.stderr++; };
try { log('__import-side-effects probe__'); }
finally { console.log = realLog; console.error = realErr; }

process.stdout.write(JSON.stringify({
  mode: mod.MODE,
  // 被 monkey-patch 换掉的是个普通箭头函数 —— 它不含 native code，也不是原先那个函数对象。
  sameFn: after === before,
  consoleLogNative: /native code/.test(String(after)),
  descValueSame: !!desc && desc.value === before,
  probe: hit,
}) + '\n');
