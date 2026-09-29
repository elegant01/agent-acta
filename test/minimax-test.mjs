// minimax（Mavis 本地运行时，messages.jsonl）解析器回归测试。
//
// 覆盖（对应 R26 接入全流程，与 doubao 同款骨架）：
//   A. 自动发现：~/.minimax/v2/sessions 真路径被 candidateBases 铺出、sniffBase 经 hasMavisSession
//      下探四层认成 minimax 并注册；HOME 下小写别名 mavis 也算一份；
//   B. 解析：user 开轮 / assistant 按 message.usage 累加 token（**tin = input 直接取**——真库实测
//      input 不含 cache，恒等式 totalTokens = input+output+cacheRead+cacheWrite 95/95 行成立；旧口径
//      input-cacheRead 会把 93/95 行的输入算成 0/负，79 次调用的轮少算 82%）/ tcache = cacheRead /
//      toolCall 计数（tools+toolNames）/ model 取 assistant 行 message.model / 首行 system-reminder 剥离；
//      toolResult.isError=true 进轮状态（status=error）；custom 角色（系统注入）留痕不开轮；
//      ctx 分母取同目录 llm-call.json 的 maxTokens；
//   C. 详情：重读 messages.jsonl 按 src.turn 过滤，正文分段、工具按 toolCallId 回填出参、入参来自
//      assistant 行 toolCall.arguments、calls 逐次明细（usage 取 message.usage）+ callsNote；
//   D. 增量：文件追加新轮后下一轮扫描续读（off 语义），旧条目不被重发也不漂移；
//   E. PARSER_REV：预置一份「无 rev」旧 index（m/s 与磁盘一致），断言被丢弃重扫——
//      证明 minimax 在 PARSER_REV 与 OFF_KINDS 里，老 index 不会以旧口径复活；
//   F. 手动添加：POST /api/agents 指定 v2/sessions 路径应识别成功。
//
//   真库实测关键约束（早期版本写错、本测试守住）：
//     每行都是 {"message_id","turn_id","message":{...}}，usage/model/stopReason/toolCallId/toolName/isError
//     **全部在 message 内、不在顶层**；user 为首行故首行无 usage/model——isMavisMessages 不能要求首行带
//     usage/model，否则真实会话一律认 false、自动发现整体失效。
//     role 有四态：user / assistant / toolResult / **custom**（系统注入，customType=todo_cadence_reminder、
//     display=false、content 是字符串——不开轮不进正文，但留痕 + 更新 lastTs）。
//
//   node minimax-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14617;

const work = path.join(os.tmpdir(), 'al-minimax-' + Date.now());
const profile = path.join(work, 'profile');
// 生产路径摆法：~/.minimax/v2/sessions/YYYY/MM/DD/<HH-MM-SS-mmm-session_<id>>/
const sessRoot = path.join(profile, '.minimax', 'v2', 'sessions');
const T1 = path.join(sessRoot, '2026', '09', '21', '07-45-07-141-session_bXZzX2Y3Y2I4MzAxNjJmYjQ5ZGU4NTc2OTE3OWVlOWIyOWVj');
const T2 = path.join(sessRoot, '2026', '09', '21', '07-49-21-725-session_bXZzX2Y2czMjA5NThkNDBjYTRmMGRiMjc0MWE5OTY2NmVkZTg4');
fs.mkdirSync(T1, { recursive: true });
fs.mkdirSync(T2, { recursive: true });

const L = o => JSON.stringify(o);
// 助手行 wrapper：把 usage/model/stopReason 都塞进 message（真库实测形状）
const asst = (content, usage, model, stopReason, ts) => L({
  message_id: 'msg-a', turn_id: 't1', message: {
    role: 'assistant', content, api: 'anthropic-messages', provider: 'minimax',
    model, usage, stopReason, timestamp: ts,
  },
});
// 工具结果行 wrapper：toolCallId/toolName/content/isError 都在 message 里
const toolRes = (tcid, name, text, ts, isError) => L({
  message_id: 'msg-t', turn_id: 't1', message: {
    role: 'toolResult', toolCallId: tcid, toolName: name, isError: !!isError,
    timestamp: ts, content: [{ type: 'text', text }],
  },
});
// 用户行 wrapper
const user = (text, ts) => L({
  message_id: 'msg-u', turn_id: 't1', message: {
    role: 'user', content: [{ type: 'text', text }], timestamp: ts,
  },
});
// custom 行 wrapper：系统注入（真库实测 customType=todo_cadence_reminder / display=false / content 是字符串）
const custom = (customType, text, ts) => L({
  message_id: 'msg-c', turn_id: 't1', message: {
    role: 'custom', customType, display: false, content: text, timestamp: ts,
  },
});
// llm-call.json 一次性快照（maxTokens 是 ctx 分母的真库来源）
const llmCall = () => L({
  api: 'anthropic-messages', provider: 'minimax', model: 'MiniMax-M3',
  maxTokens: 128000, schemaVersion: 1, systemPrompt: '...', tools: [],
});

// —— fixture 1：两轮，带工具调用；首轮用户首行带 system-reminder（须剥离）——
//    轮 1 的 toolResult 带 isError=true（真库实测形态：bash 失败行）→ 该轮 status=error；
//    轮 1 末尾落一条 custom（系统注入）→ 不开轮、不进正文，只留痕 + 更新 lastTs。
//    usage 数值全部满足真库恒等式 totalTokens = input+output+cacheRead+cacheWrite。
const lines1 = [
  user('<system-reminder>\n<agent-context>agent: Mavis</agent-context>\n</system-reminder>\n你的session存放日志在那', 1789976708328),
  asst(
    [{ type: 'thinking', thinking: '先查资料' }, { type: 'text', text: '我先查一下。' }, { type: 'toolCall', id: 'call_1', name: 'skill', arguments: { name: 'minimax-code-product' } }],
    { input: 20747, output: 78, cacheRead: 2887, cacheWrite: 0, totalTokens: 23712 }, 'MiniMax-M3', 'toolUse', 1789976708486),
  toolRes('call_1', 'skill', '# Skill: minimax-code-product\nLocation: ...', 1789976709000, true),
  asst(
    [{ type: 'text', text: 'session 日志在 ~/.minimax/v2/sessions。' }],
    { input: 1004, output: 84, cacheRead: 27927, cacheWrite: 0, totalTokens: 29015 }, 'MiniMax-M3', 'endTurn', 1789976823000),
  custom('todo_cadence_reminder', '该写本周报了', 1789976823500),
  user('牛逼', 1789976824246),
  asst(
    [{ type: 'text', text: '谢谢！' }],
    { input: 1092, output: 6, cacheRead: 0, cacheWrite: 0, totalTokens: 1098 }, 'MiniMax-M3', 'endTurn', 1789976825000),
];
fs.writeFileSync(path.join(T1, 'messages.jsonl'), lines1.join('\n') + '\n');
fs.writeFileSync(path.join(T1, 'manifest.json'), L({
  schemaVersion: 1, sessionId: 'mvs_session1', createdAtMs: 1789976707141, updatedAtMs: 1789976707141,
  source: 'local-runtime', layout: 'v2-final-dated-session',
}));
fs.writeFileSync(path.join(T1, 'llm-call.json'), llmCall());

// —— fixture 2：单轮、带失败 stopReason 的兜底（stopReason 非 endTurn/toolUse/stop）——
const lines2 = [
  user('加一个minimax解析器', 1789976962582),
  asst(
    [{ type: 'text', text: '我尝试实现一下。' }, { type: 'toolCall', id: 'call_2', name: 'write_file', arguments: { path: 'x.mjs' } }],
    { input: 18513, output: 18799, cacheRead: 5261566, cacheWrite: 0, totalTokens: 5298878 }, 'MiniMax-M3', 'otherReason', 1789976963000),
  toolRes('call_2', 'write_file', 'written', 1789976964000, false),
];
fs.writeFileSync(path.join(T2, 'messages.jsonl'), lines2.join('\n') + '\n');
fs.writeFileSync(path.join(T2, 'manifest.json'), L({
  schemaVersion: 1, sessionId: 'mvs_session2', createdAtMs: 1789976962000,
  source: 'local-runtime', layout: 'v2-final-dated-session',
}));
fs.writeFileSync(path.join(T2, 'llm-call.json'), llmCall());

// —— 预置一份「老版本写出来的」minimax index：无 rev 键、m/s 与磁盘一致、turns 是旧口径（preview=STALE）。
//    若 PARSER_REV.minimax 没生效，loadIndex 会原样恢复它 → 条目 preview 变 STALE，下面 E 断言立刻红。——
const st = fs.statSync(path.join(T1, 'messages.jsonl'));
const indexPath = path.join(profile, '.agent-acta', 'index', 'minimax.json');
fs.mkdirSync(path.dirname(indexPath), { recursive: true });
const staleTurn = {
  idx: 0, time: 0, lastTs: 0, tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, ctxUsed: 0,
  models: [], err: false, aborted: false, preview: 'STALE-PREVIEW', toolNames: {},
};
fs.writeFileSync(indexPath, JSON.stringify({
  v: 2, // ⚠️ 故意不写 rev —— 老版本（PARSER_REV 里还没有 minimax）落盘就是这个样子
  files: [[path.join(T1, 'messages.jsonl'), {
    agent: 'minimax', kind: 'minimax', m: st.mtimeMs, s: st.size, off: st.size,
    data: { turns: [staleTurn], emitted: 1, session: 'mvs_session1', project: sessRoot },
  }]],
}));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, detached: true, stdio: ['ignore', log, log], windowsHide: true });
child.unref();

const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); return await r.json(); };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

async function waitEntries(min) {
  for (let i = 0; i < 24; i++) {
    const snap = await get('/api/snapshot?agent=minimax&limit=50');
    if ((snap.entries || []).length >= min) return snap.entries;
    await sleep(500);
  }
  return (await get('/api/snapshot?agent=minimax&limit=50')).entries || [];
}

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }

  // ---- A. 自动发现 ----
  const diag = await get('/api/diagnose');
  const drow = diag.agents && diag.agents.find(r => r.name === 'minimax');
  ok('A · minimax 出现在 KNOWN_AGENTS 名单', !!(drow && drow.registered), 'entries=' + (drow && drow.entries));
  ok('A · v2/sessions 真路径被认成 minimax', !!drow && drow.registered && drow.kind === 'minimax' && drow.sessions === sessRoot, drow ? drow.sessions : '');

  // ---- B. 解析 ----
  const entries = await waitEntries(3);
  ok('B · 两个会话都扫到（共 3 轮）', entries.length === 3, entries.length + ' 条');
  const t0 = entries.find(e => e.preview === '你的session存放日志在那');
  const t1 = entries.find(e => e.preview === '牛逼');
  const t2 = entries.find(e => e.preview === '加一个minimax解析器');
  ok('B · 首行 system-reminder 被剥离', !!t0, t0 ? JSON.stringify(t0.preview) : '');
  ok('B · 轮时间来自用户行 message.timestamp', !!t0 && t0.time === 1789976708328, t0 ? String(t0.time) : '');
  ok('B · tin = input 直接取（input 不含 cache，真库恒等式口径）', !!t0 && t0.tin === 20747 + 1004 && t0.tout === 78 + 84, t0 ? `tin=${t0.tin} tout=${t0.tout}` : '');
  ok('B · tcache = 各 assistant 行 cacheRead 之和', !!t0 && t0.tcache === 2887 + 27927, t0 ? `tcache=${t0.tcache}` : '');
  ok('B · total = tin+tout+tcache', !!t0 && t0.total === (20747 + 1004) + (78 + 84) + (2887 + 27927), t0 ? `total=${t0.total}` : '');
  ok('B · model = assistant 行 message.model', !!t0 && JSON.stringify(t0.models) === '["MiniMax-M3"]', t0 ? JSON.stringify(t0.models) : '');
  ok('B · calls = assistant 行数、tools = toolCall 数', !!t0 && t0.calls === 2 && t0.tools === 1, t0 ? `calls=${t0.calls} tools=${t0.tools}` : '');
  ok('B · toolNames 逐行累计', !!t0 && t0.toolNames && t0.toolNames.skill === 1, JSON.stringify(t0 && t0.toolNames));
  ok('B · 第二轮无工具、token 正常', !!t1 && t1.calls === 1 && t1.tools === 0 && t1.tin === 1092, t1 ? `calls=${t1.calls} tin=${t1.tin}` : '');
  ok('B · ctxUsed = 末次 assistant 的 input', !!t0 && t0.ctxUsed === 1004, 'ctxUsed=' + (t0 && t0.ctxUsed));
  ok('B · ctx = llm-call.json 的 maxTokens（进度条分母）', !!t0 && t0.ctx === 128000 && !!t2 && t2.ctx === 128000, t0 ? `ctx=${t0.ctx}` : '');
  ok('B · isError 工具结果进轮状态（status=error）', !!t0 && t0.status === 'error', t0 ? JSON.stringify(t0.status) : '');
  ok('B · 失败 stopReason 兜底记 err（status=error）', !!t2 && t2.status === 'error', t2 ? JSON.stringify(t2.status) : '');
  ok('B · 失败轮 tin 同样是 input 直接取', !!t2 && t2.tin === 18513, t2 ? `tin=${t2.tin}` : '');
  ok('B · 首轮 finished=true、末轮 finished=false', !!t0 && t0.finished === true && !!t2 && t2.finished === false);
  ok('B · session = manifest.sessionId', !!t0 && t0.session === 'mvs_session1' && !!t2 && t2.session === 'mvs_session2');
  ok('B · project = v2/sessions 根（祖先 4 层外）', !!t0 && t0.project === sessRoot, t0 ? t0.project : '');

  // ---- C. 详情 ----
  const det = await get('/api/entry?id=' + encodeURIComponent(t0.id) + '&full=1');
  ok('C · 详情用户输入 = 剥离 reminder 后的正文', det.user === '你的session存放日志在那', JSON.stringify(det.user));
  ok('C · assistant 分段拼接（含 thinking + 文本）', det.assistant.includes('先查资料') && det.assistant.includes('我先查一下。') && det.assistant.includes('session 日志在 ~/.minimax'), JSON.stringify(det.assistant).slice(0, 120));
  ok('C · 工具出参按 toolCallId 回填', det.tools.length === 1 && det.tools[0].name === 'skill' && det.tools[0].output.includes('minimax-code-product'), JSON.stringify(det.tools).slice(0, 120));
  ok('C · 工具 isError 在详情侧标红', det.tools.length === 1 && det.tools[0].error === 'error', JSON.stringify(det.tools[0] && det.tools[0].error));
  ok('C · 工具入参来自 assistant 行 arguments', det.tools[0].input.includes('minimax-code-product'), det.tools[0].input);
  ok('C · calls 逐次明细（model + tin=input）', det.calls.length === 2 && det.calls[0].model === 'MiniMax-M3' && det.calls[0].tin === 20747, `calls=${det.calls.length}`);
  ok('C · callsNote 说明 token 聚合口径（tin = input）', typeof det.callsNote === 'string' && det.callsNote.includes('messages.jsonl') && det.callsNote.includes('tin = input'), det.callsNote || '');
  ok('C · custom 系统注入在 callsNote 留痕（不进正文/工具）', det.callsNote.includes('系统注入') && det.callsNote.includes('todo_cadence_reminder'), det.callsNote || '');

  // ---- D. 增量续读（off 语义）----
  fs.appendFileSync(path.join(T1, 'messages.jsonl'), user('再看看增量', 1789976830000) + '\n' +
    asst([{ type: 'text', text: '已追加。' }], { input: 500, output: 10, cacheRead: 200, cacheWrite: 0, totalTokens: 710 }, 'MiniMax-M3', 'endTurn', 1789976831000) + '\n');
  let t3 = null;
  for (let i = 0; i < 24 && !t3; i++) {
    await sleep(500);
    const es = await get('/api/snapshot?agent=minimax&limit=50');
    t3 = (es.entries || []).find(e => e.preview === '再看看增量');
  }
  ok('D · 追加的新轮被续读出来', !!t3 && t3.calls === 1 && t3.tin === 500, t3 ? `calls=${t3.calls} tin=${t3.tin}` : '');
  const es2 = await get('/api/snapshot?agent=minimax&limit=50');
  const t0b = (es2.entries || []).find(e => e.preview === '你的session存放日志在那');
  ok('D · 旧条目未被重发/漂移（首轮 time 不变、共 4 轮）', !!t0b && t0b.time === 1789976708328 && (es2.entries || []).length === 4, String((es2.entries || []).length));

  // ---- E. 旧 index 丢弃重扫（PARSER_REV.minimax 生效）----
  ok('E · 无 rev 的旧 index 被丢弃重扫（preview 不是 STALE）', entries.every(e => e.preview !== 'STALE-PREVIEW'));

  // ---- F. 手动添加 ----
  // 本 fixture 的 minimax 是自动发现的，直接填那个根现在会被 addAgent 拦住（同一个根被两个 agent 扫
  // 不是多一份数据，而是抢：条目 id 只由路径+轮决定）。所以拆成两问：
  //   ① 路径解析对不对（进程内 sniffBase）；② 换一个**没被占**的目录还能不能加（副本）。
  const D0 = await import('../parsers/discovery.mjs');
  const sn = D0.sniffBase(sessRoot);
  ok('F · 手动指定 v2/sessions 路径能解析成 minimax', !!sn && sn.kind === 'minimax', sn ? String(sn.sessions) : 'null');
  const addDup = await post('/api/agents', { name: 'mmdup', path: sessRoot });
  ok('F · 已被 minimax 占着的根：明确拒绝并点名归属',
    !addDup.ok && addDup.ownedBy === 'minimax' && /不能再加一遍/.test(addDup.error || ''), JSON.stringify(addDup).slice(0, 120));
  const MM_COPY = path.join(work, 'mmmanual', 'sessions');
  fs.cpSync(sessRoot, MM_COPY, { recursive: true });
  const add = await post('/api/agents', { name: 'mm2', path: MM_COPY });
  ok('F · 指到一个没被占的同格式目录仍然能加', !!add.ok && add.kind === 'minimax', JSON.stringify(add).slice(0, 120));
  await fetch(base + '/api/agents?name=mm2', { method: 'DELETE' });
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
  if (!fail) { await sleep(300); try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ minimax 解析器全流程通过');
process.exit(fail ? 1 : 0);
