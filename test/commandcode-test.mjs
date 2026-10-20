// commandcode（Command Code：~/.commandcode/projects/<cwd 转义>/<会话 uuid>.jsonl）解析器回归测试。
//
// 覆盖（骨架照 droid-test）：
//   A. 自动发现：candidateBases 靠 `~/.<name>` 那条铺出 <home>/.commandcode（**不需要 NAME_ALIASES**，
//      落盘目录名与 kind 同名）；sniffBase 认成 kind=commandcode 且 sessions = **projects 根**。
//      ⚠️ 两条反证是这条接入的要害：① 空壳不认领；② **同形状的 claude 目录不能被认成 commandcode**，
//      反过来 commandcode 的目录也不能被 hasClaudeJsonl 那条「只看有没有 .jsonl、不认内容」的兜底接走。
//   B. 五条钉死的口径（改任何一条必须 bump PARSER_REV.commandcode，见 shared.mjs 的 commandcode:1 注释）：
//      ① 开轮只认 `meta.source === "user"` —— 同样挂 role:"user" 的**工具回执行**（source:"tool"）
//         与**产品写回的错误文案行**（meta 只有 messageId、没有 source）都不开轮；
//      ② `usage.inputTokens` **已含缓存** ⇒ tin = input − cacheRead、tcache = cacheRead、ctxUsed = input；
//         用量在**行顶层**（不在 message.usage）；
//      ③ 轮时间取 `message.meta.createdAt`（行级 timestamp 在同一次请求组内 user 与 assistant 完全相同，
//         拿它算时长恒为 0）；轮末只取到去重后的 assistant 调用行 —— 错误文案行与续写行都不许推进它；
//      ④ 源头没有工具失败字段 ⇒ status 一律 ok、详情 tools[].error 一律 null；calls 按行 id 去重；
//      ⑤ 会话名没有源头 ⇒ name 如实 null；模型是 provider 限定名（`4399bot/…`）；ctx 分母不读 providers.json。
//   C. 详情：正文分段、工具按 tool_use_id 回填 output、calls 带 thinking 与逐次拆桶。
//   D / D2. 增量 + **重启路径**（qwen 那次事故：只清 entries 要能补回来，并做「抹掉 data.turns 就补不上」的反证）。
//   F. 手动添加：~/.commandcode / projects 根 / 单个 slug 目录 三种写法都解析到同一个 projects 根。
//   G. 凭证红线：providers.json 里的网关 key（canary）不得出现在任何条目或详情里（解析器根本不读那份文件）。
//
//   node commandcode-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = path.join(os.tmpdir(), 'al-cmdc-' + Date.now());
const HOME = path.join(work, 'profile');
const ROOT = path.join(HOME, '.commandcode');
const PROJ_ROOT = path.join(ROOT, 'projects');
const SLUG = path.join(PROJ_ROOT, 'f-work-cmdcDemo');
fs.mkdirSync(SLUG, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'cache'), { recursive: true });      // 邻居目录，反证「有目录不等于认领」
fs.mkdirSync(path.join(ROOT, 'taste'), { recursive: true });

const ISO = ms => new Date(ms).toISOString();
const L = o => JSON.stringify(o);
const SID_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SID_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';            // 一次失败运行留下的会话
const FP_A = path.join(SLUG, SID_A + '.jsonl');
const FP_B = path.join(SLUG, SID_B + '.jsonl');
const KEY_CANARY = 'sk-CMDC-GATEWAY-KEY-MUST-NOT-LEAK';
const MODEL = '4399bot/claude-dsv41fv[1m]';

const head = (sid, cwd) => L({ type: 'session', version: 3, id: sid, timestamp: ISO(1792000000000), cwd });
// 真人句：meta.source = "user"，带 createdAt
const user = (id, parentId, text, lineTs, createdAt) => L({
  type: 'message', id, parentId, timestamp: ISO(lineTs),
  message: { role: 'user', content: [{ type: 'text', text }], meta: { source: 'user', createdAt, messageId: id + '-m' } },
});
// 工具回执：**也是 role:"user"**（meta.source:"tool"），且 meta **没有 createdAt**
const toolRow = (id, parentId, lineTs, blocks) => L({
  type: 'message', id, parentId, timestamp: ISO(lineTs),
  message: { role: 'user', content: blocks, meta: { source: 'tool', messageId: id + '-m' } },
});
// 产品写回的错误文案：role:"user" 但 meta **只有 messageId**（没有 source）⇒ 不开轮
const errRow = (id, parentId, lineTs, text) => L({
  type: 'message', id, parentId, timestamp: ISO(lineTs),
  message: { role: 'user', content: [{ type: 'text', text }], meta: { messageId: id + '-m' } },
});
// assistant：**usage 与 model 挂在行顶层**
const asst = (id, parentId, lineTs, createdAt, usage, blocks, model = MODEL) => L({
  type: 'message', id, parentId, timestamp: ISO(lineTs), usage, model,
  message: { role: 'assistant', content: blocks, meta: { source: 'model', createdAt, messageId: id + '-m' } },
});
const text = t => ({ type: 'text', text: t });
const think = t => ({ type: 'thinking', thinking: t, signature: 'sig-1' });
const tu = (id, name, input) => ({ type: 'tool_use', id, name, input });
const tr = (id, content) => ({ type: 'tool_result', tool_use_id: id, content: [text(content)] });
const usage = (i, o, cr = 0) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: 0 });

const R1 = 1792000000000, R1A = R1 + 3000, R2 = R1 + 40000;     // 第一轮：真人句 + 两次调用
const R3 = 1792000100000, R3A = R3 + 1000;                      // 第二轮
const LATE = R3 + 90000;                                         // 错误文案行的行级时间（很远，用来反证它不许推进轮末）

fs.writeFileSync(FP_A, [
  head(SID_A, 'F:\\work\\cmdcDemo'),
  // ⚠️ 行级 timestamp 在同一个请求组里**故意写成一样**（真件就这样），只有 createdAt 在走
  user('r-u1', null, '列一下目录', R1, R1),
  asst('r-a1', 'r-u1', R1, R1A, usage(18988, 355, 2432), [think('打算用 shell_command'), text('先看目录'), tu('c1', 'shell_command', { command: 'ls' })]),
  toolRow('r-t1', 'r-a1', R1, [tr('c1', 'a.txt')]),
  asst('r-a2', 'r-t1', R2, R2, usage(20607, 144, 19328), [text('1 个文件')]),
  user('r-u2', 'r-a2', '谢谢', R3, R3),
  errRow('r-e1', 'r-u2', LATE, 'Authentication failed. Your API key may be invalid or expired.'),
  asst('r-a3', 'r-e1', R3A, R3A, usage(500, 5), [text('不客气')]),
  // 口径四的反证：同一响应的**续写行**（同 id、更晚的 createdAt）不得重复计 calls、不得推进轮末
  asst('r-a3', 'r-a3', LATE, LATE, usage(99999, 99999, 88888), [text('续写：还有别的')]),
].join('\n') + '\n');

// 一次失败运行的会话：有真人句、有错误文案、**没有任何 assistant 用量行** ⇒ 如实 0 条
fs.writeFileSync(FP_B, [
  head(SID_B, 'F:\\work\\cmdcDemo'),
  user('b-u1', null, '你是谁开发的终端', R1 - 500000, R1 - 500000),
  errRow('b-e1', 'b-u1', R1 - 500000 + 2, 'Authentication failed. Please run "cmdc login" first.'),
].join('\n') + '\n');

// 旁挂文件（真件形状）：checkpoints 只有首轮一行；meta 是 traceIds
fs.writeFileSync(FP_A.replace(/\.jsonl$/, '.checkpoints.jsonl'), L({ id: 'ck1', messageId: 'ck1', turnNumber: 1, createdAt: ISO(R1), prompt: '列一下目录', messageCount: 0, files: [] }) + '\n');
fs.writeFileSync(FP_A.replace(/\.jsonl$/, '.meta.json'), L({ traceIds: ['t1', 't2', 't3'] }));

// G：网关配置里躺着明文 key（我们绝不读那份文件）
fs.writeFileSync(path.join(ROOT, 'providers.json'), L({
  provider: { '4399bot': { name: '4399bot CN', baseURL: 'https://api-cn.example/v1', apiKey: KEY_CANARY, models: { 'claude-sonnet-5': {} } } },
}));

// A②反证：隔壁 claude 的真目录（同为 projects/<slug>/*.jsonl，但首行不是 session 型）
const CL_DIR = path.join(work, 'neighbour', '.claude', 'projects', 'f-work-claudeProj');
fs.mkdirSync(CL_DIR, { recursive: true });
fs.writeFileSync(path.join(CL_DIR, 'cccc.jsonl'), L({
  type: 'user', sessionId: 'cccc', cwd: 'F:\\work\\claudeProj', timestamp: ISO(R1),
  message: { role: 'user', content: 'claude 的形状' },
}) + '\n');

const { scanCommandcode, commandcodeEntryContent, commandcodeProjectsRoot } = await import('../parsers/commandcode.mjs');
const { candidateBases, sniffBase } = await import('../parsers/discovery.mjs');
const shared = await import('../parsers/shared.mjs');

let fails = 0;
const ok = (name, cond, got) => { console.log((cond ? '  ok  ' : '  FAIL ') + name + (cond ? '' : '  << ' + got)); if (!cond) fails++; };
const byFile = fp => [...shared.entries.values()].filter(e => e.id.startsWith('cmdc#' + fp.replace(/[\\/:]/g, '~') + '#')).sort((x, y) => x.time - y.time);

// ---------------- A 自动发现 ----------------
console.log('A. 自动发现与认领');
const bases = candidateBases('commandcode', { platform: 'win32', home: HOME, env: { APPDATA: path.join(HOME, 'AppDataRoaming') } });
ok('A · basesFor 的 ~/.<name> 那条把 <home>/.commandcode 铺进候选（无需别名）', bases.includes(ROOT), JSON.stringify(bases.slice(0, 3)));
const sn = sniffBase(ROOT);
ok('A · sniffBase 认成 kind=commandcode', !!sn && sn.kind === 'commandcode', JSON.stringify(sn));
ok('A · sessions 存的是 **projects 根**（不是 ~/.commandcode）', !!sn && sn.sessions === PROJ_ROOT, sn && String(sn.sessions));
ok('A · 反证：claude 那种同形状目录不被认成 commandcode', (() => { const s2 = sniffBase(path.join(work, 'neighbour', '.claude')); return !s2 || s2.kind !== 'commandcode'; })(), JSON.stringify(sniffBase(path.join(work, 'neighbour', '.claude'))));
const empty = path.join(work, 'empty', '.commandcode');
fs.mkdirSync(path.join(empty, 'projects'), { recursive: true });
ok('A · 反证：装了但一次没聊过（空 projects/）⇒ 不认领成 commandcode', (() => { const s = sniffBase(empty); return !s || s.kind !== 'commandcode'; })(), JSON.stringify(sniffBase(empty)));
// 回归（2026-10-20 实测）：Command Code 是 pi 系 fork，首行 {type:session,version,id,cwd} 与 pi 一样；
// 运行中每轮 re-sniff 喂的是 **projects 根本身**（不是 ~/.commandcode），pi 判据排在前面会把根抢走
// → kind 每轮 commandcode↔pi 翻转、条目整批删了加。区分靠 pi.mjs 的目录约定守卫（pi 只认 `--…--` 包裹的
// 项目目录；sidecar 那条靠不住 —— 进行中的会话还没有 .meta.json）。
ok('A · 回归：直接嗅 projects 根本身也不会被 pi 抢走', (() => { const s = sniffBase(PROJ_ROOT); return !!s && s.kind === 'commandcode'; })(), JSON.stringify(sniffBase(PROJ_ROOT)));

// ---------------- B 解析口径 ----------------
console.log('B. 解析口径（五条钉死的）');
scanCommandcode('commandcode', PROJ_ROOT);
const a = byFile(FP_A);
ok('B① 轮数 = 真人句数（2），工具回执与错误文案行都不开轮', a.length === 2, 'got ' + a.length);
ok('B① preview 是真人话，不是 Authentication failed', a[0] && a[0].preview === '列一下目录' && a[1] && a[1].preview === '谢谢', JSON.stringify(a.map(x => x.preview)));
ok('B① 失败运行的那份会话：真人句照开 1 条，但三桶与 calls 全 0（不拿错误文案冒充用量、也不整份消失）', (() => {
  const b = byFile(FP_B);
  return b.length === 1 && b[0].tin === 0 && b[0].tout === 0 && b[0].tcache === 0 && b[0].total === 0
    && b[0].calls === 0 && b[0].tools === 0 && b[0].ctxUsed === null && b[0].preview === '你是谁开发的终端' && b[0].finished === false;
})(), JSON.stringify(byFile(FP_B)));
ok('B① 项目取 session 行的 cwd（真绝对路径），session 取 uuid', a[0].project === 'F:\\work\\cmdcDemo' && a[0].session === SID_A, a[0].project + '/' + a[0].session);
ok('B② 首轮拆桶：tin=(18988−2432)+(20607−19328)、tcache=2432+19328、tout=355+144', a[0].tin === 17835 && a[0].tcache === 21760 && a[0].tout === 499, JSON.stringify([a[0].tin, a[0].tcache, a[0].tout]));
ok('B② total = 三桶之和、ctxUsed = 末次调用的 input（含缓存）', a[0].total === 17835 + 499 + 21760 && a[0].ctxUsed === 20607, a[0].total + '/' + a[0].ctxUsed);
ok('B② 末轮没有缓存 ⇒ tcache=0、tin=input', a[1].tin === 500 && a[1].tcache === 0 && a[1].total === 505, JSON.stringify([a[1].tin, a[1].tcache, a[1].total]));
ok('B③ 轮时间 = meta.createdAt（不是行级 timestamp 的毫秒值）', a[0].time === R1 && a[1].time === R3, a[0].time + '/' + a[1].time);
ok('B③ dur = 下一轮起点 − 本轮起点', a[0].dur === R3 - R1, a[0].dur);
ok('B③ 末轮 dur 只取到去重后的 assistant 行（错误文案行与续写行的 LATE 不许推进它）', a[1].dur === R3A - R3, a[1].dur);
ok('B④ calls = 带 usage 的行数（续写行按 id 去重）、tools = tool_use 块数', a[0].calls === 2 && a[0].tools === 1 && a[1].calls === 1 && a[1].tools === 0, JSON.stringify([a[0].calls, a[0].tools, a[1].calls]));
ok('B④ status 一律 ok（源头没有失败字段）', a.every(e => e.status === 'ok' && e.aborted === false), JSON.stringify(a.map(e => e.status)));
ok('B④ toolNames 聚合到工具名', a[0].toolNames && a[0].toolNames.shell_command === 1, JSON.stringify(a[0].toolNames));
ok('B⑤ name 如实 null（这家没有产品自报的会话名）', a[0].name === null, JSON.stringify(a[0].name));
ok('B⑤ models 是 provider 限定名原样、ctx 认不出即 0', a[0].models.length === 1 && /4399bot/.test(a[0].models[0]) && a[0].ctx === 0, JSON.stringify([a[0].models, a[0].ctx]));
const sessSet = new Set([...shared.entries.values()].map(e => e.session));
ok('B④ checkpoints 不算第二份会话（只有 A/B 两个会话 id，没有从 *.checkpoints.jsonl 冒出第三个）',
  sessSet.size === 2 && [...sessSet].every(s => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)), JSON.stringify([...sessSet]));

// ---------------- C 详情 ----------------
console.log('C. 详情');
const c0 = commandcodeEntryContent(shared.srcs.get(a[0].id), false);
ok('C · user 是真人句', c0.user === '列一下目录', c0.user);
ok('C · assistant 收两轮正文（thinking 不混进正文）', /先看目录/.test(c0.assistant) && /1 个文件/.test(c0.assistant) && !/打算用/.test(c0.assistant), c0.assistant);
ok('C · tools 按 tool_use_id 回填 output、error 一律 null', c0.tools.length === 1 && c0.tools[0].name === 'shell_command' && /a\.txt/.test(c0.tools[0].output) && c0.tools[0].error === null, JSON.stringify(c0.tools[0]));
ok('C · calls 两条、逐次拆桶与 thinking 各归各', c0.calls.length === 2 && c0.calls[0].tin === 16556 && c0.calls[0].tcache === 2432 && /打算用/.test(c0.calls[0].thinking) && c0.calls[1].tin === 1279, JSON.stringify(c0.calls));
ok('C · note 说清「input 已含缓存」与「没有失败字段」', /已含/.test(c0.callsNote) && /没有工具失败字段/.test(c0.callsNote), c0.callsNote.slice(0, 100));
// G：凭证快照**趁 entries 还在的时候取**（D2 会把它们清掉，事后再取就是拿空集合自证）
const entriesSnap = JSON.stringify([...shared.entries.values()]);
const c1 = commandcodeEntryContent(shared.srcs.get(a[1].id), false);
ok('C · 第二页只拿第二轮（续写行的正文归它自己那次响应，不吞第一页）', c1.user === '谢谢' && !/先看目录/.test(c1.assistant), c1.user + '|' + c1.assistant.slice(0, 30));

// ---------------- D 增量 ----------------
console.log('D. 增量');
fs.appendFileSync(FP_A, [
  user('r-u4', 'r-a3', '第三句', R3 + 200000, R3 + 200000),
  asst('r-a4', 'r-u4', R3 + 201000, R3 + 201000, usage(600, 7), [text('收到')]),
].join('\n') + '\n');
scanCommandcode('commandcode', PROJ_ROOT);
const after = byFile(FP_A);
ok('D · 追加一轮后条目 +1', after.length === 3, 'got ' + after.length);
ok('D · 旧条目没被重发成两份', new Set(after.map(e => e.id)).size === 3, 'ids=' + after.length);
ok('D · 上一轮的 finished 就地被修正', after[1].finished === true && after[2].finished === false, after[1].finished + '/' + after[2].finished);

// ---------------- D2 重启路径 ----------------
console.log('D2. 重启路径');
const stA = shared.files.get(FP_A);
ok('D2 · 前置：off 已推到文件尾', stA.off === fs.statSync(FP_A).size, 'off=' + stA.off + ' size=' + fs.statSync(FP_A).size);
shared.entries.clear();
scanCommandcode('commandcode', PROJ_ROOT);
ok('D2 · 只清 entries、files 原样 ⇒ 短路把 3 条补回来', byFile(FP_A).length === 3, 'got ' + byFile(FP_A).length);
shared.entries.clear();
stA.data.turns = [];                       // 反证：短路吃的是 data，不是文件
scanCommandcode('commandcode', PROJ_ROOT);
ok('D2 · 反证：抹掉 data.turns 就补不上（证明上一条不是假绿）', byFile(FP_A).length === 0, 'got ' + byFile(FP_A).length);

// ---------------- F 手动添加的三种写法 ----------------
console.log('F. 手动添加');
for (const [lbl, b] of [['~/.commandcode', ROOT], ['projects 根', PROJ_ROOT], ['单个 slug 目录', SLUG]]) {
  const r = commandcodeProjectsRoot(b);
  ok('F · 填「' + lbl + '」解析到同一个 projects 根', r === PROJ_ROOT, String(r));
}

// ---------------- G 凭证红线 ----------------
console.log('G. 凭证');
const allJson = entriesSnap + L(c0) + L(c1);
ok('G · providers.json 里的网关 key 不出现在条目或详情里', !allJson.includes(KEY_CANARY), '泄漏');
ok('G · 也不出现 baseURL 主机名（解析器压根不读那份文件）', !allJson.includes('api-cn.example'), '泄漏');

fs.rmSync(work, { recursive: true, force: true });
console.log(fails ? '\nFAIL ' + fails + ' 项' : '\n全部通过');
process.exit(fails ? 1 : 0);
