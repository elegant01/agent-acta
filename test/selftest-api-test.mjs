// 「解析器自检」接口（R32 / I5，GET /api/selftest）的回归。
//
// 这个接口的全部职责就一句话：**把 test/selftest.mjs 写下的那份结果原样递到页面，并且诚实标注它多旧**。
// 所以这里只验四件事，全都是「页面拿到的东西会不会骗人」：
//   ① 透传：runner 写的字段一个不改名、一个不丢（服务端只做搬运；改名就会和 runner 漂移）；
//   ② 版本章：结果里的 build 与当前服务 build 不同 ⇒ sameBuild=false（一页绿字如果是上一版的，
//      比没有自检更危险）；parserRev 单独判，因为「解析口径没动、只是改了别处代码」是常态；
//   ③ 年龄：ageMs 由服务端现算，页面不用自己碰时钟；时刻读不出时退到文件修改时间；
//   ④ 没跑过 / 文件读不动 ⇒ ok:false + 一句能照着做的 hint，**不是 500、也不是空表**。
//
// 关于路径（这条设计要钉住）：结果文件在**数据目录**里、跟着 HOME 走，不在仓库的 test/ 下 ——
// `npm pack` 的 files 不含 test/，常驻服务跑的又是全局安装那一份，路径跟代码走的话页面会永远
// 报「还没跑过自检」。所以测试把 HOME 隔到临时 profile，写的是那份 profile 里的文件，
// **用户真机的 ~/.agent-acta/selftest.json 全程不碰**（profile 一删就没，不需要备份还原）。
//
//   node selftest-api-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14596;

const work = path.join(os.tmpdir(), 'al-selftest-' + Date.now());
const profile = path.join(work, 'profile');
const dataDir = path.join(profile, '.agent-acta');
const REPORT = path.join(dataDir, 'selftest.json');   // 被隔离的服务读的就是这一份
// 真机那份（用户自己跑 runner 写的）只记录、不改动：结尾比对指纹，证明本测试没碰着它。
const REAL = path.join(os.homedir(), '.agent-acta', 'selftest.json');
const realStamp = () => { try { const s = fs.statSync(REAL); return s.size + ':' + Math.round(s.mtimeMs); } catch { return 'absent'; } };
let real0 = 'absent';

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

// 隔离 env：HERMES_HOME 是用户级变量，光隔离 HOME 拦不住（doctor-test 里踩过）
const env = {
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
  HERMES_HOME: path.join(profile, 'hermes-home'),
};

async function serve() {
  const child = spawn(process.execPath, [SERVER], { env, stdio: 'ignore' });
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/api/ping'); if (r.ok) return child; } catch {}
    await sleep(250);
  }
  try { process.kill(child.pid); } catch {}
  throw new Error('服务未在 25s 内就绪');
}
const stop = async child => {
  try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {}
  await sleep(400);
  try { process.kill(child.pid); } catch {}
};
const get = async () => {
  const r = await fetch('http://127.0.0.1:' + PORT + '/api/selftest');
  return { http: r.status, j: await r.json() };
};

// 一份和 runner 输出同形的最小结果（字段名照 test/selftest.mjs 的 payload）
function fakeReport(over = {}) {
  return {
    v: 1, at: over.at || new Date(Date.now() - 90000).toISOString(), durationMs: 4321,
    self: { version: '2.9.0', build: over.build || 'deadbeefcafe', parserRev: over.parserRev === undefined ? null : over.parserRev },
    env: { node: process.version, platform: process.platform },
    groups: [{ id: 'static', label: '页面静态一致性', def: true, note: '不起服务、不碰真数据' }],
    rows: [{ file: 'page-syntax.mjs', title: '页面语法与引用完整性', group: 'static', status: 'pass', ms: 123, code: 0, tail: '✓ 全部通过', reds: [] }],
    skipped: [{ file: 'dsh-test.mjs', title: 'dsh 解析器', group: 'real', why: '必须有真实 ~/.dsh' }],
    summary: { total: 1, pass: 1, fail: 0, timeout: 0, error: 0 },
    ...(over.payload || {}),
  };
}
const writeReport = j => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(REPORT, JSON.stringify(j, null, 2)); };

try {
  fs.mkdirSync(profile, { recursive: true });
  real0 = realStamp();
  console.log('[0] 真机自检文件 ' + REAL + '：' + real0 + '（本测试只写 profile 里那份）');

  const child = await serve();
  try {
    const ver = await (await fetch('http://127.0.0.1:' + PORT + '/api/version')).json();
    ok('服务起来了，/api/version 给的是当前 build', typeof ver.build === 'string' && ver.build.length === 12, ver.build);

    console.log('\n[1] 结果文件的位置：跟着 HOME 走，不跟着代码目录走');
    const rev0 = await get();
    ok('报的就是数据目录里那份（不是仓库 test/ 下的隐藏文件）', rev0.j.file === REPORT, rev0.j.file);
    ok('那份文件此刻确实不存在 ⇒ ok:false（说明服务端读的就是这个位置）', rev0.j.ok === false);

    console.log('\n[2] 没跑过自检：要说「怎么跑」，不是空表也不是 500');
    const a = rev0;
    ok('HTTP 200（不是 500）', a.http === 200, String(a.http));
    ok('error 说的是「还没跑过」', /还没跑过/.test(a.j.error || ''), a.j.error);
    ok('hint 是能照着敲的那条命令', a.j.hint === 'node test/selftest.mjs', a.j.hint);
    ok('即使没结果，也带上当前服务的指纹（页面能解释「和哪版比对」）',
      a.j.server && a.j.server.build === ver.build && a.j.server.version === ver.version, JSON.stringify(a.j.server));

    console.log('\n[3] 有结果：字段原样透传，服务端不更名不丢弃');
    const sent = fakeReport({ payload: { customMarker: 'runner 自己加的字段' } });
    writeReport(sent);
    const b = await get();
    ok('ok=true', b.j.ok === true);
    ok('rows / skipped / groups 原样过来',
      JSON.stringify(b.j.rows) === JSON.stringify(sent.rows) &&
      JSON.stringify(b.j.skipped) === JSON.stringify(sent.skipped) &&
      JSON.stringify(b.j.groups) === JSON.stringify(sent.groups), JSON.stringify(b.j.rows));
    ok('summary / durationMs / v / env 原样', JSON.stringify(b.j.summary) === JSON.stringify(sent.summary)
      && b.j.durationMs === 4321 && b.j.v === 1 && b.j.env.node === process.version);
    ok('runner 自己加的字段也带得过来（透传，不是白名单拷贝）', b.j.customMarker === 'runner 自己加的字段', String(b.j.customMarker));
    ok('服务端添的字段没踩到 runner 的名字', b.j.self.build === sent.self.build && b.j.sameBuild === false);

    console.log('\n[4] 年龄与版本章');
    ok('ageMs 由服务端现算，约等于 90 秒', Math.abs(b.j.ageMs - 90000) < 5000, String(b.j.ageMs));
    ok('build 不同 ⇒ sameBuild=false', b.j.sameBuild === false);
    ok('parserRev 为 null ⇒ sameParserRev=false（旧结果不能冒充「口径没变」）', b.j.sameParserRev === false, String(b.j.sameParserRev));
    const rev = b.j.server.parserRev || null;
    ok('服务端把当前 parserRev 也报出来（页面要说明「和什么比对」）', !!rev && typeof rev === 'object');
    writeReport(fakeReport({ build: ver.build, parserRev: rev }));
    const c = await get();
    ok('build 相同 ⇒ sameBuild=true', c.j.sameBuild === true);
    ok('parserRev 逐项相等 ⇒ sameParserRev=true', c.j.sameParserRev === true);
    const shuffled = Object.keys(rev).reverse().reduce((o, k) => (o[k] = rev[k], o), {});
    writeReport(fakeReport({ build: ver.build, parserRev: shuffled }));
    ok('parserRev 只看值、不看键序', (await get()).j.sameParserRev === true);
    writeReport(fakeReport({ build: ver.build, parserRev: { ...rev, __added: 1 } }));
    ok('parserRev 多一个 kind 也算变了（新接一个解析器不该被当成没变）', (await get()).j.sameParserRev === false);
    writeReport(fakeReport({ build: 'not-mine', parserRev: rev }));
    const d = await get();
    ok('build 变了但口径没变：两个标记分开给（页面据此决定警告措辞）', d.j.sameBuild === false && d.j.sameParserRev === true);
    writeReport(fakeReport({ at: '不是个时间', build: ver.build }));
    const e0 = await get();
    ok('at 读不出时刻时年龄退到文件修改时间（不是一万年）', e0.j.ageMs >= 0 && e0.j.ageMs < 10000, String(e0.j.ageMs));

    console.log('\n[5] 文件读不动：说清楚是读不动，别装作没跑过');
    fs.writeFileSync(REPORT, '{"v":1,"rows": [ 坏掉的 JSON');
    const e1 = await get();
    ok('ok=false 且 HTTP 200', e1.j.ok === false && e1.http === 200);
    ok('error 区分于「还没跑过」', /读不动/.test(e1.j.error || ''), e1.j.error);
    ok('hint 仍然在（修好了还是敲那条）', e1.j.hint === 'node test/selftest.mjs');
    fs.rmSync(REPORT); fs.mkdirSync(REPORT, { recursive: true });
    const e2 = await get();
    ok('位置是个目录时也不 500（stat 抛的是 EISDIR，不在 ENOENT 名单里）', e2.http === 200 && e2.j.ok === false, e2.j.error);
    fs.rmdirSync(REPORT);

    console.log('\n[6] 首扫没完成时也该答话（接口不挂 whenReady）');
    // 新 profile 没有配置，ping 之后 300ms 才启动首扫；这里紧接着打接口。
    // 若挂了 whenReady，请求会排到首轮扫完，隔离 profile 下也就是几十毫秒量级 —— 所以这条是弱证，
    // 真正的护栏是路由那行注释 + 下面这条「不依赖 agentConfs」：空 profile 没有 agent，仍然有完整结果。
    writeReport(fakeReport({ build: ver.build }));
    const t0 = Date.now();
    const cold = await get();
    const dt = Date.now() - t0;
    ok('接口立刻返回（没排队等索引）', dt < 4000, dt + 'ms');
    ok('空 profile（一个 agent 都没配）也照样给出上次结果', cold.j.ok === true && cold.j.sameBuild === true);
    await stop(child);
  } finally {
    try { process.kill(child.pid); } catch {}
  }
} catch (e) {
  fail++;
  console.log('  ✗ 抛异常：' + e.stack);
} finally {
  ok('真机那份自检文件没被动过', realStamp() === real0, real0 + ' → ' + realStamp());
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ /api/selftest：位置跟 HOME、透传不改名、版本章与年龄算得对、没跑过和读不动分得开');
process.exit(fail ? 1 : 0);
