// traedb（Trae CN / Trae Work 的 SQLCipher 会话库）接入验收脚本。
// 与 zcode-sqlite-test / dsh-test 同一套做法：隔离 USERPROFILE + 临时 fixture + 起真服务对账。
//
//   node traedb-test.mjs                      # 默认测源码目录
//   node traedb-test.mjs <server.mjs 路径>     # 测指定的那份（如装好的全局包）
//
// ⚠️ 不碰真实的 %APPDATA%\Trae CN：fixture 全部在隔离 HOME 里现造：
//   · 加密库 database.db —— 测试侧加密器**反向实现** traedb.mjs 的解密口径（ps=4096、reserve=80、
//     HMAC-SHA512、HMAC 输入 = 密文+IV+页号(LE u32)、页面 HMAC 密钥 = PBKDF2(sha512, key, salt^0x3a, 2, 32)、
//     page1 前 16 字节是明文 salt）——这一组参数与 rawdec.cjs 在真实库上确认过的完全一致；
//   · renderer.log —— 老回退源（老版本 Trae / 没配 traeKey 时走它），格式见 tracecode.mjs。
//
// ⚠️ 明文库**不用 node:sqlite 建**：它的页是 reserve=0 布局（单元格贴着页尾 4096 生长），
//    而 SQLCipher 库里每页尾部 80 字节是 IV+HMAC，解密后是零 —— 拿 reserve=0 的库去加密，
//    页尾 80 字节的单元格数据就没了。所以 fixture 的明文库按 reserve=80 的布局**手写页**
//    （见 buildPlainDb），写完先在测试进程里用 node:sqlite 跑 integrity_check 自检：
//    构造器本身有问题在这里就炸，不会误报成「解析器没读出行」。
//
// 覆盖：自动发现（库在/库不在/明文同名库/没装）/ 密钥回退 renderer.log / 手写老配置迁移
//      （tracecode→traedb，含 traeKey 保留）/ 源切换（两套源不并存，且能清掉 index 恢复的旧条目）/
//      条目字段（token 口径、工具、模型、标题、项目兜底、失败轮、空轮过滤、删除过滤）/
//      /api/entry 详情（正文/工具入参返回/逐次调用/事件流/others/callsNote）/
//      WAL 增量（库文件不动、新数据在 -wal 里；陈旧盐帧与提交点之后的尾帧都必须被跳过）/
//      页面解密按钮的服务端契约（hasKey/traeErr/captureSupported、抓取状态查询、clear-key、不泄密钥）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14656;
const HOME = path.join(os.tmpdir(), 'traedb-home-' + Date.now());
const DATA = path.join(HOME, '.agent-acta');
const ROOT = path.join(HOME, 'AppData', 'Roaming', 'Trae CN');   // 产品根（Electron 应用目录）
const DB = path.join(ROOT, 'ModularData', 'ai-agent', 'database.db');
const LOGS = path.join(ROOT, 'logs');
const KEY = 'a1b2c3d4'.repeat(8);                                 // 64 位十六进制测试密钥（不是真实那枚）
const T0 = 1789610000000;                                         // 固定时间基准（epoch ms）

let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};
const req = createRequire(import.meta.url);
const { DatabaseSync } = req('node:sqlite');

// ================================ SQLite 页构造器 ================================
// 目标不是「写一个通用的 SQLite writer」，只够 fixture 用：每张表一页、全是小行（装不下就在构建时抛）。
// reserve=80 全靠 header offset 20 + cell 只摆在 [100, 4016) 之间来实现，页尾 80 字节留零。
const PS = 4096, RESERVE = 80, USABLE = PS - RESERVE;   // 4016

function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }

// SQLite varint：大端 7 位分组，除最后一字节外最高位=1
function varint(v) {
  const b = [];
  let x = BigInt(v);
  do { b.unshift(Number(x & 0x7fn)); x >>= 7n; } while (x > 0n);
  for (let i = 0; i < b.length - 1; i++) b[i] |= 0x80;
  return Buffer.from(b);
}

// 记录编码：整数一律用 serial 6（int64，8 字节 BE），文本 13+2n，NULL 0 —— 够用且少分支
function record(vals) {
  const types = [], datas = [];
  for (const v of vals) {
    if (v === null || v === undefined) { types.push(0); continue; }
    if (typeof v === 'number' || typeof v === 'bigint') {
      const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); types.push(6); datas.push(b);
    } else {
      const s = Buffer.from(String(v), 'utf8');
      types.push(13 + 2 * s.length); datas.push(s);
    }
  }
  const tb = Buffer.concat(types.map(t => varint(t)));
  const db = Buffer.concat(datas);
  let hs = tb.length + 1;   // 头部长度含自身 varint 的长度：自引用解两次就稳定
  for (;;) { const l = varint(hs).length; if (tb.length + l === hs) break; hs = tb.length + l; }
  return Buffer.concat([varint(hs), tb, db]);
}

// 表叶子页（type 0x0D）。rows = [[rowid, recordBuf]]，按 rowid 升序（指针数组必须按键有序）。
function leafPage(rows, pageNo) {
  const isP1 = pageNo === 1;
  const hdrOff = isP1 ? 100 : 0;   // page1 头 100 字节是数据库头，btree 头从 100 起
  const cells = rows.map(([rid, rec]) => Buffer.concat([varint(rec.length), varint(rid), rec]));
  const total = cells.reduce((a, c) => a + c.length, 0);
  const contentStart = USABLE - total;   // 内容区贴着可用页尾向上放（与 SQLite 同款摆法）
  const ptrEnd = hdrOff + 8 + cells.length * 2;
  if (contentStart < ptrEnd) throw new Error('fixture 页装不下：构造器只支持小数据（别加行/加长文本）');
  const page = Buffer.alloc(PS);   // 尾部 80 字节（reserve）保持零
  page.writeUInt8(0x0d, hdrOff);
  page.writeUInt16BE(0, hdrOff + 1);
  page.writeUInt16BE(cells.length, hdrOff + 3);
  page.writeUInt16BE(contentStart, hdrOff + 5);
  page.writeUInt8(0, hdrOff + 7);
  let off = contentStart;
  cells.forEach((c, i) => { page.writeUInt16BE(off, hdrOff + 8 + i * 2); c.copy(page, off); off += c.length; });
  return page;
}

function dbHeader(pageCount) {
  const h = Buffer.alloc(100);
  h.write('SQLite format 3\0', 0, 'latin1');
  h.writeUInt16BE(PS, 16);
  h[18] = 1; h[19] = 1;
  h[20] = RESERVE;                 // ★ 与 SQLCipher 库同款：每页尾部 80 字节是加密层的（IV+HMAC）
  h[21] = 64; h[22] = 32; h[23] = 32;
  h.writeUInt32BE(1, 24);          // change counter
  h.writeUInt32BE(pageCount, 28);
  h.writeUInt32BE(1, 40);          // schema cookie
  h.writeUInt32BE(4, 44);          // schema format
  h.writeUInt32BE(1, 56);          // UTF-8
  h.writeUInt32BE(1, 92);
  h.writeUInt32BE(3045000, 96);
  return h;
}

// tables: [{ name, cols: ['x TEXT', ...], rows: [[v, ...], ...] }] → 明文 sqlite 文件 Buffer
// 表 i 的根页 = 页 2+i（sqlite_master 里如实登记），page1 = sqlite_master。
function buildPlainDb(tables) {
  const n = 1 + tables.length;
  const pages = new Array(n);
  const master = tables.map((t, i) => {
    const sql = 'CREATE TABLE ' + t.name + ' (' + t.cols.join(', ') + ')';
    return [i + 1, record(['table', t.name, t.name, 2 + i, sql])];
  });
  pages[0] = leafPage(master, 1);
  dbHeader(n).copy(pages[0], 0);
  tables.forEach((t, i) => { pages[1 + i] = leafPage(t.rows.map((r, j) => [j + 1, record(r)]), 2 + i); });
  return Buffer.concat(pages);
}

// 构造器自检：明文能开、integrity_check=ok、行数对得上 —— 构造器写错页格式时在这里炸
function verifyPlain(buf, label) {
  const p = path.join(os.tmpdir(), 'traedb-build-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) + '.db');
  fs.writeFileSync(p, buf);
  let ic = null, turns = -1;
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      ic = db.prepare('PRAGMA integrity_check').get();
      turns = db.prepare('SELECT count(*) AS c FROM chat_turn').get().c;
    } finally { db.close(); }
  } finally { fs.rmSync(p, { force: true }); }
  const ok = !!ic && ic.integrity_check === 'ok';
  check(ok, 'fixture 明文自检 integrity_check=ok（' + label + '，chat_turn ' + turns + ' 行）', ok ? '' : JSON.stringify(ic));
}

// ================================ 测试侧加密器 ================================
// 反向实现 traedb.mjs 的解密口径（rawdec.cjs 已在真实库上验证过这一组参数）。
function encryptPage(plainPage, pgno, enc) {
  const base = pgno === 1 ? 16 : 0;   // page1 前 16 字节是明文 salt，不参与加密
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', enc.key, iv);
  c.setAutoPadding(false);
  const ct = Buffer.concat([c.update(plainPage.subarray(base, USABLE)), c.final()]);
  const out = Buffer.alloc(PS);
  if (pgno === 1) enc.salt.copy(out, 0);
  ct.copy(out, base);
  iv.copy(out, USABLE);
  crypto.createHmac('sha512', enc.hk)
    .update(Buffer.concat([out.subarray(base, USABLE + 16), u32le(pgno)]))   // 密文+IV+页号(LE)
    .digest().copy(out, USABLE + 16);
  return out;
}

function encryptDb(plain, keyHex) {
  if (plain.length % PS) throw new Error('明文库长度不是 4096 的整倍数');
  const key = Buffer.from(keyHex, 'hex');
  const salt = crypto.randomBytes(16);
  const hk = crypto.pbkdf2Sync(key, Buffer.from(salt.map(b => b ^ 0x3a)), 2, 32, 'sha512');
  const enc = { key, salt, hk };
  const out = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length / PS; i++) {
    encryptPage(plain.subarray(i * PS, (i + 1) * PS), i + 1, enc).copy(out, i * PS);
  }
  return { enc, buf: out };
}

// ================================ fixture 数据 ================================
const C_SESSION = ['session_id TEXT', 'project_id TEXT', 'session_type TEXT', 'session_title TEXT', 'created_at INTEGER', 'deleted_at INTEGER'];
const C_PROJECT = ['project_id TEXT', 'absolute_path TEXT'];
const C_TITLE = ['session_id TEXT', 'title TEXT'];
const C_TURN = ['session_id TEXT', 'turn_id TEXT', 'reply_to_message_id TEXT', 'response_message_id TEXT',
  'turn_status TEXT', 'error_message TEXT', 'context TEXT', 'created_at INTEGER', 'updated_at INTEGER',
  'agent_type TEXT', 'agent_name TEXT', 'deleted_at INTEGER'];
const C_MSG = ['message_id TEXT', 'message_role TEXT', 'user_message_context TEXT', 'deleted_at INTEGER'];
const C_CONTENT = ['message_id TEXT', 'content TEXT'];
const C_HIST = ['conversation_id TEXT', 'session_id TEXT', 'source TEXT', 'extra_info TEXT', 'created_at INTEGER', 'is_deleted INTEGER'];

const tsec = (ms) => Math.floor(ms / 1000);
const sRow = (sid, pid, title, createdMs, del = 0) => [sid, pid, 'chat', title, tsec(createdMs), del];
const tRow = (sid, tid, umid, amid, status, errMsg, ctx, t0, t1, del = 0) =>
  [sid, tid, umid, amid, status, errMsg, JSON.stringify(ctx), tsec(t0), tsec(t1), null, null, del];
const uRow = (mid, ctxJson) => [mid, 'user', ctxJson, 0];
const gRow = (mid, text) => [mid, JSON.stringify([{ type: 'text', text_content: text }])];
const hRow = (conv, umid, source, extra, createdMs, del = 0) => [conv, umid, source, extra, tsec(createdMs), del];

// 基础库（v1）：一库里把解析要守的边界全摆上
function baseRows() {
  return {
    sessions: [
      sRow('sess_t1', 'p1', '主会话标题', T0),                       // 标题走 session_title（没有 fts 行）
      sRow('sess_t2', null, '旧名字', T0 + 60000),                   // 标题走 fts_session_title（覆盖）
      sRow('sess_del', 'p1', '删掉的会话', T0 - 500000, 1789000000), // deleted_at → 整会话排除
    ],
    projects: [['p1', 'F:\\proj\\demo']],
    titles: [['sess_t2', '新标题']],
    turns: [
      // tA：完整轮 —— 文本+图片输入、两个工具（一成一败）、finish 摘要、reasoning、proposal、逐次用量
      tRow('sess_t1', 'turn_a', 'u_a', 'a_a', 'completed', null,
        { chat_start_time: T0 + 1000, chat_end_time: T0 + 9000 }, T0 + 1000, T0 + 9000),
      // tB：老格式助手消息（chat_message_chat）+ 只有轮级 token_usage（没有逐次调用）
      tRow('sess_t1', 'turn_b', 'u_b', 'a_b', 'completed', null,
        { chat_start_time: T0 + 20000, chat_end_time: T0 + 22000, token_usage: { prompt_tokens: 1000, completion_tokens: 120, cache_read_input_tokens: 500 } }, T0 + 20000, T0 + 22000),
      // tC：失败轮（error_message）
      tRow('sess_t1', 'turn_c', 'u_c', 'a_c', 'failed', '模型超时',
        { chat_start_time: T0 + 30000, chat_end_time: T0 + 31000 }, T0 + 30000, T0 + 31000),
      // tD：没有助手消息内容，用量只在 server_history_info；source=web_search 兜底成工具
      tRow('sess_t1', 'turn_d', 'u_d', null, 'completed', null,
        { chat_start_time: T0 + 40000, chat_end_time: T0 + 42000 }, T0 + 40000, T0 + 42000),
      // tE：空轮（用户消息没有正文、没有助手、没有工具）→ 不灌条目
      tRow('sess_t1', 'turn_e', 'u_e', null, 'completed', null,
        { chat_start_time: T0 + 50000, chat_end_time: T0 + 51000 }, T0 + 50000, T0 + 51000),
      // tG：2025 老会话形态（正文在，token 一个数都没有）→ 详情页要出 callsNote
      tRow('sess_t1', 'turn_g', 'u_g', 'a_g', 'completed', null,
        { chat_start_time: T0 + 55000, chat_end_time: T0 + 56000 }, T0 + 55000, T0 + 56000),
      tRow('sess_t1', 'turn_del', 'u_del', null, 'completed', null, {}, T0 + 60000, T0 + 60000, 1),
      tRow('sess_del', 'turn_del2', 'u_del2', null, 'completed', null, {}, T0 - 400000, T0 - 400000),
      // S2（子场景）：没有 project 行 → 项目从 turn.context.workspace_folders 兜底；in_progress → 进行中
      tRow('sess_t2', 'turn_s2', 'u_s2', null, 'in_progress', null,
        { chat_start_time: T0 + 70000, chat_end_time: T0 + 71000, workspace_folders: [{ path: 'F:\\proj\\other\\src' }] }, T0 + 70000, T0 + 71000),
    ],
    messages: [
      // 模型名两个来源写法不同（config_name vs display），解析器要去重成一个；
      // prompt_max_tokens 是上下文进度条的分母
      uRow('u_a', JSON.stringify({ model_info: { config_name: 'doubao-seed-1.6', display_model_name: 'Doubao-Seed-1.6-Pro', prompt_max_tokens: 256000 } })),
      uRow('u_b', JSON.stringify({ model_info: { display_model_name: 'GLM-5.3' } })),
      uRow('u_s2', null),
    ],
    general: [
      ['u_a', JSON.stringify([{ type: 'text', text_content: '帮我看看这个文件' }, { type: 'image', image_url: 'x' }])],
      gRow('u_b', '第二个问题'),
      gRow('u_c', '第三个问题'),
      gRow('u_d', '第四轮'),
      gRow('u_g', '旧会话问题'),
      gRow('u_del2', '删除会话的问题'),
      gRow('u_s2', '第二个会话的问题'),
    ],
    chat: [
      ['a_b', JSON.stringify({ content: '老格式的回答', reasoning_content: '（旧版推理）' })],
      ['a_g', JSON.stringify({ content: '旧会话回答' })],
    ],
    task: [
      ['a_a', JSON.stringify({ messages: [
        { type: 'plan_item', plan_item: { thought: '先读文件', reasoning_content: '（推理内容）',
          tool_call_info: { name: 'read_file', id: 'tc1', params: JSON.stringify({ path: 'a.txt' }),
            result: { status: 'success', content: 'file content here' }, meta: { llm_toolcall_id: 'tc1' } },
          timing: { tool_call_started_at_ms: T0 + 2000, tool_call_finished_at_ms: T0 + 3000 } } },
        { type: 'plan_item', plan_item: { thought: '再跑一下',
          tool_call_info: { name: 'run_command', id: 'tc2', params: JSON.stringify({ cmd: 'ls' }),
            result: { status: 'error', error_message: 'exit 1' }, meta: { llm_toolcall_id: 'tc2' } },
          timing: { tool_call_started_at_ms: T0 + 3500, tool_call_finished_at_ms: T0 + 4000 } } },
        { type: 'plan_item', plan_item: { tool_call_info: { name: 'finish', params: JSON.stringify({ summary: '看完了，文件没问题' }) } } },
        { type: 'proposal', proposal: JSON.stringify({ content: { thought: '要不要顺手改一下？' } }) },
      ] })],
    ],
    history: [
      ['sess_t1', 'u_a', 'llm_default', JSON.stringify({
        exact_prompt_tokens_v1: 5000, exact_output_tokens_v1: 200, exact_cache_read_input_tokens_v1: 3000,
        exact_reasoning_tokens_v1: 50,   // semantics 声明 completion 已含 reasoning → 不能加进 tout（加了就是双计）
        exact_token_semantics_v1: 'provider_raw_usage_completion_includes_reasoning',
        config_name: 'Doubao-Seed-1.6',  // 与 user_message_context 的写法只有大小写不同 → 必须去重
      }), T0 + 8000],
      ['sess_t1', 'u_a', 'user_input', null, T0 + 900],      // 非 llm_default：历史条目，不算调用
      ['sess_t1', 'u_a', 'read_file', null, T0 + 3000],      // task JSON 已有工具 → 只补计数，不再加一条
      ['sess_t1', 'u_d', 'llm_default', JSON.stringify({ exact_prompt_tokens_v1: 800, exact_output_tokens_v1: 80, config_name: 'kimi-k2' }), T0 + 41000],
      ['sess_t1', 'u_d', 'web_search', null, T0 + 41500],    // 没有 task JSON 的轮：source 就是工具名
      hRow('sess_t1', 'u_dead', 'llm_default', JSON.stringify({ exact_prompt_tokens_v1: 999 }), T0 + 1, 1), // is_deleted → 排除
    ],
  };
}
// v2：追加第 6 轮（这轮要**经 WAL** 到达面板）
function addTurnF(d) {
  d.turns.push(tRow('sess_t1', 'turn_f', 'u_f', null, 'completed', null,
    { chat_start_time: T0 + 80000, chat_end_time: T0 + 81000 }, T0 + 80000, T0 + 81000));
  d.general.push(gRow('u_f', 'WAL 里的第五轮'));
  d.history.push(hRow('sess_t1', 'u_f', 'llm_default', JSON.stringify({ exact_prompt_tokens_v1: 900, exact_output_tokens_v1: 90, config_name: 'kimi-k2' }), T0 + 80500));
}

function rowsToPlain(d) {
  return buildPlainDb([
    { name: 'chat_session', cols: C_SESSION, rows: d.sessions },
    { name: 'project', cols: C_PROJECT, rows: d.projects },
    { name: 'fts_session_title', cols: C_TITLE, rows: d.titles },
    { name: 'chat_turn', cols: C_TURN, rows: d.turns },
    { name: 'chat_message', cols: C_MSG, rows: d.messages },
    { name: 'chat_message_general', cols: C_CONTENT, rows: d.general },   // ⚠️ 第 6 张表 → 页 7（WAL 场景要按页号取它）
    { name: 'chat_message_chat', cols: C_CONTENT, rows: d.chat },
    { name: 'chat_message_task', cols: C_CONTENT, rows: d.task },
    { name: 'server_history_info', cols: C_HIST, rows: d.history },
  ]);
}

// renderer.log（老回退源）：一轮完整事件，用于「没配密钥 / 密钥不对 / 老版本机器」三个场景
function makeRendererLog() {
  const dir = path.join(LOGS, '20260910T100000', 'window1');
  fs.mkdirSync(dir, { recursive: true });
  const L = [
    '2026-09-10T10:00:00.011+08:00 [info] [ai-chat/v2] [MetadataHandler] received metadata ' + JSON.stringify({
      sessionId: 'sess_log_1', chat_start_time: 1789900000000, agent_name: 'Trae',
      user_message_context: { parsed_query: ['日志兜底问题'], model_info: { display_model_name: 'log-model' } },
      references: [{ uri: 'F:\\proj\\demo\\a.ts' }],
    }),
    '2026-09-10T10:00:05.011+08:00 [info] [ai-chat/v2] [PlanItemHandler] New plan item created ' + JSON.stringify({
      sessionId: 'sess_log_1', planItemId: 'pi1', toolCallName: 'read_file',
    }),
    '2026-09-10T10:00:09.011+08:00 [info] [ai-chat/v2] [DoneHandler] Stream done event received ' + JSON.stringify({
      sessionId: 'sess_log_1', status: 'completed', agentMessageId: 'm1',
    }),
  ];
  fs.writeFileSync(path.join(dir, 'renderer.log'), L.join('\n') + '\n');
}

// ================================ WAL 构造 ================================
// 真实 WAL：32 字节头（salt 在 16/20），帧 = [pgno BE][dbsize BE][salt BE][salt BE][加密页]。
// traedb.mjs 只读这些字段（不校验 magic/checksum），但格式按真件写。
function buildWal(enc, v2plain, bogusPlain) {
  const S1 = 0x1a2b3c4d, S2 = 0x7e5f6a91;
  const n2 = v2plain.length / PS, nb = bogusPlain.length / PS;
  const plan = [];
  for (let p = 1; p <= n2; p++) {
    plan.push({ pgno: p, dbsize: p === n2 ? n2 : 0, saltA: S1, saltB: S2,
      data: v2plain.subarray((p - 1) * PS, p * PS) });
    if (p === 7) {
      // 陈旧帧：同密钥加密、HMAC 合法，只有盐对不上（上一代残留）。若解析器漏了盐检查，
      // 它会把 vBogus 的 chat_message_general 页盖上去 → tA 的用户正文被换掉（断言会抓到）
      plan.push({ pgno: 7, dbsize: 0, saltA: S1 ^ 0x55555555, saltB: S2 ^ 0x55555555,
        data: bogusPlain.subarray(6 * PS, 7 * PS) });
    }
  }
  for (let p = 1; p <= nb; p++) {
    // 最后一个提交帧之后的尾帧（未提交事务）：盐、HMAC 都合法，dbsize=0 —— 必须被跳过
    plan.push({ pgno: p, dbsize: 0, saltA: S1, saltB: S2, data: bogusPlain.subarray((p - 1) * PS, p * PS) });
  }
  const hdr = Buffer.alloc(32);
  hdr.writeUInt32BE(0x377f0682, 0);   // magic
  hdr.writeUInt32BE(3007000, 4);
  hdr.writeUInt32BE(PS, 8);
  hdr.writeUInt32BE(1, 12);
  hdr.writeUInt32BE(S1, 16); hdr.writeUInt32BE(S2, 20);
  const parts = [hdr];
  for (const f of plan) {
    const fr = Buffer.alloc(24 + PS);
    fr.writeUInt32BE(f.pgno, 0); fr.writeUInt32BE(f.dbsize, 4);
    fr.writeUInt32BE(f.saltA, 8); fr.writeUInt32BE(f.saltB, 12);
    encryptPage(f.data, f.pgno, enc).copy(fr, 24);
    parts.push(fr);
  }
  return Buffer.concat(parts);
}

// ================================ 服务与场景 ================================
function rmProfile() { fs.rmSync(HOME, { recursive: true, force: true }); fs.mkdirSync(HOME, { recursive: true }); }
function seedConfig(agents) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'),
    JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents }, null, 2));
}
async function boot() {
  const env = {
    ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
  };
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(2500); // 首扫
  return U;
}
async function shutdown(U) { await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {}); await sleep(900); }
const j = async (U, p) => (await fetch(U + p)).json();
const prevOf = (e) => String(e && e.preview || '');

let V1 = null;   // fixture 的加密库（④ 的 WAL 帧要用同一把 hk —— 由库文件 salt 派生）
let U = null;

try {
  console.log('被测服务：' + SRC);
  console.log('fixture：' + ROOT + '（加密库 + renderer.log 都是临时现造；真实 Trae 目录一个字节不碰）');

  // ---- ① 自动发现（库在、没配密钥）→ 回退 renderer.log 骨架 ----
  console.log('\n① 自动发现 + 没配 traeKey（隔离 profile，零配置）');
  rmProfile();
  fs.mkdirSync(path.join(ROOT, 'ModularData', 'ai-agent'), { recursive: true });
  const plainV1 = rowsToPlain(baseRows());
  verifyPlain(plainV1, 'v1');
  V1 = encryptDb(plainV1, KEY);
  fs.writeFileSync(DB, V1.buf);
  makeRendererLog();

  // 发现层纯函数（不起服务也能验）：4 种手工添加路径 + 产品名反推日志 kind
  const disc = await import(pathToFileURL(path.join(path.dirname(SRC), 'parsers', 'discovery.mjs')).href);
  const forms = [DB, path.join(ROOT, 'ModularData', 'ai-agent'), path.join(ROOT, 'ModularData'), ROOT];
  check(forms.every(b => disc.traeDbFile(b) === DB), '手工添加的 4 种路径形态都认到 database.db',
    forms.map(b => disc.traeDbFile(b) ? 'ok' : 'miss').join(','));
  check(disc.traeLogKindOf(DB) === 'tracecode', '库路径反推日志 kind：Trae CN → tracecode');
  check(disc.traeLogKindOf(path.join(HOME, 'Trae Work', 'ModularData', 'ai-agent', 'database.db')) === 'tracework', 'Trae Work → tracework');
  check(disc.traeLogKindOf(path.join(HOME, 'Trae SOLO', 'ModularData', 'ai-agent', 'database.db')) === 'tracework', 'Trae SOLO → tracework');
  check(disc.traeLogsFromDb(DB) === LOGS, '库路径反推 logs 根目录', String(disc.traeLogsFromDb(DB)));

  U = await boot();
  let diag = await j(U, '/api/diagnose');
  let row = diag.agents.find(a => a.name === 'trae');
  console.log('   诊断行：' + JSON.stringify({ kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'trae 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 trae 这一行');
  check(!!row && row.kind === 'traedb', '认出来的 kind 是 traedb（库优先）', row ? 'kind=' + row.kind : '');
  check(!!row && String(row.sessions).toLowerCase().endsWith('database.db'), 'sessions 字段是数据库文件本身', String(row?.sessions));
  check(!!row && String(row.note || '').includes('未配置 traeKey'), '诊断写明「未配置 traeKey」', String(row?.note || '').slice(0, 80));
  check(!!row && String(row.note || '').includes('已回退 tracecode'), '诊断写明已回退 tracecode 日志解析', String(row?.note || '').slice(0, 120));

  let snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  let ents = snap.entries || [];
  check(ents.length === 1 && prevOf(ents[0]) === '日志兜底问题', '没密钥时卡片来自 renderer.log（骨架可用）',
    ents.map(prevOf).join(' | '));
  if (ents[0]) {
    check(ents[0].name === 'Trae' && ents[0].tools === 1 && ents[0].tin === 0, 'renderer.log 条目的口径照旧（agent_name/工具数/token=0）',
      JSON.stringify({ name: ents[0].name, tools: ents[0].tools, tin: ents[0].tin }));
  }
  await shutdown(U); U = null;

  // ---- ② 老配置（tracecode + logs 目录）手动加 + traeKey → 迁移 traedb + 源切换 ----
  console.log('\n② 手写老配置 + traeKey → 自动迁移成 traedb，日志侧条目被清掉（两套源不并存）');
  const idxShard = path.join(DATA, 'index', 'tracecode.json');
  const rlPath = path.join(LOGS, '20260910T100000', 'window1', 'renderer.log');
  let shardOk = false, shardWhy = '分片不存在';
  try {
    const j0 = JSON.parse(fs.readFileSync(idxShard, 'utf8'));
    // 分片里存的是**文件状态**（[路径, {kind,m,s,off,data}]），条目 id 不落盘（emit 时按路径现构）
    const hit = (j0.files || []).find(([p, f]) => f && f.kind === 'tracecode' && p === rlPath);
    shardOk = !!hit;
    shardWhy = hit ? 'rev=' + j0.rev + ' state.s=' + hit[1].s : '分片里没有 renderer.log 的 state：' + JSON.stringify((j0.files || []).map(([p]) => p));
  } catch (e) { shardWhy = e.message; }
  check(shardOk,
    'index 里落了 tracecode 分片（② 的清除必须能覆盖「从 index 恢复出来的旧条目」，这一步是前提）', shardWhy);
  seedConfig({ trae: { kind: 'tracecode', sessions: LOGS, traces: null, builtin: false, enabled: true, source: 'manual', traeKey: KEY } });
  U = await boot();
  const cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
  check(cfg.agents?.trae?.kind === 'traedb' && String(cfg.agents.trae.sessions).toLowerCase().endsWith('database.db'),
    '老配置被迁移成 traedb + 库路径', JSON.stringify({ kind: cfg.agents?.trae?.kind, sessions: cfg.agents?.trae?.sessions }));
  check(cfg.agents?.trae?.traeKey === KEY, 'traeKey 在配置迁移中被保留');

  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'trae');
  check(!!row && row.state === 'ok' && !String(row.note || '').includes('回退'), '诊断：已接入且没有回退提示', String(row?.note || ''));

  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  ents = snap.entries || [];
  const e = (s) => ents.find(x => prevOf(x).startsWith(s));
  const ids = ents.map(x => x.id);
  check(ents.length === 6, '条目数 = 6（主会话 5 轮 + 子会话 1 轮；空轮/删除轮/删除会话都没进来）', ents.length + ' 条');
  check(ids.length === new Set(ids).size && ids.every(id => id.startsWith('td#')), '条目全部来自 traedb（日志侧条目已被清掉）', ids.slice(0, 2).join(' , '));
  check(!ents.some(x => prevOf(x).includes('日志兜底问题')), 'renderer.log 的旧条目不再出现（没有两张重复卡片）');
  check(!ents.some(x => prevOf(x).includes('删除会话的问题')), 'deleted 会话的轮没有进来');

  const eA = e('帮我看看这个文件'), eB = e('第二个问题'), eC = e('第三个问题'), eD = e('第四轮'), eG = e('旧会话问题');
  const eS2 = ents.find(x => x.session === 'sess_t2');
  check(!!eA && !!eB && !!eC && !!eD && !!eG && !!eS2, '六轮都认全了（含失败轮、老会话轮、子会话轮）');
  if (eA) {
    check(eA.tin === 2000 && eA.tout === 200 && eA.tcache === 3000, 'token 逐次求和：tin=prompt−cache / tout=output（reasoning 不加，已含在 completion 里）',
      'tin=' + eA.tin + ' tout=' + eA.tout + ' tcache=' + eA.tcache);
    check(eA.ctx === 256000 && eA.ctxUsed === 5000, '上下文窗口取 prompt_max_tokens，占用取最后一次调用的 prompt', 'ctx=' + eA.ctx + ' ctxUsed=' + eA.ctxUsed);
    check(eA.calls === 1 && eA.tools === 2, '1 次 LLM 调用 + 2 个工具（finish 不算工具）', 'calls=' + eA.calls + ' tools=' + eA.tools);
    check((eA.models || []).join(',') === 'doubao-seed-1.6', '模型名去重成一个（config_name 优先、大小写不敏感）', JSON.stringify(eA.models));
    check(eA.dur === 8000 && eA.status === 'ok', '耗时取轮起止，状态 completed', 'dur=' + eA.dur + ' status=' + eA.status);
    check(eA.project === 'F:\\proj\\demo' && eA.name === '主会话标题', '项目取 project 表，标题取 session_title', eA.project + ' / ' + eA.name);
    check(eA.toolNames?.read_file === 1 && eA.toolNames?.run_command === 1, '工具名计数（task JSON 为准，历史行不重复计）', JSON.stringify(eA.toolNames));
  }
  if (eB) {
    check(eB.tin === 500 && eB.tout === 120 && eB.tcache === 500 && eB.ctxUsed === 1000,
      '没有逐次行时退回 turn.context.token_usage 汇总账', 'tin=' + eB.tin + ' tout=' + eB.tout + ' tcache=' + eB.tcache);
    check(eB.calls === 0 && (eB.models || []).join(',') === 'GLM-5.3', '这一轮没有逐次调用；模型取 display_model_name', 'calls=' + eB.calls + ' ' + JSON.stringify(eB.models));
  }
  if (eC) check(eC.status === 'error', 'failed 轮 → status=error', 'status=' + eC.status);
  if (eD) {
    check(eD.calls === 1 && eD.tools === 1 && eD.toolNames?.web_search === 1, '没有 task JSON 的轮：source=web_search 兜底成一个工具', JSON.stringify({ calls: eD.calls, tools: eD.tools, tn: eD.toolNames }));
    check(eD.tin === 800 && eD.tout === 80 && (eD.models || []).join(',') === 'kimi-k2', 'token 与模型来自 server_history_info', 'tin=' + eD.tin + ' ' + JSON.stringify(eD.models));
  }
  if (eS2) {
    check(eS2.project === 'F:\\proj\\other' && eS2.name === '新标题', '项目从 workspace_folders 兜底；标题被 fts_session_title 覆盖', eS2.project + ' / ' + eS2.name);
    check(eS2.finished === false && eS2.status === 'ok', 'in_progress → 未完成但不报错', JSON.stringify({ finished: eS2.finished, status: eS2.status }));
  }

  // ---- ③ /api/entry 详情 ----
  console.log('\n③ /api/entry 详情（整轮内容扫描时就在内存里，不重新解析）');
  const sl = await j(U, '/api/sessions?agent=trae');
  const s1 = (sl.sessions || []).find(s => s.key.includes('sess_t1'));
  const s2 = (sl.sessions || []).find(s => s.key.includes('sess_t2'));
  check((sl.sessions || []).length === 2, '会话列表 2 个', (sl.sessions || []).length + ' 个');
  check(!!s1 && s1.turns === 5 && s1.hasTimeline === true, '主会话 5 轮、hasTimeline=true', s1 ? 'turns=' + s1.turns : '缺主会话');
  check(!!s2 && s2.turns === 1, '第二个会话独立成行', s2 ? 'turns=' + s2.turns : '缺第二个会话');

  if (eA) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(eA.id));
    check(det.user === '帮我看看这个文件\n[图片]', '用户输入来自 general 内容（图片块标成 [图片]）', JSON.stringify(det.user));
    check(String(det.assistant || '').includes('看完了'), '助手正文取 finish 的 summary');
    const t0 = det.tools?.[0], t1 = det.tools?.[1];
    check(t0?.name === 'read_file' && t0.dur === 1000 && String(t0.input).includes('a.txt') && String(t0.output).includes('file content here'),
      '工具入参/返回/耗时（timing）都在', JSON.stringify({ n: t0?.name, dur: t0?.dur }));
    check(t1?.error === 'exit 1', '失败工具带 error', JSON.stringify(t1?.error));
    check(det.calls?.[0]?.model === 'doubao-seed-1.6' && det.calls[0].tin === 2000 && det.calls[0].tout === 200 && det.calls[0].tcache === 3000,
      '逐次调用明细（exact_* 精确用量）', JSON.stringify(det.calls?.[0]));
    const eks = (det.events || []).map(ev => ev.k);
    check(['user', 'llm', 'call', 'result', 'end'].every(k => eks.includes(k)), '事件流齐（user/llm/call/result/end）', eks.join(','));
    const rdur = (det.events || []).filter(ev => ev.k === 'result').map(ev => ev.dur);
    check(rdur.includes(1000) && rdur.includes(500), 'result 事件用 timing 的真实耗时', JSON.stringify(rdur));
    const ots = (det.others || []).map(o => o.type);
    check(ots.includes('reasoning') && ots.includes('proposal'), '推理锚点与 proposal 进 others', JSON.stringify(ots));
    check(/^td\d/.test(String(det.v)), '详情版本串带库修订号（重解密后可换缓存）', String(det.v));
  }
  if (eB) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(eB.id));
    check(String(det.assistant || '').includes('老格式'), '老格式正文来自 chat_message_chat');
    check(!det.callsNote, '有轮级 token 的轮**不**挂「旧版不存 token」提示', JSON.stringify(det.callsNote || ''));
  }
  if (eC) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(eC.id));
    check(String(det.callsNote || '').includes('模型超时'), '失败轮带源头错误原文', JSON.stringify(det.callsNote || ''));
  }
  if (eG) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(eG.id));
    check(String(det.callsNote || '').includes('旧版会话'), '2025 老会话（一个 token 数都没有）挂 callsNote 说明原因', JSON.stringify(det.callsNote || '').slice(0, 60));
    check(String(det.assistant || '').includes('旧会话回答'), '老会话正文照常解析');
  }
  if (eS2) {
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(eS2.id));
    check(!det.callsNote, '进行中的轮不挂「旧版会话」提示', JSON.stringify(det.callsNote || ''));
  }

  // ---- ④ WAL 增量：库文件不动，新数据只落在 database.db-wal ----
  console.log('\n④ WAL 增量（Trae 正在写库的形态；陈旧盐帧与提交点之后的尾帧都必须被跳过）');
  const stDb = fs.statSync(DB);
  const dV2 = baseRows(); addTurnF(dV2);
  const plainV2 = rowsToPlain(dV2);
  verifyPlain(plainV2, 'v2');
  const dBogus = baseRows(); addTurnF(dBogus);
  dBogus.general[dBogus.general.findIndex(r => r[0] === 'u_a')] = gRow('u_a', '不该看到的文本');
  dBogus.sessions.push(sRow('sess_bogus', null, '尾巴会话', T0 + 90000));
  dBogus.turns.push(tRow('sess_bogus', 'turn_bogus', 'u_bogus', null, 'completed', null, {}, T0 + 90000, T0 + 90000));
  dBogus.general.push(gRow('u_bogus', '不该出现的尾巴'));
  const plainBogus = rowsToPlain(dBogus);
  verifyPlain(plainBogus, 'vBogus');
  fs.writeFileSync(DB + '-wal', buildWal(V1.enc, plainV2, plainBogus));
  check(fs.existsSync(DB + '-wal'), 'wal 文件已就位（库文件本身没动）');

  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  const ents4 = snap.entries || [];
  const eF = ents4.find(x => prevOf(x).includes('WAL 里的第五轮'));
  check(ents4.length === 7, 'WAL 重放后多出第 6 轮（6+1）', ents4.length + ' 条');
  check(!!eF, '新轮经 WAL 到达面板（帧被正确解密+应用）');
  if (eF) check(eF.tin === 900 && eF.tout === 90 && eF.calls === 1, '新轮的 token 也对', 'tin=' + eF.tin + ' tout=' + eF.tout);
  const eA4 = ents4.find(x => prevOf(x).startsWith('帮我看看这个文件'));
  check(!!eA4 && prevOf(eA4) === prevOf(eA), '盐不匹配的陈旧帧被跳过（tA 的用户正文没被它改掉）', eA4 ? prevOf(eA4) : '缺 tA');
  check(!ents4.some(x => prevOf(x).includes('不该出现的尾巴')), '最后一个提交帧之后的尾帧被跳过（没多出尾巴会话）');
  const stDb2 = fs.statSync(DB);
  check(stDb2.mtimeMs === stDb.mtimeMs && stDb2.size === stDb.size, '增量靠 wal 签名触发：库文件一个字节没动');
  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  check((snap.entries || []).length === 7, '重复扫描不产生重复条目', (snap.entries || []).length + ' 条');
  await shutdown(U); U = null;

  // ---- ⑤ 密钥不对 → 回退 renderer.log + 诊断写明原因 ----
  console.log('\n⑤ 密钥不对（格式合法但错的密钥）→ 回退日志 + 诊断说明');
  seedConfig({ trae: { kind: 'tracecode', sessions: LOGS, traces: null, builtin: false, enabled: true, source: 'manual', traeKey: 'f'.repeat(64) } });
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'trae');
  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  ents = snap.entries || [];
  check(ents.some(x => prevOf(x) === '日志兜底问题'), '卡片回退到 renderer.log（不是一片空白）', ents.map(prevOf).join(' | '));
  check(!ents.some(x => prevOf(x).startsWith('帮我看看这个文件')), '库里那批条目被清掉（不两套并存）');
  check(!!row && String(row.note || '').includes('密钥不对') && String(row.note || '').includes('已回退'),
    '诊断写明「密钥不对」+「已回退」', String(row?.note || '').slice(0, 120));

  // ---- ⑧ 页面「解密」按钮的服务端契约：hasKey/traeErr/captureSupported + clear-key ----
  //     抓取本身（POST capture-key）在测试里刻意**不真跑**：它 spawn 的是真脚本，会去扫本机进程，
  //     真有 Trae 在跑时还会弹 UAC —— 那不是回归测试该干的事。手动链路已验证，这里守住周边契约。
  console.log('\n⑧ 密钥状态字段 + 清除密钥（页面按钮的服务端契约）');
  const CAP_SCRIPT = path.join(path.dirname(SRC), 'tools', 'grab-trae-key.ps1');
  let ags = await j(U, '/api/agents');
  let ta = ags.find(a => a.name === 'trae');
  check(!!ta && ta.hasKey === true, '密钥不对时 hasKey 仍为 true（配了就是配了）', JSON.stringify({ hasKey: ta?.hasKey }));
  check(!!ta && String(ta.traeErr || '').includes('密钥不对'), 'traeErr 把最近一次读取失败原因带给页面', String(ta?.traeErr || '').slice(0, 60));
  check(!!ta && ta.captureSupported === (process.platform === 'win32' && fs.existsSync(CAP_SCRIPT)),
    'captureSupported 与平台/脚本存在性一致', String(ta?.captureSupported));
  check(!!ta && !('traeKey' in ta) && !JSON.stringify(ags).includes('f'.repeat(64)), '接口不外泄密钥本体');

  let st = await j(U, '/api/trae/capture-key');
  check(st.ok === true && st.state?.phase === 'idle', '抓取状态查询：初始 idle', JSON.stringify(st.state?.phase));
  check(st.ok === true && !('key' in st.state) && !('traeKey' in st.state), '抓取状态里没有密钥字段');

  const badCapture = await fetch(U + '/api/trae/capture-key', { method: 'POST', headers: { Origin: 'http://evil.example:1' } });
  const badClear = await fetch(U + '/api/trae/clear-key', { method: 'POST', headers: { Origin: 'http://evil.example:1' } });
  check(badCapture.status === 403 && badClear.status === 403, '跨域写保护：两个新端点都拒绝外来 Origin', badCapture.status + '/' + badClear.status);

  const cl = await (await fetch(U + '/api/trae/clear-key', { method: 'POST' })).json();
  check(cl.ok === true && cl.cleared === 1, 'clear-key 清掉 1 个 traedb 条目的密钥', JSON.stringify(cl));
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
  check(!('traeKey' in (cfgAfter.agents?.trae || {})), '配置里的 traeKey 字段已删除（不只是内存）');
  ags = await j(U, '/api/agents');
  ta = ags.find(a => a.name === 'trae');
  check(!!ta && ta.hasKey === false, '清除后 hasKey 立刻变 false', JSON.stringify({ hasKey: ta?.hasKey }));
  await sleep(600);   // clearTraeKeys 里那次重扫落地
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'trae');
  check(!!row && String(row.note || '').includes('未配置 traeKey'), '清除后诊断回到「未配置 traeKey」', String(row?.note || '').slice(0, 80));
  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  check((snap.entries || []).some(x => prevOf(x) === '日志兜底问题'), '清除密钥后照常走 renderer.log 回退（没有空窗）');
  check((snap.entries || []).length === 1, '回退后没有残留库里条目', (snap.entries || []).length + ' 条');
  await shutdown(U); U = null;

  // ---- ⑥ 老版本机器：没有（加密）库，只有日志；同名明文库不该被认成 traedb ----
  console.log('\n⑥ 只有日志 + 一份明文同名 database.db（老版本 Trae / 别的工具留下的）');
  rmProfile();
  fs.mkdirSync(path.join(ROOT, 'ModularData', 'ai-agent'), { recursive: true });
  fs.writeFileSync(DB, rowsToPlain(baseRows()));   // ★ 明文同名库：traeDbVerify 要挡住它
  makeRendererLog();
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'trae');
  check(!!row && row.kind === 'tracecode', '明文同名库不被认成 traedb，仍按 tracecode 发现', row ? 'kind=' + row.kind : '没有 trae 行');
  check(!!row && String(row.sessions || '').endsWith(path.join('Trae CN', 'logs')), 'sessions 指向 logs 目录', String(row?.sessions));
  snap = await j(U, '/api/snapshot?agent=trae&limit=500&scan=1');
  check((snap.entries || []).length === 1 && prevOf((snap.entries || [])[0]) === '日志兜底问题', '老机器行为与升级前一致');
  await shutdown(U); U = null;

  // ---- ⑦ 未安装 ----
  console.log('\n⑦ 没装 Trae（profile 里没有 Trae CN）');
  rmProfile();
  seedConfig({});
  U = await boot();
  diag = await j(U, '/api/diagnose');
  row = diag.agents.find(a => a.name === 'trae');
  check(!!row && row.state === 'absent', '没有 Trae 时诊断报「未安装」而不是误注册', row ? 'state=' + row.state : '没有 trae 行');
  check((await fetch(U + '/api/ping')).ok, '服务正常');
  await shutdown(U); U = null;
} catch (err) {
  failures++;
  console.error('\n脚本异常：' + (err && err.stack || err));
} finally {
  if (U) { try { await shutdown(U); } catch {} }
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
