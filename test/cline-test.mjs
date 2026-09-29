// cline（Cline CLI 3.x）解析器回归测试。
//
// 覆盖（骨架与 openclaw / comate 同款；本 kind 的两个特点决定了断言的形状：
// **整份 JSON 每次整体重写** ⇒ 没有 off 增量，**不在 OFF_KINDS** ⇒ 也没有「老 index 复活」那一节）：
//   A. 自动发现：隔离 profile 下 ~/.cline/data/sessions 被 candidateBases 铺出、sniffBase 认成 cline
//      并把 sessions 解析到 <data>/sessions 根；CLINE_SESSION_DATA_DIR 指哪儿认哪儿（在进程内直接问
//      candidateBases —— 环境变量那一支不值得为它再起一个服务）；无关目录 / IDE 壳目录不误接；
//   B. 解析：只按「role=user 且 content 有非空 text 块」开轮（**tool_result 也是 role:user**，
//      只看 role 会把 3 轮切成 5 轮）/ token 口径 **inputTokens 含缓存** ⇒ tin = input−cacheRead−cacheWrite、
//      tcache = 两个 cache 桶、total = tin+tout+tcache = Σinput+Σoutput（与产品自己的会话级 usage 同一个数）/
//      ctxUsed = 轮内**末次**调用的 input / ctx 恒 0（模型目录只嵌在二进制里，不编分母）/
//      calls=assistant 条数、tools=tool_use 个数（tool_result 不重复计）/ toolNames / models 取 modelInfo.id /
//      session=会话 id、name=清单 metadata.title（无 title 时不给）/ project=清单 cwd /
//      dur=轮内末条 ts − 轮首 ts / 失败口径：tool_result.content[] **逐项** success===false → 整轮 status=error；
//      无中断信号 ⇒ aborted 恒 false；末轮 finished=false；
//   C. 详情：整份重读按 src.turn 切；用户输入剥 <user_input> 与 <mode_notice>；多段 assistant 正文拼接；
//      工具按 tool_use_id 回填出参 + 逐工具耗时；**入参是对象**（带 content 键也不能被 toText 吞掉只剩一段）；
//      calls 逐次明细 + callsNote 说明「含缓存」口径与 calls[].dur=0；失败轮 callsNote 带错误原话；
//   D. 增量（本 kind 的正题）：会话进行中整份重写 → 下一轮扫描只多出新的那一条、旧条目不重发不漂移，
//      上一轮的 finished 被就地修正成 true；
//   E. /api/repro：整份 JSON 切不出「该轮原始片段」⇒ 诚实标 extractable:false 并说明原因（不硬凑）；
//      meta.parserRev.cline=1（PARSER_REV 里登记了它，管的是搜索分片作废）；
//   F. 手动添加：五种写法（~/.cline、data、sessions、单个会话目录、直接填那份 messages.json）都认，
//      指到无关目录明确失败；
//   G. 安全：settings/providers.json 的 apiKey 与 messages.json 的 system_prompt 都不许出现在任何响应里。
//
//   真实形状约束（早期写错、本测试守住）：
//     · 同目录那份 <sid>.compaction.json 里**复制了一批消息**（合成摘要 + 尾部原样搬运，连 metrics 都带着）——
//       扫描侧必须不读它，否则条目数翻倍。fixture 特意放了一份，条目数必须仍是 4。
//     · 首条用户消息之前的 assistant（含 metrics）不得成轮、不得进任何一轮的 token。
//     · 空 / 纯空白用户消息不开轮（开了就让「扫到 N 轮」与「详情第 N 轮」错位）。
//
//   node cline-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14640;   // 全 test/ 互不重复（见 selftest.mjs 顶部约束）

const work = path.join(os.tmpdir(), 'al-cline-' + Date.now());
const profile = path.join(work, 'profile');
// 生产摆法：~/.cline/data/{sessions/<会话 id>/{<id>.json, <id>.messages.json}, settings/providers.json}
const DATA = path.join(profile, '.cline', 'data');
const SESS = path.join(DATA, 'sessions');
const SID_A = '1790219179068_5mund';
const SID_B = '1790219999999_zzzother';
const DIR_A = path.join(SESS, SID_A);
const DIR_B = path.join(SESS, SID_B);
fs.mkdirSync(DIR_A, { recursive: true });
fs.mkdirSync(DIR_B, { recursive: true });
fs.mkdirSync(path.join(DATA, 'settings'), { recursive: true });

const THE_KEY = 'sk-CLINE-LEAK-CANARY-0002';
const THE_PROMPT_MARK = 'You are Cline, an AI coding agent.';

const L = o => JSON.stringify(o);
// 用户消息：正文被产品自己的标签包着（不剥壳，卡片预览就是一串标签）
const uMsg = (id, text, ts) => ({ id, role: 'user', ts, content: [{ type: 'text', text }] });
const uTool = (id, toolUseId, name, content, ts) => ({
  id, role: 'user', ts, content: [{ type: 'tool_result', tool_use_id: toolUseId, name, content }],
});
const aMsg = (id, ts, blocks, m = {}) => ({
  id, role: 'assistant', ts, modelInfo: { id: m.model || 'gpt-5.6-luna', provider: 'openai-compatible' },
  metrics: { inputTokens: m.in || 0, outputTokens: m.out || 0, cacheReadTokens: m.cr || 0, cacheWriteTokens: m.cw || 0 },
  content: blocks,
});
const txt = t => ({ type: 'text', text: t });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const doc = (sid, messages) => L({
  version: 1, updated_at: '2026-09-24T03:38:33.032Z', agent: 'lead', sessionId: sid,
  origin: { source: 'cli', mode: 'user', sessionId: sid, version: '3.0.64' },
  messages, system_prompt: THE_PROMPT_MARK + ' ' + 'x'.repeat(200),
});
const man = (sid, cwd, title) => L({
  version: 1, session_id: sid, source: 'cli', pid: 29216, started_at: '2026-09-24T03:06:19.082Z',
  exit_code: null, status: 'idle', interactive: true, provider: 'openai-compatible',
  model: 'gpt-5.6-luna', cwd, workspace_root: cwd, team_name: 'team-GwQcO',
  prompt: '<user_input mode="act">（清单里的首条 prompt）</user_input>',
  metadata: title ? { title, totalCost: 0, usage: { inputTokens: 1, outputTokens: 1 } } : { totalCost: 0 },
  messages_path: path.join(SESS, sid, sid + '.messages.json'),
});

// —— 会话 A：3 轮。轮 1 纯问答；轮 2 工具循环（其中一条工具**逐项**失败）；轮 3 只有缓存命中的末次调用。
//    噪声：首条 user 之前的 assistant（带 metrics）、纯空白 user、只有 tool_result 的 user。——
const T1 = 1789976708328, T2 = 1789976758328, T3 = 1789976800000;
const msgsA = [
  aMsg('m-noise', T1 - 500, [txt('（无主的开场白，不该成轮）')], { in: 99999, out: 999 }),
  uMsg('m-noise-2', '   ', T1 - 400),
  uMsg('m-u1', '<user_input mode="act">第一轮问话</user_input>', T1),
  aMsg('m-a1', T1 + 5000, [txt('第一段回答')], { in: 4000, out: 200 }),
  uMsg('m-u2', '<user_input mode="act">第二轮，带工具</user_input>', T2),
  aMsg('m-a2', T2 + 1000, [txt('我查一下。'),
    use('call_1', 'fetch_web_content', { requests: [{ url: 'https://a.example' }] }),
    // 入参对象里**故意带一个 content 键**：toText 那种「见 content 就只回它」的写法会把 commands 吞掉
    use('call_2', 'run_commands', { commands: ['ls -1'], content: '这一段不该是入参的全部' })],
  { in: 5000, out: 300, cr: 4000, cw: 10 }),
  uTool('m-t1', 'call_1', 'fetch_web_content', [{ query: 'https://a.example', result: '页面正文A', success: true }], T2 + 2000),
  uTool('m-t2', 'call_2', 'run_commands', [{ query: 'ls -1', result: '[Command exited with code 1]', success: false, error: 'Command exited with code 1' }], T2 + 3500),
  aMsg('m-a3', T2 + 6000, [txt('结论是……')], { in: 8000, out: 400, cr: 7000 }),
  uMsg('m-u3', '<user_input mode="act">第三轮收尾</user_input>', T3),
  aMsg('m-a4', T3 + 1500, [txt('收尾')], { in: 9000, out: 100, cr: 8500 }),
];
fs.writeFileSync(path.join(DIR_A, SID_A + '.messages.json'), doc(SID_A, msgsA));
fs.writeFileSync(path.join(DIR_A, SID_A + '.json'), man(SID_A, 'C:\\work\\a', 'cline 会话标题 A'));
// 陷阱：压缩快照里复制了一份消息（含合成摘要）。读它 = 条目翻倍。
fs.writeFileSync(path.join(DIR_A, SID_A + '.compaction.json'), L({
  version: 1, updated_at: '2026-09-24T03:40:00.000Z', conversation_id: 'c1',
  source_message_count: msgsA.length, source_prefix_hash: 'sha256:0', source_last_message_key: 'id:m-a4',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Context summary:\n\n## Goal（摘要里复制的正文）' }] },
    ...msgsA.map(m => ({ ...m, metrics: { inputTokens: 424242, outputTokens: 424242 } }))],
}));

// —— 会话 B：1 轮，清单**没有 title**；用户输入里夹一段 <mode_notice>（切模式的留痕，不该进正文）。——
const T4 = 1789976900000;
fs.writeFileSync(path.join(DIR_B, SID_B + '.messages.json'), doc(SID_B, [
  uMsg('m-u4', '<mode_notice>模式已切换到 plan</mode_notice>\n<user_input mode="plan">B 会话的一轮</user_input>', T4),
  aMsg('m-a5', T4 + 800, [txt('B 的回答')], { in: 1000, out: 50, cw: 200 }),
]));
fs.writeFileSync(path.join(DIR_B, SID_B + '.json'), man(SID_B, 'D:\\proj\\b', null));

// 密钥文件：解析器**一个字节都不许读**，也不能在任何响应里出现
fs.writeFileSync(path.join(DATA, 'settings', 'providers.json'), L({
  version: 1, lastUsedProvider: 'openai-compatible',
  providers: { 'openai-compatible': { settings: { apiKey: THE_KEY, model: 'gpt-5.6-luna', baseUrl: 'https://example.invalid/v1' } } },
}));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
// 本机若真设过这两个变量，隔离 profile 会被带到真实 ~/.cline 上（与 hermes 的 HERMES_HOME 同源坑）
delete env.CLINE_SESSION_DATA_DIR;
delete env.CLINE_DATA_DIR;
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

async function snapshot(min) {
  for (let i = 0; i < 24; i++) {
    const snap = await get('/api/snapshot?agent=cline&limit=50');
    if ((snap.entries || []).length >= min) return snap;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=cline&limit=50');
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'cline');
  ok('A · cline 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · ~/.cline 被认成 cline，sessions 解析到 <data>/sessions 根',
    !!drow && drow.kind === 'cline' && drow.sessions === SESS, drow ? String(drow.sessions) : '');

  // ---- B. 解析 ----
  const snap = await snapshot(4);
  const es = snap.entries || [];
  ok('B · 两个会话共 4 轮（compaction 快照没被读、tool_result 没开轮）', es.length === 4, es.length + ' 条');
  const e1 = es.find(e => e.preview === '第一轮问话') || {};
  const e2 = es.find(e => e.preview === '第二轮，带工具') || {};
  const e3 = es.find(e => e.preview === '第三轮收尾') || {};
  const e4 = es.find(e => e.preview === 'B 会话的一轮') || {};
  ok('B · 噪声条目没开出轮（预览里无「（无主的开场白）」、也没有空白轮）',
    !es.some(e => /无主的开场白|Context summary/.test(e.preview || '')));
  ok('B · time = 该 user 消息的 ts', e1.time === T1, String(e1.time));
  ok('B · 轮 1：tin=input 直接取（cache 全 0）、tout、total', e1.tin === 4000 && e1.tout === 200 && e1.total === 4200,
    `tin=${e1.tin} tout=${e1.tout} total=${e1.total}`);
  ok('B · 轮 2：tin = Σ(input − cacheRead − cacheWrite) = 990+1000（inputTokens **含**缓存）', e2.tin === 1990, `tin=${e2.tin}`);
  ok('B · 轮 2：tcache = cacheRead+cacheWrite = 4010+7000', e2.tcache === 11010, `tcache=${e2.tcache}`);
  ok('B · total 恒等式：tin+tout+tcache == Σinput+Σoutput（与产品自己的会话级 usage 同一个数）',
    e2.total === 13700 && e2.total === e2.tin + e2.tout + e2.tcache, `total=${e2.total}`);
  ok('B · ctxUsed = 轮内**末次**调用的 input（含缓存，不是最大值）', e2.ctxUsed === 8000 && e3.ctxUsed === 9000,
    `e2=${e2.ctxUsed} e3=${e3.ctxUsed}`);
  ok('B · ctx = 0（窗口容量只在 CLI 二进制里，不编分母）', e1.ctx === 0 && e2.ctx === 0, `ctx=${e2.ctx}`);
  ok('B · calls = assistant 条数、tools = tool_use 个数（tool_result 不重复计）',
    e2.calls === 2 && e2.tools === 2 && e1.calls === 1 && e1.tools === 0, `calls=${e2.calls} tools=${e2.tools}`);
  ok('B · toolNames 逐个累计', e2.toolNames && e2.toolNames.fetch_web_content === 1 && e2.toolNames.run_commands === 1,
    JSON.stringify(e2.toolNames || {}));
  ok('B · models 取 modelInfo.id', JSON.stringify(e1.models) === '["gpt-5.6-luna"]', JSON.stringify(e1.models));
  ok('B · session = 会话 id', e1.session === SID_A && e4.session === SID_B, String(e1.session));
  ok('B · name = 清单 metadata.title', e1.name === 'cline 会话标题 A', JSON.stringify(e1.name));
  ok('B · 无 title 时不给 name（不拿预览顶包）', !e4.name, JSON.stringify(e4.name));
  ok('B · project = 清单 cwd', e1.project === 'C:\\work\\a' && e4.project === 'D:\\proj\\b', String(e1.project));
  ok('B · dur = 轮内末条 ts − 轮首 ts（tool_result 也算轮内事件）',
    e1.dur === 5000 && e2.dur === 6000 && e3.dur === 1500, `dur=${e1.dur}/${e2.dur}/${e3.dur}`);
  ok('B · 逐项失败的 tool_result → 整轮 status=error（与 minimax/openclaw 同口径）',
    e2.status === 'error' && e1.status === 'ok' && e3.status === 'ok', `e2=${e2.status}`);
  ok('B · 没有逐轮中断信号 ⇒ aborted 恒 false', [e1, e2, e3, e4].every(e => e.aborted === false));
  ok('B · 末轮 finished=false，其余 true', e1.finished === true && e2.finished === true && e3.finished === false,
    `e1=${e1.finished} e3=${e3.finished}`);

  // ---- C. 详情 ----
  const det = async e => await get('/api/entry?id=' + encodeURIComponent(e.id) + '&full=1');
  const d1 = await det(e1), d2 = await det(e2), d4 = await det(e4);
  ok('C · 用户输入剥掉 <user_input> 壳', d1.user === '第一轮问话', JSON.stringify(d1.user));
  ok('C · <mode_notice> 留痕不进正文', d4.user === 'B 会话的一轮', JSON.stringify(d4.user));
  ok('C · 轮内多段 assistant 正文拼接', d2.assistant.includes('我查一下。') && d2.assistant.includes('结论是……'),
    JSON.stringify(d2.assistant).slice(0, 90));
  ok('C · 工具按 tool_use_id 回填出参', d2.tools.length === 2 && d2.tools[0].output.includes('页面正文A'),
    JSON.stringify(d2.tools.map(t => t.name)));
  ok('C · 逐工具耗时 = tool_result.ts − tool_use.ts', d2.tools[0].dur === 1000 && d2.tools[1].dur === 2500,
    `dur=${d2.tools.map(t => t.dur).join('/')}`);
  ok('C · 失败项原话进 tools[].error（成功的保持 null）',
    d2.tools[1].error === 'Command exited with code 1' && d2.tools[0].error === null, JSON.stringify(d2.tools[1].error));
  ok('C · 入参是对象：commands 没被 content 键吞掉', d2.tools[1].input.includes('ls -1') && d2.tools[1].input.includes('content'),
    d2.tools[1].input.replace(/\s+/g, ' ').slice(0, 70));
  ok('C · 逐项结果里的 query 当小标题带出来', d2.tools[0].output.includes('https://a.example'), d2.tools[0].output.slice(0, 40));
  ok('C · calls 逐次明细（含缓存口径 + dur=0）',
    d2.calls.length === 2 && d2.calls[0].tin === 990 && d2.calls[0].tcache === 4010 &&
    d2.calls[1].tin === 1000 && d2.calls[1].tout === 400 && d2.calls[1].dur === 0 && d2.calls[0].model === 'gpt-5.6-luna',
    `calls=${JSON.stringify(d2.calls.map(c => [c.tin, c.tcache, c.dur]))}`);
  ok('C · calls 带上它这一批工具名', JSON.stringify(d2.calls[0].tools) === '["fetch_web_content","run_commands"]',
    JSON.stringify(d2.calls[0].tools));
  ok('C · callsNote 说清「inputTokens 含缓存」与 compaction 回落（没有失败的轮上是口径说明）',
    d1.callsNote.includes('含') && d1.callsNote.includes('inputTokens') && d1.callsNote.includes('compact'), d1.callsNote.slice(0, 60));
  ok('C · 失败轮的 callsNote 让位给错误原话（一行 note 装两条，挑可行动的那条 —— 与 openclaw 同款取舍）',
    d2.callsNote.includes('Command exited with code 1') && d2.callsNote.includes('不落盘') && !d2.callsNote.includes('inputTokens'),
    d2.callsNote.slice(0, 100));
  ok('C · 详情带 v（mtime:size 版本），用于页面缓存失效', typeof d1.v === 'string' && d1.v.includes(':'), String(d1.v));

  // ---- D. 整份重写后的增量（本 kind 的正题）----
  const rewritten = JSON.parse(fs.readFileSync(path.join(DIR_A, SID_A + '.messages.json'), 'utf8'));
  const T5 = 1789976850000;
  rewritten.updated_at = '2026-09-24T04:00:00.000Z';
  rewritten.messages.push(uMsg('m-u5', '<user_input mode="act">再确认一下整份重写</user_input>', T5));
  rewritten.messages.push(aMsg('m-a6', T5 + 900, [txt('已追加。')], { in: 9500, out: 30, cr: 9000 }));
  fs.writeFileSync(path.join(DIR_A, SID_A + '.messages.json'), JSON.stringify(rewritten, null, 2));
  let e5 = null;
  for (let i = 0; i < 24 && !e5; i++) {
    await sleep(500);
    e5 = ((await get('/api/snapshot?agent=cline&limit=50')).entries || []).find(x => x.preview === '再确认一下整份重写');
  }
  ok('D · 整份重写后新轮被扫出（tin = 9500−9000）', !!e5 && e5.tin === 500 && e5.tcache === 9000 && e5.calls === 1,
    e5 ? `tin=${e5.tin} tcache=${e5.tcache}` : '');
  const es2 = (await get('/api/snapshot?agent=cline&limit=50')).entries || [];
  const r1 = es2.find(e => e.preview === '第一轮问话');
  const r3 = es2.find(e => e.preview === '第三轮收尾');
  ok('D · 旧条目没被重发/漂移（共 5 条、首轮 time 与 token 不变）',
    es2.length === 5 && !!r1 && r1.time === T1 && r1.tin === 4000, String(es2.length));
  ok('D · 上一轮 finished 就地修正为 true（新轮把它收了口）', !!r3 && r3.finished === true, `finished=${r3 && r3.finished}`);
  ok('D · 条目 id 稳定（同一份会话重写后首轮 id 不变）', r1 && r1.id === e1.id, String(r1 && r1.id).slice(-16));

  // ---- E. 复现包：整份 JSON 切不出该轮片段，但要诚实说明 ----
  const repro = await get('/api/repro?id=' + encodeURIComponent(e1.id));
  ok('E · /api/repro 认得这个条目并给出原始路径', !!repro.ok && repro.raw && repro.raw.file === path.join(DIR_A, SID_A + '.messages.json'),
    JSON.stringify(repro.raw && repro.raw.file).slice(0, 60));
  ok('E · extractable:false + note 说明是整份 JSON（不硬凑片段）',
    !!repro.raw && repro.raw.extractable === false && /整份 JSON/.test(repro.raw.note || ''), (repro.raw || {}).note || '');
  ok('E · meta.parserRev.cline = 1（忘了登记就红）',
    !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.cline === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.cline));

  // ---- F. 手动添加：五种写法都认，无关目录明确失败 ----
  // ⚠️ 这一节改走**进程内 sniffBase**：本 fixture 的 cline 是自动发现的，那五种写法解出来的根
  // 全都等于 `agentConfs.get('cline').sessions`，而现在 addAgent 会拦住「同一个根被两个 agent 扫」
  // （条目 id 只由路径+轮决定，再加一条会把归属抢走、把 cline 那行掏空）。
  // 五种写法要证的是**路径解析**，那正是 sniffBase 干的事；端点那一侧改证新契约（拒绝并点名归属）。
  let n = 0;
  const FORMS = [['~/.cline', path.join(profile, '.cline')], ['data', DATA], ['sessions', SESS],
    ['单个会话目录', DIR_A], ['直接填那份 messages.json', path.join(DIR_A, SID_A + '.messages.json')]];
  const D0 = await import('../parsers/discovery.mjs');
  for (const [lbl, p] of FORMS) {
    const sn = D0.sniffBase(p);
    // 直接填那份 messages.json 时根就是**它所在的那个会话目录**（只有一份会话可扫），其余四种都归到 sessions 根
    const want = lbl.startsWith('直接填') ? DIR_A : SESS;
    ok('F · 手工填「' + lbl + '」这五种写法都解析到 cline 的 sessions 根',
      !!sn && sn.kind === 'cline' && sn.sessions === want, sn ? String(sn.sessions) : 'null');
  }
  const addDup = await post('/api/agents', { name: 'cldup' + (++n), path: SESS });
  ok('F · 指到已被 cline 占着的根：明确拒绝并点名归属（不是静默把条目抢走）',
    !addDup.ok && addDup.ownedBy === 'cline' && /不能再加一遍/.test(addDup.error || ''), JSON.stringify(addDup).slice(0, 120));
  // 真正**不同**的目录仍然能加：拿一份副本，避开上面那条重复拦截
  const COPY = path.join(work, 'clmanual', 'sessions');
  fs.cpSync(SESS, COPY, { recursive: true });
  const nmC = 'clman' + (++n);
  const addOk = await post('/api/agents', { name: nmC, path: COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!addOk.ok && addOk.kind === 'cline', JSON.stringify(addOk).slice(0, 110));
  if (addOk.ok) await fetch(base + '/api/agents?name=' + encodeURIComponent(nmC), { method: 'DELETE' });
  const add3 = await post('/api/agents', { name: 'clbad', path: path.join(profile, 'AppData') });
  ok('F · 指到无关目录不会误接（明确失败）', !add3.ok, JSON.stringify(add3).slice(0, 120));

  // ---- G. 安全：providers.json 的 apiKey 与 system_prompt 不得进入任何响应 ----
  const bodies = [['/api/snapshot', await get('/api/snapshot?agent=cline&limit=50')], ['/api/entry', d2],
    ['/api/diagnose', diag], ['/api/repro', repro], ['/api/entry(首轮)', d1]];
  const leaksKey = bodies.filter(([, b]) => JSON.stringify(b).includes(THE_KEY)).map(([p]) => p);
  const leaksPrompt = bodies.filter(([, b]) => JSON.stringify(b).includes(THE_PROMPT_MARK)).map(([p]) => p);
  ok('G · settings/providers.json 的 apiKey 不出现在任何响应里', leaksKey.length === 0, leaksKey.join(' '));
  ok('G · messages.json 的 system_prompt 不出现在任何响应里', leaksPrompt.length === 0, leaksPrompt.join(' '));

  // ---- H. candidateBases 的环境变量那一支（在进程内直接问，不为它再起一个服务）----
  const D = await import('../parsers/discovery.mjs');
  const withEnv = (kv, fn) => { const old = {}; for (const k of Object.keys(kv)) { old[k] = process.env[k]; process.env[k] = kv[k]; } try { return fn(); } finally { for (const k of Object.keys(kv)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } } };
  const moved = path.join(work, 'moved', 'sessions');
  const cands = withEnv({ CLINE_SESSION_DATA_DIR: moved, CLINE_DATA_DIR: '' }, () => D.candidateBases('cline'));
  ok('H · CLINE_SESSION_DATA_DIR 指哪儿就铺哪儿', cands.includes(moved), cands.filter(c => c.includes('moved')).join(','));
  const cands2 = withEnv({ CLINE_SESSION_DATA_DIR: '', CLINE_DATA_DIR: path.join(work, 'rootdata') }, () => D.candidateBases('cline'));
  ok('H · CLINE_DATA_DIR 同时铺它本身与它下面的 sessions',
    cands2.includes(path.join(work, 'rootdata')) && cands2.includes(path.join(work, 'rootdata', 'sessions')), '');
  ok('H · 默认摆法 ~/.cline 在名单里', cands.some(c => c === path.join(profile, '.cline')) || cands.some(c => c.endsWith('.cline')), cands[0]);
  const snf = D.sniffBase(SESS);
  ok('H · sniffBase 直接吃 sessions 根（不是认成 atomcode）', !!snf && snf.kind === 'cline' && snf.sessions === SESS, snf && snf.kind);
  ok('H · IDE 壳式目录不误接', !D.sniffBase(path.join(profile, 'AppData')), '');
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ cline 解析器全流程通过');
process.exit(fail ? 1 : 0);
