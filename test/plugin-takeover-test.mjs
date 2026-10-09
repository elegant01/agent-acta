// I11：代理那一支的上游（CLI 服务）中途退了，插件要**静默接手**，不再递一页「让插件接手」按钮。
//
//   node test/plugin-takeover-test.mjs
//
// 为什么要单独一个文件（而并进 plugin-hosted-test 不行）：那条时序要 apply() **先以代理模式装配**、
// 之后上游消失再变成 hosted，而载体模式是模块级单例 —— 那个文件里 apply() 已经按本机模式跑过了，
// 同进程再 apply 一次拿不到第二份时序。所以这里另开一个进程，前提与 lib/hosted-serve.mjs 一样：
// USERPROFILE / HOME / APPDATA 全换进 mkdtemp，AGENT_LOG_PORT 挪到独立端口，起的是隔离实例。
// 少了这层隔离，这里就是禁止驱动 apply() 的（见 cli-behavior-guard 那条红线）。
//
// 它守的两件事：
//   ① 入口在「上游没了」之后仍递出**真面板 HTML**（不是说明页、不是 503、不是把插件弄崩）；
//   ② 接手之后 API 由本进程 hosted 应答（版本号是 core 的，不再是假上游那个 9.9.9）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.AGENT_LOG_PORT || 14637);   // 14631 归 plugin-hosted，这里错开
const UP_PORT = PORT + 1;
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-plugin-takeover-'));

process.env.AGENT_LOG_PORT = String(PORT);
process.env.USERPROFILE = prof;
process.env.HOME = prof;
process.env.APPDATA = path.join(prof, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(prof, 'AppData', 'Local');
process.env.HERMES_HOME = path.join(prof, 'hermes-home');   // 本机有用户级 HERMES_HOME，会击穿隔离（见记忆）
fs.mkdirSync(process.env.APPDATA, { recursive: true });

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

const mod = await import(pathToFileURL(path.join(ROOT, 'plugin', 'plugin.mjs')).href);
const { ENTRY_PATH, ASSET_PATH, HOSTED_EXTRA } = mod;
const VERSION = (await import(pathToFileURL(path.join(ROOT, 'core', 'service.mjs')).href)).VERSION;

// 「CLI 在不在跑」由本脚本说了算：装载时先假它在，之后关掉，插件就该自己接手。
let cliUp = true;
mod.setCliProbe(async () => (cliUp ? { ok: true, version: '9.9.9', build: 'fake-up' } : null));
mod.setCliPort(UP_PORT);

// 假上游：只认 '/'（面板 HTML）与 '/api/version'，正文里都带 UP 标记，好区分是谁答的。
const up = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end('<html><title>UP-PANEL</title></html>'); return; }
  if (req.url === '/api/version') { res.setHeader('content-type', 'application/json'); res.end('{"ok":true,"version":"9.9.9","build":"fake-up"}'); return; }
  res.statusCode = 404; res.end('up 404');
});
await new Promise(r => up.listen(UP_PORT, '127.0.0.1', r));

const routes = new Map();
const disposers = [];
const ctx = {
  logger: { info: () => {}, warn: () => {}, error: (m) => console.log('   ! ' + m) },
  effect(fn) { const off = fn(); if (typeof off === 'function') disposers.push(off); return off; },
  inject(_dep, cb) { return cb(ctx); },
  webServer: {
    register: (r) => {
      const key = r.kind + ' ' + r.path;
      if (routes.has(key)) throw new Error('重复注册 ' + key);
      routes.set(key, r.handler);
      return () => routes.delete(key);
    },
    port: PORT, listenedPort: PORT,
  },
};

console.log('\n[1] 装载时 CLI 在跑 ⇒ 插件走代理那一支（一个扫描器都不多起）');
await mod.apply(ctx);
const srv = http.createServer((req, res) => {
  const h = routes.get('exact ' + new URL(req.url, 'http://x').pathname);
  if (!h) { res.statusCode = 404; res.end('host 404'); return; }
  try { h(req, res); } catch (e) { res.statusCode = 500; res.end('handler 抛：' + e.message); }
});
await new Promise(r => srv.listen(PORT, '127.0.0.1', r));

const get = async (p) => {
  const res = await fetch('http://127.0.0.1:' + PORT + p, { signal: AbortSignal.timeout(20000) });
  return { status: res.status, body: await res.text() };
};

{
  const e = await get(ENTRY_PATH);
  ok('入口递的是上游那份面板（正文带 UP 标记）', e.status === 200 && e.body.includes('UP-PANEL'), e.status + ' ' + e.body.slice(0, 40));
  const v = await get('/api/version');
  ok('API 也转给上游（版本号还是假上游的）', v.body.includes('fake-up'), v.body.slice(0, 60));
}

console.log('\n[2] 关掉上游 ⇒ 下一条请求静默接手（没有中间页，也不用点）');
{
  try { up.close(); } catch {}
  cliUp = false;
  // 探测结果缓存 2 秒（CLI_TTL）：等它过期，别拿强制刷新的内部口子抄近路
  await new Promise(r => setTimeout(r, 2200));
  const e = await get(ENTRY_PATH);
  ok('入口还是 200 + HTML（不是 503，也不是说明页）', e.status === 200 && /text\/html|<!doctype|<html/i.test(e.body), e.status + ' ' + e.body.slice(0, 50));
  ok('递的是 core 那份真面板（不再是 UP 标记）', !e.body.includes('UP-PANEL'), e.body.slice(0, 40));
  ok('正文里没有「让插件接手」那一页的字', !/让插件接手|agent-acta\/takeover/.test(e.body), e.body.slice(0, 60));
  const v = await get('/api/version');
  ok('接手后 API 由本进程 hosted 应答（版本号 = core 的 ' + VERSION + '）', v.body.includes(VERSION) && !v.body.includes('fake-up'), v.body.slice(0, 80));
  const a = await get(ASSET_PATH + '?p=' + encodeURIComponent('page/shared.js'));
  ok('资产也换成本机递送（改写后的引用仍在）', a.status === 200 && a.body.includes(ASSET_PATH + '?p=vendor/svg/'), a.status + ' ' + a.body.length + 'B');
  ok('EXTRA 只剩入口与资产两条（接手那条已撤）', HOSTED_EXTRA.length === 2 && !routes.has('exact /api/agent-acta/takeover'), HOSTED_EXTRA.join(' '));
}

console.log('\n[3] 回收');
{
  for (const off of disposers) { try { off(); } catch {} }
  ok('注册表清空（卸载不给宿主留野路由）', routes.size === 0, '还剩 ' + routes.size + ' 条');
}

try { srv.close(); } catch {}
mod.setCliProbe(null);
setTimeout(() => {
  try { fs.rmSync(prof, { recursive: true, force: true, maxRetries: 2 }); } catch {}
  console.log(bad ? '\n❌ 插件接手时序：' + bad + ' 条红' : '\n✅ 插件接手时序：代理 → 上游消失 → 静默接手 → 本机递面板 三段成立');
  process.exit(bad ? 1 : 0);
}, 400);
