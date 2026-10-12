// `agentacta --doctor`（I2）的回归：一次体检要能**说出**这台机器上哪里不对，而且**只说不动手**。
//
// 为什么值得一个可重复跑的脚本：这条命令的整个卖点就是「把排障从问人变成跑一条命令」，所以它必须
// ①不撒谎（判据来源要与服务端真正用的那套一致，不能自己另编一套）、②不治病（跑完体检，被诊断的
// 状态一个字节都不该变 —— 否则「跑一下就好了」这件事永远说不清原因）。围绕这两条造的场景：
//   ① 每种问题各造一份 fixture：配置解析不了 / 根消失 / kind 认不出 / generic 规则坏 / 索引片坏 /
//      索引 rev 与当前代码不符 / 孤儿索引片 / .tmp 残留 / 旧单文件索引 / pid 残留；
//   ② 只读证明：配置里**故意**留着 loadConfig 一定会顺手写掉的东西（v1 老格式、缺 rulesHash、
//      老文件名的配置），跑完逐字节比对，且不许出现任何 .bak / 改名；
//   ③ 退出码：有问题 → 1、没问题 → 0（脚本要用它）；
//   ④ 服务在跑时能认出「就是这一版」（走真的端口探测，不信 pid 文件）。
//
//   node doctor-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
// 这份 fixture 要造「rev 对得上」的索引片，所以现取 PARSER_REV —— 别把数字写死：
// 任何 kind 的口径 bump（这次是 codearts 2→3）都会把写死的值变成假红，而红的原因不在被测代码里。
import { PARSER_REV } from '../parsers/shared.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14616;

const work = path.join(os.tmpdir(), 'al-doctor-' + Date.now());
const profile = path.join(work, 'profile');
const dataDir = path.join(profile, '.agent-acta');
const logsDir = path.join(work, 'codearts-logs');
const goneDir = path.join(work, 'nowhere');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
// 一份真的 codearts 日志：索引片那条断言要拿它的 {mtime,size} 当「对得上」的材料，
// 另外在一轮结束那行（turn complete）之后解析器才会产出条目、才会把 kind 标脏落盘。
const logFp = path.join(logsDir, 'CodeArts Agent-1.log');
fs.writeFileSync(logFp, [
  '2026-09-19 10:00:00.000 [info] 【AgentCore question】partsInfo {"sessionID":"s-doc","model":{"modelID":"gpt-test"},"parts":[{"type":"text","text":"doctor 测试"}]}',
  '2026-09-19 10:00:05.000 [info] 【AgentCore updated tokens】 tokens:[],"input":100,"output":20,"reasoning":0,"cache":{"write":5,"read":10}',
  '2026-09-19 10:00:06.000 [info] 【AgentCore turn complete】',
].join('\n') + '\n');
const logSt = fs.statSync(logFp);

// 隔离 env：HERMES_HOME 是**用户级**环境变量（本机就有），光隔离 HOME/LOCALAPPDATA 拦不住它，
// 漏掉就会把真机上的 hermes 库算进这份隔离环境的体检结果（archive-test 里踩过一次）。
const envFor = prof => ({
  ...process.env, AGENT_LOG_PORT: String(PORT),
  USERPROFILE: prof, HOME: prof,
  APPDATA: path.join(prof, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(prof, 'AppData', 'Local'),
  HERMES_HOME: path.join(prof, 'hermes-home'),
});
const env = envFor(profile);
const runDoctor = (e = env) => spawnSync(process.execPath, [SERVER, '--doctor'], { env: e, encoding: 'utf8' });
const out = r => (r.stdout || '') + (r.stderr || '');
const has = (r, re) => re.test(out(r));
const line = (r, re) => ((out(r).split('\n').find(l => re.test(l)) || '（没有这一行）')).trim();
const sha = p => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } catch { return ''; } };

const writeConfig = agents => fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  v: 3, scanMs: 3000, idleExitMs: 0, agents,
}, null, 2));

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

try {
  // ================= A. 每种问题各造一份，看它是不是都说了出来 =================
  console.log('\n[1] 配置 / 解析器 / 索引 / pid 的问题都要点出来');
  writeConfig({
    codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' },
    ghost: { kind: 'codearts', sessions: goneDir, enabled: true, source: 'manual' },
    autoGone: { kind: 'claude', sessions: path.join(work, 'nowhere2'), enabled: true, source: 'auto' },
    weird: { kind: 'typo-kind', sessions: logsDir, enabled: true, source: 'manual' },
    ngeneric: { kind: 'generic-jsonl', sessions: logsDir, enabled: true, source: 'manual', rules: { turnOpen: {} } },
    offagent: { kind: 'codearts', sessions: logsDir, enabled: false, source: 'manual' },
  });
  const idx = path.join(dataDir, 'index');
  fs.mkdirSync(idx, { recursive: true });
  fs.writeFileSync(path.join(idx, 'codearts.json'), JSON.stringify({
    v: 2, rev: PARSER_REV.codearts, files: [[logFp, { kind: 'codearts', agent: 'codearts', m: logSt.mtimeMs, s: logSt.size }]],
  }));
  fs.writeFileSync(path.join(idx, 'claude.json'), JSON.stringify({ v: 2, rev: 999, files: [[logFp, { kind: 'claude', m: 1, s: 1 }]] }));
  fs.writeFileSync(path.join(idx, 'nosuchkind.json'), JSON.stringify({ v: 2, rev: 1, files: [] }));
  fs.writeFileSync(path.join(idx, 'jsonl.json'), '{ 这不是 JSON');
  fs.writeFileSync(path.join(idx, 'kimi.json.tmp'), '{}');
  fs.writeFileSync(path.join(dataDir, 'agent-log-index.json'), JSON.stringify({ v: 2, files: [] }));
  const pidFp = path.join(dataDir, 'server-' + PORT + '.pid');
  fs.writeFileSync(pidFp, '999999');
  // 老文件名的配置：loadConfig() 读到会把它**改名**成 config.json，体检绝不能碰它
  const legacyCfg = path.join(dataDir, 'agent-log-config.json');
  fs.writeFileSync(legacyCfg, JSON.stringify({ v: 3, agents: {} }));

  const rA = runDoctor();
  ok('配置可解析时报出 agent 个数', has(rA, /\[ok\]\s+配置：.*可解析（v3，6 个 agent）/), line(rA, /\[ok\]\s+配置/));
  ok('根不存在的**手工**项：说清「会一直留着」', has(rA, /\[warn\] agent ghost：根不存在：.*nonexistent|\[warn\] agent ghost：根不存在：[\s\S]*手工项会一直留着/), line(rA, /agent ghost/));
  ok('根不存在的 **auto** 项：说清「会自己摘掉」', has(rA, /agent autoGone：根不存在[\s\S]*?自己摘掉/), line(rA, /agent autoGone/));
  ok('kind 认不出：说它会按原子码式扫（静默处最要紧）', has(rA, /agent weird：kind=typo-kind 没有对应解析器/), line(rA, /agent weird/));
  ok('generic-jsonl 规则坏：报 fail 并点名是哪条 rule', has(rA, /\[fail\] agent ngeneric：generic-jsonl 的 rules 校验不过.*turnOpen/), line(rA, /agent ngeneric/));
  ok('enabled:false 只报 info（不是问题）', has(rA, /\[info\] agent offagent：已禁用/), line(rA, /agent offagent/));
  ok('索引片坏：报 fail 且说明「日志还在、只是重扫」', has(rA, /\[fail\] 索引 jsonl：jsonl\.json 解析失败[\s\S]*?全量重扫/), line(rA, /索引 jsonl/));
  ok('索引 rev 与当前代码不符：报出两个数字', has(rA, /\[warn\] 索引 claude：口径已变：索引记的是 rev=999，当前是 \d+/), line(rA, /索引 claude/));
  ok('孤儿索引片（当前版本不再落盘这个 kind）', has(rA, /\[warn\] 索引 nosuchkind：[\s\S]*?不再落盘索引/), line(rA, /索引 nosuchkind/));
  ok('.tmp 残留要点名（上次落盘被打断）', has(rA, /\[warn\] 索引：1 个 \.tmp 残留.*kimi\.json\.tmp/), line(rA, /\.tmp 残留/));
  ok('旧单文件索引要被提醒（会被迁成 .bak）', has(rA, /\[warn\] 索引：旧单文件索引 agent-log-index\.json 还在/), line(rA, /旧单文件索引/));
  ok('对得上的索引片报 ok、并给出文件数与体积', has(rA, /\[ok\]\s+索引 codearts：1 个文件状态 · [\d.]+ ?B/), line(rA, /索引 codearts/));
  ok('pid 文件残留（端口空闲时）', has(rA, /\[warn\] 服务：端口 14616 空闲，但 pid 文件还在（记着 pid 999999）/), line(rA, /\[warn\] 服务/));
  ok('页面文件检查：占位符 + /page/ 资源齐', has(rA, /\[ok\]\s+页面：主页面 \+ \d+ 个 \/page\/ 资源齐、占位符在/), line(rA, /页面/));
  ok('还没有归档时报还没归档（不是错误）', has(rA, /\[info\] 归档：还没有归档/), line(rA, /归档/));
  ok('有失败项时退出码为 1（脚本要用它）', rA.status === 1, 'exit=' + rA.status);
  // 两份 fail 来源：rules 坏掉的 ngeneric + 解析不了的 jsonl.json
  ok('末尾给一行结论（含「几项失败」）', has(rA, /体检结论：2 项失败、\d+ 项提醒/), line(rA, /体检结论/));

  // ================= B. 只读：跑完体检，被诊断的东西一个字节都不该变 =================
  console.log('\n[2] 只读证明：体检不许顺手改配置 / 索引');
  // 再往配置里埋两种 loadConfig 一定会写掉的痕迹，重跑一遍（A 段那次跑在它们之前）
  const cfgFp = path.join(dataDir, 'config.json');
  const before = JSON.parse(fs.readFileSync(cfgFp, 'utf8'));
  before.v = 1;                                        // v1：loadConfig 会就地迁成 v2 并 saveConfig
  before.agents.ngeneric.rulesHash = undefined;        // 缺 rulesHash：loadConfig 会算好并落盘
  fs.writeFileSync(cfgFp, JSON.stringify(before, null, 2));
  const cfgSha = sha(cfgFp), legacySha = sha(legacyCfg), idxSha = sha(path.join(idx, 'codearts.json'));
  const rB = runDoctor();
  ok('配置仍是 v1 老格式会被报出来（但只报不改）', has(rB, /\[warn\] 配置：还是 v1 老格式/), line(rB, /v1 老格式/));
  ok('config.json 逐字节未变（不调 loadConfig）', sha(cfgFp) === cfgSha);
  ok('老文件名的配置没被改名 / 没被动过', fs.existsSync(legacyCfg) && sha(legacyCfg) === legacySha);
  ok('索引片逐字节未变（不调 loadIndex）', sha(path.join(idx, 'codearts.json')) === idxSha);
  ok('旧单文件索引没被改名成 .bak', fs.existsSync(path.join(dataDir, 'agent-log-index.json')) && !fs.existsSync(path.join(dataDir, 'agent-log-index.json.bak')));

  // ================= C. 干净环境 + 服务在跑：认出「就是这一版」 =================
  console.log('\n[3] 干净的机器（还没跑过服务）不该报失败，服务在跑时要认得出这一版');
  const profile2 = path.join(work, 'profile2');
  const dataDir2 = path.join(profile2, '.agent-acta');
  fs.mkdirSync(dataDir2, { recursive: true });
  fs.writeFileSync(path.join(dataDir2, 'config.json'), JSON.stringify({
    v: 3, scanMs: 3000, idleExitMs: 0,
    agents: { codearts: { kind: 'codearts', sessions: logsDir, enabled: true, source: 'manual' } },
  }, null, 2));
  const env2 = envFor(profile2);
  const rC1 = runDoctor(env2);
  ok('干净环境退出码 0（只是「还没索引 / 还没归档」这类 info）', rC1.status === 0, 'exit=' + rC1.status);
  ok('干净环境说「还没归档」而不是报错', has(rC1, /\[info\] 归档：还没有归档/), line(rC1, /归档/));

  const log2 = fs.openSync(path.join(work, 'server.log'), 'w');
  const child = spawn(process.execPath, [SERVER], { env: env2, detached: true, stdio: ['ignore', log2, log2], windowsHide: true });
  child.unref();
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch('http://127.0.0.1:' + PORT + '/api/ping')).ok; } catch {} if (!up) await sleep(400); }
  ok('隔离实例起来了（后面的断言才有意义）', up);
  // 索引落盘走的是 5s 定时器（scheduleSave），等它真写出来再量 —— 不然量到的是「还没落过盘」那个分支
  const shard2 = path.join(dataDir2, 'index', 'codearts.json');
  for (let i = 0; i < 30 && !fs.existsSync(shard2); i++) await sleep(400);
  ok('服务把索引片写出来了（下面那条才有材料）', fs.existsSync(shard2));
  try {
    const rC2 = runDoctor(env2);
    ok('服务在跑时报「在跑 + 与本包一致」', has(rC2, /\[ok\]\s+服务：在跑 \d+\.\d+\.\d+ \([\da-f]+\)，与本包一致 · pid \d+/), line(rC2, /\[ok\]\s+服务/));
    ok('服务在跑时不再是「没在跑」', !has(rC2, /端口 14616 空闲/), line(rC2, /\[info\] 服务|\[warn\] 服务|\[fail\] 服务/));
    ok('退出码 0（服务在跑但一切都对）', rC2.status === 0, 'exit=' + rC2.status);
    ok('索引已经落盘 → 报的是片而不是「目录是空的」', has(rC2, /\[ok\]\s+索引 codearts：1 个文件状态/), line(rC2, /索引 codearts/));
  } finally {
    try { await fetch('http://127.0.0.1:' + PORT + '/api/shutdown', { method: 'POST' }); } catch {}
    await sleep(600);
    try { process.kill(child.pid); } catch {}
  }

  // ================= D. 连数据目录都没有：一条命令也不许把它建出来 =================
  console.log('\n[4] 从没跑过服务（连 ~/.agent-acta 都没有）：不建目录、不报失败');
  const profile3 = path.join(work, 'profile3');
  fs.mkdirSync(profile3, { recursive: true });
  const rD = runDoctor(envFor(profile3));
  ok('说「还没跑过服务」，且退出码 0', rD.status === 0 && has(rD, /\[info\] 数据目录：还没有 .*还没跑过服务/), line(rD, /数据目录/));
  ok('没创建数据目录（体检零副作用）', !fs.existsSync(path.join(profile3, '.agent-acta')));
  ok('也不报「配置不存在」这种吓人的话（还没生成而已）', !has(rD, /config\.json 不存在|解析失败/));
} finally {
  if (!fail) { try { fs.rmSync(work, { recursive: true, force: true }); } catch {} }
  else console.log('  （临时目录保留：' + work + '）');
}
console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ --doctor（I2）：问题都能说出来、且只说不动手 —— 只读与退出码两条不变式成立');
process.exit(fail ? 1 : 0);
