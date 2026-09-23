// gemini 会话解析回归：**新版 CLI 的 .jsonl 格式**（老的单份 .json 已停用）。
//
// 起因：同事/本机都看到「gemini 全是无用量记录、也不显示模型」。查下来是格式换了 ——
// 2026-09 起的新版 CLI 把会话正文从 `chats/session-*.json` 换成 `chats/session-*.jsonl`
// （一行一条记录），而扫描只 glob `session-*.json`，于是整个新版会话读不到、回落到 logs.json
// （那份只有提示词，没有 token/模型）—— 症状就是「无用量记录」。
//
// 这个 fixture 把新格式里**三个不直观的点**都摆进去，任何一条改错都会变红：
//   1. `$set.messages` 初始化（第 2 行）—— 少读它就会丢掉会话第一条消息；
//   2. **同一个 id 重复出现**，后一条更全（多了 toolCalls）—— 不去重会多数一遍工具，
//      或反过来用了简版、工具次数变 0；
//   3. `$set.lastUpdated` 这种噪声补丁行 —— 当成消息解析会多出假条目。
// 外加 CLI 注入的 `<session_context>` —— 它不是用户说的话，必须不开轮。
//
// 隔离 HOME，不动真实数据。   node gemini-jsonl-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14592;
const work = path.join(os.tmpdir(), 'al-gem-verify-' + Date.now());
const profile = path.join(work, 'profile');
const chats = path.join(profile, '.gemini', 'tmp', 'myproj', 'chats');
fs.mkdirSync(chats, { recursive: true });

const L = o => JSON.stringify(o);
const userMsg = (id, ts, text) => ({ id, timestamp: ts, type: 'user', content: [{ text }] });
const geminiMsg = (id, ts, tokens, model, tools) => {
  const m = { id, timestamp: ts, type: 'gemini', content: '', thoughts: [], tokens, model };
  if (tools) m.toolCalls = tools;
  return m;
};
const TOK = (i, o, c) => ({ input: i, output: o, cached: c, thoughts: 0, tool: 0, total: i + o });

fs.writeFileSync(path.join(chats, 'session-2026-09-15T08-31-273d3eb2.jsonl'), [
  // 1) 会话头
  L({ sessionId: '273d3eb2-ad2b-4ec4-a26a-c6eadd8cd0c8', projectHash: 'x', startTime: '2026-09-15T08:31:04.448Z', lastUpdated: '2026-09-15T08:31:04.448Z', kind: 'main' }),
  // 2) $set 初始化 messages —— 里面的 <session_context> 不该开轮
  L({ $set: { messages: [userMsg('m0', '2026-09-15T08:31:04.449Z', '<session_context>\nThis is the Gemini CLI.\n目录树…\n</session_context>')], lastUpdated: '2026-09-15T08:31:04.449Z' } }),
  // 3) 用户真正敲的第一句
  L(userMsg('m1', '2026-09-15T08:31:07.593Z', 'hi')),
  L({ $set: { lastUpdated: '2026-09-15T08:31:07.594Z' } }),                    // 噪声补丁行
  // 4) 同一 id 先落简版（无 toolCalls）
  L(geminiMsg('m2', '2026-09-15T08:31:17.583Z', TOK(14227, 86, 0), 'gemini-3.1-flash-lite-preview')),
  L({ $set: { lastUpdated: '2026-09-15T08:31:17.584Z' } }),
  // 5) 同一 id 再落全版（多一个 toolCalls）—— 后到的更全，工具次数必须是 1 不是 0 也不是 2
  L(geminiMsg('m2', '2026-09-15T08:31:17.583Z', TOK(14227, 86, 0), 'gemini-3.1-flash-lite-preview',
    [{ id: 'c1', name: 'update_topic', args: { title: 'Session Initialization' }, status: 'success', resultDisplay: 'ok' }])),
  // 6) 第二轮：换了个模型 + 带缓存
  L(userMsg('m3', '2026-09-15T08:32:00.000Z', '换个模型再问一次')),
  L(geminiMsg('m4', '2026-09-15T08:32:05.000Z', TOK(9000, 120, 8000), 'gemini-3-flash-preview')),
  L({ $set: { summary: '测试会话' } }),
].join('\n') + '\n');

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
let fail = 0;
const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  // 等首扫把数据灌进来：ping 只是**触发**扫描，紧接着问快照可能还是空的
  let snap = { total: 0, entries: [], agents: {} };
  for (let i = 0; i < 40; i++) { snap = await get('/api/snapshot?agent=gemini&limit=100'); if ((snap.agents?.gemini || 0) > 0) break; await sleep(500); }
  const es = (snap.entries || []).slice().sort((a, b) => a.time - b.time);
  ok('扫到 .jsonl 会话', snap.agents?.gemini > 0, '条目 ' + (snap.agents?.gemini || 0));
  ok('CLI 注入的 <session_context> 不开轮（不产生假条目）',
    !es.some(e => /session_context/.test(e.preview || '')), es.map(e => JSON.stringify((e.preview || '').slice(0, 12))).join(' '));
  ok('两条真实提问各成一轮', es.length === 2, '实际 ' + es.length + ' 条');

  const [t1, t2] = es;
  ok('模型名解析出来（不显示「(无用量记录)」）', !!t1 && (t1.models || []).join() === 'gemini-3.1-flash-lite-preview', t1 ? JSON.stringify(t1.models) : '(无)');
  ok('token 解析出来', !!t1 && t1.tin === 14227 && t1.tout === 86, t1 ? t1.tin + '/' + t1.tout : '(无)');
  ok('同 id 的后到版本生效：工具次数是 1（不是 0，也不是重复计成 2）', !!t1 && t1.tools === 1, t1 ? String(t1.tools) : '(无)');
  ok('一轮里几次 LLM 调用数得对', !!t1 && t1.calls === 1, t1 ? String(t1.calls) : '(无)');
  ok('第二轮：缓存口径 tin 已扣掉 cached', !!t2 && t2.tin === 1000 && t2.tcache === 8000, t2 ? t2.tin + '+cache' + t2.tcache : '(无)');
  ok('第二轮换了模型也照实记', !!t2 && (t2.models || []).join() === 'gemini-3-flash-preview', t2 ? JSON.stringify(t2.models) : '(无)');
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (fail) console.log('  （临时目录保留：' + work + '）');
  else { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ gemini 新版 .jsonl 会话解析正确');
process.exit(fail ? 1 : 0);
