// 起一个 **hosted 模式**的实例给守卫打（Step 2 补丁：Origin 闸那条断言要它）。
//
// 为什么要有它：守卫原来的 [6] 起的是 CLI 入口（mode='cli'），而这次要验的恰恰是「宿主里那套」——
// 没有宿主就没有第二种载体，闸门改没改松就无从验起。这里走的就是插件侧将来要走的同一句
// `start({ mode:'hosted', listen:false, … })`，HTTP 口由本脚本自己起、请求交给 core 导出的 handle：
// 这正是宿主 webServer 的用法（插件不拿 server 对象，只拿 handler）。
//
// 为什么又是**子进程**：core/service.mjs 被 import 时会把 console.log 改道 stderr
// （MCP 协议通道那条），父进程（守卫）自己 import 它，守卫的 ✓/✗ 会跟着跑 stderr 去 ——
// 与 test/lib/routes-of.mjs 同一套理由。
//
//   node test/lib/hosted-serve.mjs <port>
// 就绪判据交给父进程探 HTTP（不要靠解析 stdout：本进程的 console.log 已被改道）。
import http from 'node:http';
import { start, handle, stop } from '../../core/service.mjs';

const port = Number(process.argv[2] || 14623);
// keepAlive:false —— 这里不验 SSE 心跳，少一个常驻定时器少一分收尾的麻烦。
// exitPolicy 空函数 —— 宿主语义，正是这条补丁要保的东西（收到 /api/shutdown 也不能把自己关了）。
const r = await start({ mode: 'hosted', listen: false, keepAlive: false, exitPolicy: () => {} });
const srv = http.createServer(handle);
await new Promise(res => srv.listen(port, '127.0.0.1', res));
process.stdout.write('hosted up ' + port + ' mode=' + r.mode + ' listen=' + r.listen + '\n');

// 父进程杀它之前会给个 SIGTERM，走一遍 stop() 把定时器撤干净再退 ——
// 顺带也证明了 hosted 的 stop() 确实「只停循环」（进程要自己退，得本脚本显式退）。
process.on('SIGTERM', () => { try { stop('守卫收工'); } catch {} try { srv.close(); } catch {} process.exit(0); });
