// Kimi 桌面版落盘探测：把本机跟 kimi/moonshot 沾边的目录全找出来，打印**结构**与**文件格式**。
//
//   node kimi-desktop-probe.mjs            # 只打印结构 + schema（不带内容）
//   node kimi-desktop-probe.mjs --sample   # 额外打印每个 jsonl/json 的首行**摘要**（截断）
//
// ⚠️ 现状（2026-09-16）：**Windows 上已经探明并接入了**，服务端现在自己会找 —— 桌面版是
// kimi-code 套了个壳（`runtime.agentKernel = kimi-code`），会话落在
// `<shareDir>/…/runtime/kimi-code/home/sessions/…`，格式与 `~/.kimi-code` 完全同源。
// 所以这个脚本**不再是接入的前置条件**，留着是为了两件事：
//   1. mac / Linux / 鸿蒙 PC 上 `daimon-storage.json` 的位置与系统约定不同，那几台机器上跑一次
//      就能确认路径对不对（服务端的平台分支逻辑同一套，但只实测过 Windows）；
//   2. 桌面版哪天换了落盘结构，重新采一次样本比对着猜快。
//
// 它不是服务的一部分，只是个开发工具 —— 默认**不读文件内容**（那目录里有明文 API key，
// 见 README 里那段提醒）。
//
// 默认**不打印文件内容**：桌面版目录里可能有完整会话正文与 system prompt，没必要为了写解析器
// 把它们捞出来。要写解析器只需要知道「有哪些文件、每行长什么样（字段名与类型）」，够用了。
// --sample 才会打首行摘要，且截断 —— 贴给我之前自己扫一眼。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SAMPLE = process.argv.includes('--sample');
const HOME = os.homedir();
const MAX_DEPTH = 4;
const MAX_ENTRIES = 40;          // 每个目录最多列这么多项，多的写「… 还有 N 项」
const DB_RE = /\.(db|sqlite|sqlite3|vscdb)$/i;

// 候选根：既枚举已知名字，也把 HOME / APPDATA / LOCALAPPDATA 扫一遍按名字过滤 ——
// 真名可能跟网上说的不一样（kimi-desktop / KimiDesktop / kimi-work…），别只试已知的那几个。
// 已经接进来的两个 CLI 变体：它们不是这次的探测目标，展开只会把桌面版那几行淹掉
const DONE = new Set([path.join(HOME, '.kimi-code'), path.join(HOME, '.kimi')]);

// 要扫的父目录，按平台列全 —— 与服务端 basesFor() 同一套约定（win/mac/linux/鸿蒙 PC 都走这里）。
// 脚本要能在别的平台上直接用（同事的 mac / Linux 机器），所以不能只写 Windows 那几个。
const SCAN_DIRS = [];
{
  const add = (p, why) => { if (p && fs.existsSync(p)) SCAN_DIRS.push({ p, why }); };
  add(HOME, '用户目录');
  if (process.platform === 'win32') {
    add(process.env.APPDATA, '%APPDATA%');
    add(process.env.LOCALAPPDATA, '%LOCALAPPDATA%');
  } else if (process.platform === 'darwin') {
    add(path.join(HOME, 'Library', 'Application Support'), '~/Library/Application Support');
    add(path.join(HOME, '.config'), '~/.config');
  } else { // linux / ohos(HarmonyOS) / 其他 POSIX
    add(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'XDG_CONFIG_HOME');
    add(path.join(HOME, '.local', 'share'), '~/.local/share');
  }
}
const roots = [];
const push = (p, why) => { if (p && fs.existsSync(p) && !roots.some(r => r.p === p) && !DONE.has(p)) roots.push({ p, why }); };
for (const { p: base, why } of SCAN_DIRS) {
  let names; try { names = fs.readdirSync(base); } catch { continue; }
  for (const n of names) {
    if (!/kimi|moonshot/i.test(n)) continue;
    push(path.join(base, n), why + ' 下名字含 kimi/moonshot');
  }
  // 已知的几个名字也点名找一遍（万一大小写/前后缀不一样，或者中文/空格名没被上面的正则覆盖）
  for (const n of ['kimi-desktop', 'KimiDesktop', 'kimi', 'kimi-work', 'kimi-webbridge', 'kimi-desktop-updater']) {
    push(path.join(base, n), why + ' 候选名');
  }
}

const kb = n => n < 1024 ? n + 'B' : n < 1024 * 1024 ? (n / 1024).toFixed(1) + 'K' : (n / 1048576).toFixed(1) + 'M';
const head = (p, n) => { try { const fd = fs.openSync(p, 'r'); const b = Buffer.alloc(n); const r = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd); return b.toString('utf8', 0, r); } catch { return ''; } };

// 只看结构，不看内容：给一个文件报「它是什么格式」+（jsonl）字段名与事件类型分布
function describeFile(p) {
  const st = fs.statSync(p);
  const ext = path.extname(p).toLowerCase();
  const out = { size: kb(st.size) };
  if (DB_RE.test(p)) { out.kind = 'sqlite 数据库（零依赖下读不了，先记着）'; return out; }
  if (ext === '.jsonl') {
    const lines = head(p, SAMPLE ? 200000 : 80000).split('\n').filter(Boolean);
    const types = new Map();
    let keys = null;
    for (const line of lines.slice(0, 400)) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (!keys) keys = Object.keys(j);
      const t = j.type ?? j.event ?? j.role ?? '(无 type 字段)';
      types.set(String(t), (types.get(String(t)) || 0) + 1);
    }
    out.kind = 'jsonl';
    out.首行顶层字段 = keys ? keys.join(', ') : '(解析不出)';
    out.事件类型分布 = [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => k + '×' + v).join('  ');
    if (SAMPLE) out.样本行 = (lines.find(Boolean) || '').slice(0, 400);
  } else if (ext === '.json') {
    let j = null; try { j = JSON.parse(head(p, 200000)); } catch {}
    out.kind = 'json';
    out.顶层字段 = j ? (Array.isArray(j) ? '数组，长度 ' + j.length : Object.keys(j).join(', ')) : '(解析不出)';
    if (SAMPLE && j) out.样本 = JSON.stringify(j).slice(0, 400);
  } else if (/\.(log|txt)$/i.test(p)) {
    const t = head(p, 20000);
    out.kind = '文本日志';
    out.行数约 = t.split('\n').length;
    out.前几行的样貌 = t.split('\n').slice(0, 3).map(l => l.slice(0, 90)).join(' ／ ');
  } else { out.kind = ext || '(无扩展名)'; }
  return out;
}

function walk(dir, depth, lines, prefix) {
  let names; try { names = fs.readdirSync(dir); } catch { lines.push(prefix + '(读不了)'); return; }
  const shown = names.slice(0, MAX_ENTRIES);
  for (const n of shown) {
    const p = path.join(dir, n);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      lines.push(prefix + n + '/');
      if (depth < MAX_DEPTH) walk(p, depth + 1, lines, prefix + '  ');
      else lines.push(prefix + '  …（到深度上限，没往下走）');
    } else {
      const d = describeFile(p);
      lines.push(prefix + n + '  [' + d.kind + ', ' + d.size + ']');
      for (const k of Object.keys(d)) if (k !== 'kind' && k !== 'size') lines.push(prefix + '    ' + k + '：' + d[k]);
    }
  }
  if (names.length > shown.length) lines.push(prefix + '… 还有 ' + (names.length - shown.length) + ' 项');
}

console.log('Kimi 桌面版落盘探测' + (SAMPLE ? '（含首行摘要）' : '（只看结构，不含内容）'));
console.log('平台 ' + process.platform + '，用户目录 ' + HOME);
const done = [...DONE].filter(p => fs.existsSync(p));
console.log('已接入、本次跳过展开的：' + (done.length ? done.join('、') : '（无）') + '\n');

if (!roots.length) {
  console.log('没找到任何跟 kimi/moonshot 沾边的目录。');
  console.log('· 桌面版还没装？先装 + 开一次（聊一句、跑一次 Agent 会话更容易落盘），再跑这个脚本。');
  console.log('· 已经装了？把下面这几行的目录列表发我，看看它到底叫什么名字：');
  for (const base of [HOME, process.env.APPDATA, process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const names = (() => { try { return fs.readdirSync(base); } catch { return []; } })();
    console.log('  ' + base + ' 共 ' + names.length + ' 项，前 30：' + names.slice(0, 30).join(' '));
  }
  process.exit(0);
}

for (const { p, why } of roots) {
  console.log('════ ' + p + '   （' + why + '）');
  const lines = [];
  walk(p, 1, lines, '  ');
  console.log(lines.join('\n'));
  console.log('');
}
console.log('贴给我时**整段**贴（含上面的路径行）—— 「有哪些文件、每行什么字段」这两件事就够了。');
