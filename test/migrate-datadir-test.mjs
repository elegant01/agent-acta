// 数据目录搬迁验收：老位置 → ~/.agent-acta/（v2.0.0，2026-09-18）
// 两条老位置都认：~/.agent-log/（1.9.0~1.x）与 ~/.atomcode/agent-log/（1.9.0 之前），越新越靠前。
//
//   node migrate-datadir-test.mjs                    # 新版 = 源码目录，旧版按 OLD_REV 从 git 取
//   node migrate-datadir-test.mjs <新版server.mjs>    # 测指定的那份（如装好的全局包）
//   OLD_SRC=<旧版server.mjs> node migrate-datadir-test.mjs
//
// 这次改动唯一**不可逆**的坏结局是：新目录里没有配置 → loadConfig 装载默认预置 → 首扫一 saveConfig
// 就把用户的 agent 列表 / traeKey / ctxWindows 顶掉，连他刻意删掉的 agent 都复活。所以每个用例最终
// 都落在同一个断言上：**搬完之后，新目录里的配置必须是老配置本身**。条目数守恒与索引字节不变
// 是第二组断言（索引没搬成功只会导致重扫，可接受，但必须看得出是「重扫」还是「丢数据」）。
//
// 隔离：临时 USERPROFILE（配置/索引全落在里面，真实数据一个字节不动）+ junction 指向真实 ~/.codex
// 拿一点真数据（否则「条目数守恒」这条断言在空数据上永远成立，等于没测）。
// ⚠️ 只换 USERPROFILE 不够：服务里 codearts 等是按 APPDATA / LOCALAPPDATA 找目录的，两个都要给。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { linkDir } from './lib/iso.mjs';

const NEW_SRC = path.resolve(process.argv[2] ||
  fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url)));
const HOOK_DIR = path.dirname(NEW_SRC);
const PORT = 14677;
const REAL = os.homedir();
const HOME = path.join(os.tmpdir(), 'agentlog-migrate-home');
// 2.0.0 起数据目录在 ~/.agent-acta，老位置有**两条**（越新越靠前）—— 这三个常量都要有：
//   OLD_DATA（1.9.0~1.x）是 A~F 用的「典型老机器」；LEGACY_OLD（1.9.0 之前）专给「跨代升级」用例。
const NEW_DATA = path.join(HOME, '.agent-acta');
const OLD_DATA = path.join(HOME, '.agent-log');                 // 1.9.0 ~ 1.x 的位置
const LEGACY_OLD = path.join(HOME, '.atomcode', 'agent-log');   // 1.9.0 之前的位置
const movedNote = dir => path.join(path.dirname(dir), path.basename(dir) + '-MOVED.txt');
const MOVED_NOTE = movedNote(OLD_DATA);
const CODEX_SRC = path.join(REAL, '.codex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, label, detail) => { if (!ok) failures++; console.log((ok ? '  ✓ ' : '  ✗ ') + label + (detail ? '  —— ' + detail : '')); };
const section = t => console.log('\n' + t);

// ---------------------------------------------------------------- 小工具
function listFiles(dir) {              // 目录下所有文件的相对路径（缺目录就是空）
  const out = [];
  const walk = (d, rel) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}
const canon = o => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v))
  ? Object.fromEntries(Object.keys(v).sort().map(kk => [kk, v[kk]])) : v);
const readJSON = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// ---------------------------------------------------------------- 造「老机器」现场
// 种子配置刻意带上**用户意图的三样东西**：手工加的 agent、traeKey、ctxWindows ——
// 默认预置里一样都没有，所以「配置被默认值顶掉」这件事一定能被测出来。
const TRAE_KEY = 'a1b2c3d4'.repeat(8);
function seedAgents() {
  return {
    atomcode: { kind: 'atomcode', sessions: path.join(HOME, '.atomcode', 'sessions'), traces: null, builtin: true, enabled: true, source: 'builtin' },
    codex: { kind: 'codex', sessions: path.join(HOME, '.codex', 'sessions'), traces: null, builtin: false, enabled: true, source: 'manual' },
    codearts: { kind: 'codearts', sessions: path.join(HOME, '.codearts-agent-x'), traces: null, builtin: false, enabled: true, source: 'manual' },
    trae: { kind: 'traedb', sessions: path.join(HOME, 'trae.db'), traces: null, builtin: false, enabled: true, source: 'manual', traeKey: TRAE_KEY },
  };
}
const seedCfgText = () => JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, ctxWindows: { 'kimi-k3': 262144 }, agents: seedAgents() }, null, 2);

function seedLegacyInto(dir, cfgName) {  // cfgName：'agent-log-config.json'（老名）或 'config.json'（新名）
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, cfgName), seedCfgText());
  // 「其余文件」：搬迁要照搬且**一律不清理**——索引、导出备份、pid、v2 单文件索引的孤本
  fs.mkdirSync(path.join(dir, 'index'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index', 'codex.json'), '{"v":2,"files":{}}');
  fs.writeFileSync(path.join(dir, 'agent-log-config.json.before-v3'), '{"v":2}');
  fs.writeFileSync(path.join(dir, 'agent-log-index.json.bak'), '{"v":2,"files":{}}');
  fs.writeFileSync(path.join(dir, 'server-' + PORT + '.pid'), '999999');
}
function linkCodex() {                   // 真数据（只读）：链接出去，让 codex 有几十条真条目
  const link = path.join(HOME, '.codex');
  // 链接建不起来（真目录不在 / 位置被占）就退成空目录：这一组测的是搬迁与配置，
  // codex 有没有数据不影响断言，不该因为链接失败整脚本红。
  if (!linkDir(CODEX_SRC, link).ok) fs.mkdirSync(link, { recursive: true });
}
function makeProfile(cfgName) {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  seedLegacyInto(OLD_DATA, cfgName);
  linkCodex();
}

// ---------------------------------------------------------------- 起停服务
let logFd = null;
const LOG = path.join(os.tmpdir(), 'agentlog-migrate-server.log');
function env() {
  return { ...process.env, USERPROFILE: HOME, HOME, AGENT_LOG_PORT: String(PORT),
           APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local') };
}
function spawnSrv(src, extraArgs = []) {
  if (logFd === null) logFd = fs.openSync(LOG, 'a');
  return spawn(process.execPath, [src, ...extraArgs], { env: env(), stdio: ['ignore', logFd, logFd], detached: true, windowsHide: true });
}
const U = 'http://127.0.0.1:' + PORT;
async function boot(src, waitMs = 4000) {
  const child = spawnSrv(src);
  child.unref();
  for (let i = 0; i < 400; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(waitMs);
  return U;
}
async function stop() { try { await fetch(U + '/api/shutdown', { method: 'POST' }); } catch {} await sleep(1000); }
async function waitDead(ms = 6000) {
  for (let i = 0; i < ms / 200; i++) { try { await fetch(U + '/api/ping'); } catch { return true; } await sleep(200); }
  return false;
}
const logText = () => { try { return fs.readFileSync(LOG, 'utf8'); } catch { return ''; } };
const logReset = () => { try { fs.rmSync(LOG, { force: true }); } catch {} logFd = null; };

// 旧版脚本＝**数据目录迁移那一步之前的最后一个提交**（本文件的用例 B/F 要的是「还在老路径写数据的服务」）。
// 不能再拿 `HEAD` 当旧版：迁移已经提交进仓库了，HEAD 里的服务自己就会搬家，两边都是新版就测不出东西。
// 所以钉死一个修订号（可用 OLD_REV / OLD_SRC 覆盖），并且整棵树按那个修订号解出来
// （解析器也用它那一版的 —— 否则老服务配新解析器，出问题说不清是谁的）。
// 这里要的是「还在 ~/.agent-log 写数据的服务」= 1.9.0 那一代（数据目录迁移之后、整体改名之前）。
// 2.0.0 改名提交一落地 HEAD 就不是它了，所以钉死修订号。
const OLD_REV = process.env.OLD_REV || 'ad2269c';   // = 2.0.0 改名提交的父提交（已拍平、还没改名）
function oldServerFile() {
  if (process.env.OLD_SRC) return process.env.OLD_SRC;
  const repo = HOOK_DIR;   // 拍平之后：源码目录就是仓库根（agent-acta/）
  const dir = path.join(os.tmpdir(), 'agentlog-old-hook');
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // 逐个文件从那个修订号里取出来（不用 git archive | tar：Node 在 Windows 上按 PATH 找不到
    // git-bash 的 /usr/bin/tar，实测会 ENOENT，白白跳过两个最要紧的用例）。
    // 前缀按那个修订号的布局自动判：拍平（2026-09-18 的 ad2269c）之后包就在仓库根，之前还套着
    // `agent-log-hook/` 那一层 —— 钉死的前缀会在换修订号时静默取到空清单，所以这里不写死。
    const all = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', OLD_REV],
      { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    const prefix = all.includes('agent-log-hook/agent-log-server.mjs') ? 'agent-log-hook/' : '';
    for (const f of all) {
      if (!f.startsWith(prefix)) continue;
      const rel = f.slice(prefix.length);
      if (!rel) continue;
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, execFileSync('git', ['-C', repo, 'show', OLD_REV + ':' + f], { maxBuffer: 128 * 1024 * 1024 }));
    }
    return path.join(dir, 'agent-log-server.mjs');
  } catch (e) {
    console.log('  （拿不到旧版脚本，会跳过依赖它的用例：' + String(e.message).split('\n')[0] + '）');
    return null;
  }
}

// ---------------------------------------------------------------- 断言组
function assertMigrated(cfgText, label) {          // 搬迁成功时**必须**成立的一组
  const cfg = readJSON(path.join(NEW_DATA, 'config.json'));
  check(!!cfg, label + '：新目录里有 config.json');
  check(!!cfg && canon(cfg) === canon(JSON.parse(cfgText)), label + '：配置内容与老配置等价（逐键比对）');
  check(!!cfg && cfg.agents && cfg.agents.codearts && cfg.agents.trae && cfg.agents.trae.traeKey === TRAE_KEY,
    label + '：手工 agent 与 traeKey 都在（不是默认预置）');
  check(!!cfg && cfg.ctxWindows && cfg.ctxWindows['kimi-k3'] === 262144, label + '：ctxWindows 没丢');
  check(fs.existsSync(MOVED_NOTE), label + '：旧位置留了 MOVED 说明（同级文件，不重建数据目录）');
  check(!fs.existsSync(path.join(OLD_DATA, 'agent-log-config.json')) && !fs.existsSync(path.join(OLD_DATA, 'config.json')),
    label + '：老配置已不在旧位置（是搬、不是复制两份）');
}

// ---------------------------------------------------------------- 用例
const OLD_SRC = oldServerFile();
logReset();

// A. 三个只读开关必须零副作用
section('A. --help / --version / --where 零副作用（不建新目录、不动老目录）');
makeProfile('agent-log-config.json');
const legacyBefore = listFiles(OLD_DATA);
for (const flag of ['--help', '--version', '--where']) {
  const r = spawnSync(process.execPath, [NEW_SRC, flag], { env: env(), encoding: 'utf8' });
  check(r.status === 0, flag + ' 正常退出', 'status=' + r.status);
}
check(!fs.existsSync(NEW_DATA), '新目录仍不存在', NEW_DATA);
check(listFiles(OLD_DATA).join('|') === legacyBefore.join('|'), '老目录文件清单未变');

// B. 主路径：老版本扫出真索引 → 新版本启动时自动搬迁
section('B. 主路径：老数据（含真索引）→ 自动搬迁');
if (OLD_SRC) {
  makeProfile('config.json');
  const baselineLog = path.join(os.tmpdir(), 'agentlog-baseline.log');
  // 基线用旧版跑一遍，让它写出真索引（和真条目数）
  const child = spawn(process.execPath, [OLD_SRC], { env: env(), stdio: ['ignore',
    fs.openSync(baselineLog, 'w'), fs.openSync(baselineLog, 'a')], detached: true, windowsHide: true });
  child.unref();
  for (let i = 0; i < 400; i++) { try { if ((await fetch(U + '/api/ping')).ok) break; } catch {} await sleep(20); }
  await sleep(5000);
  const before = await (await fetch(U + '/api/snapshot?limit=1')).json();
  await stop();
  await waitDead();
  const baseline = fs.readFileSync(baselineLog, 'utf8');
  check(before.total > 0, '基线：旧版扫到了条目', 'total=' + before.total);
  check(fs.existsSync(path.join(OLD_DATA, 'index', 'codex.json')), '基线：索引分片已落在老目录（旧版写的是老文件名）');
  const idxFiles = listFiles(path.join(OLD_DATA, 'index'));
  const cfgText = fs.readFileSync(path.join(OLD_DATA, 'config.json'), 'utf8');

  logReset();
  await boot(NEW_SRC);
  const after = await (await fetch(U + '/api/snapshot?limit=1')).json();
  assertMigrated(cfgText, 'B');
  check(after.total === before.total, 'B：条目数守恒（搬迁不丢条目）', before.total + ' -> ' + after.total);
  const idxAfter = listFiles(path.join(NEW_DATA, 'index'));
  check(idxAfter.join('|') === idxFiles.join('|'), 'B：索引分片整批搬过来', idxFiles.join(',') + ' -> ' + idxAfter.join(','));
  const log = logText();
  check(/\[index\] loaded \d+ states/.test(log), 'B：索引被**读取**而不是重扫（日志里有 [index] loaded N states）',
    (log.match(/\[index\] loaded [\d]+ states/) || ['（没有这行）'])[0]);
  check(!/\[discover\] removed/.test(log), 'B：没有 agent 被误摘');
  await stop();
  await waitDead();
} else {
  console.log('  （旧版脚本不可用，跳过：这条测的是「升级路径」，需要两个版本对照）');
}

// C. 新目录是**空目录**（最危险的一种：看着像已经搬过）
section('C. 新目录存在但没有配置 → 必须合并搬配置（不许用默认值起服务）');
makeProfile('agent-log-config.json');
const cfgTextC = fs.readFileSync(path.join(OLD_DATA, 'agent-log-config.json'), 'utf8');
fs.mkdirSync(path.join(NEW_DATA, 'index'), { recursive: true });              // 空目录（但里面已经有个别的文件）
fs.writeFileSync(path.join(NEW_DATA, 'index', 'other.json'), '{"keep":1}');   // 顺带测：不覆盖已有文件
await boot(NEW_SRC);
assertMigrated(cfgTextC, 'C');
check(readJSON(path.join(NEW_DATA, 'index', 'other.json'))?.keep === 1, 'C：新目录里已有的文件没被覆盖');
await stop();
await waitDead();

// D. 新目录已有真配置 → 直接返回，旧目录一动不动
section('D. 新目录已有配置 → 幂等，不覆盖、不动老目录');
makeProfile('agent-log-config.json');
const legacyFilesD = listFiles(OLD_DATA);
fs.mkdirSync(NEW_DATA, { recursive: true });
const newCfgD = JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents: { codex: { kind: 'codex', sessions: path.join(HOME, '.codex', 'sessions'), traces: null, builtin: false, enabled: true, source: 'manual' } } }, null, 2);
fs.writeFileSync(path.join(NEW_DATA, 'config.json'), newCfgD);
await boot(NEW_SRC);
check(fs.readFileSync(path.join(NEW_DATA, 'config.json'), 'utf8') === newCfgD, 'D：新配置一个字节没动');
check(listFiles(OLD_DATA).join('|') === legacyFilesD.join('|'), 'D：老目录文件清单未变');
check(!fs.existsSync(MOVED_NOTE), 'D：没搬迁就不留说明文件');
await stop();
await waitDead();

// E. 老目录里的配置已经是**新文件名**
section('E. 老配置叫 config.json → 照样搬');
makeProfile('config.json');
const cfgTextE = fs.readFileSync(path.join(OLD_DATA, 'config.json'), 'utf8');
await boot(NEW_SRC);
assertMigrated(cfgTextE, 'E');
await stop();
await waitDead();

// F. 端口被占（旧版实例在跑）→ 本轮不搬；它退出后 --ensure 才搬
section('F. 旧实例在跑时不许搬（搬了会被它下次落盘重建出旧目录）');
if (OLD_SRC) {
  makeProfile('config.json');
  const cfgTextF = fs.readFileSync(path.join(OLD_DATA, 'config.json'), 'utf8');
  const legacyFilesF = listFiles(OLD_DATA);
  await boot(OLD_SRC, 3000);                                  // 旧版实例占住端口
  const dup = spawnSrv(NEW_SRC);                              // 新版直接起（会撞 EADDRINUSE）
  await sleep(3000);
  // 注意：新目录本身会被启动路径上那句 mkdirSync 建出来（端口占不占用都会），这不是问题 ——
  // 要盯的是**里面有没有东西**：没搬就得是空的，尤其不能有一份默认配置（那才是不可逆的那种坏）。
  check(!fs.existsSync(path.join(NEW_DATA, 'config.json')), 'F：端口被占时新版没搬（新目录里没有配置）');
  check(listFiles(NEW_DATA).length === 0, 'F：撞端口退出的那一版没往新目录里写任何东西');
  check(listFiles(OLD_DATA).join('|') === legacyFilesF.join('|'), 'F：老目录一个文件没少');
  try { dup.kill(); } catch {}
  await stop();                                              // 停掉旧实例
  await waitDead();
  // 走真实升级路径：--ensure（先换班、再由子进程搬）
  const ens = spawnSync(process.execPath, [NEW_SRC, '--ensure'], { env: env(), encoding: 'utf8' });
  check(ens.status === 0, 'F：--ensure 正常退出', 'status=' + ens.status);
  for (let i = 0; i < 100; i++) { if (fs.existsSync(path.join(NEW_DATA, 'config.json'))) break; await sleep(300); }
  assertMigrated(cfgTextF, 'F');
  check(!fs.existsSync(path.join(OLD_DATA, 'index')) || listFiles(path.join(OLD_DATA, 'index')).length === 0,
    'F：老目录里的索引也搬走了');
  await stop();
  await waitDead();
} else {
  console.log('  （旧版脚本不可用，跳过）');
}

// G. 跨卷：老目录在**另一块卷**上 → rename 必失败（EXDEV），走「拷贝 + 读回校验」回退
//
// 这一组原先写死 `D:\`（Windows 专属），换到 mac/Linux 就直接跳过 —— 而「跨卷回退」恰恰是
// 换机器/换盘时最该被测到的一条。改成先找一块**真的与家目录不同设备**的卷：win32 试 D:/E:/F:，
// POSIX 试 /Volumes、/media、/mnt 下的挂载点。用 st.dev 比对而不是看路径长相 ——
// mac 上 `/Volumes/Macintosh HD` 只是根的软链，按名字认会把「同卷」当成跨卷，这条用例就会假红。
function otherVolume() {
  const cands = process.platform === 'win32'
    ? ['D:\\', 'E:\\', 'F:\\']
    : ['/Volumes', '/media', '/mnt'].flatMap(root => {
      try { return fs.readdirSync(root).map(n => path.join(root, n)); } catch { return []; }
    });
  let homeDev = null;
  try { homeDev = fs.statSync(os.homedir()).dev; } catch {}
  for (const p of cands) {
    try { const st = fs.statSync(p); if (st.isDirectory() && homeDev != null && st.dev !== homeDev) return p; } catch {}
  }
  return null;
}
const OTHER_VOL = otherVolume();
section('G. 跨卷搬迁（老目录在 ' + (OTHER_VOL || '另一块卷') + '，新目录在家目录那卷）→ 拷贝回退也要搬对');
if (OTHER_VOL) {
  const XDIR = path.join(OTHER_VOL, 'agentlog-migrate-xdrive');
  const OTHER_ATOMCODE = path.join(XDIR, '.atomcode');
  const OTHER_DATA = path.join(OTHER_ATOMCODE, 'agent-log');
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.rmSync(XDIR, { recursive: true, force: true });
  seedLegacyInto(OTHER_DATA, 'agent-log-config.json');
  linkCodex();
  const r = linkDir(OTHER_ATOMCODE, path.join(HOME, '.atomcode'));
  check(r.ok, 'G：链接建好了（HOME/.atomcode -> ' + OTHER_VOL + '）', r.error || '');
  const cfgTextG = fs.readFileSync(path.join(OTHER_DATA, 'agent-log-config.json'), 'utf8');
  const legacyFilesG = listFiles(OTHER_DATA);
  await boot(NEW_SRC);
  const cfg = readJSON(path.join(NEW_DATA, 'config.json'));
  check(!!cfg, 'G：跨卷也把 config.json 搬到了新目录');
  check(!!cfg && canon(cfg) === canon(JSON.parse(cfgTextG)), 'G：配置内容与老配置等价');
  check(listFiles(path.join(NEW_DATA, 'index')).includes('codex.json'), 'G：索引也拷过来了');
  check(listFiles(OTHER_DATA).join('|') === legacyFilesG.join('|'), 'G：拷贝回退时老目录**一个文件不删**（这是 copy 而非 rename）');
  check(fs.existsSync(path.join(OTHER_ATOMCODE, 'agent-log-MOVED.txt')), 'G：旧位置照样留了说明');
  await stop();
  await waitDead();
  fs.rmSync(XDIR, { recursive: true, force: true });
} else {
  console.log('  （本机没有第二块卷 —— win32 试 D:/E:/F:，mac/Linux 试 /Volumes、/media、/mnt —— 跳过跨卷用例）');
}

// H. 跨代升级：机器上从没装过 1.9.0，数据还躺在 ~/.atomcode/agent-log → 一步搬到 ~/.agent-acta
section('H. 跨代升级：只有 ~/.atomcode/agent-log 有配置（没有 ~/.agent-log）');
{
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  seedLegacyInto(LEGACY_OLD, 'agent-log-config.json');
  linkCodex();
  const cfgTextH = fs.readFileSync(path.join(LEGACY_OLD, 'agent-log-config.json'), 'utf8');
  await boot(NEW_SRC);
  const cfg = readJSON(path.join(NEW_DATA, 'config.json'));
  check(!!cfg && canon(cfg) === canon(JSON.parse(cfgTextH)), 'H：跨两代也照样搬到 ~/.agent-acta（配置等价）');
  check(fs.existsSync(movedNote(LEGACY_OLD)), 'H：说明留在那一侧的旧位置（~/.atomcode/agent-log-MOVED.txt）');
  check(!fs.existsSync(movedNote(OLD_DATA)), 'H：另一条 legacy 没参与，就别在它那儿留说明');
  await stop();
  await waitDead();
}

// I. 两条 legacy 同时存在 → 取「新的那份配置」，老的那条一个字节不动（红线②）
section('I. 两条老位置同时有配置 → 取 1.9.0 那份（~/.agent-log），不动更老的');
{
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  seedLegacyInto(OLD_DATA, 'config.json');
  seedLegacyInto(LEGACY_OLD, 'agent-log-config.json');
  fs.writeFileSync(path.join(LEGACY_OLD, 'config.json'), JSON.stringify({ v: 3, scanMs: 0, idleExitMs: 0, agents: { ancient: { kind: 'codex', sessions: path.join(HOME, '.codex', 'sessions'), traces: null, builtin: false, enabled: true, source: 'manual' } } }, null, 2));
  linkCodex();
  const newerCfg = fs.readFileSync(path.join(OLD_DATA, 'config.json'), 'utf8');
  const olderFiles = listFiles(LEGACY_OLD);
  await boot(NEW_SRC);
  const cfg = readJSON(path.join(NEW_DATA, 'config.json'));
  check(!!cfg && canon(cfg) === canon(JSON.parse(newerCfg)), 'I：搬的是 ~/.agent-log 那份（较新的）');
  check(!!cfg && !!cfg.agents.codearts, 'I：搬来的是用户意图（手工 agent 都在），不是那条老配置');
  check(!(cfg && cfg.agents.ancient), 'I：更老那条的 agent 没被混进来');
  check(listFiles(LEGACY_OLD).join('|') === olderFiles.join('|'), 'I：更老那条旧位置一个文件没少');
  await stop();
  await waitDead();
}

console.log('\n' + (failures ? '✗ 失败 ' + failures + ' 项' : '✓ 全部通过'));
process.exit(failures ? 1 : 0);
