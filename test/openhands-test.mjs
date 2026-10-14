// openhands（OpenHands：~/.openhands/conversations/<会话>/events/event-<NNNNN>-<uuid>.json 一事件一文件）解析器回归测试。
//
//   A. 自动发现：candidateBases('openhands') 靠 `.` + 名字铺出 ~/.openhands；sniffBase 认成 kind=openhands 且
//      sessions = **conversations 根**；手工填 ~/.openhands / conversations 根 / 单个会话目录 三种写法同一个根；
//      ⚠️ 反证：会话目录存在但没有事件文件 ⇒ 不认领（邻居目录不能靠名字接走）。
//   B. 四条钉死的口径（改任何一条必须 bump PARSER_REV.openhands，见 shared.mjs 的 openhands:1 注释）：
//      ① 开轮 = MessageEvent 且 source==="user" 且有非空 text —— 真件里**没有注入行**（本机那个会话 4 条 user
//         全是真人打的，其中一条带 extended_content + activated_skills 也照常算轮），所以这里反过来钉住
//         「SystemPromptEvent 不开轮、agent 的 MessageEvent 不开轮」；
//      ② 事件里没有 usage ⇒ 每轮 tin/tout/tcache/total 与 ctxUsed 一律 0，但 **ctx = base_state 的 context_window**；
//      ③ `calls` 按 **llm_response_id 去重**：fixture 末轮放 3 个带 llm_response_id 的事件
//         （两个并行 ActionEvent 共享 resp-2 + 一条收尾 MessageEvent resp-3）⇒ calls 必须是 **2**（数事件会得 3）、
//         tools 必须是 **2**；
//      ④ timestamp 不带时区 ⇒ 按**本地**时间解析；observation.is_error 只逐项标、status 仍 ok。
//   C. 详情：工具按 tool_call_id 配对回填 output / exit_code；note 只照抄账本数字。
//   D. 签名：事件数 + 总字节 + base_state 指纹没变 ⇒ 第二遍不重复发条目；新增一个事件文件才重扫。
//   G. 凭证红线：base_state.json 里嵌的 `agent.llm.api_key`（真件是明文）一个字都不进条目或详情。
//
//   node openhands-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = path.join(os.tmpdir(), 'al-oh-' + Date.now());
const HOME = path.join(work, 'home');
const CONV_ROOT = path.join(HOME, '.openhands', 'conversations');
const SID = 'aaaa1111222233334444555566667777';
const EV = path.join(CONV_ROOT, SID, 'events');
fs.mkdirSync(EV, { recursive: true });

const KEY_CANARY = 'sk-OPENHANDS-LEAK-CANARY-7c4d9e';
const L = (o) => JSON.stringify(o);
const txt = (t) => ({ type: 'text', text: t, cache_prompt: false });
let seq = 0;
const put = (obj) => fs.writeFileSync(path.join(EV, 'event-' + String(seq++).padStart(5, '0') + '-' + obj.id + '.json'), L(obj));
const user = (id, ts, t, extra = {}) => ({ id, timestamp: ts, source: 'user', kind: 'MessageEvent',
  llm_message: { role: 'user', content: [txt(t)] }, activated_skills: extra.skills || [], extended_content: extra.ext || [] });
const agentMsg = (id, ts, resp, t) => ({ id, timestamp: ts, source: 'agent', kind: 'MessageEvent',
  llm_response_id: resp, llm_message: { role: 'assistant', content: [txt(t)] } });

put({ id: 'e-sys', timestamp: '2026-10-14T11:00:00.000000', source: 'agent', kind: 'SystemPromptEvent',
  system_prompt: txt('You are OpenHands agent'), tools: [{ name: 'terminal' }], dynamic_context: txt('<SLASH>cmd') });
put(user('u1', '2026-10-14T11:01:00.000000', '第一轮提问'));
put(agentMsg('a1', '2026-10-14T11:01:05.000000', 'resp-1', '回答一'));
put(user('u2', '2026-10-14T11:02:00.000000', '带技能上下文的真人句', { skills: [{ name: 'git' }], ext: [{ type: 'text', text: '<context>…' }] }));
put(agentMsg('a2', '2026-10-14T11:02:07.000000', 'resp-1b', '回答二'));
put(user('u3', '2026-10-14T11:03:00.000000', '第三轮：调工具'));
// 口径③：一次响应（resp-2）并行产出两个 ActionEvent ⇒ 去重后算**一次**调用
put({ id: 'act-a', timestamp: '2026-10-14T11:03:10.000000', source: 'agent', kind: 'ActionEvent', llm_response_id: 'resp-2',
  thought: [txt('先看目录')], tool_name: 'terminal', tool_call_id: 'call-A',
  tool_call: { id: 'call-A', name: 'terminal', arguments: { command: 'ls' } }, security_risk: 'LOW', summary: '列目录' });
put({ id: 'act-b', timestamp: '2026-10-14T11:03:10.500000', source: 'agent', kind: 'ActionEvent', llm_response_id: 'resp-2',
  thought: [txt('再看文件数')], tool_name: 'terminal', tool_call_id: 'call-B',
  tool_call: { id: 'call-B', name: 'terminal', arguments: { command: 'ls | wc -l' } }, security_risk: 'LOW', summary: '计数' });
// 口径④：一条 is_error + exit_code 127 —— 只逐项标，不把整轮染红
put({ id: 'obs-b', timestamp: '2026-10-14T11:03:12.000000', source: 'environment', kind: 'ObservationEvent',
  tool_name: 'terminal', tool_call_id: 'call-B', action_id: 'act-b',
  observation: { content: [txt('wc: not found')], is_error: true, command: 'ls | wc -l', exit_code: 127, kind: 'TerminalObservation' } });
put({ id: 'obs-a', timestamp: '2026-10-14T11:03:12.400000', source: 'environment', kind: 'ObservationEvent',
  tool_name: 'terminal', tool_call_id: 'call-A', action_id: 'act-a',
  observation: { content: [txt('a.txt\nb.txt')], is_error: false, command: 'ls', exit_code: 0, kind: 'TerminalObservation' } });
put(agentMsg('a3', '2026-10-14T11:03:20.000000', 'resp-3', '两个文件'));

fs.writeFileSync(path.join(CONV_ROOT, SID, 'base_state.json'), L({
  id: SID, workspace: { working_dir: 'F:\\work\\ohDemo', kind: 'LocalWorkspace' },
  persistence_dir: path.join(CONV_ROOT, SID), execution_status: 'finished', max_iterations: 50,
  // ⚠️ 真件里这里嵌着明文 api_key —— G 段钉住它不外泄
  agent: { kind: 'Agent', llm: { model: 'gpt-5.6-luna', api_key: KEY_CANARY, base_url: 'https://example.invalid/v1' } },
  stats: { usage_to_metrics: { agent: { model_name: 'gpt-5.6-luna', accumulated_cost: 0.010528,
    accumulated_token_usage: { model: 'gpt-5.6-luna', prompt_tokens: 122188, completion_tokens: 3001,
      cache_read_tokens: 97280, cache_write_tokens: 0, reasoning_tokens: 1179, context_window: 922000, per_turn_token: 21712 } } } },
}));

const { pathToFileURL } = await import('node:url');
const A = 'F:/centos/agentLog/agent-acta/';
const S = await import(pathToFileURL(A + 'parsers/shared.mjs').href);
const P = await import(pathToFileURL(A + 'parsers/openhands.mjs').href);
const D = await import(pathToFileURL(A + 'parsers/discovery.mjs').href);
let fails = 0;
const ok = (n, c, got) => { console.log((c ? '  ok  ' : '  FAIL ') + n + (c ? '' : '  << ' + got)); if (!c) fails++; };
const list = () => [...S.entries.values()].sort((a, b) => a.time - b.time);

console.log('A. 自动发现');
ok('A · candidateBases 铺出 ~/.openhands', D.candidateBases('openhands', { platform: 'win32', home: HOME, env: {} }).includes(path.join(HOME, '.openhands')), '');
const sn = D.sniffBase(path.join(HOME, '.openhands'));
ok('A · sniffBase 认成 kind=openhands', !!sn && sn.kind === 'openhands', JSON.stringify(sn));
ok('A · sessions = conversations 根（不是 ~/.openhands）', !!sn && sn.sessions === CONV_ROOT, sn && sn.sessions);
for (const [lbl, b] of [['~/.openhands', path.join(HOME, '.openhands')], ['conversations 根', CONV_ROOT], ['单个会话目录', path.join(CONV_ROOT, SID)]]) {
  const r = P.openhandsConversation(b);
  ok('A · 填「' + lbl + '」解到同一个会话根', !!r && r.root === CONV_ROOT && r.convs.length === 1, r ? r.root + ' / ' + r.convs.length : 'null');
}
const empty = path.join(work, 'empty');
fs.mkdirSync(path.join(empty, 'conversations', 'x', 'events'), { recursive: true });
ok('A · 反证：会话目录里没事件文件 ⇒ 不认领', P.openhandsConversation(path.join(empty, 'conversations')) === null, String(P.openhandsConversation(path.join(empty, 'conversations'))));

console.log('\nB. 四条钉死的口径');
P.scanOpenhands('openhands', path.join(HOME, '.openhands'));
const t = list();
ok('B① 轮数 = 真人句数 3（SystemPromptEvent 与 agent 正文都不开轮）', t.length === 3, 'got ' + t.length + ' ' + JSON.stringify(t.map(x => x.preview)));
ok('B① 带 extended_content/activated_skills 的真人句照常算轮', t[1] && t[1].preview === '带技能上下文的真人句', t[1] && t[1].preview);
ok('B② 每轮三桶 / total / ctxUsed 全 0（事件里没有 usage）', t.every(e => e.tin === 0 && e.tout === 0 && e.tcache === 0 && e.total === 0 && e.ctxUsed === 0), JSON.stringify(t[0]));
ok('B② ctx = base_state 的 context_window（白送的分母）', t.every(e => e.ctx === 922000), t[0].ctx);
ok('B③ 三轮各自 calls=1/1/2（末轮 3 个带 llm_response_id 的事件去重成 2 次调用）', JSON.stringify(t.map(x => x.calls)) === '[1,1,2]', JSON.stringify(t.map(x => x.calls)));
ok('B③ 末轮 tools=2、toolNames 聚合', t[2].tools === 2 && t[2].toolNames.terminal === 2, 'tools=' + t[2].tools + ' ' + JSON.stringify(t[2].toolNames));
ok('B④ 时间按本地解析（不带时区的 ISO）', t[2].time === new Date('2026-10-14T11:03:00.000000').getTime(), t[2].time + ' vs ' + new Date('2026-10-14T11:03:00.000000').getTime());
ok('B④ is_error 不染红整轮：status 仍 ok', t[2].status === 'ok', t[2].status);
ok('B 项目 = workspace.working_dir、models 取账本里的模型名', t[0].project === 'F:\\work\\ohDemo' && JSON.stringify(t[0].models) === '["gpt-5.6-luna"]', t[0].project + ' ' + JSON.stringify(t[0].models));

console.log('\nC. 详情');
const c2 = P.openhandsEntryContent(S.srcs.get(t[2].id), false);
ok('C · user / assistant 分段', c2.user === '第三轮：调工具' && /两个文件/.test(c2.assistant), c2.user + ' | ' + c2.assistant.slice(0, 30));
ok('C · 工具按 tool_call_id 配对回填 output 与 exit_code', c2.tools.length === 2 && /a\.txt/.test(c2.tools[0].output) && c2.tools[0].error === null && c2.tools[1].error === 'error' && c2.tools[1].exitCode === 127, JSON.stringify(c2.tools.map(x => [x.error, x.exitCode, (x.output || '').slice(0, 12)])));
ok('C · note 只照抄数字（累计 / context_window / per_turn_token / cost）', /累计 prompt 122188/.test(c2.callsNote) && /context_window 922000/.test(c2.callsNote) && /per_turn_token 21712/.test(c2.callsNote), c2.callsNote.slice(-170));

console.log('\nD. 签名');
const before = S.entries.size;
P.scanOpenhands('openhands', path.join(HOME, '.openhands'));
ok('D · 签名没变 ⇒ 不重复发条目', S.entries.size === before, before + ' -> ' + S.entries.size);
put(user('u4', '2026-10-14T11:04:00.000000', '新增一轮'));
P.scanOpenhands('openhands', path.join(HOME, '.openhands'));
ok('D · 新增一个事件文件才重扫（轮 +1）', list().length === 4 && S.entries.size === before + 1, list().length + ' / ' + S.entries.size);

console.log('\nG. 凭证红线');
const dump = JSON.stringify(list()) + JSON.stringify(c2) + JSON.stringify([...S.files.values()].map(f => ({ k: f.kind, d: f.data })));
ok('G · base_state 里嵌的 api_key 一个字都不出现', !dump.includes(KEY_CANARY), '泄漏');

fs.rmSync(work, { recursive: true, force: true });
console.log(fails ? '\nFAIL ' + fails + ' 项' : '\n全部通过');
process.exit(fails ? 1 : 0);
