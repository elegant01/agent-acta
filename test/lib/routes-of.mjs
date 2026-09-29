// 「服务端导出的路由表长什么样」的单一取法（Step 2 抽表之后才存在的东西）。
//
// 为什么是**子进程**：把 import 本身关在子进程里 —— 守卫进程不因为「验一下 import」而沾上
// core/service.mjs 的模块状态（模式判定是模块级的、扫描器也是模块级单例），core 这边的诊断走哪条流、
// 碰没碰数据目录，全都只发生在子进程里，与守卫自己的 ✓/✗ 报告无关。
// 父进程只读它 stdout 上那一行 JSON。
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
