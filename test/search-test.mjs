// 全文搜索（R33 / 候选池 I10）的回归。
//
// 这一条功能最怕的不是「搜不到」，而是**搜到了假的东西**或**没搜到却说没有**，两种都很难被发现：
//   · 假命中：entryContent 读不到源文件时回的是占位串「[内容读取失败: …]」，照收就会让搜「失败」
//     的人满屏命中，而每一条点开都看不出问题在哪；
//   · 假漏检：cursor / gemini 的源标识是伪路径（'cursor:'+dir），拿它去 statSync 必然抛异常 ——
//     按「源没了」处理的话这两家整家静默消失（本机 714 条，占 13%），日志里只有一句不好查的 missing；
//   · 片段串味：把正文小写化之后再切片段，页面上就会显示「命中 timeout」而卡片上写着「Timeout」。
//
// 所以本脚本分两段：前一段拿假 deps 直接单测 search.mjs（快、能覆盖上面三条与增量逻辑），
// 后一段起真服务走 /api/search（证明接线、筛选口径与页面拿到的形状都对）。
//
//   node search-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const SEARCH = new URL('../search.mjs', import.meta.url).href;
const PORT = 14597;

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

const work = path.join(os.tmpdir(), 'al-search-' + Date.now());
const profile = path.join(work, 'profile');
const DATA = path.join(profile, '.agent-acta');
const logsDir = path.join(work, 'codearts-logs');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const pad = n => String(n).padStart(2, '0');
const dayOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const oldDay = (() => { const d = new Date(); d.setDate(d.getDate() - 6); return dayOf(d); })();
const today = dayOf(new Date());

// fixture：codearts 的文本日志（与 archive-test 同一形状；选它是因为它一条日志就是一个完整的轮次，
// 而且正文走的是「逐行 off 续读 + 读回源文件重建详情」这条路 —— 与 claude 同类，覆盖面最好）
const LOG = 'CodeArts Agent-1.log';
const logFp = path.join(logsDir, LOG);
const line = (stamp, s) => `${stamp}.000 [info] ${s}`;
const FIXTURE = [
  // 六天前那一轮：**故意放在默认时间范围（最近 2 天）之外**，用来证明「不勾收窄 = 搜得到历史」
  line(oldDay + ' 10:00:00', '【AgentCore question】partsInfo {"sessionID":"sess-old","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"ZEBRA-ALPHA 历史那一轮"}]}'),
  line(oldDay + ' 10:00:02', 'type: tool info {"name":"Bash"}'),
  line(oldDay + ' 10:00:05', '【AgentCore updated tokens】 tokens:[],"input":100,"output":20,"reasoning":0,"cache":{"write":5,"read":10}'),
  line(oldDay + ' 10:00:06', '【AgentCore turn complete】'),
  // 今天这一轮：同一个词的另一种大小写，用来验大小写不敏感
  line(today + ' 09:00:00', '【AgentCore question】partsInfo {"sessionID":"sess-new","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"zebra-Alpha 今天这一轮"}]}'),
  line(today + ' 09:00:05', '【AgentCore updated tokens】 tokens:[],"input":50,"output":10,"reasoning":0,"cache":{"write":0,"read":0}'),
  line(today + ' 09:00:06', '【AgentCore turn complete】'),
].join('\n') + '\n';
fs.writeFileSync(logFp, FIXTURE);
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  v: 3, scanMs: 0, idleExitMs: 0,
  agents: { codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' } },
}, null, 2));

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
  HERMES_HOME: path.join(profile, 'hermes-home'),
  AGENT_LOG_SEARCH_DELAY_MS: '300',   // 首轮建索引别等一分钟（测试专用覆盖，见主文件同名常量）
};

const get = async url => {
  const r = await fetch('http://127.0.0.1:' + PORT + url);
  const body = await r.text();
  let j = null; try { j = JSON.parse(body); } catch {}
  return { status: r.status, body, j };
};
// ⚠ /api/shutdown **只认 POST**（GET 回 405）。写成 GET 的话这句永远"成功"却不生效，
// 于是每一轮跑完都留一个旧服务挂在端口上，下一轮的 --ensure 直接复用它 —— 验的就成了旧代码。
// 2026-09-22 实际栽在这儿：连着两轮端到端断言全红，查了半天才发现是旧实例在答。
const shutdown = async () => { try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {} };
// ⚠ 起服务前先把端口上的旧实例赶走。`--ensure` 的语义是「有服务在跑就用它」，**不会换班**——
// 上一轮崩在半路留下的实例（跑的是那时候的 search.mjs）会被原样复用，于是新加的代码根本没加载，
// 症状是「单测全绿、端到端却少了整整一层」（2026-09-22 实际踩到：14597 上挂着两个旧实例，
// 元信息兜底层怎么都不生效）。这类「测试验的是旧进程」的坑最费时间，所以宁可多等几秒。
async function killStale() {
  for (let i = 0; i < 20; i++) {
    let up = false;
    try { up = (await get('/api/ping')).body === 'ok'; } catch {}
    if (!up) return;
    if (i === 0) console.log('  （端口 ' + PORT + ' 上有旧实例，先停掉它）');
    await shutdown();
    await sleep(500);
  }
  throw new Error('端口 ' + PORT + ' 被别的进程占着且停不下来');
}

async function serve() {
  await killStale();
  const child = spawn(process.execPath, [SERVER, '--ensure'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  for (let i = 0; i < 60; i++) {
    try { if ((await get('/api/ping')).body === 'ok') return child; } catch {}
    await sleep(500);
  }
  throw new Error('服务没起来');
}
async function stop(child) {
  await shutdown();
  await sleep(800);
  try { child.kill(); } catch {}
}

try {
  // ================= 第一段：search.mjs 单测（假 deps，不起服务） =================
  console.log('[1] search.mjs 单测（假 deps）');
  const S = await import(SEARCH);
  const mWork = path.join(work, 'unit');
  fs.mkdirSync(mWork, { recursive: true });

  const entries = new Map(), srcs = new Map(), files = new Map();
  const DETAIL = {
    // 一段很长的 assistant：用来验「逐段先截」——不逐段截的话后面那个工具会被整段吃掉
    e1: { user: '帮我看看 Timeout 的问题', assistant: 'A'.repeat(9000), tools: [{ name: 'Bash', input: 'npm run build', output: 'ok' }] },
    e2: { user: '另一个会话', assistant: '这里有 unique-marker 字样', tools: [] },
    e3: { user: '[内容读取失败: ENOENT]', assistant: '', tools: [] },
  };
  let detailCalls = 0;
  const entryContent = id => { detailCalls++; return DETAIL[id] || null; };
  const add = (id, file, turn, kind, e) => {
    entries.set(id, { id, agent: e.agent, time: 1000 + Number(turn), project: 'p', ...e });
    srcs.set(id, { file, turn, kind });
  };
  add('e1', 'F:/real/one.jsonl', 0, 'claude', { agent: 'claude' });
  add('e1b', 'F:/real/one.jsonl', 1, 'claude', { agent: 'claude' });
  add('e2', 'cursor:F:/proj', 0, 'cursor', { agent: 'cursor' });   // 伪路径源（cursor 那种）
  add('e3', 'F:/real/two.jsonl', 0, 'claude', { agent: 'claude' });
  DETAIL.e1b = { user: '第二条', assistant: 'x'.repeat(50), tools: [] };
  files.set('F:/real/one.jsonl', { agent: 'claude', kind: 'claude', m: 111, s: 222, off: 222, data: { turns: [] } });
  files.set('cursor:F:/proj', { agent: 'cursor', kind: 'cursor', m: 0, s: 0, off: 0, data: { sig: 'SIG-A', turns: [] } });
  files.set('F:/real/two.jsonl', { agent: 'claude', kind: 'claude', m: 1, s: 1, off: 1, data: {} });

  S.initSearch({ dataDir: mWork, entries, srcs, files, entryContent, parserRev: { claude: 7, jsonl: 1 }, maxChars: 8000, readOnly: false });

  let st = await S.searchRun({});
  ok('① 读失败占位串不进索引（否则搜「失败」满屏假命中）', st.unreadable === 1 && st.inIndex === 3,
    `unreadable=${st.unreadable} inIndex=${st.inIndex}`);
  ok('② 伪路径源（cursor/gemini）没被当成「源没了」丢掉', st.indexed === 3 && st.noState === 0,
    `indexed=${st.indexed} noState=${st.noState}`);
  const calls = detailCalls;
  st = await S.searchRun({});
  ok('③ 签名没变 → 整源跳过（一次 entryContent 都不调）', st.skipped === 3 && detailCalls === calls, `skipped=${st.skipped}`);
  files.get('F:/real/one.jsonl').s = 999;
  st = await S.searchRun({});
  ok('③ 只重建变了的那个源', st.indexed === 1 && st.skipped === 2, `indexed=${st.indexed} skipped=${st.skipped}`);
  files.get('F:/real/one.jsonl').s = 222;

  let r = S.searchEntries({ q: 'TIMEOUT' });
  ok('④ 大小写不敏感命中', r.ok && r.total === 1 && r.matches[0].e.id === 'e1', `total=${r.total}`);
  ok('④ 片段是**原文**（没被小写化）', r.matches[0].snip.hit === 'Timeout', JSON.stringify(r.matches[0].snip.hit));
  ok('④ 返回的是条目浅拷贝（不往活对象上挂字段）', !('_snip' in entries.get('e1')) && r.matches[0].e !== entries.get('e1'));
  ok('⑤ 工具入参可搜（逐段截断没把它挤掉）', S.searchEntries({ q: 'npm run build' }).total === 1);
  ok('⑤ 伪路径源的内容可搜', S.searchEntries({ q: 'unique-marker' }).total === 1);
  // 元信息兜底层：正文没中的时候还要能按 会话 / 项目 / 模型 / 工具名 搜到。
  // 这一层不是锦上添花 —— 像 codearts 的 entryContent 明确回 tools:[]，工具名只存在于条目的
  // toolNames 上，没有这一层「哪一轮跑过 Bash」就永远搜不到。
  entries.get('e2').session = 'sess-unique-42';
  entries.get('e2').toolNames = { 'ZebraTool': 1, 'Read': 2 };   // 名字要挑不撞 e1 正文里那个 Bash 的
  ok('⑤ 会话名可搜（正文没有也能中）', (() => {
    const x = S.searchEntries({ q: 'sess-unique-42' });
    return x.total === 1 && x.matches[0].snip.where === '会话';
  })());
  ok('⑤ 工具名可搜（走 toolNames，不是正文）', (() => {
    const x = S.searchEntries({ q: 'zebratool' });
    return x.total === 1 && x.matches[0].snip.where === '工具';
  })());
  ok('⑥ 正则命中', S.searchEntries({ q: 'uniqu[a-z]-marker', regex: true }).total === 1);
  r = S.searchEntries({ q: '([', regex: true });
  ok('⑥ 非法正则回错误而不是抛', r.ok === false && /正则/.test(r.error), r.error);
  ok('⑥ 空关键词回错误', S.searchEntries({ q: '' }).ok === false);

  // LRU 淘汰：条文留盘、这一轮查询只计数
  const back = entries.get('e2'); entries.delete('e2');
  await S.searchRun({});
  r = S.searchEntries({ q: 'unique-marker' });
  ok('⑦ 被淘汰的条不再出结果，但计入 stale（不假装它不存在）', r.total === 0 && r.stale === 1, `total=${r.total} stale=${r.stale}`);
  const shard = JSON.parse(fs.readFileSync(path.join(mWork, 'search', 'cursor.json'), 'utf8'));
  ok('⑦ 正文仍留在盘上（没被内存重建抹掉 —— 归档那条「合并而不重建」的纪律）',
    !!(shard.files[0] && shard.files[0].t['0']));
  entries.set('e2', back);
  await S.searchRun({});
  ok('⑦ 条目回来后又搜得到（不用重读源文件）', S.searchEntries({ q: 'unique-marker' }).total === 1);

  // rev 失效：解析器改口径，整片作废
  const stale = JSON.parse(fs.readFileSync(path.join(mWork, 'search', 'claude.json'), 'utf8'));
  stale.rev = 99;
  fs.writeFileSync(path.join(mWork, 'search', 'claude.json'), JSON.stringify(stale));
  ok('⑧ parserRev 对不上的分片整片作废', S.loadSearch().entries === 1, '重载后 entries=' + S.loadSearch().entries);

  // readOnly：MCP 进程一个字节都不写
  S.saveSearch();
  const dir = path.join(mWork, 'search');
  const snap = () => fs.readdirSync(dir).sort().map(f => f + ':' + fs.readFileSync(path.join(dir, f), 'utf8').length).join('|');
  const before = snap();
  S.initSearch({ dataDir: mWork, entries, srcs, files, entryContent, parserRev: { claude: 7 }, maxChars: 8000, readOnly: true });
  await S.searchRun({});
  ok('⑨ readOnly（MCP 进程）下一律不写盘', S.saveSearch().skipped === true && snap() === before);

  // ================= 第二段：起真服务，走 /api/search =================
  console.log('\n[2] 真服务 /api/search');
  const child = await serve();
  try {
    // 等后台把索引建起来（后台轮 + 每次查询都会在「一条都没索引」时补踢一轮）
    let status = null;
    for (let i = 0; i < 60; i++) {
      const s = await get('/api/search/status');
      status = s.j;
      if (status && !status.building && status.entries > 0) break;
      await sleep(500);
    }
    ok('/api/search/status 报出覆盖度', !!status && status.ok === true && status.total >= 2,
      JSON.stringify({ entries: status && status.entries, total: status && status.total, building: status && status.building }));

    const snap2 = await get('/api/snapshot?from=1970-01-01&to=2999-01-01&limit=50');
    ok('/api/snapshot 拿到 fixture 两轮', (snap2.j.entries || []).length === 2, '条数 ' + (snap2.j.entries || []).length);

    let s = await get('/api/search?q=ZEBRA-ALPHA');
    ok('⑩ 不带时间范围 = 搜得到 6 天前那一轮（全文搜索的意义）',
      s.j.ok && s.j.entries.some(e => e.session === 'sess-old'),
      `total=${s.j.total} sessions=${s.j.entries.map(e => e.session).join(',')}`);
    ok('⑩ 命中条目与 /api/snapshot 同形状（卡片零改动即可渲染）',
      !!s.j.entries[0] && typeof s.j.entries[0].agent === 'string' && typeof s.j.entries[0].time === 'number');
    const sn = s.j.entries.find(e => e.session === 'sess-new') || {};
    ok('⑩ 片段按**原文大小写**给出（小写化过的话用户照着卡片找不到）',
      !!sn._snip && sn._snip.hit === 'zebra-Alpha', JSON.stringify(sn._snip && sn._snip.hit));
    ok('⑩ 回带索引覆盖度（页面横幅据此说「可能不全」）', !!s.j.index && typeof s.j.index.entries === 'number');

    s = await get('/api/search?q=zebra-alpha');
    ok('⑪ 大小写不敏感（两轮都命中）', s.j.ok && s.j.total === 2, 'total=' + s.j.total);

    // 元信息兜底层在真服务上的表现。这里刻意**不**拿工具名做断言：codearts 解析器从 JSON 风格的
    // 工具行里取不出名字（本机真实数据 1671 次全是 "?"），那是解析器的既有问题、与本功能无关，
    // 拿它当断言等于把别人的 bug 焊进我的回归。工具名这一层在第一段用受控数据验。
    s = await get('/api/search?q=ss-new');
    ok('⑫ 会话名可搜（正文里没有，靠条目的元信息兜住）',
      s.j.ok && s.j.total === 1 && s.j.entries[0]._snip.where === '会话',
      `total=${s.j.total} where=${s.j.entries[0] && s.j.entries[0]._snip && s.j.entries[0]._snip.where}`);
    s = await get('/api/search?q=gpt-test');
    ok('⑫ 模型名可搜', s.j.ok && s.j.total === 2, 'total=' + s.j.total);

    // 收窄：把时间范围限定在今天，6 天前那一轮必须被排除
    s = await get('/api/search?q=zebra-alpha&from=' + today + '&to=' + today);
    ok('⑬ 显式传 from/to 时按时间收窄', s.j.ok && s.j.total === 1, 'total=' + s.j.total);

    s = await get('/api/search?q=([&re=1');
    ok('⑭ 非法正则 → 400 + ok:false + 原话（不是 500、更不能落到 404 兜底说成「接口不存在」）',
      s.status === 400 && s.j.ok === false && /正则/.test(s.j.error), `status=${s.status} err=${s.j.error}`);

    s = await get('/api/search?q=');
    ok('⑮ 空关键词 → ok:false', s.j.ok === false);

    s = await get('/api/search?q=zebra&agent=__none__');
    ok('⑯ agent 筛选生效（与 /api/snapshot 同一套口径）', s.j.ok && s.j.total === 0, 'total=' + s.j.total);
  } finally {
    await stop(child);
  }
} catch (e) {
  fail++;
  console.log('  ✗ 抛异常：' + (e && e.stack));
} finally {
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 全文搜索（I10）：假命中 / 假漏检 / 片段串味三条防线 + 接线与筛选口径都对');
process.exit(fail ? 1 : 0);
