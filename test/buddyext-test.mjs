// buddyext（CodeBuddy **genie 扩展**：VSCode / CodeBuddyIDE / JetBrains 共用的那份落盘）解析器回归测试。
//
// 先记住 CodeBuddy 家有**三份互不相干的落盘**，本测试管第二、第三份：
//   · CLI @tencent-ai/codebuddy-code → ~/.codebuddy/projects/**/*.jsonl      = kind buddyjsonl（见 buddy-dedup-test.mjs）
//   · 共用扩展 → %LOCALAPPDATA%\CodeBuddyExtension/Data/...                    = kind buddyext（本文件）
//     ↑ VSCode 插件、JetBrains 插件、**CodeBuddy CN 桌面应用**里那份聊天，写的都是这一处
//   · %APPDATA%\CodeBuddy CN（IDE 壳自己的目录）= 只有 Electron 缓存 + state.vscdb，**没有会话正文**
// 用户问「装了 CodeBuddy CN 却一条看不到」时，答案几乎总是第二份没扫到 / 或他其实只用过第三份那个壳。
//
// ⚠️ 两个 kind、**一行侧栏**：genie 扩展的根每轮由 buddyExtDataRoots() 重算后挂到
//   `codebuddy` 这个 agent 的 sessionsExtra 上（不是一个独立的 codebuddy-ext agent —— 同一个
//   CodeBuddy 拆两行会把一个项目的历史劈成两半，按 agent 筛就漏一边）。所以本文件几乎所有断言
//   都走 `?agent=codebuddy`，并额外守三件事：这一行里两个源的条目**同时在场**、
//   侧栏**不会再冒出 codebuddy-ext 那一行**、连扫几轮 sessionsExtra 与条数都不闪。
//
// 覆盖（骨架与 cline / comate 同款；本 kind 的三个特点决定了断言的形状）：
//   A. 并源与发现：真实 DATA 根出现在 codebuddy 的 sessionsExtra 里、主根仍是 CLI 的 projects、
//      诊断行的 note 把「含 genie 扩展 N 条」写出来、没有 codebuddy-ext 行；~/.codebuddy 不被误接成 buddyext；
//   B. 解析：**轮 = requests[] 的一项**（不是靠 role 猜）/ 两种账号路径变体（default 直挂、uuid 重复一层）
//      都要枚举到 / preview 三级取法（inputPhrase → <user_query> → 剥已知壳标签）/ project 取首条
//      <user_info> 的 Workspace Folder / name 取**工作区级** index 的 conversations[].name（空串就不给）/
//      token 口径 inputTokens **含**缓存 / ctxUsed=usage.lastTokens，没有时退末步 statsSnapshot /
//      time=startedAt，缺则退消息时间戳，两者都没有 → timeUnknown / dur **只用内容时间戳、不碰 mtime** /
//      时间戳两种书写（createdAt ISO、responseId 的 hex14「**本地时间**」与 gen-<epoch 秒>）/
//      status 只认 result.status==='error'，cancelled 记中断、skipped 两头都不记 /
//      finished 末轮看 state（比 cline 多一个真信号）/ 消息文件缺失·JSON 坏了不得影响同轮其余统计；
//   C. 详情：user 全文 / 多段 assistant 拼接（含 reasoning）/ **args 是对象**（带 content 键也不能被
//      toText 吞掉）/ 出参取 result.result.content、stderr 单独带出 / 逐工具耗时 = tool-call→tool-result /
//      新版逐次 token+dur 来自 statsSnapshot、老版留 null 且 dur 退化成相邻时间戳差 / callsNote 取舍；
//   D. 整份重写 + 逐条签名（本 kind 的正题）：index 重写后只多出新那条轮、旧条目不漂移、running 轮被
//      就地收成 finished；⚠️ **同字节数原地改正文**必须被认出来（缓存签名含 mtime，只比 size 就会漏）；
//   E. /api/repro：多文件源切不出「该轮原始片段」⇒ 诚实标 extractable:false 并指路给哪几份文件；
//      meta.parserRev.buddyext=1；
//   F. 手动添加：五种写法都认（CodeBuddyExtension 的父目录 / Data / <acct> / <acct>/<Host> / uuid 重复层），
//      指到无关目录明确失败（这一节用的是 store 的**副本**，理由见下面那段注释）；
//   G. 不进 OFF_KINDS：扫完不得写出 index/buddyext.json（本 kind 每次启动整份重扫）；
//      但 PARSER_REV.buddyext 必须在（它管的是全文搜索分片的作废）；
//   H. 并源稳定性：连扫几轮后 kind / 主根 / sessionsExtra 都不被改坏，条数不 0↔N 闪，
//      且 codebuddy-ext **不会又被注册回来**（同一批会话不能在侧栏出现两次）；
//   I. 安全：Public/auth/*.info 与 genie-cache、.index_bak.json 里的金丝雀不得出现在任何响应里
//      （Public/auth 是 CodeBuddy 自己的凭据文件，解析器一个字节都不许读）；
//   J. 「扩展根为什么没探到」的病历：四种成因（没装 / 没 Data / <host> 名不认得 / 没 history）各说各的，
//      探到了则回空串（诊断行与 --doctor 据此不写）。
//
//   node buddyext-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14641;   // 全 test/ 互不重复（见 selftest.mjs 顶部约束）

const work = path.join(os.tmpdir(), 'al-buddyext-' + Date.now());
const profile = path.join(work, 'profile');
const DATA = path.join(profile, 'AppData', 'Local', 'CodeBuddyExtension', 'Data');

const L = o => JSON.stringify(o);
const p2 = n => String(n).padStart(2, '0');
const iso = ms => new Date(ms).toISOString();
// 老方言的 responseId 前 14 位是**本地时间**书写，构造时也按本地时区拆，才能原样解回来
const hex14 = ms => { const d = new Date(ms); return '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + 'beef'; };

// 一条消息 = 一个文件：{role, message(JSON 字符串), id, extra(JSON 字符串), createdAt?}
function msg(role, content, extra, at) {
  const o = { role, id: 'm', message: L({ role, content }), extra: L(extra || {}) };
  if (at !== undefined) o.createdAt = at;
  return o;
}
function writeMsgs(dir, list) {
  fs.mkdirSync(path.join(dir, 'messages'), { recursive: true });
  for (const [id, o] of list) fs.writeFileSync(path.join(dir, 'messages', id + '.json'), L(o));
}

// —— 账号变体 A：uuid 且**同一串再重复一层**、宿主 CodeBuddyIDE ——
const ACCT_A = '11111111-2222-3333-4444-555555555555';
const HIST_A = path.join(DATA, ACCT_A, 'CodeBuddyIDE', ACCT_A, 'history');
// —— 账号变体 B：default 直挂、宿主 VSCode ——
const HIST_B = path.join(DATA, 'default', 'VSCode', 'history');

// ============ 会话 A：3 轮（多步新方言 / gen-+hex14 混写 / running 且只有 statsSnapshot）============
const CONV_A = 'conv-aaaa-0001';
const A_DIR = path.join(HIST_A, 'wsaaaa', CONV_A);
const TA = 1789900001000;
const reqA = [
  // A1：多步（user→assistant+tool-call→tool→assistant），startedAt 在、消息带 createdAt、usage 带三个 cache 桶
  { id: 'req-a1', type: 'craft', state: 'complete', startedAt: TA, messages: ['m-a1u', 'm-a1a1', 'm-a1t1', 'm-a1a2'],
    usage: { inputTokens: 2200, outputTokens: 100, totalTokens: 2300, lastTokens: 1260, cacheTokens: 1400, cachedWriteTokens: 20, cachedMissTokens: 780, credit: 0 } },
  // A2：**没有 startedAt**（退消息时间戳）；user 用 gen-<epoch 秒>、assistant 用 hex14 本地时间；引用一条盘上不存在的消息
  { id: 'req-a2', type: 'craft', state: 'complete', messages: ['m-a2u', 'm-ghost', 'm-a2a'],
    usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550, lastTokens: 550 } },
  // A3：会话最后一轮，还在跑 —— finished 必须 false；usage **没有 lastTokens** → ctxUsed 退末步 statsSnapshot
  { id: 'req-a3', type: 'craft', state: 'running', startedAt: 1789900200000, messages: ['m-a3u', 'm-a3a'],
    usage: { inputTokens: 2000, outputTokens: 100, totalTokens: 2100 } },
];
writeMsgs(A_DIR, [
  ['m-a1u', msg('user', '<user_info>\nOS Version: win32\nWorkspace Folder: f:/proj/alpha\n</user_info>\n\n<user_query>\n甲会话的第一问\n</user_query>',
    { requestId: 'req-a1', modelId: 'hy3', modelName: 'Hy3', isHelperMessage: false, command: '' }, iso(TA + 1000))],
  // args 里没有 content 键 —— 有 content 键的那条放在会话 B（入参对象不得被 toText 吞掉）
  ['m-a1a1', msg('assistant', [{ type: 'text', text: '先看一眼。' },
    { type: 'tool-call', toolCallId: 'call_1', toolName: 'read_file', args: { filePath: 'f:/proj/alpha/a.ts' } }],
    { requestId: 'req-a1', modelId: 'hy3', modelName: 'Hy3', responseId: 'x',
      statsSnapshot: { inputTokens: 1000, outputTokens: 40, cachedInputTokens: 600, cacheWriteTokens: 0, cacheMissTokens: 400, elapsedMs: 1500 } }, iso(TA + 4000))],
  ['m-a1t1', msg('tool', [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'read_file', isError: false,
    result: { status: 'success', success: true, result: { type: 'read_file_result', path: 'a.ts', content: 'alpha 正文' } } }],
    { requestId: 'req-a1', modelId: 'hy3', modelName: 'Hy3' }, iso(TA + 5000))],
  ['m-a1a2', msg('assistant', [{ type: 'reasoning', text: '（想了一下）' }, { type: 'text', text: '甲会话第一答。' }],
    { requestId: 'req-a1', modelId: 'hy3', modelName: 'Hy3', agentMessageCount: 2,
      statsSnapshot: { inputTokens: 1200, outputTokens: 60, cachedInputTokens: 800, cacheWriteTokens: 20, cacheMissTokens: 380, elapsedMs: 2000 } }, iso(TA + 7000))],
  ['m-a2u', (() => { const o = msg('user', [{ type: 'text', text: '<additional_data>\ncurrent_time: 演示\n</additional_data>' }],
    { requestId: 'req-a2', modelId: 'default', modelName: 'Auto', inputPhrase: [{ type: 'command', content: 'fix', expandContent: 'command:fix' }] });
    o.extra = L(JSON.parse(o.extra)); return o; })()],
  ['m-a2a', (() => { const o = msg('assistant', [{ type: 'text', text: '已修。' }],
    { requestId: 'req-a2', modelId: 'default', modelName: 'Auto', responseId: hex14(TA + 106000) });
    o.extra = L(JSON.parse(o.extra)); return o; })()],
  ['m-a3u', msg('user', '<user_query>\n甲会话第三问\n</user_query>', { requestId: 'req-a3', modelId: 'glm-4.7', modelName: 'GLM-4.7' }, iso(1789900201000))],
  ['m-a3a', msg('assistant', [{ type: 'text', text: '甲会话第三答。' }],
    { requestId: 'req-a3', modelId: 'glm-4.7', modelName: 'GLM-4.7',
      statsSnapshot: { inputTokens: 2000, outputTokens: 100, cachedInputTokens: 1500, cacheWriteTokens: 0, cacheMissTokens: 500, elapsedMs: 900 } }, iso(1789900203000))],
]);
// m-a2u 的 gen-<epoch 秒> 时间戳（老方言的一种书写）
(() => {
  const fp = path.join(A_DIR, 'messages', 'm-a2u.json');
  const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
  o.extra = JSON.stringify({ ...JSON.parse(o.extra), responseId: 'gen-' + Math.floor((TA + 100000) / 1000) + '-9f3c' });
  fs.writeFileSync(fp, L(o));
})();
fs.writeFileSync(path.join(A_DIR, 'index.json'), L({
  messages: ['m-a1u', 'm-a1a1', 'm-a1t1', 'm-a1a2', 'm-a2u', 'm-a2a', 'm-a3u', 'm-a3a']
    .map(id => ({ id, type: 'text', role: id.endsWith('u') ? 'user' : 'assistant', isComplete: true })),
  requests: reqA,
}));
fs.writeFileSync(path.join(HIST_A, 'wsaaaa', 'index.json'), L({   // 工作区级：name 在这里，不在会话那份里
  conversations: [{ id: CONV_A, type: 'craft', name: '甲会话标题', createdAt: iso(TA), lastMessageAt: iso(TA + 203000) },
    { id: 'conv-never-0000', type: 'craft', name: '盘上没有这个会话', createdAt: iso(TA) }],
  current: CONV_A,
}));
// 陷阱：会话目录旁那份 .index_bak.json —— 读它 = 条目翻倍
fs.writeFileSync(path.join(A_DIR, '.index_bak.json'), L({ requests: [{ id: 'req-bak', state: 'complete', messages: [] }], messages: [] }));
fs.writeFileSync(path.join(A_DIR, 'index.json.lock'), '');

// ============ 会话 B：3 轮（error / cancelled / 全没有时间戳），default 账号、宿主 VSCode ============
const CONV_B = 'conv-bbbb-0002';
const B_DIR = path.join(HIST_B, 'wsbbbb', CONV_B);
const TB = 1789902000000;
writeMsgs(B_DIR, [
  // B1：老方言（**没有 createdAt**，只有 hex14 responseId）；extra 直接给**对象**（新版两种都会出现）；
  //     用户正文是裸字符串、既没 inputPhrase 也没 <user_query> → 只能靠剥壳
  ['m-b1u', (() => { const o = msg('user', '<user_info>\nOS Version: win32\nWorkspace Folder: d:/proj/beta\n</user_info>\n乙会话的裸文本问句',
    { requestId: 'req-b1', modelId: 'glm-4.7', modelName: 'GLM-4.7' }); o.extra = { requestId: 'req-b1', modelId: 'glm-4.7', modelName: 'GLM-4.7' }; return o; })()],
  ['m-b1a1', (() => { const o = msg('assistant', [{ type: 'tool-call', toolCallId: 'call_b1', toolName: 'execute_command',
    args: { commands: ['ls -1'], content: '这一段不该是入参的全部' } }], { requestId: 'req-b1', modelId: 'glm-4.7', modelName: 'GLM-4.7' });
    o.extra = { requestId: 'req-b1', modelId: 'glm-4.7', modelName: 'GLM-4.7' }; return o; })()],
  ['m-b1t1', (() => { const o = msg('tool', [{ type: 'tool-result', toolCallId: 'call_b1', toolName: 'execute_command', isError: true,
    result: { status: 'error', success: false, errorMessage: '系统找不到指定的路径。',
      result: { type: 'execute_command_result', stdout: '', stderr: '系统找不到指定的路径。', exitCode: 1 } } }], {});
    return o; })()],
  ['m-b2u', msg('user', [{ type: 'text', text: '<user_query>乙会话第二问</user_query>' }], { requestId: 'req-b2' }, iso(1789903000000))],
  ['m-b2a1', msg('assistant', [{ type: 'tool-call', toolCallId: 'call_b2', toolName: 'execute_command', args: { commands: ['npm i'] } }],
    { requestId: 'req-b2', modelId: 'default', modelName: 'Auto' }, iso(1789903003000))],
  ['m-b2t1', msg('tool', [{ type: 'tool-result', toolCallId: 'call_b2', toolName: 'execute_command', isError: false,
    result: { status: 'cancelled', success: false, errorMessage: 'User cancel tool execution' } }], {}, iso(1789903005000))],
  ['m-b3u', msg('user', [{ type: 'text', text: '<system_reminder>提醒</system_reminder>\n乙会话第三问' }], { requestId: 'req-b3' })],
  ['m-b3a', msg('assistant', [{ type: 'tool-call', toolCallId: 'call_b3', toolName: 'read_file', args: { filePath: 'x' } }], { requestId: 'req-b3' })],
  ['m-b3t', msg('tool', [{ type: 'tool-result', toolCallId: 'call_b3', toolName: 'read_file', isError: false,
    result: { status: 'skipped', success: false, errorMessage: 'Execution skipped: the user does not want to wait' } }])],
]);
// 老方言的时间戳：全部只有 responseId（hex14 本地时间）
for (const [id, ms] of [['m-b1u', TB + 1000], ['m-b1a1', TB + 4000], ['m-b1t1', TB + 6000]]) {
  const fp = path.join(B_DIR, 'messages', id + '.json');
  const o = JSON.parse(fs.readFileSync(fp, 'utf8'));
  o.extra = L({ ...(typeof o.extra === 'string' ? JSON.parse(o.extra) : o.extra), responseId: hex14(ms) });
  fs.writeFileSync(fp, L(o));
}
// 陷阱：坏 JSON 的一条消息（同轮其余消息照常统计）
fs.writeFileSync(path.join(B_DIR, 'messages', 'm-broken.json'), '{"role":"user","message":"');
fs.writeFileSync(path.join(B_DIR, 'index.json'), L({
  messages: [{ id: 'm-b1u', type: 'text', role: 'user', isComplete: true }],
  requests: [
    { id: 'req-b1', type: 'craft', state: 'complete', messages: ['m-b1u', 'm-b1a1', 'm-b1t1'],
      usage: { inputTokens: 900, outputTokens: 30, totalTokens: 930, lastTokens: 930 } },
    { id: 'req-b2', type: 'craft', state: 'complete', messages: ['m-b2u', 'm-b2a1', 'm-b2t1', 'm-broken'] },  // 无 startedAt、无 usage
    { id: 'req-b3', type: 'craft', state: 'complete', messages: ['m-b3u', 'm-b3a', 'm-b3t'] },                // 一条时间戳都没有
  ],
}));
fs.writeFileSync(path.join(HIST_B, 'wsbbbb', 'index.json'), L({
  conversations: [{ id: CONV_B, type: 'craft', name: '', createdAt: iso(TB), lastMessageAt: iso(TB) }], current: CONV_B,
}));

// ============ 会话 C：index 里根本没有 requests[] —— 必须跳过而不是把整轮扫描带崩 ============
const C_DIR = path.join(HIST_B, 'wscccc', 'conv-dddd-0003');
fs.mkdirSync(C_DIR, { recursive: true });
fs.writeFileSync(path.join(C_DIR, 'index.json'), L({ messages: [], somethingElse: 1 }));
fs.writeFileSync(path.join(HIST_B, 'wscccc', 'index.json'), L({ conversations: [], current: '' }));

// ============ 并源的另一半：CodeBuddy **CLI** 的 ~/.codebuddy/projects/**/*.jsonl ============
// 侧栏只有一行 codebuddy，两个 kind 都往它名下挂。这份 fixture 存在的意义就是证明
// 「并到一行」不是「把 CLI 那半挤掉」—— 两边的条目必须同时在场、各按各的 kind 出详情。
const CLI_DIR = path.join(profile, '.codebuddy', 'projects', 'f-cli-proj');
fs.mkdirSync(CLI_DIR, { recursive: true });
const TC = 1789000000000;
const cUser = (id, ts, text) => L({ id, timestamp: ts, type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const cAsst = (mid, ts, text) => L({ id: mid, timestamp: ts, type: 'message', role: 'assistant',
  providerData: { messageId: mid, requestModelName: 'glm-4.7' },
  message: { usage: { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 400 } },
  content: [{ type: 'output_text', text }] });
fs.writeFileSync(path.join(CLI_DIR, 'sess-cli-0001.jsonl'), [
  cUser('cu1', TC, 'CLI 的第一问'), cAsst('ca1', TC + 1000, 'CLI 第一答'),
  L({ id: 'tm1', timestamp: TC + 2000, type: 'turn-metrics', durationMs: 2000, tokenDelta: 620 }),
  cUser('cu2', TC + 10000, 'CLI 的第二问'), cAsst('ca2', TC + 11000, 'CLI 第二答'),
  L({ id: 'tm2', timestamp: TC + 12000, type: 'turn-metrics', durationMs: 3000, tokenDelta: 620 }),
].join('\n') + '\n');

// ============ 噪声目录：都不是会话正文，一个字节都不许读 ============
fs.mkdirSync(path.join(DATA, 'default', 'VSCode', 'check-point', 'wsbbbb'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'default', 'VSCode', 'plan-task'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'default', 'genie-cache', 'wsbbbb', 'command-bar', CONV_B), { recursive: true });
fs.writeFileSync(path.join(DATA, 'default', 'genie-cache', 'wsbbbb', 'command-bar', CONV_B, 'index.json'),
  L({ conversations: [{ id: CONV_B, name: 'GENIE-CACHE-CANARY-不该出现' }] }));
// CodeBuddy 自己的凭据目录：acct 位上摆着，但下面没有 <Host>，靠结构判据挡在门外
const THE_KEY = 'bx-AUTH-CANARY-0001';
fs.mkdirSync(path.join(DATA, 'Public', 'auth'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'), L({ apiKey: THE_KEY }));
fs.writeFileSync(path.join(A_DIR, '.index_bak.json') + '.2', THE_KEY + '-bak');
fs.writeFileSync(path.join(DATA, 'Public', 'auth', 'workbuddy-desktop.info'), THE_KEY + '-info');

const env = {  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
};
const log = fs.openSync(path.join(work, 'server.log'), 'w');
fs.mkdirSync(path.join(work), { recursive: true });
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

async function snapshot(min) {
  for (let i = 0; i < 24; i++) {
    const s = await get('/api/snapshot?agent=codebuddy&limit=80');
    if ((s.entries || []).length >= min) return s;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=codebuddy&limit=80');
}
const det = async e => await get('/api/entry?id=' + encodeURIComponent(e.id) + '&full=1');

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 并源与发现（侧栏只有 codebuddy 一行）----
  // 先等首轮扫描出条目再取诊断：`已接入 · 0 条` 那一支走的是「一条都没解析出来」的 note，
  // 拿它断言「含 genie 扩展 N 条」会是假红（并源后两边都有条目才落进 ok 支）。
  const snap = await snapshot(8);
  const es = snap.entries || [];
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'codebuddy');
  ok('A · genie 扩展被挂成 codebuddy 的**额外根**（不是再开一行 codebuddy-ext）',
    !!drow && drow.kind === 'buddyjsonl' && Array.isArray(drow.sessionsExtra) && drow.sessionsExtra.includes(DATA),
    JSON.stringify(drow && { kind: drow.kind, extra: drow.sessionsExtra }));
  ok('A · 没有 codebuddy-ext 这一行', !diag.agents.some(r => r.name === 'codebuddy-ext'));
  ok('A · 主根仍是 CLI 的 ~/.codebuddy/projects', !!drow && drow.sessions === path.join(profile, '.codebuddy', 'projects'),
    drow ? String(drow.sessions) : '');
  ok('A · 诊断行的 note 把 genie 扩展那一半的条数写出来',
    !!drow && /含 genie 扩展 6 条/.test(drow.note || ''), (drow || {}).note || '');

  ok('B · 两个源并在一行：扩展 6 条 + CLI 2 条（会话 C 的无 requests[] 那份没造条目、.index_bak 没翻倍）',
    es.length === 8 && es.filter(e => String(e.id).startsWith('bx#')).length === 6 && es.filter(e => !String(e.id).startsWith('bx#')).length === 2,
    es.length + ' 条');
  ok('B · 两边条目的 agent 都是 codebuddy（没有第二个名字漏出来）',
    es.every(e => e.agent === 'codebuddy'), [...new Set(es.map(e => e.agent))].join(','));
  const by = p => es.find(e => e.preview === p) || {};
  const a1 = by('甲会话的第一问'), a2 = by('fix'), a3 = by('甲会话第三问');
  const b1 = by('乙会话的裸文本问句'), b2 = by('乙会话第二问'), b3 = by('乙会话第三问');
  ok('B · 轮 = requests[] 的一项（不按 role 猜）：A 会话 3 轮、B 会话 3 轮',
    [a1, a2, a3].every(e => e.session === CONV_A) && [b1, b2, b3].every(e => e.session === CONV_B));
  ok('B · preview ① extra.inputPhrase（命令类给命令名，不是一串壳标签）', a2.preview === 'fix', JSON.stringify(a2.preview));
  ok('B · preview ② <user_query> 兜底（inputPhrase 缺席时）', a1.preview === '甲会话的第一问', JSON.stringify(a1.preview));
  ok('B · preview ③ 剥已知壳标签（既没 inputPhrase 也没 user_query 的裸正文）',
    b1.preview === '乙会话的裸文本问句' && a3.preview === '甲会话第三问', JSON.stringify(b1.preview));
  ok('B · project 取首条 <user_info> 的 Workspace Folder（不是拿 md5 wsKey 凑）',
    a1.project === 'f:/proj/alpha' && b1.project === 'd:/proj/beta', a1.project + ' / ' + b1.project);
  ok('B · name 取**工作区级** index 的 conversations[].name', a1.name === '甲会话标题', JSON.stringify(a1.name));
  ok('B · 会话级 index 里没有 name 字段也不该有：盘上没有的会话名不得凭空造', !b1.name, JSON.stringify(b1.name));
  ok('B · time = startedAt（有则优先）', a1.time === TA && a3.time === 1789900200000, a1.time + '/' + a3.time);
  ok('B · time 缺 startedAt 时退到该轮最早的消息时间戳', a2.time === TA + 100000 && b2.time === 1789903000000,
    String(a2.time));
  ok('B · dur = 末条消息时间戳 − time（**不用文件 mtime**）',
    a1.dur === 7000 && a2.dur === 6000 && b1.dur === 5000, `dur=${a1.dur}/${a2.dur}/${b1.dur}`);
  ok('B · 一种时间戳书写：responseId 的 gen-<epoch 秒>', a2.time === TA + 100000, String(a2.time));
  ok('B · 另一种书写：responseId 前 14 位按**本地时间**解释（当成 UTC 就偏一个时区，time 立刻差 8 小时）',
    b1.time === TB + 1000, String(b1.time));
  ok('B · 两种时间戳都取不到 → time=0 + timeUnknown（不拿会话更新时刻冒充）',
    b3.time === 0 && b3.timeUnknown === true, `time=${b3.time} unknown=${b3.timeUnknown}`);
  ok('B · token：tin = input − cacheRead − cacheWrite（inputTokens **含**缓存）',
    a1.tin === 780 && a1.tcache === 1420 && a1.tout === 100, `tin=${a1.tin} tcache=${a1.tcache} tout=${a1.tout}`);
  ok('B · total 恒等式：tin+tout+tcache == totalTokens == Σ 各步 in+out（多步是**求和**不是末次）',
    a1.total === 2300 && a1.total === a1.tin + a1.tout + a1.tcache, `total=${a1.total}`);
  ok('B · cache 三兄弟缺席时：tin=input、tcache=0（老方言没这几个键）',
    b1.tin === 900 && b1.tcache === 0 && b1.total === 930, `tin=${b1.tin} tcache=${b1.tcache}`);
  ok('B · ctxUsed = usage.lastTokens；没有 lastTokens 时退末步 statsSnapshot 的 in+out',
    a1.ctxUsed === 1260 && a3.ctxUsed === 2100, `a1=${a1.ctxUsed} a3=${a3.ctxUsed}`);
  ok('B · ctx = 0（窗口容量只在扩展二进制里，不编分母）', a1.ctx === 0 && b1.ctx === 0, `ctx=${a1.ctx}`);
  ok('B · calls = 该轮 assistant 条数、tools = tool-call 块数（tool-result 不重复计）',
    a1.calls === 2 && a1.tools === 1 && b1.calls === 1 && b1.tools === 1, `a1 calls=${a1.calls} tools=${a1.tools}`);
  ok('B · 盘上缺失的那条消息不得凭空加统计（A2 引用了不存在的 m-ghost）',
    a2.calls === 1 && a2.tools === 0, `calls=${a2.calls} tools=${a2.tools}`);
  ok('B · 坏 JSON 的那条消息被跳过、同轮其余统计照旧（B2 里的 m-broken）',
    b2.calls === 1 && b2.tools === 1 && b2.tin === 0, `calls=${b2.calls} tools=${b2.tools}`);
  ok('B · toolNames 逐个累计', a1.toolNames && a1.toolNames.read_file === 1, JSON.stringify(a1.toolNames || {}));
  ok('B · models 取 modelName（display 名，不是 modelId 的 hy3/glm-4.7）',
    JSON.stringify(a1.models) === '["Hy3"]' && JSON.stringify(b1.models) === '["GLM-4.7"]' && JSON.stringify(a3.models) === '["GLM-4.7"]',
    JSON.stringify(a1.models) + ' ' + JSON.stringify(b1.models));
  ok('B · status：result.status===error 才标红', b1.status === 'error' && a1.status === 'ok' && b2.status === 'ok',
    `b1=${b1.status} b2=${b2.status}`);
  ok('B · cancelled 记中断而不是失败', b2.aborted === true && b2.status === 'ok', `aborted=${b2.aborted}`);
  ok('B · skipped **两头都不记**（用户自己不想等，不是故障）',
    b3.aborted === false && b3.status === 'ok', `aborted=${b3.aborted} status=${b3.status}`);
  ok('B · finished：非末轮恒 true，末轮看 state（running → false，complete → true）',
    a1.finished === true && a3.finished === false && b3.finished === true,
    `a1=${a1.finished} a3=${a3.finished} b3=${b3.finished}`);

  // ---- C. 详情 ----
  const dA1 = await det(a1), dA2 = await det(a2), dB1 = await det(b1), dB3 = await det(b3);
  ok('C · user 全文（保留 <user_query> 里的原话，不含 <user_info> 那坨壳）',
    dA1.user === '甲会话的第一问', JSON.stringify(dA1.user));
  ok('C · 多段 assistant 正文拼接，reasoning 也带出来',
    dA1.assistant.includes('先看一眼。') && dA1.assistant.includes('甲会话第一答。') && dA1.assistant.includes('想了一下'),
    JSON.stringify(dA1.assistant).slice(0, 60));
  ok('C · 工具按 toolCallId 回填出参（取 result.result.content）',
    dA1.tools.length === 1 && dA1.tools[0].output.includes('alpha 正文'), JSON.stringify(dA1.tools.map(t => t.name)));
  ok('C · 逐工具耗时 = tool-call → tool-result 的时间戳差', dA1.tools[0].dur === 1000, `dur=${dA1.tools[0].dur}`);
  ok('C · 入参是对象：commands 没被 content 键吞掉（toText 那种写法会只剩一段）',
    dB1.tools[0].input.includes('ls -1') && dB1.tools[0].input.includes('content'),
    dB1.tools[0].input.replace(/\s+/g, ' ').slice(0, 70));
  ok('C · 出参把 stderr 带出来、错误原话进 tools[].error',
    dB1.tools[0].output.includes('系统找不到指定的路径。') && dB1.tools[0].error === '系统找不到指定的路径。',
    JSON.stringify(dB1.tools[0].error));
  ok('C · 新版逐次 token + 逐次 dur 来自 extra.statsSnapshot',
    dA1.calls.length === 2 && dA1.calls[0].tin === 400 && dA1.calls[0].tcache === 600 && dA1.calls[0].tout === 40 &&
    dA1.calls[0].dur === 1500 && dA1.calls[1].dur === 2000,
    `call0=${JSON.stringify(dA1.calls.map(c => [c.tin, c.tout, c.dur]))}`);
  ok('C · 逐次调用带上它这一批发起的工具名', JSON.stringify(dA1.calls[0].tools) === '["read_file"]', JSON.stringify(dA1.calls[0].tools || []));
  ok('C · 老方言没有 statsSnapshot ⇒ 逐次 token 留 null（不印假 0）、dur 退化成相邻时间戳差',
    dB1.calls.length === 1 && dB1.calls[0].tin === null && dB1.calls[0].tout === null && dB1.calls[0].dur === 3000,
    `tin=${dB1.calls[0].tin} dur=${dB1.calls[0].dur}`);
  ok('C · skipped 的工具不进 tools[].error（否则失败排行会把用户的选择算成故障）',
    dB3.tools.length === 1 && dB3.tools[0].error === null && dB3.tools[0].output.includes('Execution skipped'),
    JSON.stringify(dB3.tools[0].error));
  ok('C · 正常轮的 callsNote 是口径说明（讲清含缓存与不编分母）',
    dA1.callsNote.includes('inputTokens') && dA1.callsNote.includes('含') && dA1.callsNote.includes('ctx'),
    dA1.callsNote.slice(0, 60));
  ok('C · 失败轮的 callsNote 让位给错误原话（一行装两条，挑可行动的那条）',
    dB1.callsNote.includes('系统找不到指定的路径。') && !dB1.callsNote.includes('inputTokens'), dB1.callsNote.slice(0, 90));
  ok('C · 详情带 v（mtime:size 版本），用于页面缓存失效', typeof dA1.v === 'string' && dA1.v.includes(':'), String(dA1.v));

  // ---- D. 整份重写 + 逐条签名（本 kind 的正题）----
  // 一次重写同时干三件事：追加 A4、把在跑的 A3 收成 complete、**同字节数原地改** A1 的工具出参正文。
  const idxA = path.join(A_DIR, 'index.json');
  const payload = JSON.parse(fs.readFileSync(idxA, 'utf8'));
  payload.requests[2].state = 'complete';
  payload.requests.push({ id: 'req-a4', type: 'craft', state: 'complete', startedAt: 1789900300000,
    messages: ['m-a4u', 'm-a4a'], usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320, lastTokens: 320 } });
  payload.messages = payload.messages || [];
  fs.writeFileSync(idxA, L(payload));
  writeMsgs(A_DIR, [
    ['m-a4u', msg('user', '<user_query>\n追加的第四问\n</user_query>', { requestId: 'req-a4', modelName: 'Hy3' }, iso(1789900301000))],
    ['m-a4a', msg('assistant', [{ type: 'text', text: '已追加。' }], { requestId: 'req-a4', modelName: 'Hy3' }, iso(1789900302000))],
  ]);
  const t1fp = path.join(A_DIR, 'messages', 'm-a1t1.json');
  const before = fs.readFileSync(t1fp, 'utf8');
  const after = before.replace('alpha 正文', 'beta 正文');        // 'alpha'/'beta' 等长 ⇒ **文件字节数不变**
  fs.writeFileSync(t1fp, after);
  const mt = fs.statSync(t1fp);
  fs.utimesSync(t1fp, mt.atime, new Date(mt.mtimeMs + 1500));     // 只让 mtime 动
  let a4 = null;
  for (let i = 0; i < 24 && !a4; i++) {
    await sleep(500);
    a4 = ((await get('/api/snapshot?agent=codebuddy&limit=80')).entries || []).find(x => x.preview === '追加的第四问');
  }
  ok('D · 整份重写后新轮被扫出（tin=input，无 cache 桶）', !!a4 && a4.tin === 300 && a4.total === 320,
    a4 ? `tin=${a4.tin} total=${a4.total}` : '');
  const es2 = (await get('/api/snapshot?agent=codebuddy&limit=80')).entries || [];
  const r1 = es2.find(e => e.preview === '甲会话的第一问'), r3 = es2.find(e => e.preview === '甲会话第三问');
  ok('D · 旧条目没被重发/漂移（共 9 条、首轮 time/token 与 id 全不变）',
    es2.length === 9 && !!r1 && r1.time === TA && r1.tin === 780 && r1.id === a1.id, String(es2.length));
  ok('D · 上一轮 running 被就地收成 finished（新轮把它收了口）', !!r3 && r3.finished === true, `finished=${r3 && r3.finished}`);
  const dA1b = await det(r1);
  ok('D · ⚠️ 同字节数原地改正文必须认出来（逐条缓存签名含 mtime，只比 size 就会漏）',
    dA1b.tools[0].output.includes('beta 正文') && !dA1b.tools[0].output.includes('alpha 正文'),
    dA1b.tools[0].output.slice(0, 30));

  // ---- E. 复现包 ----
  const repro = await get('/api/repro?id=' + encodeURIComponent(a1.id));
  ok('E · /api/repro 认得这个条目并给出会话 index 路径', !!repro.ok && repro.raw && repro.raw.file === idxA,
    JSON.stringify(repro.raw && repro.raw.file).slice(0, 60));
  ok('E · extractable:false + note 指路给 messages/ 里被引用的那几条（不硬凑片段）',
    !!repro.raw && repro.raw.extractable === false && /messages\//.test(repro.raw.note || ''), (repro.raw || {}).note || '');
  ok('E · meta.parserRev.buddyext = 1（忘了登记就红）',
    !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.buddyext === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.buddyext));

  // ---- F. 手动添加：五种写法都认，无关目录明确失败 ----
  // ⚠️ 用的是这份 store 的**副本**：并源之后真实 DATA 根已经归 codebuddy 的 sessionsExtra 了，
  // 再手工加一遍就是「两个 agent 扫同一批文件」——条目 id 只由路径+轮 id 决定，后者会把
  // agent 标签整个抢走，B/D/H 的计数会随扫描先后漂。那种覆盖行为不是本 kind 的口径，不在此断言。
  let n = 0;
  const MINI = path.join(work, 'manual', 'Data');
  fs.cpSync(DATA, MINI, { recursive: true });
  const FORMS = [
    ['CodeBuddyExtension 那一层（Data 的父目录）', path.join(work, 'manual')],
    ['直接填 Data', MINI],
    ['填 <Data>/default', path.join(MINI, 'default')],
    ['填 <Data>/default/VSCode', path.join(MINI, 'default', 'VSCode')],
    ['填 uuid 账号（重复那一层）', path.join(MINI, ACCT_A, 'CodeBuddyIDE', ACCT_A)],
  ];
  for (const [lbl, p] of FORMS) {
    const nm = 'bxman' + (++n);
    const add = await post('/api/agents', { name: nm, path: p });
    ok('F · 手工填「' + lbl + '」识别成功', !!add.ok && add.kind === 'buddyext', JSON.stringify(add).slice(0, 110));
    if (add.ok) await fetch(base + '/api/agents?name=' + encodeURIComponent(nm), { method: 'DELETE' });
  }
  for (const [lbl, p] of [['CLI 的 ~/.codebuddy（那是另一家的数据）', path.join(profile, '.codebuddy')],
    ['无关目录 AppData/Roaming', path.join(profile, 'AppData', 'Roaming')]]) {
    fs.mkdirSync(p, { recursive: true });
    const nm = 'bxbad' + (++n);
    const bad = await post('/api/agents', { name: nm, path: p });
    ok('F · 手工填「' + lbl + '」不会被 buddyext 误接', !bad.ok || bad.kind !== 'buddyext', JSON.stringify(bad).slice(0, 110));
    if (bad.ok) await fetch(base + '/api/agents?name=' + encodeURIComponent(nm), { method: 'DELETE' });
  }

  // ---- G. 不进 OFF_KINDS：不写 index/buddyext.json ----
  const SH = await import('../parsers/shared.mjs');
  ok('G · buddyext 不在 OFF_KINDS（整份重写、没有 off 可续读）', SH.OFF_KINDS.has('buddyext') === false);
  ok('G · PARSER_REV.buddyext 已登记（管搜索分片作废）', SH.PARSER_REV.buddyext === 1, String(SH.PARSER_REV.buddyext));
  await sleep(3600);   // 给一次落盘窗口
  ok('G · 盘上确实没有 index/buddyext.json',
    !fs.existsSync(path.join(profile, '.agent-acta', 'index', 'buddyext.json')));

  // ---- H. 并源稳定性：连扫几轮不能翻回两行、也不能 0↔N 闪 ----
  // 并源后 codebuddy 的 conf 是「主根 + 额外根」，两边各由 discoverAgents 每轮重算。
  // 这里守的是两个真实事故形状：额外根被 dirname 重嗅改坏（comate 的 0↔N 闪）、
  // 以及上一版那条 codebuddy-ext 又被自动发现注册回来（同一批会话在侧栏出现两次）。
  const before2 = await get('/api/snapshot?agent=codebuddy&limit=80');
  await sleep(7000);   // ≈ 两轮扫描
  const dg2 = await get('/api/diagnose');
  const row2 = dg2.agents.find(r => r.name === 'codebuddy');
  const after2 = await get('/api/snapshot?agent=codebuddy&limit=80');
  ok('H · 连续扫描后 codebuddy 的 kind / 两个根都没被改坏',
    !!row2 && row2.kind === 'buddyjsonl' && row2.sessionsExtra.includes(DATA) &&
    row2.sessions === path.join(profile, '.codebuddy', 'projects'), (row2 || {}).kind + ' ' + JSON.stringify((row2 || {}).sessionsExtra));
  ok('H · codebuddy-ext 没有被重新注册回来（同一批会话不出现两次）',
    !dg2.agents.some(r => r.name === 'codebuddy-ext'));
  ok('H · 条数没闪（不是一会儿有一会儿没）',
    (before2.entries || []).length === 9 && (after2.entries || []).length === 9,
    `${(before2.entries || []).length} → ${(after2.entries || []).length}`);

  // ---- I. 安全：凭据 / genie-cache / .index_bak 的内容不得出现在任何响应里 ----
  const bodies = [['/api/snapshot', await get('/api/snapshot?agent=codebuddy&limit=80')],
    ['/api/entry', dA1b], ['/api/diagnose', dg2], ['/api/repro', repro], ['/api/entry(失败轮)', dB1]];
  for (const can of [THE_KEY, 'GENIE-CACHE-CANARY']) {
    const hits = bodies.filter(([, b]) => JSON.stringify(b).includes(can)).map(([p]) => p);
    ok('I · 「' + can + '」不出现在任何响应里（Public/auth、genie-cache、.index_bak 都不该被读）',
      hits.length === 0, hits.join(' '));
  }

  // ---- J. 「扩展根为什么没探到」那句病历（诊断行 / --doctor / [discover] 日志共用） ----
  // 四种成因必须分开说：没装扩展 / 没有 Data/ / <host> 名不认得 / 没有 history/。
  // 原来只有一句「这台机器上没有」，等于什么都没说 —— 同事报「读不到 codebuddy」只能远程敲命令问盘。
  // ⚠️ 走 ctx 参数（与 basesFor 同一套平台上下文）而不是改 process.env：本机真有这份数据，
  //   不显式隔离就会拿到真目录（HERMES_HOME 那个坑的同款形状）。
  const D = await import('../parsers/discovery.mjs');
  const whyIn = sub => {
    const root = path.join(work, 'why-' + sub);
    fs.mkdirSync(root, { recursive: true });
    return D.buddyExtMissingWhy({ platform: 'win32', home: root, env: { APPDATA: root, LOCALAPPDATA: root } });
  };
  const mkWhy = (sub, ...rel) => {
    fs.mkdirSync(path.join(work, 'why-' + sub, 'CodeBuddyExtension', ...rel), { recursive: true });
    return whyIn(sub);
  };
  { const w = whyIn('absent');
    ok('J · 没装扩展 ⇒ 说「没有 CodeBuddyExtension 目录」并把候选路径列出来', /没有 CodeBuddyExtension 目录/.test(w) && w.includes('CodeBuddyExtension'), w); }
  { const w = mkWhy('nodata', 'Cache', 'x');
    ok('J · 有目录但没有 Data ⇒ 报出实际看到的子目录', /下面没有 Data\//.test(w) && w.includes('Cache'), w); }
  { const w = mkWhy('empty', 'Data');
    ok('J · Data 是空的 ⇒ 说一个账号目录都没有', /Data\/ 是空的/.test(w), w); }
  { const w = mkWhy('badhost', 'Data', 'default', 'CodeBuddyCN', 'history');
    ok('J · <host> 名不在白名单 ⇒ 点名那个名字（新版换宿主名就靠这一句）', /名都不是那三个宿主/.test(w) && w.includes('CodeBuddyCN'), w); }
  { const w = mkWhy('nohist', 'Data', 'default', 'VSCode', 'check-point');
    ok('J · host 名对得上但没 history ⇒ 说的是 history 而不是宿主名', /没有 history\//.test(w) && w.includes('default') && w.includes('VSCode'), w); }
  { const w = mkWhy('good', 'Data', 'default', 'JetBrains', 'history');
    ok('J · 探到了就**不解释**（回空串，调用方据此不写那句）', w === '', w); }
} catch (e) {
  fail++;
  console.log('  ✗ 测试执行异常：' + e.message + '\n' + (e.stack || '').split('\n').slice(1, 4).join('\n'));
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ buddyext 解析器全流程通过');
process.exit(fail ? 1 : 0);
