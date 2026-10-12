// qwen（Qwen Code：~/.qwen/projects/<项目编码>/chats/<会话 id>.jsonl）解析器回归测试。
//
// 覆盖（骨架与 pi / openclaw 同款，A–G 七段）：
//   A. 自动发现：隔离 profile 下 ~/.qwen 被 basesFor 铺出、sniffBase 经 qwenProjectsRoot 认成 qwen，
//      且 sessions 存的是 projects 根；⚠️ 这条分支必须抢在 hasClaudeJsonl / hasGeminiSessions 之前
//      —— ~/.qwen 同时有 projects/ 与 tmp/，落到那两条判据上会被认成 claude 或 gemini 而静默 0 条。
//   B. 解析：三处钉死的口径（改任何一条必须 bump PARSER_REV.qwen，见 shared.mjs 的 qwen:1 注释）
//      ① promptTokenCount **含**缓存 ⇒ tin = prompt − cached、tcache = cached、tout = candidates
//         （thoughtsTokenCount 已在 candidates 里，再另加就凭空多）；
//      ② 开轮只认 **type:"user"**（tool_result 行的 message.role 同样是 "user"）；
//      ③ 后台子 agent（managed-auto-memory-extractor）的遥测调用**不计入**；
//      另：ctx 取行内 contextWindowSize、compacts 取 chat_compression、name 取 custom_title、
//      api_error(status_code=401) 把轮标红。
//   C. 详情：正文分段、工具按 functionResponse.id 回填、失败工具标红、calls[].dur/ttft 从
//      api_response 遥测行按「紧邻的前一条、token 对得上」配对。
//   D. 增量：追加新轮后下一轮扫描续读，旧条目不重发、上一轮 finished 被就地修正。
//   E. PARSER_REV：预置「无 rev」老 index 断言被丢弃重扫 + /api/repro 的 meta.parserRev.qwen。
//   F. 手动添加：projects 根 / ~/.qwen / 单个项目目录 / chats 目录四种写法都认，且都能扫到同一份会话。
//   G. 安全：settings.json 里的密钥不出现在任何接口响应里。
//
//   node qwen-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14713;   // 全 test/ 互不重复（见 selftest.mjs 顶部约束）

const work = path.join(os.tmpdir(), 'al-qwen-' + Date.now());
const profile = path.join(work, 'profile');
const HOME_QWEN = path.join(profile, '.qwen');
const PROJECTS = path.join(HOME_QWEN, 'projects');
const PROJ_DIR = path.join(PROJECTS, 'f--work-qwenDemo');
const CHATS = path.join(PROJ_DIR, 'chats');
fs.mkdirSync(CHATS, { recursive: true });

const THE_KEY = 'sk-QWEN-LEAK-CANARY-01';
const SID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const SID_B = 'bbbbbbbb-1111-2222-3333-444444444444';
const FP_A = path.join(CHATS, SID_A + '.jsonl');
const FP_B = path.join(CHATS, SID_B + '.jsonl');
// 同目录的干扰件：另一份视图 + 活死状态 + 半个坏文件，都不许被当成会话正文
fs.writeFileSync(path.join(CHATS, SID_A + '.ledger.jsonl'), '{"note":"另一份视图，不该被扫"}\n');
fs.writeFileSync(path.join(CHATS, SID_A + '.runtime.json'), '{"status":"dead"}\n');

const L = o => JSON.stringify(o);
const iso = ms => new Date(ms).toISOString();
const line = (sid, type, ms, rest, role) => L({
  uuid: sid.slice(0, 8) + '-' + type + '-' + ms, parentUuid: null, sessionId: sid,
  timestamp: iso(ms), type, provenance: type === 'user' ? 'real_user' : (type === 'assistant' ? 'assistant_output' : type),
  cwd: 'F:\\work\\qwenDemo', version: '0.25.1',
  message: rest.message, ...rest.extra, ...(role ? { role } : {}),
});
const um = (prompt, candidates, cached, thoughts) => ({
  promptTokenCount: prompt, candidatesTokenCount: candidates, thoughtsTokenCount: thoughts || 0,
  totalTokenCount: prompt + candidates, cachedContentTokenCount: cached || 0,
});
const apiEv = (sid, prompt, out, cached, dur, ttft, code) => ({
  prompt_id: sid + '########0', model: 'glm-x', status_code: code || 200, duration_ms: dur, ttft_ms: ttft,
  input_token_count: prompt, output_token_count: out, cached_content_token_count: cached,
  thoughts_token_count: 0, total_token_count: prompt + out, auth_type: 'openai',
});
const sys = (sid, ms, payload) => L({
  uuid: 'sys-' + ms, parentUuid: null, sessionId: sid, timestamp: iso(ms), type: 'system',
  provenance: 'system', cwd: 'F:\\work\\qwenDemo', version: '0.25.1',
  subtype: payload.uiEvent ? 'ui_telemetry' : payload.subtype,
  systemPayload: payload.uiEvent ? { uiEvent: { 'event.name': payload.name, ...payload.ev } } : payload.data,
});

const T1 = 1791786600000, T2 = 1791786700000, T3 = 1791786800000;

fs.writeFileSync(FP_A, [
  // ---- 轮 0：两次调用 + 一次工具 + 压缩 ----
  line(SID_A, 'user', T1, { message: { role: 'user', parts: [{ text: 'qwen 的会话存在哪' }] },
    extra: { executionContext: { modelId: 'glm-x', authType: 'openai', approvalMode: 'auto' } } }),
  sys(SID_A, T1 + 800, { uiEvent: true, name: 'qwen-code.api_response', ev: apiEv(SID_A, 10000, 50, 0, 1200, 300) }),
  line(SID_A, 'assistant', T1 + 1000, { message: { role: 'model', parts: [
    { text: '先看 ~/.qwen', thought: true }, { text: '我查一下。' },
    { functionCall: { id: 'c1', name: 'run_shell_command', args: { command: 'ls' } } }] },
    extra: { model: 'glm-x', usageMetadata: um(10000, 50, 0, 20), contextWindowSize: 1000000 } }),
  sys(SID_A, T1 + 1100, { uiEvent: true, name: 'qwen-code.tool_call', ev: {
    call_id: 'c1', function_name: 'run_shell_command', function_args: { command: 'ls' },
    duration_ms: 178, status: 'success', success: true, decision: 'auto_accept', prompt_id: SID_A + '########0' } }),
  line(SID_A, 'tool_result', T1 + 1500, { message: { role: 'user', parts: [
    { functionResponse: { id: 'c1', name: 'run_shell_command', response: { output: 'a.txt  b.txt' } } }] },
    extra: { toolCallResult: { callId: 'c1', status: 'success', resultDisplay: { type: 'shell_result', exitCode: 0 } } } }),
  sys(SID_A, T1 + 2000, { uiEvent: true, name: 'qwen-code.api_response', ev: apiEv(SID_A, 11000, 60, 9000, 900, 200) }),
  line(SID_A, 'assistant', T1 + 2100, { message: { role: 'model', parts: [{ text: '在 projects 下。' }] },
    extra: { model: 'glm-x', usageMetadata: um(11000, 60, 9000), contextWindowSize: 1000000 } }),
  // 压缩（chat_compression）：正文不进、轮计数 +1
  sys(SID_A, T1 + 2600, { subtype: 'chat_compression', data: { compressedHistory: [{ role: 'user' }, { role: 'model' }, { role: 'user' }] } }),
  // ---- 轮 1：一次工具**失败**（status=error / exitCode 2），轮本身不算失败 ----
  line(SID_A, 'user', T2, { message: { role: 'user', parts: [{ text: '跑一条会失败的命令' }] } }),
  sys(SID_A, T2 + 400, { uiEvent: true, name: 'qwen-code.api_response', ev: apiEv(SID_A, 500, 10, 0, 400, 100) }),
  line(SID_A, 'assistant', T2 + 500, { message: { role: 'model', parts: [
    { functionCall: { id: 'c2', name: 'run_shell_command', args: { command: 'ls /nope' } } }] },
    extra: { model: 'glm-x', usageMetadata: um(500, 10, 0), contextWindowSize: 1000000 } }),
  sys(SID_A, T2 + 700, { uiEvent: true, name: 'qwen-code.tool_call', ev: {
    call_id: 'c2', function_name: 'run_shell_command', duration_ms: 55, status: 'error', success: false,
    prompt_id: SID_A + '########0' } }),
  line(SID_A, 'tool_result', T2 + 800, { message: { role: 'user', parts: [
    { functionResponse: { id: 'c2', name: 'run_shell_command', response: { output: 'No such file or directory' } } }] },
    extra: { toolCallResult: { callId: 'c2', status: 'error', resultDisplay: { exitCode: 2, error: 'exit 2' } } } }),
  sys(SID_A, T2 + 1000, { uiEvent: true, name: 'qwen-code.api_response', ev: apiEv(SID_A, 700, 20, 0, 350, 90) }),
  line(SID_A, 'assistant', T2 + 1100, { message: { role: 'model', parts: [{ text: '命令失败了。' }] },
    extra: { model: 'glm-x', usageMetadata: um(700, 20, 0), contextWindowSize: 1000000 } }),
  // ⚠️ 口径 ③：后台记忆提取器的调用（prompt_id 带子 agent 段、subagentId 非空），token 很大、绝不能进轮
  sys(SID_A, T2 + 2000, { uiEvent: true, name: 'qwen-code.api_response', ev: {
    ...apiEv(SID_A, 99999, 8888, 0, 5000, 100), prompt_id: SID_A + '#managed-auto-memory-extractor-ee6d#0',
    subagentId: 'managed-auto-memory-extractor-ee6d' } }),
  // 会话改名（custom_title）
  sys(SID_A, T2 + 2400, { subtype: 'custom_title', data: { customTitle: 'qwen 落盘排查', titleSource: 'user' } }),
  // ---- 轮 2：只发了问、还没回复（末轮 finished=false）----
  line(SID_A, 'user', T3, { message: { role: 'user', parts: [{ text: '末轮还没有回复' }] } }),
].join('\n') + '\n');

// —— fixture B：API 直接失败（401，没有 assistant 行跟着）——
fs.writeFileSync(FP_B, [
  line(SID_B, 'user', T3 + 900, { message: { role: 'user', parts: [{ text: '这条会失败' }] } }),
  sys(SID_B, T3 + 1200, { uiEvent: true, name: 'qwen-code.api_error', ev: {
    prompt_id: SID_B + '########0', model: 'glm-x', status_code: 401, duration_ms: 262,
    error_message: '401 invalid api key', error_type: 'AuthenticationError' } }),
].join('\n') + '\n');

// 配置里躺着密钥引用（canary）：只许当「这个 agent 装没装」的目录证据，绝不能进任何响应
fs.writeFileSync(path.join(HOME_QWEN, 'settings.json'), L({
  model: { name: 'glm-x' }, security: { auth: { selectedType: 'openai' } },
  modelProviders: { openai: [{ id: 'glm-x', envKey: 'QWEN_GW_KEY', apiKey: THE_KEY }] },
}));

// —— 预置一份「老版本写出来的」qwen index：无 rev 键、m/s 与磁盘一致、turns 是旧口径（preview=STALE）。
//    PARSER_REV.qwen 没生效的话 loadIndex 会原样恢复它 → 下面 E 断言立刻红。——
const stA = fs.statSync(FP_A);
const indexPath = path.join(profile, '.agent-acta', 'index', 'qwen.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2,   // ⚠️ 故意不写 rev
  files: [[FP_A, {
    agent: 'qwen', kind: 'qwen', m: stA.mtimeMs, s: stA.size, off: stA.size,
    data: { turns: [{ idx: 0, time: 0, lastTs: 0, tin: 0, tout: 0, tcache: 0, ctxUsed: 0, win: 0,
      calls: 0, tools: 0, models: [], err: false, aborted: false, errMsg: '', compacts: 0, toolNames: {},
      preview: 'STALE-PREVIEW' }], emitted: 1, sessionId: SID_A, session: SID_A, project: 'F:\\work\\qwenDemo' },
  }]],
}));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
};
// 这两个环境变量在 candidateBases 里优先级很高，真机若设过会把隔离 profile 带偏 —— 显式清掉
// （与 hermes-test 删 HERMES_HOME、pi-test 删 PI_CODING_AGENT_DIR 同源）
delete env.QWEN_HOME;
delete env.QWEN_RUNTIME_DIR;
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
    const snap = await get('/api/snapshot?agent=qwen&limit=50');
    if ((snap.entries || []).length >= min) return snap;
    await sleep(500);
  }
  return await get('/api/snapshot?agent=qwen&limit=50');
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'qwen');
  ok('A · qwen 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · ~/.qwen 被嗅探认成 qwen，sessions 存 projects 根（不是 ~/.qwen、也不是项目目录）',
    !!drow && drow.registered && drow.kind === 'qwen' && drow.sessions === PROJECTS, drow ? String(drow.sessions) : '');

  // ---- B. 解析 ----
  const snap = await snapshot(4);
  const es = snap.entries || [];
  ok('B · 三个 user 行 + 失败会话一个 = 4 轮（tool_result 的 role:user 不开轮）',
    es.length === 4, es.length + ' 条 ' + JSON.stringify(es.map(e => e.preview)));
  const t0 = es.find(e => e.preview === 'qwen 的会话存在哪') || {};
  const t1 = es.find(e => e.preview === '跑一条会失败的命令') || {};
  const t2 = es.find(e => e.preview === '末轮还没有回复') || {};
  const t3 = es.find(e => e.preview === '这条会失败') || {};
  ok('B · 轮时间 = user 行 timestamp（ISO → 毫秒）', t0.time === T1, String(t0.time));
  // 口径 ①：tin = (10000−0) + (11000−9000) = 12000；tout = 50 + 60；tcache = 0 + 9000
  ok('B · tin = prompt − cached（promptTokenCount 含缓存）', t0.tin === 12000, 'tin=' + t0.tin);
  ok('B · tout = candidatesTokenCount 之和（thoughts 已在其中，不另加）', t0.tout === 110, 'tout=' + t0.tout);
  ok('B · tcache = cachedContentTokenCount 之和', t0.tcache === 9000, 'tcache=' + t0.tcache);
  ok('B · total = 三桶之和', t0.total === 12000 + 110 + 9000, 'total=' + t0.total);
  ok('B · ctxUsed = 末次调用的 prompt 全量（11000，含缓存）', t0.ctxUsed === 11000, 'ctxUsed=' + t0.ctxUsed);
  ok('B · ctx 取行内 contextWindowSize（不查表编分母）', t0.ctx === 1000000, 'ctx=' + t0.ctx);
  ok('B · calls = assistant 行数、tools = functionCall 数', t0.calls === 2 && t0.tools === 1, `calls=${t0.calls} tools=${t0.tools}`);
  ok('B · toolNames 累计', !!t0.toolNames && t0.toolNames.run_shell_command === 1, JSON.stringify(t0.toolNames));
  ok('B · model 取 assistant 行 model', JSON.stringify(t0.models) === '["glm-x"]', JSON.stringify(t0.models));
  ok('B · session = 文件名（去 .jsonl）', t0.session === SID_A, String(t0.session));
  ok('B · project = 行内 cwd（不是目录名反解：编码把 : \\ / 全换成 -，反解必歧义）',
    t0.project === 'F:\\work\\qwenDemo' && t3.project === 'F:\\work\\qwenDemo', String(t0.project));
  ok('B · name 取 custom_title 的 customTitle', t0.name === 'qwen 落盘排查', JSON.stringify(t0.name));
  ok('B · compacts = chat_compression 行数', t0.compacts === 1, 'compacts=' + t0.compacts);
  ok('B · dur = 下一轮 time − 本轮 time', t0.dur === T2 - T1, 'dur=' + t0.dur);
  ok('B · 成功轮 finished=true、末轮 finished=false', t0.finished === true && t2.finished === false);
  ok('B · 工具失败不把整轮染红（源头有逐项标记，用不着连坐）', t1.status === 'ok' && t1.tools === 1, `status=${t1.status}`);
  // 口径 ③ 的核心证据：后台那条 99999/8888 绝不能出现在任何一轮里
  ok('B · 后台子 agent 的 99999/8888 没被计进任何轮',
    !es.some(e => e.tin > 12000 || e.tout > 110) && es.reduce((a, e) => a + e.total, 0) < 30000,
    'sum=' + es.reduce((a, e) => a + e.total, 0));
  ok('B · api_error(401) → 该轮 status=error 且 calls=0', t3.status === 'error' && t3.calls === 0, `status=${t3.status} calls=${t3.calls}`);
  ok('B · .ledger.jsonl / .runtime.json 没被当成会话正文', es.filter(e => e.session === SID_A).length === 3,
    String(es.filter(e => e.session === SID_A).length));

  // ---- C. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('C · 用户输入原样', det.user === 'qwen 的会话存在哪', JSON.stringify(det.user));
  ok('C · assistant 只拼正文块（thought 块进 calls[].thinking，不混进正文）',
    det.assistant.includes('我查一下。') && det.assistant.includes('在 projects 下。') && !det.assistant.includes('先看 ~/.qwen'),
    JSON.stringify(det.assistant).slice(0, 120));
  ok('C · 工具按 functionResponse.id 回填出参', det.tools.length === 1 && det.tools[0].output.includes('a.txt'),
    JSON.stringify(det.tools).slice(0, 140));
  ok('C · 工具入参来自 functionCall.args（对象 → JSON 串）', det.tools[0].input.includes('"ls"'), det.tools[0].input);
  ok('C · 成功的工具不标红', det.tools[0].error === null, JSON.stringify(det.tools[0].error));
  ok('C · calls[].dur/ttft 从 api_response 遥测行配对（assistant 行本身没有耗时字段）',
    det.calls.length === 2 && det.calls[0].dur === 1200 && det.calls[0].ttft === 300 && det.calls[1].dur === 900,
    JSON.stringify(det.calls.map(c => [c.dur, c.ttft])));
  ok('C · calls[].tin/tcache 与轮口径一致（第二次 11000−9000=2000）',
    det.calls[0].tin === 10000 && det.calls[1].tin === 2000 && det.calls[1].tcache === 9000,
    JSON.stringify(det.calls.map(c => [c.tin, c.tcache])));
  ok('C · calls[].thinking 留住思考块', !!det.calls[0].thinking && det.calls[0].thinking.includes('先看 ~/.qwen'), JSON.stringify(det.calls[0].thinking || '').slice(0, 60));
  ok('C · callsNote 点明缓存口径与后台不计入', /含.{0,4}缓存/.test(det.callsNote) && det.callsNote.includes('不计入'), (det.callsNote || '').slice(-160));
  const det1 = await get('/api/entry?id=' + encodeURIComponent(t1.id) + '&full=1');
  ok('C · 失败工具在详情里标红（status=error 与 success:false 两个信号都吃）',
    det1.tools.length === 1 && det1.tools[0].error === 'error' && det1.tools[0].dur === 55,
    JSON.stringify(det1.tools).slice(0, 160));
  const det3 = await get('/api/entry?id=' + encodeURIComponent(t3.id) + '&full=1');
  ok('C · 失败轮详情给出 error_message 原话', (det3.callsNote || '').includes('401 invalid api key'), det3.callsNote || '');

  // ---- D. 增量续读（off 语义）----
  const T4 = 1791786900000;
  fs.appendFileSync(FP_A,
    line(SID_A, 'assistant', T4 - 100, { message: { role: 'model', parts: [{ text: '补上来的回复。' }] },
      extra: { model: 'glm-x', usageMetadata: um(700, 20, 0), contextWindowSize: 1000000 } }) + '\n' +
    line(SID_A, 'user', T4, { message: { role: 'user', parts: [{ text: '再确认一下增量' }] } }) + '\n' +
    sys(SID_A, T4 + 300, { uiEvent: true, name: 'qwen-code.api_response', ev: apiEv(SID_A, 800, 30, 0, 600, 250) }) + '\n' +
    line(SID_A, 'assistant', T4 + 400, { message: { role: 'model', parts: [{ text: '已追加。' }] },
      extra: { model: 'glm-x', usageMetadata: um(800, 30, 0), contextWindowSize: 1000000 } }) + '\n');
  let t5 = null;
  for (let i = 0; i < 24 && !t5; i++) {
    await sleep(500);
    t5 = ((await get('/api/snapshot?agent=qwen&limit=50')).entries || []).find(e => e.preview === '再确认一下增量');
  }
  ok('D · 追加的新轮被续读出来', !!t5 && t5.calls === 1 && t5.tin === 800, t5 ? `calls=${t5.calls} tin=${t5.tin}` : '');
  const es2 = ((await get('/api/snapshot?agent=qwen&limit=50')).entries) || [];
  const t0b = es2.find(e => e.preview === 'qwen 的会话存在哪');
  const t2b = es2.find(e => e.preview === '末轮还没有回复');
  ok('D · 旧条目未重发/漂移（共 5 轮、首轮 time 与用量不变）',
    es2.length === 5 && !!t0b && t0b.time === T1 && t0b.tin === 12000, String(es2.length));
  ok('D · 上一轮被就地修正 finished=true（新轮把它收了口）', !!t2b && t2b.finished === true, `finished=${t2b && t2b.finished}`);
  ok('D · 末轮补上的 assistant 计进原来那一轮（calls 从 0 变 1）', !!t2b && t2b.calls === 1 && t2b.tin === 700,
    t2b ? `calls=${t2b.calls} tin=${t2b.tin}` : '');

  // ---- D2. 换班路径（进程重启 = files 状态在、entries 是空的、源文件一个字没变）----
  // 这一支走的是短路里那句「entries 里没有就整份重发」，它引用 shared 的 entries Map：
  // **漏 import 就会 ReferenceError**，而异常在父进程没人 catch → 服务端那边是被外层吞掉的，
  // 病征是「重启前 9 条、重启后 0 条」且页面一句错都不报（本机 14570 真踩过一次，就是这么暴露的）。
  const SH = await import('../parsers/shared.mjs');
  const QW = await import('../parsers/qwen.mjs');
  QW.scanQwen('qwen', PROJECTS);          // 父进程里先独立扫一遍（files 状态就此建立）
  const before = [...SH.entries.keys()].filter(k => k.startsWith('qw#')).length;
  for (const k of [...SH.entries.keys()]) if (k.startsWith('qw#')) SH.entries.delete(k);
  QW.scanQwen('qwen', PROJECTS);          // 文件 m/s 与 files 里那份一致 ⇒ 必走短路重发
  const after = [...SH.entries.keys()].filter(k => k.startsWith('qw#')).length;
  ok('D2 · 重启后靠短路把条目补回来（条数与原状一致，不是 0）',
    before > 0 && after === before, 'before=' + before + ' after=' + after);

  // ---- E. 旧 index 丢弃重扫（PARSER_REV.qwen 生效）+ 复现包 ----
  ok('E · 无 rev 的旧 index 被丢弃重扫（preview 不是 STALE）', es.every(e => e.preview !== 'STALE-PREVIEW'));
  const repro = await get('/api/repro?id=' + encodeURIComponent(t0.id));
  ok('E · /api/repro 认得 qwen（切出该轮原始片段，含 user 行本身）',
    !!repro.ok && repro.raw && repro.raw.extractable === true && repro.raw.lines.length >= 2,
    JSON.stringify(repro.raw && { extractable: repro.raw.extractable, n: repro.raw.lines && repro.raw.lines.length }));
  ok('E · 复现片段的第一行就是这一轮的 user 行', /"type":"user"/.test(repro.raw.lines[0] || ''), (repro.raw.lines[0] || '').slice(0, 80));
  ok('E · meta.parserRev.qwen = 1（忘了 bump 就红）', !!(repro.meta && repro.meta.parserRev && repro.meta.parserRev.qwen === 1),
    JSON.stringify(repro.meta && repro.meta.parserRev && repro.meta.parserRev.qwen));

  // ---- F. 手动添加：四种写法都要能扫到同一批会话 ----
  const D0 = await import('../parsers/discovery.mjs');
  const P0 = await import('../parsers/qwen.mjs');
  const forms = [['projects 根', PROJECTS], ['~/.qwen', HOME_QWEN], ['单个项目目录', PROJ_DIR], ['chats 目录', CHATS]];
  for (const [lbl, p] of forms) {
    const sn = D0.sniffBase(p);
    const n = sn ? P0.hasQwenSessions(sn.sessions) : false;
    ok('F · 手工填「' + lbl + '」认成 qwen 且能扫到会话', !!sn && sn.kind === 'qwen' && n === true, sn ? String(sn.sessions) : 'null');
  }
  ok('F · projects 根与 ~/.qwen 两种写法解到同一个根',
    D0.sniffBase(PROJECTS).sessions === PROJECTS && D0.sniffBase(HOME_QWEN).sessions === PROJECTS);
  const addDup = await post('/api/agents', { name: 'qwenu', path: HOME_QWEN });
  ok('F · 指到已被 qwen 占着的根：明确拒绝并点名归属', !addDup.ok && addDup.ownedBy === 'qwen' && /不能再加一遍/.test(addDup.error || ''),
    JSON.stringify(addDup).slice(0, 150));
  const COPY = path.join(work, 'qwenmanual');
  fs.cpSync(HOME_QWEN, COPY, { recursive: true });
  const addOk = await post('/api/agents', { name: 'qwenman', path: COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!addOk.ok && addOk.kind === 'qwen', JSON.stringify(addOk).slice(0, 150));
  if (addOk.ok) await fetch(base + '/api/agents?name=qwenman', { method: 'DELETE' });
  const add3 = await post('/api/agents', { name: 'qwenbad', path: path.join(profile, 'AppData') });
  ok('F · 指到无关目录不会误接（明确失败）', !add3.ok, JSON.stringify(add3).slice(0, 120));

  // ---- G. 安全：settings.json 里的密钥不得进入任何接口响应 ----
  const leaks = [
    ['/api/snapshot', await get('/api/snapshot?agent=qwen&limit=50')],
    ['/api/entry', det],
    ['/api/diagnose', diag],
    ['/api/repro', repro],
  ].filter(([, body]) => JSON.stringify(body).includes(THE_KEY)).map(([p]) => p);
  ok('G · settings.json 的 apiKey 不出现在任何响应里', leaks.length === 0, leaks.join(' '));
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
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ qwen 解析器全流程通过');
process.exit(fail ? 1 : 0);
