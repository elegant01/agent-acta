// 首扫时间线量测：量出「扫描中」那一屏能有多宽 —— 服务起来后多久开始扫、多久扫完，
// 也就是页面该在哪段时间里截才截得到「扫描中 N/M（agent）」而不是「重连中…」。
//
//   node first-screen-shot.mjs                    # 冷启动（隔离 profile 无索引；真数据）
//   node first-screen-shot.mjs --slow --empty     # 空列表：把首扫拉长，验证「正在扫描…（N/M）」那行文案
//
// 说明：
//  - **原来看图的那一步已经没了**：以前靠 `page-shot.mjs` 开 Edge 按快门，那个脚本已删 ——
//    它起的 Edge 会把标签页注册进 Alt+Tab，进程被强杀时没机会注销，就在 Alt+Tab 里留下
//    点不动、也关不掉的「Agent 请求日志」死条目。要验页面请用 chrome-devtools MCP 量 DOM。
//    这里只留时间线：它是「值不值得看、该看哪一段」的依据，跟浏览器无关。
//  - **隔离**：新建临时 HOME/USERPROFILE + 目录链接指向真实 agent 目录（win32 走 junction、
//    POSIX 走 symlink，都不需要特权 —— 见 test/lib/iso.mjs），服务只读日志，
//    索引/配置全落在隔离目录里，**真实索引一个字节不动**（跑完自动删）。
//  - **只换 USERPROFILE 不够**：codearts 等是按 `process.env.APPDATA` / `LOCALAPPDATA` 找目录的，
//    不一起换掉「隔离实例」照样读得到真实数据（踩过，见 agent-log-next-steps.md §2 第 11 条）。
//  - **--slow**：把 atomcode/sessions 指到一棵合成的 600×30 个文件的大树，把首扫从 ~4s 拉到 ~3s 以上且
//    一条数据都不产出，这样「扫描中」的窗口够宽、不用去抢那 1.6s。走 atomcode 而不是 cursor：cursor 整段不分片，
//    堆大只会把事件循环堵死、反而抓不到扫描中途。窗口还是不够就 `--slow-dirs 1500` 把树堆大。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { linkDir } from './lib/iso.mjs';

const SRC = fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const PORT = 14619;
const SLOW = process.argv.includes('--slow');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LINKS = ['atomcode/sessions', 'claude/projects', 'codebuddy/projects', 'workbuddy/projects',
  'codex/sessions', 'gemini/tmp', 'cursor/projects'];

// --slow：把 atomcode/sessions 指到一棵合成的「hash 会话目录」树（形状和真实的一致），
// 唯一目的是把首扫拉长到十几秒，这样截图不用去抢那 1.6s 的窗口。树建一次缓存在 temp 里复用。
// 走 atomcode 而不是 cursor：cursor 整段不分片（同步跑），堆大只会把事件循环堵死、反而抓不到扫描中途。
// 只放 .jsonl、且行里不含 turn_id —— atomcode 的条目是从 .meta 经 expandMeta 出来的，
// 没有 .meta 就一条都不产出，正好空出「列表为空 + 正在扫描」的画面。文件留点内容是为了让读取也占时间。
const di = process.argv.indexOf('--slow-dirs');
const SLOW_DIRS = di < 0 ? 600 : Number(process.argv[di + 1]);
function slowTree() {
  const tree = path.join(os.tmpdir(), 'cold-shot-slow-tree-' + SLOW_DIRS);
  if (!fs.existsSync(tree)) {
    const line = '{"x":1234567890,"note":"synthetic filler line"}\n';
    const body = line.repeat(20);
    for (let d = 0; d < SLOW_DIRS; d++) {                 // SLOW_DIRS 个 hash 目录 × 30 个会话
      const dir = path.join(tree, 'hash' + String(d).padStart(4, '0'));
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, 'H' + d + '_' + i + '.jsonl'), body);
    }
  }
  return tree;
}

const home = path.join(os.tmpdir(), 'cold-shot-home');
fs.rmSync(home, { recursive: true, force: true });
fs.mkdirSync(home, { recursive: true });
const SLOW_TREE = SLOW ? slowTree() : null;
// --empty：所有 agent 目录都挂空目录（一条数据都扫不出来），用来验「列表为空 + 正在扫描」时的空态文案。
// 单独用没意义（空目录扫得飞快，页面还没渲染就扫完了），要和 --slow 一起用才会长时间停在空列表。
const EMPTY = process.argv.includes('--empty');
const emptyDir = path.join(os.tmpdir(), 'cold-shot-empty');
if (EMPTY) { fs.rmSync(emptyDir, { recursive: true, force: true }); fs.mkdirSync(emptyDir, { recursive: true }); }
for (const rel of LINKS) {
  const src = (SLOW && rel === 'atomcode/sessions') ? SLOW_TREE
    : EMPTY ? emptyDir
      : path.join(os.homedir(), '.' + rel);
  if (!fs.existsSync(src)) continue;
  const dst = path.join(home, '.' + rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const r = linkDir(src, dst);
  if (!r.ok) console.warn('链接失败 ' + rel + '：' + r.error);
}

// 注意：只换 USERPROFILE 不够 —— 服务里 codearts 等是按 process.env.APPDATA / LOCALAPPDATA 找目录的，
// 不一起换掉的话「隔离」实例照样能读到真实数据（只读，不会写坏，但冷启动就不冷了、--empty 也空不了）。
const appData = path.join(home, 'AppData', 'Roaming');
const localAppData = path.join(home, 'AppData', 'Local');
fs.mkdirSync(appData, { recursive: true });
fs.mkdirSync(localAppData, { recursive: true });
const env = {
  ...process.env, USERPROFILE: home, HOME: home,
  APPDATA: appData, LOCALAPPDATA: localAppData,
  AGENT_LOG_PORT: String(PORT),
};
const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
child.unref();

const U = 'http://127.0.0.1:' + PORT;
const t0 = Date.now();
let up = false;
for (let i = 0; i < 300; i++) { try { if ((await fetch(U + '/api/ping')).ok) { up = true; break; } } catch {} await sleep(20); }
console.log('ping 应答 ' + (Date.now() - t0) + 'ms（up=' + up + '）—— 挂 SSE 量首扫时间线');
if (!up) process.exit(1);

// 先自己挂一条 SSE 量首扫时间线：截图窗口有多宽，取决于扫描什么时候结束
const ctrl = new AbortController();
let tSse = 0, tStart = 0, tDone = 0;
const reading = (async () => {
  const r = await fetch(U + '/api/events', { signal: ctrl.signal });
  tSse = Date.now() - t0;
  const rd = r.body.getReader(), dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, i); buf = buf.slice(i + 2);
        const l = raw.split('\n').find(x => x.startsWith('data: '));
        if (!l) continue;
        const j = JSON.parse(l.slice(6));
        if (j.type !== 'scanning') continue;
        if (j.phase === 'start' && !tStart) tStart = Date.now() - t0;
        if (j.phase === 'done' && !tDone) tDone = Date.now() - t0;
      }
    }
  } catch {}
})();

// 等扫描跑完再收工（最多 30s）；tStart / tDone 由上面那条 SSE 读流置位
for (let i = 0; i < 300 && !tDone; i++) await sleep(100);
ctrl.abort(); await reading.catch(() => {});
console.log('首扫时间线（距 ping）：SSE 连上 ' + tSse + 'ms ｜ 开始扫 ' + tStart + 'ms ｜ 扫完 ' + tDone + 'ms'
  + (tStart && tDone ? '  ← 窗口宽 ' + (tDone - tStart) + 'ms：页面要在这段里打开，才看得到「扫描中」' : '  ← 没量到完整时间线（SSE 可能连晚了）'));

await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {});
await sleep(800);
fs.rmSync(home, { recursive: true, force: true });
console.log('隔离环境已清理。');
