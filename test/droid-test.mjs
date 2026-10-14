// droid（Factory Droid CLI：~/.factory/sessions/<cwd 转义>/<会话 id>.jsonl）解析器回归测试。
//
// 覆盖（骨架照 pi / qwen，但**不启服务端** —— 全部走库级入口，见下面「不覆盖什么」）：
//   A. 自动发现：candidateBases('droid') 靠别名 factory 铺出 <home>/.factory；sniffBase 经 droidTranscripts
//      认成 kind=droid 且 sessions = **会话根**（不是 ~/.factory）；空壳目录反证（有目录没转录 → 不认领）。
//   B. 四条钉死的口径（改任何一条必须 bump PARSER_REV.droid，见 shared.mjs 的 droid:1 注释）：
//      ① 开轮只认「role:user + **无 visibility** + 有非空 text 块」—— 注入的告警（visibility:"both"）、
//         一组 <system-reminder>（visibility:"llm_only"）、以及同样挂 role:user 的 **tool_result 行**都不开轮；
//      ② **逐轮 token 源头不可得** ⇒ tin/tout/tcache/total/ctx/ctxUsed 一律 0（不拿 .settings.json 的
//         会话累计或末次快照冒充某一轮）；
//      ③ 工具失败只逐项（is_error 写进详情 tools[].error），**一轮里两条试错不把整轮染红**；
//      ④ 同目录的 <id>.settings.json.bak **不算第二份会话**；轮时间取行级 ISO timestamp。
//   C. 详情：正文分段、工具按 tool_use_id 回填 output/error、calls 带 thinking，
//      callsNote 如实带出会话累计 + 末次调用 + 轮末事件，且**不外泄 providerLock**。
//   D. 增量：追加一轮后再扫，旧条目不重发、上一轮 finished 就地修正。
//   D2. **重启路径**（qwen 那次事故的教训：测试若每次从空 files 开始，增量索引恢复那条短路一行都跑不到）：
//      扫一遍建立状态 → 只清 entries → 再扫，断言条数被补回来；并做**反证**（把 data.turns 也抹掉就补不上，
//      证明那条短路吃的正是 data，不是文件）。
//   F. 手动添加：~/.factory / 会话根 / 单个项目目录 三种写法都解析到同一个**会话根**。
//   G. 安全：.settings.json 里的 providerLock（它的内部凭证锁）不出现在条目或详情里。
//
// 不覆盖什么：E 段（预置「无 rev」老 index 断言整片丢弃重扫、/api/repro 的 meta.parserRev.droid）要启服务端，
//   该机制本身与 kind 无关，由 parser-rev-test.mjs 守着；接进 selftest 后由 selftest 保证它至少跑绿。
//
//   node droid-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = path.join(os.tmpdir(), 'al-droid-' + Date.now());
const HOME = path.join(work, 'profile');
const SESS_ROOT = path.join(HOME, '.factory', 'sessions');
const PROJ = path.join(SESS_ROOT, '-F-work-droidDemo');           // cwd 转义出来的目录名
fs.mkdirSync(PROJ, { recursive: true });
fs.mkdirSync(path.join(HOME, '.factory', 'logs'), { recursive: true });   // 邻居目录，反证「有目录不等于认领」

const L = o => JSON.stringify(o);
const SID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const FP_A = path.join(PROJ, SID_A + '.jsonl');
const FP_B = path.join(PROJ, SID_B + '.jsonl');
const LOCK_CANARY = 'PROVIDER-LOCK-MUST-NOT-LEAK';

const head = (sid, cwd) => L({
  type: 'session_start', id: sid, title: '测试会话' + sid[0], owner: 'u', version: 2,
  cwd, hostId: 'h-1', isSessionTitleManuallySet: false, sessionTitleAutoStage: 'first_message',
});
const msg = (id, parentId, role, content, ts, extra = {}) => L({
  type: 'message', id, parentId, timestamp: new Date(ts).toISOString(), seq: 0,
  message: { role, content, ...extra },
});
const outcome = tid => L({ type: 'agent_turn_outcome', turnId: tid, reason: 'completed', resultKind: 'text' });
const tu = (id, name, input) => ({ type: 'tool_use', id, name, input });
const tr = (id, isErr, content) => ({ type: 'tool_result', tool_use_id: id, is_error: isErr, content });

const T0 = 1791950000000, T1 = T0 + 5000, T2 = T0 + 9000, T3 = T0 + 20000, T4 = T0 + 30000;
const text = t => ({ type: 'text', text: t });
const think = t => ({ type: 'thinking', thinking: t, signature: 'reasoning_content', signatureProvider: 'x', durationMs: 12 });

fs.writeFileSync(FP_A, [
  head(SID_A, 'F:\\work\\droidDemo'),
  // ① 注入的告警：role:user + visibility:"both" —— 真件里 droid 把 provider 提示写成这样落进转录
  msg('m-inj-1', undefined, 'user', [text('Error: Your custom model "x" appears to be an OpenAI model')], T0 - 400, { visibility: 'both' }),
  // ① 注入的 system-reminder 群：role:user + visibility:"llm_only"，一轮里六条
  msg('m-inj-2', 'm-inj-1', 'user', [text('<system-reminder> tools'), text('<system-reminder> skills'), text('<system-reminder> subagents'), text('<system-reminder> sysinfo'), text('<system-reminder> date'), text('<system-reminder> commands')], T0 - 300, { visibility: 'llm_only' }),
  // 真人第一句：没有 visibility
  msg('m-u1', 'm-inj-2', 'user', [text('列一下当前目录')], T0, { interactionMode: 'auto' }),
  msg('m-a1', 'm-u1', 'assistant', [think('打算用 Execute'), tu('c1', 'Execute', { command: 'bash -lc "ls"', timeout: 60 })], T1, { modelId: 'custom:test-0', reasoningEffort: 'high' }),
  msg('m-r1', 'm-a1', 'user', [tr('c1', true, 'Error: bash unavailable on Windows')], T2),          // ③ 试错一
  msg('m-a2', 'm-r1', 'assistant', [tu('c2', 'Execute', { command: 'Get-ChildItem' })], T3, { modelId: 'custom:test-0' }),
  msg('m-r2', 'm-a2', 'user', [tr('c2', false, 'a.txt\r\nCOUNT=1')], T3 + 800),
  msg('m-a3', 'm-r2', 'assistant', [text('目录里 1 个文件')], T3 + 1500, { modelId: 'custom:test-0' }),
  outcome('turn-1'),
  // 真人第二句
  msg('m-u2', 'm-a3', 'user', [text('谢谢')], T4),
  msg('m-a4', 'm-u2', 'assistant', [text('不客气')], T4 + 900, { modelId: 'custom:test-0' }),
  outcome('turn-2'),
].join('\n') + '\n');

fs.writeFileSync(FP_B, [
  head(SID_B, 'F:\\work\\droidDemo'),
  msg('m-b-u1', undefined, 'user', [text('第二份会话')], T0),
  msg('m-b-a1', 'm-b-u1', 'assistant', [text('在')], T0 + 500, { modelId: 'custom:test-0' }),
  outcome('turn-b1'),
].join('\n') + '\n');

// 会话账本（真件形状）：整份重写 + 留 .bak；④ 与 G 都吃这里的数字
const settings = (extra) => L({
  assistantActiveTimeMs: 35895, model: 'custom:test-0', reasoningEffort: 'high', interactionMode: 'auto',
  autonomyLevel: 'low', autonomyMode: 'auto-low', compactionThresholdCheckEnabled: true, tags: [{ name: 'exec' }],
  toolExecutionMode: 'direct_only', tokenUsage: { inputTokens: 8796, outputTokens: 446, cacheCreationTokens: 0, cacheReadTokens: 18944, thinkingTokens: 0, factoryCredits: 1072 },
  childInclusiveTokenUsageBySessionId: {}, inclusiveTokenUsage: { inputTokens: 8796, outputTokens: 446 },
  providerLock: LOCK_CANARY, providerLockTimestamp: T0, lastCallTokenUsage: { inputTokens: 519, outputTokens: 11, cacheReadTokens: 6656 }, ...extra,
});
fs.writeFileSync(FP_A.replace(/\.jsonl$/, '.settings.json'), settings());
fs.writeFileSync(FP_A.replace(/\.jsonl$/, '.settings.json.bak'), settings({ tokenUsage: { inputTokens: 999999, outputTokens: 999999 } }));
fs.writeFileSync(FP_B.replace(/\.jsonl$/, '.settings.json'), settings());

const { scanDroid, droidEntryContent, droidTranscripts } = await import('../parsers/droid.mjs');
const { candidateBases, sniffBase } = await import('../parsers/discovery.mjs');
const shared = await import('../parsers/shared.mjs');

let fails = 0;
const ok = (name, cond, got) => { console.log((cond ? '  ok  ' : '  FAIL ') + name + (cond ? '' : '  << ' + got)); if (!cond) fails++; };
const byIdPrefix = fp => [...shared.entries.values()].filter(e => e.id.startsWith('droid#' + fp.replace(/[\\/:]/g, '~') + '#'));
const sortedA = () => byIdPrefix(FP_A).sort((x, y) => x.time - y.time);

// ---------------- A 自动发现 ----------------
console.log('A. 自动发现');
const bases = candidateBases('droid', { platform: 'win32', home: HOME, env: { APPDATA: path.join(HOME, 'AppDataRoaming'), LOCALAPPDATA: path.join(HOME, 'LocalAppData') } });
ok('A · 别名 factory 把 <home>/.factory 铺进候选', bases.includes(path.join(HOME, '.factory')), JSON.stringify(bases.slice(0, 4)));
const sn = sniffBase(path.join(HOME, '.factory'));
ok('A · sniffBase 认成 kind=droid', !!sn && sn.kind === 'droid', JSON.stringify(sn));
ok('A · sessions 存的是**会话根**（不是 ~/.factory）', !!sn && sn.sessions === SESS_ROOT, sn && String(sn.sessions));
fs.mkdirSync(path.join(work, 'empty', '.factory', 'sessions'), { recursive: true });
const snEmpty = sniffBase(path.join(work, 'empty', '.factory'));
ok('A · 反证：光有个空 sessions/ 不认领成 droid（那种目录不是 droid 的证据）', !snEmpty || snEmpty.kind !== 'droid', JSON.stringify(snEmpty));
// 装了但**一次都没聊过天**：sessions 是空的，靠结构指纹认领 —— 否则 atomcode 兜底会把 ~/.factory 接走，
// 侧栏凭空多一个假 agent 行（本机实测踩过这一条）。
const shell = path.join(work, 'shelled', '.factory');
fs.mkdirSync(path.join(shell, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(shell, 'droids'), { recursive: true });
fs.mkdirSync(path.join(shell, 'logs'), { recursive: true });
fs.writeFileSync(path.join(shell, 'logs', 'droid-log-single.log'), 'x');
fs.writeFileSync(path.join(shell, 'settings.json'), '{"logoAnimation":"off"}');
const snShell = sniffBase(shell);
ok('A · 空壳但带 droid 结构指纹 ⇒ 认领成 droid、0 份转录（不被 atomcode 冒充）', !!snShell && snShell.kind === 'droid' && droidTranscripts(shell).files.length === 0, JSON.stringify(snShell));

// ---------------- B 解析口径 ----------------
console.log('B. 解析口径（四条钉死的）');
scanDroid('droid', SESS_ROOT);
const a = sortedA();
ok('B① 轮数 = 真人句数（2），注入行与 tool_result 行都不开轮', a.length === 2, 'got ' + a.length);
ok('B① preview 是真人话，不是 Error: 也不是 <system-reminder>', a[0] && a[0].preview === '列一下当前目录' && a[1] && a[1].preview === '谢谢', JSON.stringify(a.map(x => x.preview)));
ok('B① 会话名取 session_start.title', a[0] && a[0].session === '测试会话a', a[0] && a[0].session);
ok('B① 项目取 header.cwd（不是目录名反解）', a[0] && a[0].project === 'F:\\work\\droidDemo', a[0] && a[0].project);
ok('B② 逐轮三桶与 total / ctx / ctxUsed 一律 0（源头无逐轮 usage）', a.every(e => e.tin === 0 && e.tout === 0 && e.tcache === 0 && e.total === 0 && e.ctx === 0 && e.ctxUsed === 0), JSON.stringify(a[0]));
ok('B③ 两条 is_error:true 不把整轮染红（status 仍 ok）', a[0].status === 'ok', a[0].status);
ok('B③ tools = tool_use 块数、calls = assistant 行数', a[0].tools === 2 && a[0].calls === 3, 'tools=' + a[0].tools + ' calls=' + a[0].calls);
ok('B③ toolNames 聚合到工具名', a[0].toolNames && a[0].toolNames.Execute === 2, JSON.stringify(a[0].toolNames));
ok('B④ 轮时间 = 行级 ISO timestamp 的毫秒值', a[0].time === T0 && a[1].time === T4, a[0].time + '/' + a[1].time);
ok('B④ dur = 下一轮时间 − 本轮（末轮 0）', a[0].dur === T4 - T0 && a[1].dur === 0, a[0].dur + '/' + a[1].dur);
ok('B④ 末轮 finished=false、首轮 true', a[0].finished === true && a[1].finished === false, a[0].finished + '/' + a[1].finished);
ok('B④ .settings.json.bak **不算第二份会话**（全库只 2 个会话 id）', new Set([...shared.entries.values()].map(e => e.session)).size === 2, JSON.stringify([...new Set([...shared.entries.values()].map(e => e.session))]));
ok('B models 取 assistant 的 modelId（去重）', JSON.stringify(a[0].models) === '["custom:test-0"]', JSON.stringify(a[0].models));

// ---------------- C 详情 ----------------
console.log('C. 详情');
const srcA0 = shared.srcs.get(a[0].id);
const c = droidEntryContent(srcA0, false);
ok('C · user 是真人句', c.user === '列一下当前目录', c.user);
ok('C · assistant 只收 text 块（thinking 不混进正文）', c.assistant === '目录里 1 个文件', c.assistant);
ok('C · tools 按 tool_use_id 回填 output，逐项 error 各归各', c.tools.length === 2 && c.tools[0].error === 'error' && c.tools[1].error === null && /COUNT=1/.test(c.tools[1].output), JSON.stringify(c.tools.map(t => [t.name, t.error])));
ok('C · calls 每条带 thinking 与模型名', c.calls.length === 3 && /打算用 Execute/.test(c.calls[0].thinking) && c.calls[0].model === 'custom:test-0', JSON.stringify(c.calls[0]));
ok('C · note 如实给会话累计 + 末次调用 + 轮末事件', /累计 input 8796/.test(c.callsNote) && /末次调用 input 519/.test(c.callsNote) && /reason=completed/.test(c.callsNote), c.callsNote.slice(0, 120));
ok('G · providerLock 不外泄', ![...shared.entries.values(), ...Object.values(c)].some(v => L(v).includes(LOCK_CANARY)), '泄漏');

// ---------------- D 增量 ----------------
console.log('D. 增量');
const beforeIds = new Set(byIdPrefix(FP_A).map(e => e.id));
fs.appendFileSync(FP_A, [
  msg('m-u3', 'm-a4', 'user', [text('第三句')], T4 + 60000),
  msg('m-a5', 'm-u3', 'assistant', [text('收到')], T4 + 61000, { modelId: 'custom:test-0' }),
  outcome('turn-3'),
].join('\n') + '\n');
scanDroid('droid', SESS_ROOT);
const after = sortedA();
ok('D · 追加一轮后条目 +1', after.length === 3, 'got ' + after.length);
ok('D · 旧条目没被重发成两份', new Set(after.map(e => e.id)).size === 3 && beforeIds.size === 2, 'ids=' + after.length);
ok('D · 上一轮的 finished 就地被修正', after[1].finished === true, after[1].finished);

// ---------------- D2 重启路径（增量索引恢复的短路） ----------------
console.log('D2. 重启路径');
const stA = shared.files.get(FP_A);
ok('D2 · 前置：off 已推到文件尾（重扫只会走短路那句）', stA.off === fs.statSync(FP_A).size, 'off=' + stA.off + ' size=' + fs.statSync(FP_A).size);
shared.entries.clear();
scanDroid('droid', SESS_ROOT);
ok('D2 · 只清 entries、files 原样 ⇒ 短路把 3 条补回来（qwen 那次 9→0 的形状）', byIdPrefix(FP_A).length === 3, 'got ' + byIdPrefix(FP_A).length);
shared.entries.clear();
stA.data.turns = [];                    // 反证：短路吃的是 data，不是文件
scanDroid('droid', SESS_ROOT);
ok('D2 · 反证：抹掉 data.turns 就补不上（证明这条断言不是假绿）', byIdPrefix(FP_A).length === 0, 'got ' + byIdPrefix(FP_A).length);

// ---------------- F 手动添加的三种写法 ----------------
console.log('F. 手动添加');
for (const [lbl, b] of [['~/.factory', path.join(HOME, '.factory')], ['会话根', SESS_ROOT], ['单个项目目录', PROJ]]) {
  const r = droidTranscripts(b);
  ok('F · 填「' + lbl + '」解析到同一个会话根', !!r && r.root === SESS_ROOT, r ? String(r.root) : 'null');
}

fs.rmSync(work, { recursive: true, force: true });
console.log(fails ? '\nFAIL ' + fails + ' 项' : '\n全部通过');
process.exit(fails ? 1 : 0);
