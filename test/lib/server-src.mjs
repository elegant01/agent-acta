// 「服务端**源码正文**」的单一取法。
//
// 为什么要有这个文件：I11 Step 1（2026-09-29）把服务侧从 agent-acta-server.mjs 拆进了 core/service.mjs，
// 从那以后「服务端源码」是**两个以上的文件**（入口 + core/*.mjs）。此前每个测试各自
// `readFileSync('../agent-acta-server.mjs')` 就够了，因为服务端就是一个文件。
//
// 为什么不让每个测试自己拼一份：漏掉一半的症状有两种，只有一种是安全的 ——
//   · 断言找不到东西 → 红（能发现）；
//   · 只找得到一半时断言**意外变绿** → 静默失效，正是 pack-smoke 里反复写的「检查被削弱」。
// 所以列文件这件事只在这里做一遍，测试只调 serviceSource()。
//
// 与 BUILD 的口径一致（见 core/service.mjs 里 BUILD 那段）：入口 + core/*.mjs，按文件名排序。
// 注意**不**含 archive.mjs / search.mjs / mcp-server.mjs —— 那三个是独立模块，不属于「服务面」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SERVICE_FILES = [
  'agent-acta-server.mjs',
  ...fs.readdirSync(path.join(PKG, 'core')).filter(n => /\.mjs$/.test(n)).sort().map(n => 'core/' + n),
];

// 拼成一份正文：调用方大多在做「某段代码还在不在」的断言，跨文件边界找比逐文件找更贴近意图。
export const serviceSource = () =>
  SERVICE_FILES.map(f => fs.readFileSync(path.join(PKG, f), 'utf8')).join('\n');
