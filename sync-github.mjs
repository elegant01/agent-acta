#!/usr/bin/env node
// ---------------- 公开镜像同步（本文件只在开发侧，不进发版件） ----------------
// 把「发版件里那份内容」推到公开仓库，一条命令：
//
//   node sync-github.mjs                 # 同步 HEAD
//   node sync-github.mjs --ref v2.14.7   # 同步某个 tag 那一版
//   node sync-github.mjs --dry-run       # 只打印要推什么，不动远端
//
// 三条设计约束（都是被这个仓库的实际形状逼出来的，不是偏好）：
//   1) **镜像是一个独立 clone，不是本仓库的第二个 push 地址**。tag 名在单个 .git 里全局唯一，
//      公开侧要能按 tag 装（`git+https://…#vX.Y.Z`），而把内部仓库那个同名 tag 推到公开库
//      就等于把整条内部历史（含开发文档的每一个修订）一起抬上去。所以两边历史永不相干，
//      公开侧自己长一条「一次发版一个提交」的链。
//   2) **程序内容基准 = npm pack 的产物**，不是工作树：公开侧的程序文件永远不比 npm 上那份多一个字节，
//      「哪些程序文件算有用」也不用在这里维护第二份名单（package.json 的 files 是唯一口径）。
//      `website/` 与 `.github/` 是公开仓库自己的展示和自动化资产，独立维护，不进 npm 包。
//      打包走 `git worktree --detach`，所以未提交的改动不会混进来。
//   3) **推之前先自证开发文档没跟过去**（下面那份名单），命中就退出码 1、什么都不推。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM = 'https://github.com/elegant01/agent-acta';
const MIRROR = process.env.AACTA_MIRROR || path.join(REPO, '..', '.gh-mirror');   // 仓库外的同级目录，不进本仓库
const BRANCH = 'main';
// 只该存在于内部仓库的那几份（都不在 package.json 的 files 里，正常永远命中不了）
const FORBIDDEN = ['HANDOFF-NEXT.md', 'DSH-PLUGIN-PLAN.md', 'DSH-PLUGIN-REVIEW.md', 'claude-step.md'];
const DRY = process.argv.includes('--dry-run');
const argAt = k => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
const REV = argAt('--ref') || 'HEAD';

const run = (cwd, ...a) => execFileSync(a[0], a.slice(1), { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// 调 npm 不能直接 spawn `npm.cmd`：Node 因为 CVE-2024-27980 对 .cmd/.bat 一律 EINVAL（除非 shell:true，
// 而那要把参数拼进字符串，路径带空格就散架）。随 Node 一起装的那个 js 入口才是稳的调法。
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const runNpm = (cwd, ...a) => fs.existsSync(NPM_CLI)
  ? run(cwd, process.execPath, NPM_CLI, ...a)
  : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', a, { cwd, encoding: 'utf8', shell: true });

// ---- ① 从指定修订打一份包（worktree：不吃未提交内容） ----
const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'aacta-wt-'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'aacta-pack-'));
try {
  run(REPO, 'git', 'worktree', 'add', '--detach', wt, REV);
  const name = runNpm(wt, 'pack', '--pack-destination', out).trim().split(/\r?\n/).pop();
  // 解包传**相对文件名**而不是绝对路径：Git Bash 那套 tar 会把 `C:\…` 里的冒号当成「远程主机:」，
  // 报 Cannot connect to C: resolve failed（GNU tar 的 host:path 语义）。cwd 定在 out 就绕开了。
  run(out, 'tar', '-xzf', name);
} finally {
  run(REPO, 'git', 'worktree', 'remove', '--force', wt);
}
const srcRoot = path.join(out, 'package');
const files = fs.readdirSync(srcRoot);
const version = JSON.parse(fs.readFileSync(path.join(srcRoot, 'package.json'), 'utf8')).version;

// ---- ② 自证：开发文档没跟过来，且该有的都在 ----
{
  const bad = FORBIDDEN.filter(n => files.includes(n));
  if (bad.length) { console.error('✗ 发版件里出现了开发文档：' + bad.join(' ') + ' —— 先修 package.json 的 files'); process.exit(1); }
  for (const need of ['LICENSE', 'README.md', 'package.json']) {
    if (!files.includes(need)) { console.error('✗ 发版件缺 ' + need + '，公开侧不该长这样'); process.exit(1); }
  }
}
console.log('镜像内容 = 发版件 @' + REV + '（' + version + '）：' + files.join(' '));

// ---- ③ 镜像 clone：没有就建，有就增量 ----
if (!fs.existsSync(path.join(MIRROR, '.git'))) {
  fs.mkdirSync(MIRROR, { recursive: true });
  run(MIRROR, 'git', 'init', '-b', BRANCH);
  run(MIRROR, 'git', 'remote', 'add', 'origin', UPSTREAM);
  for (const k of ['user.name', 'user.email']) {
    run(MIRROR, 'git', 'config', k, execFileSync('git', ['config', k], { cwd: REPO, encoding: 'utf8' }).trim());
  }
}
const mir = (...a) => run(MIRROR, ...a);
let onBranch = false;
try { onBranch = !!mir('git', 'rev-parse', '--verify', BRANCH).trim(); } catch {}
let hasRemote = false;
try { hasRemote = !!mir('git', 'ls-remote', '--heads', 'origin').trim(); } catch {}
if (hasRemote) mir('git', 'fetch', '--tags', 'origin');
if (onBranch) mir('git', 'checkout', BRANCH);
else if (hasRemote) mir('git', 'checkout', '-B', BRANCH, 'origin/' + BRANCH);
// 镜像 clone 落后于远端时先对齐，否则新提交会 non-fast-forward 推不上去。
// 这里的内容全部由发版件重建，reset 不会丢人写的东西。
if (hasRemote) mir('git', 'reset', '--hard', 'origin/' + BRANCH);
// 工作树里的程序文件整份换成发版件；网站是公开仓库的独立资产，发版时保留。
for (const n of fs.readdirSync(MIRROR)) {
  if (n === '.git' || n === '.gitignore' || n === 'website') continue;
  fs.rmSync(path.join(MIRROR, n), { recursive: true, force: true });
}
for (const n of files) fs.cpSync(path.join(srcRoot, n), path.join(MIRROR, n), { recursive: true });
// 发版件里没有 CI：镜像的 Release → Actions（OIDC 发 npmjs）靠开发仓这份 workflow，必须单独带过去
//（上面的清空步骤会把它删掉，所以放在覆盖之后）。
if (fs.existsSync(path.join(REPO, '.github'))) fs.cpSync(path.join(REPO, '.github'), path.join(MIRROR, '.github'), { recursive: true });
if (!fs.existsSync(path.join(MIRROR, '.gitignore'))) fs.writeFileSync(path.join(MIRROR, '.gitignore'), 'node_modules/\n');

const dirty = mir('git', 'status', '--porcelain').trim();
const tag = 'v' + version;
if (!dirty) console.log('公开侧已经是这一版，没什么可推');
else {
  mir('git', 'add', '-A');
  mir('git', 'commit', '-m', 'open mirror ' + version + '（= npm @yxzpro/agent-acta@' + version + ' 的包内容）');
  try { mir('git', 'rev-parse', '-q', '--verify', 'refs/tags/' + tag); console.log('⚠ tag ' + tag + ' 公开侧已存在，不重打'); }
  catch { mir('git', 'tag', tag); }
  console.log('本地已建 ' + mir('git', 'rev-parse', '--short', 'HEAD').trim() + ' · tag ' + tag);
}
if (DRY) { console.log('--dry-run：没推任何东西'); process.exit(0); }

// ---- ④ 推分支 + tag（镜像 clone 里只有它自己那套 tag，抬不走内部历史） ----
try { console.log(mir('git', 'push', '-u', 'origin', BRANCH).trim() || '（分支无变化）'); }
catch (e) { console.error('✗ 分支没推上：' + (e.stderr || e.message)); process.exit(1); }
try { console.log(mir('git', 'push', 'origin', '--tags').trim() || '（tag 无变化）'); }
catch (e) { console.error('⚠ 分支推上了，但 tag 没推上：' + (e.stderr || e.message)); process.exit(1); }
console.log('✓ 已同步到 ' + UPSTREAM);
fs.rmSync(out, { recursive: true, force: true });
