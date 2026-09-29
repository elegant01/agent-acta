// 「服务端导出的路由表长什么样」的单一取法（Step 2 抽表之后才存在的东西）。
//
// 为什么要有它、为什么是**子进程**：core/service.mjs 在被 import（而不是当入口跑）时会把 console.log
// 改道 stderr —— 那是给 MCP over stdio 留的干净通道（见那边 MODE 那一段）。守卫直接 import 它的话，
// 守卫自己的 ✓/✗ 报告会跟着改道，父进程看到的 stdout 就只剩这一份 JSON，反而更难查。
// 所以让子进程去 import，父进程只读它 stdout 上那一行 JSON。
//
// 打印的是**表本身**，不是「表里应该有什么」：守卫拿它跟 test/routes.expected.json 对账。
//   node test/lib/routes-of.mjs      → {"mode":"lib","modes":[...],"exact":[...],"prefix":[...],"handle":"function"}
import { ROUTES, ROUTE_PREFIXES, MODE, MODES, handle } from '../../core/service.mjs';

process.stdout.write(JSON.stringify({
  mode: MODE,
  modes: MODES,
  handle: typeof handle,
  // 只打**结构**字段：fn 是函数，打不进 JSON，用 typeof 占位（守卫因此也能断言「每条都有处理函数」）
  exact: ROUTES.map(r => ({ path: r.path, method: r.method, methods: r.methods, miss: r.miss, fn: typeof r.fn })),
  prefix: ROUTE_PREFIXES.map(p => ({ path: p.path, fn: typeof p.fn })),
}) + '\n');
