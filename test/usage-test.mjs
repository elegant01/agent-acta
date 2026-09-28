// 「磁盘占用」（I3 / R30，GET /api/usage）的回归。
//
// 这个接口只干一件事：把散在三处（源日志目录、index/ 分片、archive/ 清单）的占用合成一张表，
// 让人知道「清理时该动谁」。所以最容易错的地方恰好是**数怎么算出来的**，围绕四条造场景：
//   ① 大小算得准：目录递归、库文件连 -wal/-shm 一起算（只算主文件会把占用报小一半）、
//      不存在的根算 0 而不是报错；
//   ② 不重复计数：索引按 kind 分片、一片可能同时供多个 agent，所以它必须与 agent 行分列；
//   ③ 数据目录构成报得出来（widget-runtime 那份运行时能占上百 MB，清理前要先看得见）；
//   ④ 预算：超了要标 partial（宁可报「统计到一半」，也不要把不完整数字当完整的给人看）。
//
//   node usage-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14595;

const work = path.join(os.tmpdir(), 'al-usage-' + Date.now());
const profile = path.join(work, 'profile');
const dataDir = path.join(profile, '.agent-acta');
const idxDir = path.join(dataDir, 'index');
const archDir = path.join(dataDir, 'archive');
const logsDir = path.join(work, 'big-logs');
const dbDir = path.join(work, 'lib');
const goneDir = path.join(work, 'nowhere');

const write = (fp, buf) => {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, buf);
  return buf.length;
};
const rep = (n, ch) => Buffer.alloc(n, ch);

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

// 隔离 env：HERMES_HOME 是**用户级**环境变量（本机就有），光隔离 HOME 拦不住它（doctor-test 里踩过）。
const envFor = (prof, extra) => ({
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: prof, HOME: prof,
  APPDATA: path.join(prof, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(prof, 'AppData', 'Local'),
  HERMES_HOME: path.join(prof, 'hermes-home'), ...extra,
});

const usage = async (port, force) => {
  const r = await fetch('http://127.0.0.1:' + port + '/api/usage' + (force ? '?force=1' : ''));
  return await r.json();
};

function fixture() {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(dbDir, { recursive: true });
  // big：目录根，两文件 3000 + 2048；子目录里的也要被算进递归
  const b1 = write(path.join(logsDir, 'a.log'), rep(3000, 'a'));
  const b2 = write(path.join(logsDir, 'sub', 'b.log'), rep(2048, 'b'));
  // lib：库根，主文件 + wal + shm（traedb 真就是这个形状，wal 常常比主文件还大）
  const d1 = write(path.join(dbDir, 'sessions.db'), rep(1000, 'd'));
  const d2 = write(path.join(dbDir, 'sessions.db-wal'), rep(4000, 'w'));
  const d3 = write(path.join(dbDir, 'sessions.db-shm'), rep(32, 's'));
  // 归档：big 一天 2 条（manifest 给真实条数），lib 一天但 manifest 没记（条数应为 -1 = 未知）
  const a1 = write(path.join(archDir, 'big', '2026-09-01.jsonl'),
    '{"id":"x1","agent":"big","time":1}\n{"id":"x2","agent":"big","time":2}\n');
  const a2 = write(path.join(archDir, 'lib', '2026-08-01.jsonl'), '{"id":"y1","agent":"lib","time":1}\n');
  write(path.join(archDir, 'manifest.json'), JSON.stringify({
    v: 1, updatedAt: 1, agents: { big: { '2026-09-01': { count: 2, bytes: a1 } } },
  }));
  // 数据目录里那些「不属于任何 agent」的东西
  const w1 = write(path.join(dataDir, 'widget-runtime', 'electron.exe'), rep(5000, 'e'));
  const w2 = write(path.join(dataDir, 'widget-runtime', 'cache', 'k.bin'), rep(100, 'c'));
  fs.mkdirSync(idxDir, { recursive: true });
  fs.mkdirSync(goneDir, { recursive: false });
  writeConfig();
  return {
    bigLogs: b1 + b2, libLogs: d1 + d2 + d3, archBig: a1, archLib: a2,
    widget: w1 + w2,
  };
}

function writeConfig() {
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    v: 3, scanMs: 3000, idleExitMs: 0,
    agents: {
      big: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' },
      lib: { kind: 'traedb', sessions: path.join(dbDir, 'sessions.db'), enabled: true, source: 'manual' },
      gone: { kind: 'codearts', sessions: path.join(goneDir, 'nope'), enabled: true, source: 'manual' },
      muted: { kind: 'codearts', sessions: logsDir, enabled: false, source: 'manual' },
    },
  }, null, 2));
}

async function serve(e, readyMs = 25000) {
  const child = spawn(process.execPath, [SERVER], { env: e, stdio: 'ignore' });
  const t0 = Date.now();
  while (Date.now() - t0 < readyMs) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/api/ping'); if (r.ok) return child; } catch {}
    await sleep(250);
  }
  try { process.kill(child.pid); } catch {}
  throw new Error('服务未在 ' + readyMs + 'ms 内就绪');
}

const stop = async child => {
  try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(500);
  try { process.kill(child.pid); } catch {}
};

try {
  const sz = fixture();
  console.log('\n[1] agent 行：目录递归 / 库连 wal / 缺失根算 0');
  const child = await serve(envFor(profile));
  try {
    const j = await usage(PORT, true);
    ok('接口返回 ok', j.ok === true, 'ok=' + j.ok);
    ok('带上数据目录与端口', j.dataDir === dataDir && j.port === PORT);
    const by = {}; for (const r of j.agents) by[r.agent] = r;
    ok('目录根递归统计（含子目录）', by.big.logBytes === sz.bigLogs, by.big.logBytes + ' vs ' + sz.bigLogs);
    ok('目录根的文件数对', by.big.logFiles === 2, String(by.big.logFiles));
    ok('库根连 -wal/-shm 一起算', by.lib.logBytes === sz.libLogs, by.lib.logBytes + ' vs ' + sz.libLogs);
    ok('库根算 3 个文件（db/wal/shm）', by.lib.logFiles === 3, String(by.lib.logFiles));
    ok('不存在的根算 0、不是 NaN', by.gone.logBytes === 0 && by.gone.logFiles === 0);
    ok('禁用的 agent 仍然出现（占用与启用无关）', by.muted && by.muted.enabled === false && by.muted.logBytes === sz.bigLogs);
    ok('按 totalBytes 从大到小排', j.agents.every((r, i) => i === 0 || j.agents[i - 1].totalBytes >= r.totalBytes),
      j.agents.map(r => r.agent + ':' + r.totalBytes).join(' '));
    ok('totalBytes = 日志 + 归档', by.big.totalBytes === by.big.logBytes + by.big.archiveBytes);
    ok('归档大小按 agent 落到行上', by.big.archiveBytes === sz.archBig && by.lib.archiveBytes === sz.archLib);
    ok('manifest 里有条数就用它', by.big.archiveCount === 2, String(by.big.archiveCount));
    ok('手工拷进来的归档（manifest 没记）标成未知 -1，不假装是 0', by.lib.archiveCount === -1, String(by.lib.archiveCount));
    ok('没有归档的 agent 三项都是 0', by.gone.archiveBytes === 0 && by.gone.archiveDays === 0 && by.gone.archiveCount === 0);
    ok('totals.logBytesRows = 各行相加（含共用目录的重复）',
      j.totals.logBytesRows === j.agents.reduce((s, r) => s + r.logBytes, 0));
    ok('两个 agent 指同一份目录：行各报各的、合计去重',
      by.muted.sharedBy === 'big' && j.totals.logBytes === sz.bigLogs + sz.libLogs,
      'sharedBy=' + by.muted.sharedBy + ' logBytes=' + j.totals.logBytes + '/' + j.totals.logBytesRows);
    ok('没共用目录的 agent 不带 sharedBy', !by.big.sharedBy && !by.lib.sharedBy);
    ok('汇总的归档数与 /api/archive/index 口径一致', j.archive.bytes === sz.archBig + sz.archLib && j.archive.days === 2 && j.archive.agents === 2,
      JSON.stringify(j.archive));

    // ============ 索引分片：服务起来之后再造，免得被 5s 落盘定时器改写 ============
    console.log('\n[2] 索引分片单列，不并进 agent 行');
    const shardBytes = write(path.join(idxDir, 'claude.json'), JSON.stringify({ v: 2, rev: 7, files: [] }));
    const orphanBytes = write(path.join(idxDir, 'nosuchkind.json'), JSON.stringify({ v: 2, rev: 1, files: [] }));
    const j2 = await usage(PORT, true);
    const sh = {}; for (const s of j2.indexShards) sh[s.kind] = s;
    // rev 断言的是「接口报的是**当前代码**里那个值」——盘上这片写的是 7，接口得报 14 才说明它没回显盘上的旧值。
    // ⚠️ 这个数字是**故意写死的哨兵**：PARSER_REV.claude 一被 bump 这里就红（第一眼能看到谁动了 claude 口径）。
    //    最近一次 13→14 是 I16 收口（子转录的 project 跟父走，不再照抄自己的 cwd），
    //    再上一次 12→13 是 I16 本体（新增扫 subagents/ 子转录 + 落盘每轮多了 parent/depth/sub），
    //    11→12 是 I12 的 compDrop 口径修正，10→11 是 I12 本体，9→10 是 I17 —— 都不是本测试的功能。
    ok('认得的 kind 片：字节准、rev 报当前值、标为会落盘', sh.claude && sh.claude.bytes === shardBytes && sh.claude.rev === 14 && sh.claude.persisted === true,
      JSON.stringify(sh.claude));
    ok('孤儿片：字节照报，persisted=false（不再落盘）', sh.nosuchkind && sh.nosuchkind.bytes === orphanBytes && sh.nosuchkind.persisted === false,
      JSON.stringify(sh.nosuchkind));
    ok('索引不并进 agent 行（一片可能供多个 agent）', j2.agents.every(r => r.totalBytes === r.logBytes + r.archiveBytes));
    ok('totals.indexBytes 等于各片相加', j2.totals.indexBytes === j2.indexShards.reduce((s, x) => s + x.bytes, 0));

    console.log('\n[3] 数据目录构成（清理前要先看得见）');
    const di = {}; for (const it of j2.dataItems) di[it.name] = it;
    ok('widget-runtime 目录算递归、名字带斜杠', di['widget-runtime/'] && di['widget-runtime/'].dir === true && di['widget-runtime/'].bytes === sz.widget,
      JSON.stringify(di['widget-runtime/']));
    ok('widget-runtime 里的文件数含子目录', di['widget-runtime/'].files === 2, String(di['widget-runtime/'].files));
    ok('config.json 作为单文件出现', di['config.json'] && di['config.json'].dir === false && di['config.json'].bytes === fs.statSync(path.join(dataDir, 'config.json')).size);
    ok('归档目录出现在顶层构成里', di['archive/'] && di['archive/'].bytes >= sz.archBig + sz.archLib);
    ok('构成按字节从大到小排', j2.dataItems.every((it, i) => i === 0 || j2.dataItems[i - 1].bytes >= it.bytes),
      j2.dataItems.map(x => x.name).join(' '));
    ok('totals.dataBytes 等于构成相加', j2.totals.dataBytes === j2.dataItems.reduce((s, x) => s + x.bytes, 0));

    console.log('\n[4] 缓存：走一遍磁盘就够，别每帧都走');
    const a = await usage(PORT);
    ok('第二次命中缓存', a.cached === true, 'cached=' + a.cached);
    ok('缓存里带上首次的统计时刻', a.at === j2.at, a.at + ' vs ' + j2.at);
    const b = await usage(PORT, true);
    ok('?force=1 绕开缓存', b.cached === false);
    ok('预算字段报得出来（走了多少个目录项）', b.budget.maxFiles > 0 && b.budget.maxMs > 0 && b.budget.visited > 0, JSON.stringify(b.budget));
    ok('一切正常时不标 partial', b.partial === false && b.agents.every(r => r.partial === false));
    await stop(child);
  } finally {
    try { process.kill(child.pid); } catch {}
  }

  console.log('\n[5] 超预算：宁可报「统计到一半」，而且截断要摊到每个根上');
  // 第二个实例：预算压到 4 个目录项（同一份 profile，只走只读统计）。
  // 4 这个数是挑过的：big 的目录树自己就要 3 项，独食的话 muted 只能拿 0 —— 排名就成了假话。
  const child2 = await serve(envFor(profile, { AGENT_LOG_USAGE_MAX_FILES: '4' }));
  try {
    const k = await usage(PORT, true);
    ok('顶层标 partial', k.partial === true, 'partial=' + k.partial);
    ok('被截断的 agent 行自己标 partial', k.agents.some(r => r.partial === true));
    ok('visited 不越过预算（被拒的那一次不许记账）', k.budget.visited <= 4, 'visited=' + k.budget.visited);
    ok('按目录轮转：截断时多个根都分到一点（不是只有第一行有数）',
      k.agents.filter(r => r.logBytes > 0).length >= 2, k.agents.map(r => r.agent + ':' + r.logBytes).join(' '));
    ok('库文件根不受预算影响（stat 三下，没走目录）', k.agents.find(r => r.agent === 'lib').logBytes === sz.libLogs);
    ok('排序/结构照常（页面不用分支处理 partial 也能渲染）', k.agents.length > 0 && k.agents.every(r => r.totalBytes === r.logBytes + r.archiveBytes));
  } finally {
    await stop(child2);
  }
} catch (e) {
  fail++;
  console.log('  ✗ 抛异常：' + e.stack);
} finally {
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ 磁盘占用（I3）：四件事都算对了 —— 目录/库根、不重复计数、数据目录构成、超预算时说实话');
process.exit(fail ? 1 : 0);
