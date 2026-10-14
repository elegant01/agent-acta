// goose（Block Goose：sessions.db 会话库 + usage_ledger 逐次账本）解析器回归测试。
//
// 覆盖：
//   A. 自动发现：Windows 真路径 `%APPDATA%\Block\goose` 被 candidateBases 铺出（第三方落盘表给的
//      `~/.local/share/goose` 在 Windows 上本机实测**不存在**）；`GOOSE_PATH_ROOT` 指哪儿认哪儿；
//      sniffBase 认成 **文件型** kind=goose 且 sessions = db 文件路径；
//      ⚠️ 反证：一张同样叫 `messages` 但**缺 metadata_json 列**的库不许认领（opencode/kilo/crush 家的表也叫这个）。
//   B. 四条钉死的口径（改任何一条必须 bump PARSER_REV.goose，见 shared.mjs 的 goose:1 注释）：
//      ① 开轮 = role:user 且 `metadata.userVisible !== false` 且有非空 text 块 —— `<turn-context>` 注入行
//         （userVisible:false）与工具返回行（也挂 role:user，块是 toolResponse）都不开轮；
//      ② 会话合计只认 `sessions.accumulated_*`，裸名 `sessions.input_tokens` 那组是**最后一次请求的快照**
//         —— fixture 把两组数做成不同值，读错侧就红；
//      ③ `inputTokens` **含**缓存 ⇒ tin = input − cacheRead、tcache = cacheRead、ctxUsed = 本轮末次 input；
//         `cacheReadTokens` 缺键按 0（fixture 里第 2 次调用就没这一位）；
//      ④ `created_timestamp` 是 **unix 秒** ⇒ ×1000；工具配对键是块上的 `id`（toolRequest 挂 assistant 行、
//         toolResponse 挂 user 行）。
//   C. 详情：逐工具出入参 + isError、calls 带 dur/ttft/cost/thinking，note 里说清累计读哪一列。
//   D. 签名跳过：mtime/size 没变 ⇒ 第二遍扫描不重复发条目（整份重读型全靠这一条省钱）。
//   E. **与产品自己的账对账**：条目的 (tin+tcache) 与 tout 必须等于 usage_ledger 的 Σ —— 三源自证的复现。
//   F. 安全：config.yaml 与 custom_providers/*.json 里的密钥一个字都不进条目或详情（解析器从不读那两个文件）。
//
// 不覆盖什么：goose 的失败侧字面值 —— 本机真件 4 对工具全 success，`status` 的失败写法未实测，
//   所以这里只断言「成功侧不误标失败」，不编一个 error 样本出来。
//
//   node goose-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = path.join(os.tmpdir(), 'al-goose-' + Date.now());
const ROOT = path.join(work, 'Block', 'goose');                 // Windows 生产摆法
const DB = path.join(ROOT, 'data', 'sessions', 'sessions.db');
fs.mkdirSync(path.dirname(DB), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'config', 'custom_providers'), { recursive: true });

const KEY_CANARY = 'sk-GOOSE-LEAK-CANARY-9f3a2b';
fs.writeFileSync(path.join(ROOT, 'config', 'config.yaml'),
  'active_provider: custom_xapi\nproviders:\n  custom_xapi:\n    api_key: ' + KEY_CANARY + '\n');
fs.writeFileSync(path.join(ROOT, 'config', 'custom_providers', 'custom_xapi.json'),
  JSON.stringify({ name: 'custom_xapi', api_key: KEY_CANARY, base_url: 'https://example.invalid/v1' }));

const { sqliteMod, files, entries, srcs } = await import('../parsers/shared.mjs');
const sql = sqliteMod();
if (!sql) { console.log('FAIL  本机 node 没有 node:sqlite，这套测试跑不了'); process.exit(1); }

const T = 1791900000;   // unix 秒（真件的 created_timestamp 就是这个量级）
function mkDb(fp, opts) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const db = new sql.DatabaseSync(fp);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT, user_set_name BOOLEAN, working_dir TEXT,
    created_at TIMESTAMP, updated_at TIMESTAMP, provider_name TEXT, model_config_json TEXT, goose_mode TEXT,
    parent_session_id TEXT, total_tokens INTEGER, input_tokens INTEGER, output_tokens INTEGER,
    cache_read_tokens INTEGER, accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER,
    accumulated_output_tokens INTEGER, accumulated_cache_read_tokens INTEGER)`);
  db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY, message_id TEXT, session_id TEXT, role TEXT,
    content_json TEXT, created_timestamp INTEGER, timestamp TIMESTAMP, tokens INTEGER, metadata_json TEXT)`);
  if (opts && opts.noMetaCol) db.exec('ALTER TABLE messages DROP COLUMN metadata_json');   // 反证用
  db.exec(`CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY, session_id TEXT, created_timestamp INTEGER,
    model TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
    cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, cost_source TEXT, is_compaction INTEGER)`);
  if (opts && opts.noMetaCol) { db.close(); return; }
  const insS = db.prepare(`INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insS.run('G1', '测试会话A', 0, 'F:\\work\\gooseDemo', '2026-10-14 02:00:00', '2026-10-14 02:10:00',
    'custom_xapi', JSON.stringify({ model_name: 'gpt-5.6-luna', max_tokens: 128000 }), 'auto', null,
    // ⚠️ 口径②：裸名那一组 = **最后一次请求的快照**（与末次调用逐字相同），accumulated_* = 会话累计
    9400, 9000, 400, 8192, 11800, 11200, 550, 9216);
  const insM = db.prepare('INSERT INTO messages (message_id,session_id,role,content_json,created_timestamp,timestamp,tokens,metadata_json) VALUES (?,?,?,?,?,?,?,?)');
  const U = (inputTokens, outputTokens, extra) => JSON.stringify({
    userVisible: true, agentVisible: true,
    inference: { provider: 'custom_xapi', requestedModel: 'gpt-5.6-luna' },
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cost: 0.001, costSource: 'estimated', elapsedMs: 5000, timeToFirstTokenMs: 900, ...(extra || {}) },
  });
  const B = arr => JSON.stringify(arr);
  const txt = t => ({ type: 'text', text: t });
  // 轮 0：真人句 + 紧跟一条 <turn-context> 注入行
  insM.run('m1', 'G1', 'user', B([txt('你好')]), T, '2026-10-14 02:00:00', null, JSON.stringify({ userVisible: true, agentVisible: true }));
  insM.run('m2', 'G1', 'user', B([txt('<turn-context>\n<current-time>2026-10-14 10:00:00 +08:00</current-time>')]), T + 1, '2026-10-14 02:00:01', null, JSON.stringify({ userVisible: false, agentVisible: true, turnContext: true }));
  insM.run('m3', 'G1', 'assistant', B([txt('回答一')]), T + 3, '2026-10-14 02:00:03', null, U(9000, 400, { cacheReadTokens: 8192 }));
  // 轮 1：真人句 → assistant 带 toolRequest → user 带 toolResponse（配对键 id）→ assistant 收尾
  insM.run('m4', 'G1', 'user', B([txt('查一下目录')]), T + 10, '2026-10-14 02:00:10', null, JSON.stringify({ userVisible: true, agentVisible: true }));
  insM.run('m5', 'G1', 'assistant', B([{ type: 'thinking', thinking: '打算用 tree' },
    { type: 'toolRequest', id: 'call_1', toolCall: { status: 'success', value: { name: 'developer__tree', arguments: { depth: 2 } } }, _meta: { goose_extension: 'developer' } }]),
    T + 12, '2026-10-14 02:00:12', null, U(1000, 100));                        // ⚠️ 口径③：这条**没有** cacheReadTokens 键
  insM.run('m6', 'G1', 'user', B([{ type: 'toolResponse', id: 'call_1', toolResult: { status: 'success', value: { resultType: 'complete', content: [txt('a.txt\nb.txt')], isError: false } } }]),
    T + 13, '2026-10-14 02:00:13', null, JSON.stringify({ userVisible: true, agentVisible: true }));   // 没有 usage
  insM.run('m7', 'G1', 'assistant', B([txt('目录里 2 个文件')]), T + 15, '2026-10-14 02:00:15', null, U(1200, 50, { cacheReadTokens: 1024 }));
  const insL = db.prepare('INSERT INTO usage_ledger (session_id,created_timestamp,model,input_tokens,output_tokens,total_tokens,cache_read_tokens,cache_write_tokens,cost,cost_source,is_compaction) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  insL.run('G1', T + 3, 'gpt-5.6-luna', 9000, 400, 9400, 8192, null, 0.001, 'estimated', 0);
  insL.run('G1', T + 12, 'gpt-5.6-luna', 1000, 100, 1100, null, null, 0.001, 'estimated', 0);
  insL.run('G1', T + 15, 'gpt-5.6-luna', 1200, 50, 1250, 1024, null, 0.001, 'estimated', 1);   // 一次压缩
  db.close();
}
mkDb(DB);
// 反证件：同名表、缺 metadata_json 列
const BAD = path.join(work, 'other', 'data', 'sessions', 'sessions.db');
mkDb(BAD, { noMetaCol: true });

const G = await import('../parsers/goose.mjs');
const D = await import('../parsers/discovery.mjs');
let fails = 0;
const ok = (n, c, got) => { console.log((c ? '  ok  ' : '  FAIL ') + n + (c ? '' : '  << ' + got)); if (!c) fails++; };
const sorted = () => [...entries.values()].sort((a, b) => a.time - b.time);

console.log('A. 自动发现');
const bases = D.candidateBases('goose', { platform: 'win32', home: path.join(work, 'home'), env: { APPDATA: path.join(work, 'Block') } });
ok('A · Windows 真路径 %APPDATA%\\Block\\goose 在候选里（不是 ~/.local/share 那条）', bases.includes(ROOT), JSON.stringify(bases));
const bases2 = D.candidateBases('goose', { platform: 'win32', home: path.join(work, 'home'), env: { APPDATA: path.join(work, 'Block'), GOOSE_PATH_ROOT: path.join(work, 'moved') } });
ok('A · GOOSE_PATH_ROOT 指哪儿认哪儿', bases2.includes(path.join(work, 'moved')), JSON.stringify(bases2[0]));
const sn = D.sniffBase(ROOT);
ok('A · sniffBase 认成 kind=goose', !!sn && sn.kind === 'goose', JSON.stringify(sn));
ok('A · sessions 存的是 **db 文件路径**（文件型，与 opencode/kilo/hermes 同款）', !!sn && sn.sessions === DB, sn && String(sn.sessions));
ok('A · 手工直接填 db 文件也认', G.gooseDbFrom(DB) === DB, String(G.gooseDbFrom(DB)));
const badSn = D.sniffBase(path.join(work, 'other'));
ok('A · 反证：同名 messages 表但缺 metadata_json ⇒ 不认领', !(badSn && badSn.kind === 'goose'), JSON.stringify(badSn));

console.log('\nB. 四条钉死的口径');
G.scanGoose('goose', DB);
const t = sorted();
ok('B① 轮数 = 真人句数 2（注入行与 toolResponse 行都不开轮）', t.length === 2, 'got ' + t.length + ' ' + JSON.stringify(t.map(x => x.preview)));
ok('B① preview 是真人话、不是 <turn-context>', t[0].preview === '你好' && t[1].preview === '查一下目录', JSON.stringify(t.map(x => x.preview)));
ok('B② 条目合计 = Σ逐次(11200+550)，不是快照(9400)也不是拿 accumulated 摊轮', (t[0].tin + t[0].tcache + t[0].tout + t[1].tin + t[1].tcache + t[1].tout) === 11750, JSON.stringify(t.map(x => [x.tin, x.tout, x.tcache])));
ok('B③ 轮0 tin = 9000-8192=808、tcache=8192、ctxUsed=9000', t[0].tin === 808 && t[0].tcache === 8192 && t[0].ctxUsed === 9000, JSON.stringify([t[0].tin, t[0].tcache, t[0].ctxUsed]));
ok('B③ 轮1 的 cacheReadTokens 缺键按 0（tin=1000+176、tcache=1024）', t[1].tin === 1176 && t[1].tcache === 1024, JSON.stringify([t[1].tin, t[1].tcache]));
ok('B③ 轮1 calls=2、tools=1（toolRequest 计数）、toolNames 聚合', t[1].calls === 2 && t[1].tools === 1 && t[1].toolNames['developer__tree'] === 1, JSON.stringify([t[1].calls, t[1].tools, t[1].toolNames]));
ok('B④ 时间 = unix 秒 ×1000', t[0].time === T * 1000 && t[1].time === (T + 10) * 1000, t[0].time + '/' + t[1].time);
ok('B ctx 分母 = model_config_json.max_tokens（128000，不用查表）', t[0].ctx === 128000, t[0].ctx);
ok('B models 取 metadata.inference.requestedModel', JSON.stringify(t[0].models) === '["gpt-5.6-luna"]', JSON.stringify(t[0].models));
ok('B 会话名 / 项目 = sessions.name / working_dir', t[0].session === '测试会话A' && t[0].project === 'F:\\work\\gooseDemo', t[0].session + ' | ' + t[0].project);
ok('B 压缩：is_compaction 计入所在会话末轮 compacts=1', t[1].compacts === 1, t[1].compacts);

console.log('\nC. 详情');
const c1 = G.gooseEntryContent(srcs.get(t[1].id), false);
ok('C · user 是真人句', c1.user === '查一下目录', c1.user);
ok('C · assistant 只收 assistant 行的 text 块', c1.assistant === '目录里 2 个文件', c1.assistant);
ok('C · 工具按块 id 配对：出入参都回填、成功不误标失败', c1.tools.length === 1 && c1.tools[0].name === 'developer__tree' && /depth/.test(c1.tools[0].input) && /a.txt/.test(c1.tools[0].output) && c1.tools[0].error === null, JSON.stringify(c1.tools[0]).slice(0, 200));
ok('C · calls 带 dur/ttft/cost，thinking 挂在调用上', c1.calls.length === 2 && c1.calls[0].dur === 5000 && c1.calls[0].ttft === 900 && /打算用 tree/.test(c1.calls[0].thinking), JSON.stringify(c1.calls[0]));
ok('C · note 说清「累计读 accumulated_*、裸名是快照」', /accumulated/.test(c1.callsNote) && /快照/.test(c1.callsNote), c1.callsNote.slice(0, 90));

console.log('\nD. 签名跳过');
const before = entries.size;
G.scanGoose('goose', DB);
ok('D · mtime/size 没变 ⇒ 第二遍不重复发条目', entries.size === before, before + ' -> ' + entries.size);
fs.writeFileSync(DB, fs.readFileSync(DB));            // touch：改内容不改表结构，逼它重读一遍
const st = files.get(DB);
if (st) st.m = 0;                                      // 让签名不等，走重读支路
G.scanGoose('goose', DB);
ok('D · 签名变了会整份重读、条目数不变（不是翻倍）', entries.size === before, before + ' -> ' + entries.size);

console.log('\nE. 与产品自己的账对账');
const led = (() => { const d = new sql.DatabaseSync(DB, { readOnly: true }); const r = d.prepare('SELECT SUM(input_tokens) si, SUM(output_tokens) so, COUNT(*) n FROM usage_ledger').get(); d.close(); return r; })();
let ei = 0, eo = 0, ecalls = 0;
for (const e of entries.values()) { ei += e.tin + e.tcache; eo += e.tout; ecalls += e.calls; }
ok('E · 条目(input+cache) == usage_ledger Σin', ei === led.si, ei + ' vs ' + led.si);
ok('E · 条目 output == usage_ledger Σout', eo === led.so, eo + ' vs ' + led.so);
ok('E · calls 可比账本行数多（真件里有 assistant 行带 inference 无 usage），这里 = 3 vs 账本 3', ecalls === led.n, ecalls + ' vs ' + led.n);

console.log('\nF. 密钥不外泄');
const dump = JSON.stringify([...entries.values()]) + JSON.stringify([c1]);
ok('F · config.yaml / custom_providers 的 api_key 一个字都不出现', !dump.includes(KEY_CANARY), '泄漏');

fs.rmSync(work, { recursive: true, force: true });
console.log(fails ? '\nFAIL ' + fails + ' 项' : '\n全部通过');
process.exit(fails ? 1 : 0);
