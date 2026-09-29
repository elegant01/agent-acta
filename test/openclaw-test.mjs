// openclaw（OpenClaw：<stateDir>/agents/<id>/sessions/<uuid>.jsonl 追加式会话树）解析器回归测试。
//
// 覆盖（对应接入全流程，骨架与 minimax / doubao 同款）：
//   A. 自动发现：隔离 profile 下 ~/.openclaw 被 candidateBases 铺出、sniffBase 经 openclawTranscripts
//      认成 openclaw 并注册（无需手工填路径）；
//   B. 解析：message.role==="user" 且正文非空开轮 / assistant 行 usage 聚合
//      （**tin = usage.input 直接取** —— 源码写死 input 不含 cache，totalTokens = input+output+cacheRead+cacheWrite；
//      tcache = cacheRead + cacheWrite 两个桶之和）/ 工具计数（toolCall 块，**不**重复计 toolResult）/
//      model 取 assistant 行 message.model / ctx 分母取同 agent 的 agent/models.json 里该模型的 contextWindow /
//      session 取 sessions.json 的 sessionKey 反查 / name 取 session_info / project 取会话头 cwd /
//      dur = 下一轮 time − 本轮 time / stopReason=error → status=error、stopReason=aborted → aborted 独立于 status /
//      custom 标记留痕不开轮 / toolResult 只吃 isError 与时间；
//   C. 详情：重读转录按 src.turn 过滤，正文（text+thinking）分段、工具按 toolCallId 回填出参、入参来自
//      toolCall.arguments（对象）、calls 逐次明细 + callsNote（口径说明 / 中断 / 注入标记 / 失败原话）；
//   D. 增量：文件追加新轮后下一轮扫描续读（off 语义），旧条目不被重发、上一轮的 finished 被就地修正为 true；
//   E. PARSER_REV：预置一份「无 rev」旧 index（m/s 与磁盘一致），断言被丢弃重扫 —— 证明 openclaw 在
//      PARSER_REV 与 OFF_KINDS 里，老 index 不会以旧口径复活；另断言 /api/repro 的 meta.parserRev.openclaw；
//   F. 手动添加：POST /api/agents 指定 sessions 目录（或 stateDir 本身）应识别成功；
//   G. 安全：agent/models.json 里有 apiKey —— 断言它不出现在任何接口响应里（解析器只取 id / contextWindow）。
//
//   真实形状约束（早期写错、本测试守住）：
//     · messages.jsonl 那种「一个会话一个文件、逐行 off 续读」的家族 —— 首行是会话头（type:"session"
//       + version + id），其后才是条目；isOpenclawTranscript 要求首行就是它，否则嗅探认不出来。
//     · 同目录的 <uuid>.trajectory.jsonl **同样以 .jsonl 结尾**但格式完全不同（运行轨迹），
//       扫描侧必须按文件名显式排除 —— 下面 fixture 特意放了一份进去，条目数必须仍是 3。
//     · 空用户消息不开轮（同 doubao / minimax）：开了就会让「扫到 N 轮」与「详情第 N 轮」错位。
//
//   node openclaw-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14612;   // 挑一个全 test/ 都没占的号（本套件端口互不重复，见 selftest.mjs 顶部第 1 条约束）

const work = path.join(os.tmpdir(), 'al-openclaw-' + Date.now());
const profile = path.join(work, 'profile');
// 生产摆法：~/.openclaw/agents/<agentId>/{agent/models.json, sessions/{sessions.json, <uuid>.jsonl}}
const STATE = path.join(profile, '.openclaw');
const AGENT_DIR = path.join(STATE, 'agents', 'main');
const SESS_DIR = path.join(AGENT_DIR, 'sessions');
fs.mkdirSync(SESS_DIR, { recursive: true });
fs.mkdirSync(path.join(AGENT_DIR, 'agent'), { recursive: true });

const THE_KEY = 'sk-OPENCLAW-LEAK-CANARY-0001';
const SID_A = '0f3c9a11-aaaa-4bbb-8ccc-1d2e3f405162';
const SID_B = '7a8b9c0d-bbbb-4ccc-8ddd-2e3f40516273';
const FP_A = path.join(SESS_DIR, SID_A + '.jsonl');
const FP_B = path.join(SESS_DIR, SID_B + '.jsonl');

const L = o => JSON.stringify(o);
// 会话头：只有它没有 parentId；isOpenclawTranscript 认的就是这一行
const head = (sid, cwd, ts) => L({ type: 'session', version: 3, id: sid, timestamp: ts, cwd });
const entry = o => L(o);
// message 条目：msg 是 llm-core 的 Message（usage / model / stopReason 都在里面）
const msg = (id, role, content, ts, obj = {}) => L({
  type: 'message', id, parentId: null, timestamp: new Date(ts).toISOString(),
  message: { role, content, timestamp: ts, ...obj },
});
// 真实会话：openclaw 自己写的注入标记（不回放给模型的那一类）
const custom = (customType, ts) => L({
  type: 'custom', customType, parentId: null, timestamp: new Date(ts).toISOString(),
  data: { timestamp: ts, text: '(运行时注入)' },
});

// —— fixture A：两轮。轮 1 = 成功（工具调用 + 两轮 assistant + 非零 usage + 上下文占用 + 注入标记），
//    轮 2 = 用户中断（stopReason=aborted，须与 status 独立）。另有若干「不该开轮」的噪声条目。——
const T1 = 1789976708328;
const T2 = 1789976713328;
fs.writeFileSync(FP_A, [
  head(SID_A, 'F:\\work\\demo', '2026-09-23T02:00:00.000Z'),
  entry({ type: 'session_info', parentId: null, name: 'openclaw 会话位置排查' }),
  entry({ type: 'model_change', parentId: null, provider: 'zai', modelId: 'glm-4.7' }),
  entry({ type: 'thinking_level_change', parentId: null, thinkingLevel: 'medium' }),
  // 噪声 1：任何 user 之前的 assistant / toolResult —— 无当前轮，必须被忽略而不是崩
  msg('m-noise-1', 'assistant', [{ type: 'text', text: '（无主的开场白）' }], T1 - 500),
  msg('m-noise-2', 'toolResult', [{ type: 'text', text: '（无主的工具结果）' }], T1 - 400, { toolCallId: 'x', toolName: 'x', isError: true }),
  // 噪声 2：空用户消息 —— 不开轮（开了轮序号就错位）
  msg('m-noise-3', 'user', [{ type: 'text', text: '   ' }], T1 - 300),
  // 轮 1
  msg('m-u1', 'user', 'openclaw 的会话到底存在哪', T1),
  msg('m-a1', 'assistant',
    [{ type: 'thinking', thinking: '先看看 ~/.openclaw' }, { type: 'text', text: '我查一下。' },
     { type: 'toolCall', id: 'call_1', name: 'shell', arguments: { cmd: 'ls ~/.openclaw/agents' } }],
    T1 + 1000,
    { api: 'openai-completions', provider: 'zai', model: 'glm-4.7', stopReason: 'toolUse',
      usage: { input: 1000, output: 50, cacheRead: 200, cacheWrite: 30, totalTokens: 1280 } }),
  msg('m-t1', 'toolResult', [{ type: 'text', text: 'agents/\nstate/\nsessions.json' }], T1 + 1500,
    { toolCallId: 'call_1', toolName: 'shell', isError: false }),
  custom('openclaw:bootstrap-context:full', T1 + 1600),
  msg('m-a2', 'assistant', [{ type: 'text', text: '在 ~/.openclaw/agents/<id>/sessions/。' }], T1 + 2000,
    { api: 'openai-completions', provider: 'zai', model: 'glm-4.7', stopReason: 'stop',
      usage: { input: 300, output: 40, cacheRead: 1200, cacheWrite: 0, totalTokens: 1540 } }),
  // 轮 2：用户中断
  msg('m-u2', 'user', '再看看别的', T2),
  msg('m-a3', 'assistant', [], T2 + 500,
    { api: 'openai-completions', provider: 'zai', model: 'glm-4.7', stopReason: 'aborted',
      usage: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 500 } }),
  // 噪声 3：纯导航标记，不含对话内容
  entry({ type: 'label', parentId: null, targetId: 'm-a3', label: 'checkpoint' }),
  entry({ type: 'leaf', parentId: null, targetId: 'm-a3' }),
].join('\n') + '\n');

// —— fixture B：单轮失败（stopReason=error + errorMessage），且它的 sessionKey **不在** sessions.json 里
//    → session 回退成 "<agentId>:<sessionId>"。——
const T3 = 1789976800000;
fs.writeFileSync(FP_B, [
  head(SID_B, 'F:\\work\\other', '2026-09-23T02:10:00.000Z'),
  msg('m-u3', 'user', '崩了一次', T3),
  msg('m-a4', 'assistant', [{ type: 'text', text: '' }], T3 + 100,
    { api: 'openai-completions', provider: 'zai', model: 'glm-4.7', stopReason: 'error',
      errorMessage: 'the request failed: 令牌已过期或验证不正确',
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } }),
].join('\n') + '\n');

// —— 陷阱文件：同一目录下的 .trajectory.jsonl（运行轨迹，另一份视图）。首行不是会话头，且文件名被显式排除。
//    它若被当成会话读进来，下面的「条目数 = 3」立刻红。——
fs.writeFileSync(path.join(SESS_DIR, SID_A + '.trajectory.jsonl'), [
  L({ type: 'session.started', sessionId: SID_A, harness: { version: '9.9.9' } }),
  L({ type: 'prompt.submitted', prompt: '（轨迹里复制了一份，按它计数会翻倍）' }),
  L({ type: 'trace.artifacts', promptCache: { lastCallUsage: { input: 9999 } } }),
].join('\n') + '\n');

// 会话索引：sessionId → sessionKey（页面标题用它替掉裸 UUID）
fs.writeFileSync(path.join(SESS_DIR, 'sessions.json'), L({
  'agent:main:main': { sessionId: SID_A, sessionFile: SID_A + '.jsonl', updatedAt: T2 },
}));

// 模型目录：id → contextWindow（ctx 分母的真源）。**带 apiKey** —— 只许取 id / contextWindow。
fs.writeFileSync(path.join(AGENT_DIR, 'agent', 'models.json'), L({
  version: 1,
  providers: { zai: { apiKey: THE_KEY, baseUrl: 'https://example.invalid', models: [{ id: 'glm-4.7', contextWindow: 200000, maxTokens: 8192 }] } },
}));

// —— 预置一份「老版本写出来的」openclaw index：无 rev 键、m/s 与磁盘一致、turns 是旧口径（preview=STALE）。
//    若 PARSER_REV.openclaw 没生效，loadIndex 会原样恢复它 → 条目 preview 变 STALE，下面 E 断言立刻红。——
const stA = fs.statSync(FP_A);
const indexPath = path.join(profile, '.agent-acta', 'index', 'openclaw.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = {
  idx: 0, time: 0, lastTs: 0, tin: 0, tout: 0, tcache: 0, ctxUsed: 0, win: 0,
  calls: 0, tools: 0, models: [], err: false, aborted: false, errMsg: '',
  markers: 0, markerTypes: [], toolNames: {}, preview: 'STALE-PREVIEW',
};
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, // ⚠️ 故意不写 rev —— 老版本（PARSER_REV 里还没有 openclaw）落盘就是这个样子
  files: [[FP_A, {
    agent: 'openclaw', kind: 'openclaw', m: stA.mtimeMs, s: stA.size, off: stA.size,
    data: {
      turns: [staleTurn], emitted: 1, sessionId: SID_A, session: 'agent:main:main',
      name: '', cwd: 'F:\\work\\demo', project: 'F:\\work\\demo', startedAt: 0, curModel: '', markerTypes: [],
    },
  }]],
}));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
// 真机上这两个可能被设过（OPENCLAW_STATE_DIR 在 candidateBases 里优先级很高）—— 隔离 profile 不能被它们带偏。
// 与 hermes-test 删 HERMES_HOME 同源：不删的话本测试会去扫真实 ~/.openclaw，条目数当场对不上。
delete env.OPENCLAW_STATE_DIR;
delete env.OPENCLAW_HOME;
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
    const snap = await get('/api/snapshot?agent=openclaw&limit=50');
    if ((snap.entries || []).length >= min) return snap;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=openclaw&limit=50');
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'openclaw');
  ok('A · openclaw 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · stateDir 被嗅探认成 openclaw（sessions 字段是 stateDir 本身）',
    !!drow && drow.registered && drow.kind === 'openclaw' && drow.sessions === STATE, drow ? String(drow.sessions) : '');

  // ---- B. 解析 ----
  const snap = await snapshot(3);
  const entries = snap.entries || [];
  ok('B · 两个会话共 3 轮（.trajectory.jsonl 被排除、噪声条目不开轮）', entries.length === 3, entries.length + ' 条');
  const t0 = entries.find(e => e.preview === 'openclaw 的会话到底存在哪') || {};
  const t1 = entries.find(e => e.preview === '再看看别的') || {};
  const t2 = entries.find(e => e.preview === '崩了一次') || {};
  ok('B · 会话头型首行没被当成一轮', !!t0.id);
  ok('B · 轮时间取自 user 消息的 message.timestamp', t0.time === T1, String(t0.time));
  ok('B · tin = usage.input 直接取（源码写死 input 不含 cache）', t0.tin === 1000 + 300, `tin=${t0.tin}`);
  ok('B · tout = 各 assistant 行 output 之和', t0.tout === 50 + 40, `tout=${t0.tout}`);
  ok('B · tcache = cacheRead + cacheWrite 两个桶之和', t0.tcache === (200 + 30) + (1200 + 0), `tcache=${t0.tcache}`);
  ok('B · total = tin + tout + tcache', t0.total === 1300 + 90 + 1430, `total=${t0.total}`);
  ok('B · ctxUsed = 末次 assistant 的 prompt 总量（input+cacheRead+cacheWrite）', t0.ctxUsed === 300 + 1200 + 0, `ctxUsed=${t0.ctxUsed}`);
  ok('B · ctx = agent/models.json 里该模型的 contextWindow', t0.ctx === 200000, `ctx=${t0.ctx}`);
  ok('B · calls = assistant 行数、tools = toolCall 数（toolResult 不重复计）', t0.calls === 2 && t0.tools === 1, `calls=${t0.calls} tools=${t0.tools}`);
  ok('B · toolNames 逐行累计', !!t0.toolNames && t0.toolNames.shell === 1, JSON.stringify(t0.toolNames));
  ok('B · model = assistant 行 message.model', JSON.stringify(t0.models) === '["glm-4.7"]', JSON.stringify(t0.models));
  ok('B · session = sessions.json 的 sessionKey（不是裸 UUID）', t0.session === 'agent:main:main', String(t0.session));
  ok('B · sessionKey 缺失时回退 <agentId>:<sessionId>', t2.session === 'main:' + SID_B, String(t2.session));
  ok('B · name 取 session_info', t0.name === 'openclaw 会话位置排查', JSON.stringify(t0.name));
  ok('B · project = 会话头 cwd（不是空串/占位符）', t0.project === 'F:\\work\\demo' && t2.project === 'F:\\work\\other', String(t0.project));
  ok('B · dur = 下一轮 time − 本轮 time', t0.dur === T2 - T1, `dur=${t0.dur}`);
  ok('B · 成功轮 status=ok、finished=true；末轮 finished=false', t0.status === 'ok' && t0.finished === true && t1.finished === false && t2.finished === false);
  ok('B · aborted（用户中断）独立于 status', t1.aborted === true && t1.status === 'ok', `aborted=${t1.aborted} status=${t1.status}`);
  ok('B · stopReason=error → status=error', t2.status === 'error' && t2.aborted === false, `status=${t2.status}`);
  ok('B · 失败轮 tin 仍是 input 直接取', t2.tin === 10, `tin=${t2.tin}`);

  // ---- C. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('C · 详情用户输入 = 原样正文', det.user === 'openclaw 的会话到底存在哪', JSON.stringify(det.user));
  ok('C · assistant 分段拼接（thinking + text 都进正文）',
    det.assistant.includes('先看看 ~/.openclaw') && det.assistant.includes('我查一下。') && det.assistant.includes('在 ~/.openclaw/agents/<id>/sessions/。'),
    JSON.stringify(det.assistant).slice(0, 140));
  ok('C · 工具按 toolCallId 回填出参', det.tools.length === 1 && det.tools[0].name === 'shell' && det.tools[0].output.includes('sessions.json'),
    JSON.stringify(det.tools).slice(0, 140));
  ok('C · 工具入参来自 toolCall.arguments（对象 → 可读文本）', det.tools[0].input.includes('ls ~/.openclaw/agents'), det.tools[0].input);
  ok('C · 成功的工具不标红', det.tools[0].error === null, JSON.stringify(det.tools[0].error));
  ok('C · calls 逐次明细（model + tin + tcache）',
    det.calls.length === 2 && det.calls[0].model === 'glm-4.7' && det.calls[0].tin === 1000 && det.calls[0].tcache === 230 && det.calls[1].tin === 300,
    `calls=${det.calls.length}`);
  ok('C · callsNote 说明 token 聚合口径（input 不含 cache）',
    typeof det.callsNote === 'string' && det.callsNote.includes('sessions/<id>.jsonl') && det.callsNote.includes('不含'), det.callsNote || '');
  ok('C · callsNote 给注入/压缩标记留痕（不进正文）',
    det.callsNote.includes('注入') && det.callsNote.includes('openclaw:bootstrap-context:full'), det.callsNote || '');

  const det1 = await get('/api/entry?id=' + encodeURIComponent(t1.id));
  ok('C · 被中断的轮在详情里点明 stopReason=aborted', typeof det1.callsNote === 'string' && det1.callsNote.includes('被中断'), det1.callsNote || '');
  const det2 = await get('/api/entry?id=' + encodeURIComponent(t2.id));
  ok('C · 失败轮的详情直接给出 errorMessage 原话', typeof det2.callsNote === 'string' && det2.callsNote.includes('令牌已过期'), det2.callsNote || '');

  // ---- D. 增量续读（off 语义）----
  const T4 = 1789976720000;
  fs.appendFileSync(FP_A, msg('m-u4', 'user', '再确认一下增量', T4) + '\n' +
    msg('m-a5', 'assistant', [{ type: 'text', text: '已追加。' }], T4 + 200,
      { api: 'openai-completions', provider: 'zai', model: 'glm-4.7', stopReason: 'stop',
        usage: { input: 700, output: 20, cacheRead: 100, cacheWrite: 0, totalTokens: 820 } }) + '\n');
  let t3 = null;
  for (let i = 0; i < 24 && !t3; i++) {
    await sleep(500);
    t3 = ((await get('/api/snapshot?agent=openclaw&limit=50')).entries || []).find(e => e.preview === '再确认一下增量');
  }
  ok('D · 追加的新轮被续读出来', !!t3 && t3.calls === 1 && t3.tin === 700 && t3.tcache === 100, t3 ? `calls=${t3.calls} tin=${t3.tin}` : '');
  const es2 = ((await get('/api/snapshot?agent=openclaw&limit=50')).entries) || [];
  const t0b = es2.find(e => e.preview === 'openclaw 的会话到底存在哪');
  const t1b = es2.find(e => e.preview === '再看看别的');
  ok('D · 旧条目未被重发/漂移（共 4 轮、首轮 time/用量不变）',
    es2.length === 4 && !!t0b && t0b.time === T1 && t0b.tin === 1300, String(es2.length));
  ok('D · 上一轮被就地修正 finished=true（新轮把它收了口）', !!t1b && t1b.finished === true && t1b.aborted === true, `finished=${t1b && t1b.finished}`);

  // ---- E. 旧 index 丢弃重扫（PARSER_REV.openclaw 生效）+ 复现包口径号 ----
  ok('E · 无 rev 的旧 index 被丢弃重扫（preview 不是 STALE）', entries.every(e => e.preview !== 'STALE-PREVIEW'));
  const repro = await get('/api/repro?id=' + encodeURIComponent(t0.id));
  ok('E · /api/repro 认得 openclaw（切出该轮原始片段）', !!repro.ok && repro.raw && repro.raw.extractable === true && repro.raw.lines.length >= 5,
    JSON.stringify(repro.raw && { extractable: repro.raw.extractable, n: repro.raw.lines && repro.raw.lines.length }));
  ok('E · meta.parserRev.openclaw = 1（忘了 bump 就红）', !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.openclaw === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.openclaw));

  // ---- F. 手动添加 ----
  // ⚠️ 走进程内 sniffBase 来证「两种写法都解析到同一个 stateDir」：本 fixture 的 openclaw 是
  // 自动发现的，两种写法解出的根都等于它的 sessions，而 addAgent 现在会拦「同一个根被两个 agent 扫」
  // （条目 id 只由路径+轮决定，再加一条会把归属抢走、把 openclaw 那行掏空）。
  const D0 = await import('../parsers/discovery.mjs');
  for (const [lbl, p] of [['sessions 目录', SESS_DIR], ['stateDir 本身', STATE]]) {
    const sn = D0.sniffBase(p);
    ok('F · 手工填「' + lbl + '」解析到 stateDir 根', !!sn && sn.kind === 'openclaw' && sn.sessions === STATE,
      sn ? String(sn.sessions) : 'null');
  }
  const addDup = await post('/api/agents', { name: 'ocdup', path: STATE });
  ok('F · 指到已被 openclaw 占着的根：明确拒绝并点名归属', !addDup.ok && addDup.ownedBy === 'openclaw' && /不能再加一遍/.test(addDup.error || ''),
    JSON.stringify(addDup).slice(0, 150));
  // 真正**不同**的目录仍然能加：拿一份 stateDir 副本
  const COPY = path.join(work, 'ocmanual');
  fs.cpSync(STATE, COPY, { recursive: true });
  const addOk = await post('/api/agents', { name: 'ocman', path: COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!addOk.ok && addOk.kind === 'openclaw', JSON.stringify(addOk).slice(0, 150));
  if (addOk.ok) await fetch(base + '/api/agents?name=ocman', { method: 'DELETE' });
  const add3 = await post('/api/agents', { name: 'ocbad', path: path.join(profile, 'AppData') });
  ok('F · 指到无关目录不会误接（明确失败）', !add3.ok, JSON.stringify(add3).slice(0, 120));

  // ---- G. 安全：models.json 的 apiKey 不得进入任何接口响应 ----
  const leaks = [
    ['/api/snapshot?agent=openclaw&limit=50', await get('/api/snapshot?agent=openclaw&limit=50')],
    ['/api/entry', det],
    ['/api/diagnose', diag],
    ['/api/repro', repro],
  ].filter(([, body]) => JSON.stringify(body).includes(THE_KEY)).map(([p]) => p);
  ok('G · agent/models.json 的 apiKey 不出现在任何响应里', leaks.length === 0, leaks.join(' '));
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ openclaw 解析器全流程通过');
process.exit(fail ? 1 : 0);
