// 归档（I1）的回归：把「已结束、且早于今天」的条目连详情快照冻进 ~/.agent-acta/archive/。
//
// 为什么值得一个可重复跑的脚本：归档的价值全在**产品把源日志删掉之后**，而那个时候数据已经
// 不可再生 —— 一旦这里写错（写空了、写重了、把别的 agent 的历史覆盖了），发现时源文件早没了。
// 所以本脚本不只看「有没有写出来」，重点守下面四条不变式：
//   ① 冻结的详情是**当时**的正文（源日志还在时取，源日志没了也照样查得到）；
//   ② 幂等：同样的输入再跑一次，归档文件**逐字节不变**（否则每天自动跑会把文件越写越乱）；
//   ③ **合并而不是重建**：源文件被删后重跑，已归档的历史必须还在（entries 有 LRU 上限，
//      内存里没有 ≠ 没归档过；这条如果坏了，用户的历史会被一天天地抹掉，且不可恢复）；
//   ④ 保留策略只按整天文件删，且默认「不限」。
//
//   node archive-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14593;

const work = path.join(os.tmpdir(), 'al-archive-' + Date.now());
const profile = path.join(work, 'profile');
const logsDir = path.join(work, 'codearts-logs');
const DATA = path.join(profile, '.agent-acta');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

// 三天前的那一轮 —— 必须是「早于今天」，否则归档的入选判据（time < 今天 0 点）根本不收。
const d = new Date(); d.setDate(d.getDate() - 3);
const pad = n => String(n).padStart(2, '0');
const dayStr = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const day = dayStr;
const stamp = t => dayStr + ' ' + t;

// fixture：codearts 的文本日志（选它的原因也是这次要解决的痛点本身 —— 产品自己只留 30 天）
const LOG = 'CodeArts Agent-1.log';
const logFp = path.join(logsDir, LOG);
const today = new Date();
const todayStr = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
const FIXTURE = [
  `${stamp('10:00:00')}.000 [info] 【AgentCore question】partsInfo {"sessionID":"sess-a","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"归档测试提问"}]}`,
  `${stamp('10:00:02')}.000 [info] type: tool info {"name":"Bash"}`,
  `${stamp('10:00:05')}.000 [info] 【AgentCore updated tokens】 tokens:[],"input":100,"output":20,"reasoning":0,"cache":{"write":5,"read":10}`,
  `${stamp('10:00:06')}.000 [info] 【AgentCore turn complete】`,
  // 今天的新一轮：**不该**被归档（时间边界：只冻「早于今天」的轮）
  `${todayStr} 09:00:00.000 [info] 【AgentCore question】partsInfo {"sessionID":"sess-b","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"今天这一轮不该被归档"}]}`,
].join('\n') + '\n';
fs.writeFileSync(logFp, FIXTURE);

function writeConfig(cfg) {
  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({
    v: 3, scanMs: 3000, idleExitMs: 0,
    agents: { codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' } },
    ...cfg,
  }, null, 2));
}
writeConfig({});

const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
  // HERMES_HOME 必须一起指到隔离目录里：它是**用户级环境变量**（本机就有，指向真实的
  // %LOCALAPPDATA%\hermes），光隔离 HOME/LOCALAPPDATA 拦不住它 —— 继承过来就会把真机上的
  // hermes 库扫进这个隔离环境，断言全被带偏（踩过一次）。
  HERMES_HOME: path.join(profile, 'hermes-home'),
};
const runCli = extra => spawnSync(process.execPath, [SERVER, '--archive', ...(extra || [])], { env, encoding: 'utf8' });

const archiveDir = path.join(DATA, 'archive');
const dayFp = path.join(archiveDir, 'codearts', day + '.jsonl');
const readRecs = () => {
  try { return fs.readFileSync(dayFp, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); }
  catch { return []; }
};
const sha = p => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 12); } catch { return ''; } };

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

try {
  // ---- 1. 落盘 + 详情冻结 ----
  const r1 = runCli();
  ok('--archive 正常退出', r1.status === 0, (r1.stderr || '').trim().split('\n').slice(-1)[0] || '');
  const recs = readRecs();
  ok('只有「早于今天」的那一轮被归档', recs.length === 1, '归档 ' + recs.length + ' 条');
  const rec = recs[0] || {};
  ok('归档条目落在那一天的文件里', rec.day === day && rec.agent === 'codearts', rec.day);
  ok('统计字段冻结正确', rec.tin === 100 && rec.tout === 20 && rec.tcache === 15 && rec.tools === 1,
    `tin=${rec.tin} tout=${rec.tout} tcache=${rec.tcache} tools=${rec.tools}`);
  ok('① 详情正文冻在归档里（不依赖源文件还在）', rec.detail && rec.detail.user === '归档测试提问', JSON.stringify(rec.detail && rec.detail.user));
  ok('清单（manifest）记了条数与字节', (() => {
    const m = JSON.parse(fs.readFileSync(path.join(archiveDir, 'manifest.json'), 'utf8'));
    return m.agents?.codearts?.[day]?.count === 1 && m.agents.codearts[day].bytes > 0;
  })());

  // ---- 2. 幂等：再跑一次，归档文件逐字节不变 ----
  const before = sha(dayFp);
  const r2 = runCli();
  ok('② 重跑幂等（文件逐字节不变）', r2.status === 0 && sha(dayFp) === before && readRecs().length === 1, 'sha ' + before);

  // ---- 3. 合并而不是重建：源日志被产品删掉之后，历史必须还在 ----
  fs.unlinkSync(logFp);
  const r3 = runCli();
  ok('③ 源日志删除后重跑，已归档的历史仍在', r3.status === 0 && readRecs().length === 1 && sha(dayFp) === before,
    '条数 ' + readRecs().length);
  ok('③ 清理过 index 之后也一样（模拟 LRU 淘汰/换机）', (() => {
    try { fs.rmSync(path.join(DATA, 'index'), { recursive: true, force: true }); } catch {}
    const r4 = runCli();
    return r4.status === 0 && readRecs().length === 1 && sha(dayFp) === before;
  })());
  // 把源日志放回去（后面几条断言要用 live 条目）—— 必须原样回填：少一行 `turn complete`
  // 那一轮就变「进行中」，归档的入选判据立刻把它排除，后面的断言会连锁误报（踩过一次）。
  fs.writeFileSync(logFp, FIXTURE);

  // ---- 3.5 按 agent 关掉归档（config.archive.skip）：只停未来，绝不碰已冻文件 ----
  writeConfig({ archive: { skip: ['codearts'] } });
  const frozen = sha(dayFp);
  const rs = runCli();
  ok('④ skip 生效：报出跳过条数，已冻文件逐字节不动',
    rs.status === 0 && /跳过\s*1\s*条/.test(rs.stdout || '') && sha(dayFp) === frozen && readRecs().length === 1,
    ((rs.stdout || '').trim().split('\n').find(l => /跳过/.test(l)) || '').trim());
  // 开关是「不写」而不是「不显示」：清掉归档再带着 skip 跑，必须一条都不生成（归档目录都不该出现）
  fs.rmSync(archiveDir, { recursive: true, force: true });
  const rs2 = runCli();
  ok('④ skip 时新归档一条不写（归档目录不被创建）',
    rs2.status === 0 && !fs.existsSync(dayFp) && !fs.existsSync(path.join(archiveDir, 'manifest.json')),
    'day 文件' + (fs.existsSync(dayFp) ? '存在' : '不存在'));
  // 去掉开关后同一份源日志又冻了回来 —— 证明上面「没写」确实是开关拦下的，不是源日志没了
  writeConfig({});
  const rs3 = runCli();
  ok('④ 去掉 skip 后恢复归档（同一轮重新冻上，详情仍在）',
    rs3.status === 0 && readRecs().length === 1 && readRecs()[0].tin === 100 && readRecs()[0].detail?.user === '归档测试提问',
    '归档 ' + readRecs().length + ' 条');

  // ---- 4. 只读视图接口（/api/archive/*），且归档不混进实时快照 ----
  writeConfig({});
  const log = fs.openSync(path.join(work, 'server.log'), 'w');
  const child = spawn(process.execPath, [SERVER], { env: { ...env, AGENT_LOG_ARCHIVE_DELAY_MS: '1200' }, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  child.unref();
  const base = 'http://127.0.0.1:' + PORT;
  const get = async p => (await fetch(base + p, { signal: AbortSignal.timeout(20000) })).json();
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
    await sleep(1200);
    const ix = await get('/api/archive/index');
    ok('/api/archive/index 报出归档清单', ix.ok && ix.totals.count >= 1 && ix.totals.agents === 1,
      `${ix.totals?.agents} 个 agent / ${ix.totals?.count} 条 / ${ix.totals?.bytes}B`);
    ok('未设 skip 时 skip 为空数组（页面因此不显示「已排除」）', Array.isArray(ix.skip) && ix.skip.length === 0, JSON.stringify(ix.skip));
    const es = await get('/api/archive/entries?agent=codearts&day=' + day);
    ok('/api/archive/entries 列条目且不带详情正文', es.ok && es.list.length === 1 && !es.list[0].detail && es.list[0].hasDetail === true, JSON.stringify(es.list.map(e => e.id)));
    const one = await get('/api/archive/entry?agent=codearts&day=' + day + '&id=' + encodeURIComponent(es.list[0].id));
    ok('/api/archive/entry 取回冻结的详情', one.ok && one.entry.detail.user === '归档测试提问', JSON.stringify(one.entry?.detail?.user));
    const kw = await get('/api/archive/entries?agent=codearts&q=' + encodeURIComponent('归档测试'));
    ok('归档支持关键词筛（q）', kw.ok && kw.total === 1 && kw.scanned >= 1, 'total=' + kw.total);
    const miss = await get('/api/archive/entries?agent=codearts&q=不存在的词xyz');
    ok('关键词不命中时返回 0 条', miss.ok && miss.total === 0, 'total=' + miss.total);
    const snap = await get('/api/snapshot?limit=100');
    // 实时快照照旧只认扫描出来的条目（3 天前那条本来就在实时列表里，因为源日志还在）——
    // 这里守的是：归档**没有**把记录塞回 entries（判据：归档独有的 day 字段不该出现在实时条目上）。
    ok('归档条目**不**混进实时快照（只读视图独立）',
      (snap.entries || []).length === 2 && (snap.entries || []).every(e => e.day === undefined),
      (snap.entries || []).length + ' 条实时条目');

    // ---- per-agent 归档开关（页面上的开关，写 config.archive.skip）----
    const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    const diskCfg = () => JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
    const on = await post('/api/archive/skip', { agent: 'codearts', skip: true });
    ok('POST /api/archive/skip 关掉一个 agent 并落盘 config',
      on.ok === true && (on.skip || []).join(',') === 'codearts' && (diskCfg().archive || {}).skip?.join(',') === 'codearts',
      'skip=' + JSON.stringify(on.skip) + ' / 盘上 ' + JSON.stringify((diskCfg().archive || {}).skip));
    const ix2b = await get('/api/archive/index');
    ok('/api/archive/index 给出已启用 agent 名单（开关要管到「还没有归档」的 agent）',
      Array.isArray(ix2b.configAgents) && ix2b.configAgents.includes('codearts') && ix2b.skip.join(',') === 'codearts',
      ix2b.configAgents.length + ' 个 agent / skip=' + JSON.stringify(ix2b.skip));
    const bad = await fetch(base + '/api/archive/skip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: 'no-such-agent', skip: true }) });
    ok('POST 未配置的 agent 名被拒（不留垃圾在 config 里）', bad.status === 400 && (await bad.json()).ok === false, 'HTTP ' + bad.status);
    const off = await post('/api/archive/skip', { agent: 'codearts', skip: false });
    ok('再打开 → 从 config 里摘掉（与默认同值不落盘）',
      off.ok === true && off.skip.length === 0 && !diskCfg().archive?.skip?.length,
      'skip=' + JSON.stringify(off.skip) + ' / 盘上 ' + JSON.stringify((diskCfg().archive || {}).skip));
    // —— 服务内自动归档：只给 1.2s 延迟（AGENT_LOG_ARCHIVE_DELAY_MS），不跑 --archive 也该自己冻上
    // 先抹掉归档、重启服务，验证「不用人工跑命令也能生成」
    try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
    await sleep(600);
    fs.rmSync(archiveDir, { recursive: true, force: true });
    const log2 = fs.openSync(path.join(work, 'server2.log'), 'w');
    const child2 = spawn(process.execPath, [SERVER], { env: { ...env, AGENT_LOG_ARCHIVE_DELAY_MS: '1200' }, detached: true, stdio: ['ignore', log2, log2], windowsHide: true });
    child2.unref();
    for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
    let auto = 0;
    for (let i = 0; i < 20; i++) { auto = readRecs().length; if (auto) break; await sleep(500); }
    ok('服务内自动归档（无需人工敲命令）', auto === 1, '归档 ' + auto + ' 条');
    try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
    await sleep(600);
    try { process.kill(child2.pid); } catch {}

    // —— skip 也要能被只读视图看到（页面「已排除」那一行就读 /api/archive/index 的 skip），
    // 且开着 skip 时**服务内自动归档**同样不写新文件（人工命令与服务内轮子两处都得守）
    writeConfig({ archive: { skip: ['codearts'] } });
    fs.rmSync(archiveDir, { recursive: true, force: true });
    const log3 = fs.openSync(path.join(work, 'server3.log'), 'w');
    const child3 = spawn(process.execPath, [SERVER], { env: { ...env, AGENT_LOG_ARCHIVE_DELAY_MS: '1200' }, detached: true, stdio: ['ignore', log3, log3], windowsHide: true });
    child3.unref();
    for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
    await sleep(1800);   // 等过那 1.2s 的自动归档延迟
    const ix2 = await get('/api/archive/index');
    ok('/api/archive/index 报出 skip（页面「已排除」的依据）',
      ix2.ok && Array.isArray(ix2.skip) && ix2.skip.join(',') === 'codearts', 'skip=' + JSON.stringify(ix2.skip));
    ok('skip 下服务内自动归档不写新文件', !fs.existsSync(dayFp), fs.existsSync(dayFp) ? '写了' : '没写');
    try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
    await sleep(600);
    try { process.kill(child3.pid); } catch {}
    // 归档回填：上面为了验「skip 不写」把它删了，而下面保留策略那节要拿这份当材料
    writeConfig({});
    runCli();
  } finally {
    try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch {}
    await sleep(400);
    try { process.kill(child.pid); } catch {}
  }

  // ---- 5. 保留策略与 --list ----
  writeConfig({ archive: { enabled: true, maxDays: 1 } });   // 只留最近 1 天 → 上面那份（3 天前）该被删
  const beforeBytes = readRecs().length;
  const r5 = runCli();
  ok('保留策略按整天文件删除（maxDays=1 删掉 3 天前那份）', r5.status === 0 && beforeBytes === 1 && readRecs().length === 0,
    '删除前 ' + beforeBytes + ' 条 / 删除后 ' + readRecs().length + ' 条');
  writeConfig({});
  runCli();
  const rl = runCli(['--list']);
  ok('--archive --list 打印清单', rl.status === 0 && /codearts/.test(rl.stdout) && /最近/.test(rl.stdout),
    (rl.stdout || '').trim().split('\n').slice(-1)[0]);
  const rl0 = spawnSync(process.execPath, [SERVER, '--list'], { env, encoding: 'utf8' });
  ok('--list 单独出现不算已知参数（不静默起服务）', rl0.status === 2, 'exit=' + rl0.status);
  writeConfig({ archive: { skip: ['cursor', 'codearts'] } });
  const rls = runCli(['--list']);
  ok('--archive --list 明说「已排除」（否则「怎么少了个 agent」会变成一次排障）',
    rls.status === 0 && /已排除/.test(rls.stdout || '') && /codearts, cursor/.test(rls.stdout || ''),
    ((rls.stdout || '').trim().split('\n').find(l => /已排除/.test(l)) || '(没有这一行)').trim());
  writeConfig({});
} finally {
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 归档（I1）：冻结详情 / 幂等 / 合并不重建 / 保留策略 —— 四条不变式都成立');
process.exit(fail ? 1 : 0);
