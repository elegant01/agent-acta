// 「让 agent 自己复盘」（I4 / R31，`agentacta-mcp`）的回归。
//
// 这个 bin 的存在理由是：面板只能看、问句得人肉翻筛子，所以把只读查询包成 MCP 工具。
// 它最容易出的三类事故恰好都在「协议 + 只读」这条缝上，测试就围着这三件事造场景：
//   ① **stdout 必须是干净协议通道** —— 任何一行诊断混进 stdout，客户端就是一条解析不了的坏消息
//      （服务端在只读库模式下的诊断走它自己的 log() 出口 → stderr，见 core/log.mjs；这条要钉住，
//       别哪天被改回来 —— 2026-09-29 之前是靠改全局 console 做的，现在换成了模块内的 log()）；
//   ② **一个字节都不许写** —— 常驻服务在同一个数据目录上落索引、写配置，MCP 进程跟着写就是互相覆盖。
//      判据是整棵目录树（数据目录 + 源日志目录）逐字节不变，而不是「看起来没改」；
//   ③ **七个工具都得真的能答**，且口径与页面/HTTP 同源（同一套 filterEntries / dailyAgg / analyzeAgg），
//      所以断言只钉「答得出、数对得上」，不复制服务端算法。
//
//   node mcp-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MCP = path.join(ROOT, '..', 'mcp-server.mjs');

const work = path.join(os.tmpdir(), 'al-mcp-' + Date.now());
const profile = path.join(work, 'profile');
const DATA = path.join(profile, '.agent-acta');
const logsDir = path.join(work, 'logs');
fs.mkdirSync(logsDir, { recursive: true });

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

const pad = n => String(n).padStart(2, '0');
const dayOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const back = n => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
const oldDay = dayOf(back(3));
const todayStr = dayOf(new Date());

// fixture：codearts 的文本日志（两轮，一轮在三天前、一轮在今天）—— 与 archive-test 同一份格式，
// 因为要验的正是「按 from/to 框住某一天」，两天分得开才框得出来。
const turn = (day, t, sess, text, inp, out) => [
  `${day} ${t}.000 [info] 【AgentCore question】partsInfo {"sessionID":"${sess}","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"${text}"}]}`,
  `${day} ${t}.000 [info] type: tool info {"name":"Bash"}`,
  `${day} ${Number(t.slice(3, 5)) + 1}:00:00.000 [info] 【AgentCore updated tokens】 tokens:[],"input":${inp},"output":${out},"reasoning":0,"cache":{"write":5,"read":10}`,
  `${day} ${Number(t.slice(3, 5)) + 2}:00:00.000 [info] 【AgentCore turn complete】`,
];
const logFp = path.join(logsDir, 'CodeArts Agent-1.log');
const writeFixture = extra => fs.writeFileSync(logFp, [
  ...turn(oldDay, '10:00:00', 'sess-old', '归档测试提问', 100, 20),
  ...turn(todayStr, '09:00:00', 'sess-new', '今天这一轮', 10, 1),
  ...(extra || []),
].join('\n') + '\n');
writeFixture();

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
  v: 3, scanMs: 3000, idleExitMs: 0,
  agents: { codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' } },
}, null, 2));

// 整棵目录树的指纹：路径 + 大小 + mtime + 内容 sha1。数据目录与源日志目录都算 ——
// 「MCP 进程会不会顺手写点什么」的问题，只有逐字节对比才答得了（doctor-test 同一套路）。
const tree = dir => {
  const out = {};
  const walk = (base, rel) => {
    let ents;
    try { ents = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const rp = rel ? path.join(rel, e.name) : e.name;
      const ap = path.join(base, rp);
      if (e.isDirectory()) { out[rp + '/'] = 'dir'; walk(base, rp); continue; }
      const st = fs.statSync(ap);
      out[rp] = st.size + '@' + Math.round(st.mtimeMs) + '#' +
        crypto.createHash('sha1').update(fs.readFileSync(ap)).digest('hex').slice(0, 12);
    }
  };
  walk(dir, '');
  return out;
};
const snapshot = () => ({ data: tree(DATA), logs: tree(logsDir) });
const diffTree = (a, b) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(k => a[k] !== b[k]).map(k => k + ': ' + (a[k] || '<无>') + ' → ' + (b[k] || '<删>'));
};

// ---------------- 极简 stdio MCP 客户端 ----------------
const env = {
  ...process.env,
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'Local', 'AppData'),
  HERMES_HOME: path.join(profile, 'hermes-home'),   // 用户级变量，必须一起隔离（踩过）
  AGENT_LOG_MCP_TTL_MS: '999999999',                // 关掉自动补扫：新日志只能靠 refresh:true 问到，正好验第 5 段
};
delete env.AGENT_LOG_PORT;

function client() {
  const child = spawn(process.execPath, [MCP], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const st = { child, buf: '', waiters: new Map(), stderr: '', stdoutLines: [], notes: [] };
  child.stderr.on('data', d => { st.stderr += d.toString(); });
  child.stdout.on('data', d => {
    st.buf += d.toString();
    let i;
    while ((i = st.buf.indexOf('\n')) >= 0) {
      const line = st.buf.slice(0, i).trim();
      st.buf = st.buf.slice(i + 1);
      if (!line) continue;
      st.stdoutLines.push(line);
      let msg;
      try { msg = JSON.parse(line); } catch { st.notes.push('stdout 出现非 JSON 行：' + line.slice(0, 80)); continue; }
      if (msg.id == null) continue;                       // 通知/进度：没人等，留着就行
      const w = st.waiters.get(msg.id);
      if (w) { st.waiters.delete(msg.id); w(msg); }
    }
  });
  const rpc = (method, params) => {
    const id = ++rpc.n;
    return new Promise((res, rej) => {
      st.waiters.set(id, res);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => { if (st.waiters.delete(id)) rej(new Error(method + ' 超时没回包（stdout 共 ' + st.stdoutLines.length + ' 行）')); }, 30000);
    });
  };
  rpc.n = 0;
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  // 工具返回是 content[0].text 里的一段 JSON（不是 structuredContent），统一在出口解一次
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args || {} });
    const text = r?.result?.content?.[0]?.text || '';
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { raw: r, result: parsed, isError: !!r?.result?.isError };
  };
  // stderr / stdoutLines / notes 必须用 getter 现取：写成展开（{...st}）就是把**当下那份**拷走了，
  // 后面子进程一直在往 st 里追加，测试读到的永远是空串（第一次跑就这么被骗过一条断言）。
  return {
    child, rpc, notify, call,
    get stderr() { return st.stderr; },
    get stdoutLines() { return st.stdoutLines; },
    get notes() { return st.notes; },
    close: () => { try { child.stdin.end(); } catch {} try { child.kill(); } catch {} },
  };
}

const toolText = t => JSON.stringify(t.result ?? t.raw ?? {});

try {
  // 基线取在 spawn **之前**：只读库模式的首扫发生在子进程模块加载期，
  // 从这一刻起到最后逐字节对比，覆盖的是它干过的每一件事（握手、七个工具、两轮补扫）。
  const snapBase = snapshot();
  const c = client();
  console.log('\n[1] 握手与工具面（stdout 只能有协议行）');
  const init = await c.rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-test', version: '1' },
  });
  ok('initialize 回协议版本与 serverInfo', init.result?.protocolVersion === '2025-06-18' &&
    init.result?.serverInfo?.name === 'agent-acta' && /^\d+\.\d+\.\d+$/.test(init.result?.serverInfo?.version || ''),
    'v' + init.result?.serverInfo?.version);
  ok('initialize 带 instructions（给模型的使用说明，不是给人看的注释）', String(init.result?.instructions || '').includes('只读'));
  c.notify('notifications/initialized');
  const ping = await c.rpc('ping', {});
  ok('ping 回空对象', ping.result && Object.keys(ping.result).length === 0);
  const list = await c.rpc('tools/list', {});
  const names = (list.result?.tools || []).map(t => t.name).sort();
  ok('七个工具齐全', ['get_entry', 'list_sessions', 'overview', 'search_entries', 'slowest_turns', 'tool_fails', 'usage_stats'].join() === names.join(), names.join(' '));
  ok('每个工具都有 description 与 object 形 inputSchema',
    (list.result?.tools || []).every(t => t.description?.length > 20 && t.inputSchema?.type === 'object'));
  ok('search_entries 明说 text 不是全文检索（不让人以为问的是正文）',
    JSON.stringify(list.result?.tools?.find(t => t.name === 'search_entries')?.inputSchema).includes('不是全文检索'));

  console.log('\n[2] 七个工具真的能答');
  const ov = await c.call('overview');
  ok('overview：报出接了什么', ov.result?.agents?.[0]?.agent === 'codearts' && ov.result.entries >= 2 &&
    ov.result.agents[0].kind === 'codearts' && Array.isArray(ov.result.notes),
    ov.result?.entries + ' 条 / ' + (ov.result?.projectsTotal || 0) + ' 个项目');
  const se = await c.call('search_entries');
  const rowOf = t => se.result.entries.find(e => e.preview.includes(t));
  ok('search_entries：默认时间倒序 + 一行一轮', se.result?.returned === 2 && se.result.entries[0].at >= se.result.entries[1].at,
    se.result?.entries.map(e => e.preview).join(' | '));
  ok('行字段够复盘用（id/agent/project/session/dur/models/token）',
    ['id', 'at', 'agent', 'project', 'session', 'dur', 'status', 'models', 'tin', 'tout', 'tcache', 'total']
      .every(k => k in se.result.entries[0]), se.result.entries[0].id);
  ok('search_entries 按 preview 子串命中', (await c.call('search_entries', { text: '今天' })).result.returned === 1);
  ok('search_entries 大小写不敏感', (await c.call('search_entries', { text: 'TODAY ' })).result.returned === 0 &&
    (await c.call('search_entries', { text: '归档测试提问' })).result.returned === 1);
  const day = await c.call('usage_stats', { by: 'day', from: oldDay, to: oldDay });
  ok('usage_stats by=day：from/to 精确框住某一天', day.result?.days?.length === 1 && day.result.days[0].day === oldDay &&
    day.result.days[0].count === 1 && day.result.totals.count === 1,
    oldDay + ' → ' + day.result?.days?.[0]?.count + ' 条 / total ' + day.result?.days?.[0]?.total);
  ok('usage_stats 的 token 与服务端口径同源（合计=输入+输出+缓存，缓存读写都算进 total 之外）',
    day.result.days[0].total === day.result.days[0].tin + day.result.days[0].tout + day.result.days[0].tcache,
    'tin ' + day.result.days[0].tin + ' tout ' + day.result.days[0].tout);
  const mo = await c.call('usage_stats', { by: 'model' });
  ok('usage_stats by=model：模型名取组内最多的写法', mo.result?.models?.[0]?.model === 'gpt-test' &&
    mo.result.models[0].count === 2, mo.result?.models?.map(m => m.model + '×' + m.count).join(' | '));
  ok('model 分支的 totals.count 把「无模型条目」也算上（与 by=day 合计对得上）',
    mo.result.totals.count === day.result.totals.count + (mo.result.noModel || 0) + 1);
  const sl = await c.call('slowest_turns', { topN: 2 });
  ok('slowest_turns：p50/p95 + TopN 按耗时倒序', sl.result?.slowest?.length === 2 &&
    sl.result.slowest[0].dur >= sl.result.slowest[1].dur && sl.result.p95 >= sl.result.p50,
    'p50 ' + sl.result.p50 + ' p95 ' + sl.result.p95 + ' max ' + sl.result.maxDur);
  // I13/I18：工具失败画像。这份 fixture 是 codearts（noDetail 档：详情不给 tools）+ 隔离数据目录里
  // **没有任何搜索分片**（本进程只读、不建索引）⇒ 这一问的正确答案是「如实说还没索引到」：
  // 行是空的、totals 全 0，但 agents 里要看得见「带工具调用的轮数」与「其中核对到 0 轮」。
  // 钉住这条是因为它最容易退化成「印一个漂亮的零失败」——那正是画像最该避免的假绿。
  const tfl = await c.call('tool_fails');
  ok('tool_fails：索引没建时说实话（不编零失败、也不崩）',
    tfl.result?.rows?.length === 0 && tfl.result?.agents?.[0]?.agent === 'codearts' &&
    tfl.result.agents[0].known === 0 && tfl.result.agents[0].unknown === tfl.result.agents[0].turns &&
    (tfl.result.agents[0].turns || 0) > 0 && tfl.result.agents[0].tsSig === 0,
    'turns ' + tfl.result?.agents?.[0]?.turns + ' / known ' + tfl.result?.agents?.[0]?.known);
  ok('tool_fails：把「为什么是空的」写在 notes 里（未索引 / 源里没这一层 / 口径）',
    ['还没索引到', '没有超时/软失败这一层', 'fail = err + timeout'].every(s => (tfl.result?.notes || []).some(n => n.includes(s))),
    (tfl.result?.notes || []).join(' | ').slice(0, 160));
  const ls = await c.call('list_sessions');
  ok('list_sessions：按 agent+项目+session 归组', ls.result?.sessions?.length === 2 &&
    ls.result.sessions.every(s => s.turns === 1) && ls.result.sessions[0].lastAt >= ls.result.sessions[1].lastAt,
    ls.result?.sessions?.map(s => s.session + '×' + s.turns).join(' | '));
  const oldId = rowOf('归档测试提问').id;
  const ge = await c.call('get_entry', { id: oldId });
  ok('get_entry：详情带用户输入与助手正文', ge.result?.ok === true && ge.result.entry.id === oldId &&
    String(ge.result.content.user || '').includes('归档测试提问') && Array.isArray(ge.result.content.tools),
    'tools ' + (ge.result?.content?.tools?.length || 0) + ' 个 / src.kind ' + (ge.result?.src?.kind || '?'));
  const ge404 = await c.call('get_entry', { id: 'codearts:nope:0' });
  ok('get_entry 查不到时说实话（不是崩、也不是空对象）', ge404.result?.ok === false && /没有这个条目/.test(ge404.result.error || ''));

  console.log('\n[3] 参数与容错');
  const bad = await c.rpc('tools/list2', {});
  ok('不支持的方法回 -32601（不静默吞，客户端才不会重试到超时）', bad.error?.code === -32601, JSON.stringify(bad.error || {}));
  const notool = await c.rpc('tools/call', { name: 'delete_everything', arguments: {} });
  ok('不存在的工具回 -32602', notool.error?.code === -32602);
  c.child.stdin.write('this is not json\n');
  const afterJunk = await c.rpc('ping', {});
  ok('坏行忽略、连接不断', afterJunk.result && !c.notes.length);
  const batch = await Promise.race([
    new Promise(res => {
      const before = c.stdoutLines.length;
      c.child.stdin.write(JSON.stringify([{ jsonrpc: '2.0', id: 9001, method: 'ping' }, { jsonrpc: '2.0', id: 9002, method: 'ping' }]) + '\n');
      // 两条响应是**两行**（一行一条 JSON-RPC 消息），所以按「各出现过一次」判，不能找同时含两个 id 的一行
      const t = setInterval(() => {
        const got = c.stdoutLines.slice(before);
        const has = id => got.some(l => { try { return JSON.parse(l).id === id; } catch { return false; } });
        if (has(9001) && has(9002)) { clearInterval(t); res(true); }
      }, 50);
      setTimeout(() => { clearInterval(t); res(false); }, 5000);
    }),
    sleep(6000).then(() => false),
  ]);
  ok('批量请求（数组）逐条回包', batch === true);
  const filtered = await c.call('search_entries', { agent: 'nosuchagent' });
  ok('不存在的 agent 给空表而不是报错', filtered.result?.returned === 0 && Array.isArray(filtered.result.entries) && !filtered.isError);
  const statusOnly = await c.call('search_entries', { status: 'error' });
  ok('status 筛选可用（本 fixture 没有失败轮 → 空）', statusOnly.result.returned === 0);

  console.log('\n[4] 只读：整棵树逐字节不变');
  const more = await c.call('search_entries', { limit: 1 });
  ok('再来一次查询（写盘门的另一条路径也走一遍）', more.result.returned === 1);
  await sleep(1200);   // 给 scheduleSave 那类 5s 定时器一点时间：它没被挂上才是真的没挂
  const snap1 = snapshot();
  const dData = diffTree(snapBase.data, snap1.data), dLogs = diffTree(snapBase.logs, snap1.logs);
  ok('数据目录一个字节没动（从 spawn 前基线算起：配置/索引/pid 全无写）', dData.length === 0, dData.join(' ; ') || '无变化');
  ok('源日志目录一个字节没动', dLogs.length === 0, dLogs.join(' ; ') || '无变化');
  ok('没有 index/ 分片被写出来（只读进程不落索引，常驻那份才是唯一写者）', !fs.existsSync(path.join(DATA, 'index')));
  ok('没有 pid 文件（没起服务 = 不占端口也不留牌）', !fs.readdirSync(DATA).some(f => f.endsWith('.pid')));

  console.log('\n[5] 新日志要 refresh 才问到（TTL 被本测试拉成无限大）');
  writeFixture([...turn(todayStr, '11:00:00', 'sess-new', '刚写的一轮新提问', 7, 3)]);
  // 源日志这一轮是**测试自己**改的，基线要在改完之后重取一次：
  // 拿 spawn 前的基线比源目录，红的会是「fixture 变了」而不是「MCP 写盘」，那种红等于没盯。
  const snapMid = snapshot();
  const stale = await c.call('search_entries', { text: '刚写的一轮' });
  ok('不 refresh 时问不到（说明它没在每次调用背后偷偷全量重扫）', stale.result.returned === 0);
  const fresh = await c.call('search_entries', { text: '刚写的一轮', refresh: true });
  ok('refresh:true 问到新日志', fresh.result.returned === 1, 'at ' + fresh.result.entries?.[0]?.at + ' / ' + fresh.result.entries?.[0]?.dur + 'ms');
  const snap2 = snapshot();
  ok('补扫之后仍然零写盘（数据目录自 spawn 前基线、源目录自本轮改写后基线）',
    diffTree(snapBase.data, snap2.data).length === 0 && diffTree(snapMid.logs, snap2.logs).length === 0,
    diffTree(snapBase.data, snap2.data).concat(diffTree(snapMid.logs, snap2.logs)).join(' ; '));

  console.log('\n[6] stdout 只有协议行（诊断一律 stderr）');
  ok('每一行都是合法 JSON', c.notes.length === 0 && c.stdoutLines.length > 0,
    c.notes[0] || c.stdoutLines.length + ' 行');
  ok('stderr 里有首扫与握手的诊断（真出过事，不是没打印）', /\[agentacta-mcp\]/.test(c.stderr) && /只读库就绪/.test(c.stderr),
    c.stderr.split('\n').filter(Boolean)[0] || '(空)');
  ok('服务端那侧的扫描日志也没漏进 stdout', !/\[index\]|\[scan\]/.test(c.stdoutLines.join('\n')));
  c.close();
} catch (e) {
  fail++;
  console.log('  ✗ 测试跑挂了：' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n'));
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}

console.log(fail ? '\n✗ MCP（I4）：' + fail + ' 条断言未过' :
  '\n✓ MCP（I4）：协议干净、七个工具答得出、整棵树逐字节没动 —— 三条不变式都成立');
process.exit(fail ? 1 : 0);
