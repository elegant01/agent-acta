// 「插件壳会往宿主注册哪些路由」的单一取法（I11 批 2：守卫 [5] 的第三向）。
//
// 为什么要有它：core 那张表对了，不等于插件挂对了 —— 插件往宿主注册的**不是**那张表，而是
//   ROUTES − HOSTED_DENY + HOSTED_EXTRA + 静态文件（page/ 与 vendor/ 递归）
// 这一份。少挂一条 API 在插件侧是**静默**的（面板少个功能，没有别的信号），所以这一面得单独有人数。
//
// 为什么只读纯函数、**不驱动 apply()**：apply() 会真跑 start({mode:'hosted'})，
// 那等于在用户机器上多出一个索引写者（2026-09-29 试过一次，约 2 秒，事后 mtime 无法归因）。
// hostedRouteSpecs() 是纯函数、零副作用，就是为这件事导出的。
//
// 为什么又是**子进程**：与 test/lib/routes-of.mjs 同一套做法 —— 把 import 本身关在子进程里，
// 守卫进程不因为「验一下 import」而沾上 core 的模块状态（模式判定与模块级单例都落在子进程这边）。
//
//   node test/lib/hosted-routes-of.mjs
//   → {"routes":[…],"deny":[…],"extra":[…],"specs":[{"kind":"exact","path":"…"},…]}
import { ROUTES } from '../../core/service.mjs';
import { hostedRouteSpecs, HOSTED_DENY, HOSTED_EXTRA } from '../../plugin/plugin.mjs';

process.stdout.write(JSON.stringify({
  routes: ROUTES.map(r => r.path),      // 表本身（未减 DENY）：守卫拿它一起算出应等数
  deny: [...HOSTED_DENY],
  extra: [...HOSTED_EXTRA],
  specs: hostedRouteSpecs(),            // 真会被逐条 register 的那一份
}) + '\n');
