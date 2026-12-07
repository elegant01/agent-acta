// A4（dsh / DeepSeek Harness 接入）验收脚本：隔离 USERPROFILE + junction 指向真实 ~/.dsh，
// 真实索引与配置一个字节不动。
//
//   node dsh-test.mjs                       # 默认测源码目录
//   node dsh-test.mjs <server.mjs 路径>      # 测指定的那一份（如装好的全局包，验「发出去的包里也对」）
//
// 量四件事：
//   ① 自动发现：隔离 profile 里只有 ~/.dsh、配置里没有任何 dsh 条目时，服务能不能自己认出来，
//      认成 dsh 而不是 atomcode 兜底。这条最容易被「手工配置掩盖」——本机那条 dsh 是历史手工项
//      （kind 填的 atomcode），它**永远扫不出条目**，却因为「名字在、目录在」看着一切正常。
//   ② 迁移：配置里只有历史的手工 dsh（kind=atomcode）→ 启动后 kind 必须被纠正成 dsh。
//   ③ 独立对账：另写一份解码 + 轮次聚合（**不是**引用服务端代码），逐会话、逐轮、逐字段比对
//      /api/snapshot 与 /api/entry 的输出。条目数与字段值全对上才算数。
//   ④ 手工填的是 **sessions 目录本身**（本机历史配置就是这么填的）时，也要认成 dsh ——
//      sniffBase 里 basename==='sessions' 那一支原本一律兜底成 atomcode。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SRC = process.argv[2] || fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14653;
// /api/snapshot 的服务端上限：Math.min(Number(limit) || SNAPSHOT_LIMIT, 10000)。
// 本机 dsh 已 2188 轮，写死 500 会让「条目数对账」必然假红（不是解析差异）。
const SNAP_LIMIT = 10000;
const REAL = os.homedir();
const HOME = path.join(os.tmpdir(), 'dsh-home');
const DATA = path.join(HOME, '.agent-acta');
const DSH_SRC = path.join(REAL, '.dsh');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, label, detail) => {
  if (!ok) failures++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : ''));
};

// ---------------------------------------------------------------- 独立解码器
// 与服务的 dshDecode **刻意用不同的切法**：服务那边是「从每个 magic 一直解到缓冲区末尾」，
// 这里是「按相邻 magic 切出**精确的一帧字节区间**再解」。如果服务的写法暗中依赖了「一帧后面还有东西」
// （比如少切了一帧的尾巴、或者把两帧当一帧读），这边的轮数/字段就会对不上。
// 两种切法都必须在「假命中筛掉」上一致：magic 恰好出现在压缩数据里时都解不成 JSON。
function exactRangeDecode(buf) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const offs = [];
  for (let i = buf.indexOf(magic); i !== -1; i = buf.indexOf(magic, i + 1)) offs.push(i);
  const texts = [];
  let frames = 0;
  for (let k = 0; k < offs.length; k++) {
    const start = offs[k];
    const end = k + 1 < offs.length ? offs[k + 1] : buf.length;
    let text;
    try { text = zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8'); } catch { continue; }
    const lines = text.split('\n').filter(Boolean);
    if (!lines.length) continue;
    let allJson = true;
    for (const l of lines) { try { JSON.parse(l); } catch { allJson = false; break; } }
    if (!allJson) continue;
    texts.push(text); frames++;
  }
  return { text: texts.join(''), frames, magics: offs.length };
}

// 独立的轮次聚合：从 dsh 源码里的事件语义出发重写一遍（不是我方实现的搬移）
function expectTurns(file) {
  const buf = fs.readFileSync(file);
  const { text, frames, magics } = exactRangeDecode(buf);
  const lines = text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  const acc = new Map();                       // turn 号 -> 聚合结果
  const get = n => { if (!acc.has(n)) acc.set(n, { n, calls: 0, tools: 0, tin: 0, tout: 0, tcache: 0, ctxUsed: 0, ctx: 0, models: [], images: [], user: '', err: false, first: 0, last: 0, end: 0 }); return acc.get(n); };
  let ctxWin = 0, cur = null;
  for (const ev of lines) {
    const d = ev.data || {}, ts = ev.time || 0;
    // 窗口容量是**会话级**的，但要落到「它生效的那一轮」上：request/context 落在一轮中间
    // （turn/start 之后），所以既在开轮时带上当前值，也在它出现时就地更新当前轮。
    if (ev.type === 'request/context') {
      if (d.contextWindow) { ctxWin = d.contextWindow; if (cur) get(cur).ctx = ctxWin; }
      continue;
    }
    if (ev.type === 'turn/start') { cur = d.turn; const t = get(cur); t.ctx = ctxWin; t.first = t.first ? Math.min(t.first, ts) : ts; continue; }
    const n = typeof d.turn === 'number' ? d.turn : cur;
    if (!n) continue;
    const t = get(n);
    // 轮的起始时间 = 这一轮所有事件里最早的那个（turn/start 本身也算）
    t.first = t.first ? Math.min(t.first, ts) : ts;
    t.last = Math.max(t.last, ts);
    if (ev.type === 'turn/end') {
      t.end = ts;
      const k = d.reason?.kind || '';
      if (k && k !== 'completed' && k !== 'max-tokens') t.err = true;
      if (cur === n) cur = null;
    } else if (ev.type === 'user/message') {
      if (d.source?.kind !== 'user') continue;
      // 图片引用要独立再数一遍（详情缩略图与 /api/attachment 都靠它），与正文占位互不影响。
      if (Array.isArray(d.content)) for (const b of d.content) {
        if (!b || b.type !== 'image' || !b.attachment) continue;
        const aid = String(b.attachment.attachmentId || '');
        const hash = aid.startsWith('sha256:') ? aid.slice(7) : aid;
        if (/^[0-9a-f]{64}$/.test(hash) && !t.images.includes(hash)) t.images.push(hash);
      }
      if (t.user) continue;
      // 附件块按产品口径落占位（与解析器一致），否则预览里会是一屏 attachment JSON。
      t.user = (d.content || []).map(b => {
        if (b && b.type === 'image') return '[图片]';
        if (b && b.type === 'file') return '[文件]' + (b.attachment?.name ? ' ' + b.attachment.name : '');
        return b?.text || '';
      }).join('\n').trim();
    } else if (ev.type === 'assistant/message' || ev.type === 'assistant/attempt') {
      t.calls++;
      if (d.usage) {
        t.tin += d.usage.inputTokens || 0;
        t.tout += d.usage.outputTokens || 0;
        t.tcache += (d.usage.cacheReadTokens || 0) + (d.usage.cacheWriteTokens || 0);
        const c = (d.usage.inputTokens || 0) + (d.usage.cacheReadTokens || 0) + (d.usage.cacheWriteTokens || 0);
        if (c > 0) t.ctxUsed = c;
      }
      const mdl = d.message?.source?.model;
      if (mdl && !t.models.includes(mdl)) t.models.push(mdl);
    } else if (ev.type === 'tool/call') {
      t.tools++;
    }
  }
  const turns = [...acc.values()].sort((a, b) => a.n - b.n);
  return { turns, frames, magics, lines: lines.length };
}

// ---------------------------------------------------------------- 隔离 profile
// ⚠️ 这里**不能用 junction**（前面几个 agent 的验收脚本用的是 junction）：
// dsh 的会话此刻很可能正被正在跑的 dsh 进程追加帧，junction 会让「服务扫到的字节」与
// 「对账脚本读到的字节」来自不同时刻 —— 一个正在写入的轮会出现 calls 10 vs 11 这种假不符，
// 而两边其实都没错。所以把真实会话**复制一份**进隔离目录（快照冻结），两边读同一份字节。
// 复制 sessions/ 与 attachments/：前者是会话正文，后者是用户图片的字节（内容寻址、只读）。
// dsh 的其余内容（settings.yaml / profiles / storages）不是会话正文，服务也不会去读。
// 副本仍是**真实数据**（不是合成的），所以测的仍是真解析器。
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const n of fs.readdirSync(src)) {
    const s = path.join(src, n), d = path.join(dst, n);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}
const FROZEN = path.join(HOME, '.dsh', 'sessions');
const FROZEN_ATT = path.join(HOME, '.dsh', 'attachments');
function attachmentPath(hash) { return path.join(FROZEN_ATT, 'v1', 'objects', hash.slice(0, 2), hash); }
function makeProfile() {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  if (!fs.existsSync(DSH_SRC)) { console.error('真实目录不存在：' + DSH_SRC); process.exit(1); }
  copyDir(path.join(DSH_SRC, 'sessions'), FROZEN);
  const att = path.join(DSH_SRC, 'attachments');
  if (fs.existsSync(att)) copyDir(att, FROZEN_ATT);
}

function seedConfig(agents) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(path.join(DATA, 'config.json'),
    JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents }, null, 2));
}

async function boot(waitMs = 4000) {
  const env = {
    ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
    // 本机有用户级 HERMES_HOME，不覆盖会击穿隔离 HOME，把真实 hermes 数据扫进这个临时 profile。
    HERMES_HOME: path.join(HOME, '.hermes'),
  };
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(waitMs);
  return U;
}
async function shutdown(U) { await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {}); await sleep(900); }
// 服务端 keep-alive 默认 5s 就关空闲连接；③ 的同步对账会跑好几秒，undici 池里留下的死连接
// 会让下一次 fetch 直接 TypeError: fetch failed（重试即可，不是服务挂了）。
const j = async (U, p, tries = 3) => {
  for (let i = 0; ; i++) {
    try { return await (await fetch(U + p)).json(); }
    catch (e) { if (i >= tries - 1) throw e; await sleep(150); }
  }
};
const cfgOnDisk = () => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')); } catch { return null; } };

// 列出隔离目录里（= 冻结后的真实数据）所有会话文件，对账的输入集合。
// 刻意读**副本**而不是真实目录：两边必须针对同一份字节，见 makeProfile 的说明。
function realSessions() {
  const out = [];
  const root = FROZEN;
  for (const slug of fs.readdirSync(root)) {
    const sd = path.join(root, slug);
    if (!fs.statSync(sd).isDirectory()) continue;
    for (const sess of fs.readdirSync(sd)) {
      const dir = path.join(sd, sess);
      if (!fs.statSync(dir).isDirectory()) continue;
      // 会话文件名带格式版本（v3 / v4 …），取版本号最高的一份 —— 这里**独立**再写一遍同样的选法，
      // 不 import 服务的 dshSessionFile：一旦两边选法分道扬镳（比如服务又写死了某个版本），
      // 条目数对账那一项必须能红，而不是跟着服务一起错。
      let best = '', bestRank = -2;
      for (const n of fs.readdirSync(dir)) {
        const m = /^session(?:\.v(\d+))?\.jsonl\.zstd$/.exec(n);
        if (!m) continue;
        const rank = m[1] ? Number(m[1]) : -1;
        if (rank > bestRank) { bestRank = rank; best = n; }
      }
      if (best && fs.statSync(path.join(dir, best)).isFile()) out.push({ fp: path.join(dir, best), slug, sess, file: best });
    }
  }
  return out;
}

let U = null;
try {
  console.log('被测服务：' + SRC);
  console.log('真实 dsh：' + DSH_SRC + '（只读，配置与索引全落在 ' + HOME + '）');

  // ---- ① 自动发现 ----
  console.log('\n① 自动发现（隔离 profile 里没有任何配置，只有真实的 ~/.dsh）');
  makeProfile();
  U = await boot();
  const diag = await j(U, '/api/diagnose');
  const row = diag.agents.find(a => a.name === 'dsh');
  const snap = await j(U, `/api/snapshot?agent=dsh&limit=${SNAP_LIMIT}`);
  const n1 = (snap.entries || []).length;
  console.log('   诊断行：' + JSON.stringify({ registered: row?.registered, kind: row?.kind, source: row?.source, state: row?.state, entries: row?.entries }));
  check(!!row && row.registered, 'dsh 被自动发现并注册', row ? 'source=' + row.source : '诊断里没有 dsh 这一行');
  check(!!row && row.kind === 'dsh', '认出来的 kind 是 dsh（不是 atomcode 兜底）', row ? 'kind=' + row.kind : '');
  check(n1 > 0, '扫出条目', n1 + ' 条');
  const cand = (row?.candidates || []).find(c => c.exists);
  check(!!cand && cand.kind === 'dsh', '诊断里「存在的候选目录」判成 dsh', cand ? cand.path + ' → ' + cand.kind : '没有存在的候选目录');

  // ---- ③ 独立对账（趁服务还跑着，用 ① 这份快照） ----
  console.log('\n③ 独立对账（另写一份解码 + 轮次聚合，逐轮逐字段比）');
  const files = realSessions();
  let expTotal = 0, mismatches = [], cmpFields = 0, imgSample = null;
  const seenFiles = new Set();
  for (const f of files) {
    seenFiles.add(path.normalize(f.fp));
    const { turns, frames, magics } = expectTurns(f.fp);
    expTotal += turns.length;
    // 找第一个带图片的轮：后面要核「详情里的引用」与「附件接口真能取到字节」。
    if (!imgSample) {
      const ti = turns.findIndex(x => x.images.length);
      if (ti >= 0) imgSample = { sess: f.sess, idx: ti, hashes: turns[ti].images };
    }
    console.log('   ' + f.slug + '/' + f.sess.slice(0, 24) + '/' + f.file +
      '  帧 ' + frames + '/' + magics + ' magic，期望 ' + turns.length + ' 轮');
  }
  check(expTotal <= SNAP_LIMIT, '对账集合没超过快照上限', '独立 ' + expTotal + ' vs 上限 ' + SNAP_LIMIT);
  check(expTotal === n1, '条目数对账（独立脚本 = 服务）', '独立 ' + expTotal + ' vs 服务 ' + n1);

  // 逐字段：按 (会话目录, 轮号) 对齐 —— 会话目录名在条目里是 session 字段
  const bySess = new Map();
  for (const e of snap.entries || []) {
    if (!bySess.has(e.session)) bySess.set(e.session, []);
    bySess.get(e.session).push(e);
  }
  for (const f of files) {
    const ents = (bySess.get(f.sess) || []).slice().sort((a, b) => a.time - b.time);
    const { turns } = expectTurns(f.fp);
    if (ents.length !== turns.length) {
      mismatches.push(f.sess + '：条目数 ' + ents.length + ' ≠ 期望 ' + turns.length);
      continue;
    }
    turns.forEach((t, i) => {
      const e = ents[i];
      // 期望里的 models 是「日志里写的原文」，服务端过了一遍 modelName（可能取 slug/id 字段）；
      // 本机日志里就是裸字符串，两边应当逐字相等
      const want = {
        time: t.first, tin: t.tin, tout: t.tout, tcache: t.tcache,
        calls: t.calls, tools: t.tools, status: t.err ? 'error' : 'ok',
        ctxUsed: t.ctxUsed || null, ctx: t.ctx || 0,
      };
      for (const [k, v] of Object.entries(want)) {
        cmpFields++;
        const got = e[k] === undefined ? null : e[k];
        if (got !== v) mismatches.push(f.sess + ' 第 ' + (i + 1) + ' 轮 ' + k + '：服务 ' + JSON.stringify(got) + ' ≠ 期望 ' + JSON.stringify(v));
      }
      if (t.models.length && !t.models.every(m => (e.models || []).includes(m))) {
        mismatches.push(f.sess + ' 第 ' + (i + 1) + ' 轮 models：服务 ' + JSON.stringify(e.models) + ' ⊉ 期望 ' + JSON.stringify(t.models));
      }
      if (t.user && (e.preview || '').indexOf(t.user.replace(/\s+/g, ' ').slice(0, 40)) !== 0 && t.user.length >= 10) {
        mismatches.push(f.sess + ' 第 ' + (i + 1) + ' 轮 preview 与用户输入对不上：' + JSON.stringify(e.preview));
      }
    });
  }
  check(mismatches.length === 0, '逐字段对账 0 不符', mismatches.length ? mismatches.slice(0, 8).join('  |  ') : cmpFields + ' 个字段全一致');

  // 抽样看详情接口：用户输入 / 助手正文 / 逐次调用明细
  // 挑一条**成功的**调用（tout>0）看详情：失败轮（assistant/attempt）本来就没有助手正文与用量，
  // 拿它当样本会误报成「解析不出正文」
  const withCalls = (snap.entries || []).filter(e => e.calls > 0 && e.tout > 0);
  if (withCalls.length) {
    const pick = withCalls[withCalls.length - 1];
    const det = await j(U, '/api/entry?id=' + encodeURIComponent(pick.id));
    console.log('   抽一条详情：' + pick.id);
    console.log('     用户：' + JSON.stringify(String(det.user || '').slice(0, 60)));
    console.log('     助手：' + JSON.stringify(String(det.assistant || '').slice(0, 60)) + '…（' + String(det.assistant || '').length + ' 字）');
    console.log('     逐次调用：' + JSON.stringify((det.calls || []).map(c => ({ m: c.model, in: c.tin, out: c.tout, dur: c.dur }))));
    check(!!det.user, '详情里能拿到用户输入', JSON.stringify(String(det.user || '').slice(0, 40)));
    check(!!det.assistant, '详情里能拿到助手正文', String(det.assistant || '').length + ' 字');
    check((det.calls || []).length === pick.calls, '逐次调用明细条数 = 卡片上的调用数', (det.calls || []).length + ' vs ' + pick.calls);
  } else {
    check(false, '至少有一条带模型调用的条目', '一条都没有');
  }
  // 项目名取自**会话头里的 cwd**（`F:\centos\next-admin`），不是目录 slug（`--F-centos-next-admin--`）：
  // slug 是 dsh 自己把路径压成的名字，页面要按 projNorm 与别的 agent 合并成同一个项目，靠的是 cwd。
  const projHit = (snap.entries || [])[0];
  check(!!projHit && /^[A-Za-z]:[\\/]/.test(String(projHit.project)),
    '项目名取的是会话头里的 cwd（不是目录 slug）', projHit ? 'project=' + projHit.project : '没有条目');
  check(!!projHit && !!projHit.session, '会话名取的是会话 id', projHit ? 'session=' + projHit.session : '');
  const ctxHit = (snap.entries || []).find(e => e.ctx > 0 && e.ctxUsed > 0);
  check(!!ctxHit, '上下文有分子也有分母（dsh 的 request/context 自带窗口，不用查表）',
    ctxHit ? 'ctxUsed=' + ctxHit.ctxUsed + ' / ctx=' + ctxHit.ctx : '没有同时带分子分母的条目');

  // 图片链路：详情引用必须与独立解析一致；缩略图接口只按 hash 放行图片字节，非法 hash 要拒。
  if (imgSample) {
    const ents = (snap.entries || []).filter(e => e.session === imgSample.sess).sort((a, b) => a.time - b.time);
    const target = ents[imgSample.idx];
    if (!target) check(false, '带图片的条目在快照里', '没找到 ' + imgSample.sess + ' 第 ' + (imgSample.idx + 1) + ' 轮');
    else {
      const detImg = await j(U, '/api/entry?id=' + encodeURIComponent(target.id));
      const gotHashes = (detImg.images || []).map(x => x.hash);
      check(gotHashes.join() === imgSample.hashes.join(), '图片引用与独立解析一致',
        '服务 ' + JSON.stringify(gotHashes) + ' vs 独立 ' + JSON.stringify(imgSample.hashes));
      // 老会话引用的图片可能已被 dsh 清理：挑一个隔离副本里真有的 hash 验字节，不能拿已被回收的当红。
      const present = imgSample.hashes.find(h => fs.existsSync(attachmentPath(h)));
      if (!present) check(false, '样本里的图片附件仍在盘上', imgSample.hashes.length + ' 个引用都找不到字节');
      else {
        const r = await fetch(U + '/api/attachment?hash=' + present);
        const bytes = Buffer.from(await r.arrayBuffer());
        check(r.ok && /^image\//.test(r.headers.get('content-type') || '') && bytes.length > 0,
          '附件接口按 hash 取到图片字节',
          r.status + ' ' + (r.headers.get('content-type') || '(无类型)') + ' ' + bytes.length + 'B');
      }
      const bad = await fetch(U + '/api/attachment?hash=' + encodeURIComponent('../../etc/passwd'));
      check(bad.status === 404, '非法 hash 被拒（不会变成任意文件读取）', 'status=' + bad.status);
    }
  } else {
    check(false, '本机样本里有带图片的轮次', '一张都没有，图片链路没被真正测到');
  }
  await shutdown(U);

  // ---- ② 迁移：历史手工 dsh（kind=atomcode，且填的是 sessions 目录本身） ----
  console.log('\n② 迁移（配置里那条历史手工 dsh：kind=atomcode，sessions 填的是会话目录本身）');
  seedConfig({
    dsh: { kind: 'atomcode', sessions: path.join(HOME, '.dsh', 'sessions'), traces: null, builtin: false, enabled: true, source: 'manual' },
  });
  U = await boot();
  const snap2 = await j(U, `/api/snapshot?agent=dsh&limit=${SNAP_LIMIT}`);
  const cfg2 = cfgOnDisk();
  console.log('   落盘配置：' + JSON.stringify({ kind: cfg2?.agents?.dsh?.kind, sessions: cfg2?.agents?.dsh?.sessions }));
  console.log('   条目：' + (snap2.entries || []).length + ' 条');
  check(cfg2?.agents?.dsh?.kind === 'dsh', '历史手工项的 kind 被纠正成 dsh 并落盘', 'kind=' + cfg2?.agents?.dsh?.kind);
  check((snap2.entries || []).length > 0, '迁移后立刻有数据（不用手工删了重加）', (snap2.entries || []).length + ' 条');
  check((snap2.entries || []).length === n1, '与自动发现那次条目数一致', (snap2.entries || []).length + ' vs ' + n1);
  await shutdown(U);

  // ---- ④ 手工添加「.dsh」基目录（不是 sessions）也应认出来 ----
  console.log('\n④ 手工填 .dsh 基目录（本机历史配置填的是 sessions，这里反过来试一次）');
  seedConfig({
    dsh: { kind: 'atomcode', sessions: path.join(HOME, '.dsh'), traces: null, builtin: false, enabled: true, source: 'manual' },
  });
  U = await boot();
  const snap3 = await j(U, `/api/snapshot?agent=dsh&limit=${SNAP_LIMIT}`);
  const cfg3 = cfgOnDisk();
  console.log('   落盘配置：' + JSON.stringify({ kind: cfg3?.agents?.dsh?.kind, sessions: cfg3?.agents?.dsh?.sessions }));
  check(cfg3?.agents?.dsh?.kind === 'dsh', '填基目录时 kind 同样被纠正（路径里没带 .dsh 也能认）', 'kind=' + cfg3?.agents?.dsh?.kind);
  check((snap3.entries || []).length > 0, '填基目录也能扫出条目', (snap3.entries || []).length + ' 条');
  check((snap3.entries || []).length === n1, '与自动发现那次条目数一致', (snap3.entries || []).length + ' vs ' + n1);
  await shutdown(U);

  // ---- ⑤ 半帧（会话正在写入） ----
  // 这是**天天都会发生**的情况：dsh 边跑边追加帧，服务几乎总是在一个「最后一帧还没写完」的
  // 文件上扫描。截断到 60% 就是在造这个局面：完整的帧照解，半帧必须被跳过（解压会抛），
  // 不能把整个会话判成坏的、也不能凭空多出轮次。断言「服务扫出来的 == 独立解码器在同一份
  // 截断字节上算出来的」，两边都不许对半帧做特殊照顾。
  console.log('\n⑤ 半帧（把一个会话截断到 60%，模拟扫描时正好撞上未写完的帧）');
  // ⚠️ victim 必须是**多帧**文件：这一组要的是「完整帧照解、半帧被跳过」，所以 60% 之后得还剩完整的帧。
  // 不能像从前那样取 `realSessions()[0]` —— 会话目录按 uuid 排，随时可能冒出一个**刚建好、只有一帧
  // （实测 325 字节）**的新会话排在首位，60% 把它整个切没，这一组就变成「拿空文件对账」而假红
  // （2026-09-28 v4 会话立即可见后当场踩到）。按 magic 帧数降序取最耐切的那份。
  const ranked = realSessions().map(s => {
    let magics = 0;
    try { magics = exactRangeDecode(fs.readFileSync(s.fp)).magics; } catch {}
    return { s, magics };
  }).sort((a, b) => b.magics - a.magics);
  check(!!ranked[0] && ranked[0].magics >= 2, '对账集合里存在多帧会话，半帧样本才立得住',
    '最多帧 ' + (ranked[0] ? ranked[0].magics : 0) + ' 帧');
  const victim = ranked[0].s;
  const whole = fs.readFileSync(victim.fp);
  fs.writeFileSync(victim.fp, whole.subarray(0, Math.floor(whole.length * 0.6)));
  const exp5 = expectTurns(victim.fp);
  console.log('   截断：' + victim.sess.slice(0, 24) + ' 原 ' + ranked[0].magics + ' 帧 · ' +
    whole.length + ' → ' + fs.statSync(victim.fp).size + ' 字节，期望 ' + exp5.turns.length + ' 轮');
  check(exp5.turns.length > 0, '截断后仍能解出完整的帧（不是整个会话作废）', exp5.turns.length + ' 轮');
  seedConfig({});   // 空配置 → 走自动发现
  U = await boot();
  const snap5 = await j(U, `/api/snapshot?agent=dsh&limit=${SNAP_LIMIT}`);
  const got5 = (snap5.entries || []).filter(e => e.session === victim.sess).length;
  check(got5 === exp5.turns.length, '服务在半帧文件上扫出的轮数 = 独立解码器算的轮数',
    '服务 ' + got5 + ' vs 独立 ' + exp5.turns.length);
  await shutdown(U);
} catch (e) {
  failures++;
  console.error('\n脚本异常：' + (e && e.stack || e));
  // 异常路径也要收掉隔离服务，否则 14653 会留着上一轮的子进程，下一轮 boot 撞 EADDRINUSE。
  if (U) await shutdown(U);
}

console.log('\n' + (failures ? '✗ ' + failures + ' 项未过' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
