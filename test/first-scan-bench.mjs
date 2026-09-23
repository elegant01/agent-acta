// 首扫耗时bench：冷启动 / 热启动各量一次，用来判断「首屏进度」值不值得做、分片该切多细
//
//   node first-scan-bench.mjs              # 冷启动 + 热启动 各一次
//   node first-scan-bench.mjs --only atomcode,claude   # 只挂这几个 agent 目录（看谁占时间）
//   node first-scan-bench.mjs --repeat 3   # 重复几次看抖动
//
// 原理：**隔离 HOME/USERPROFILE + 目录链接指向真实 agent 目录**。
//   - 隔离 profile 里没有索引 → 那就是真的冷启动；有索引 → 热启动；
//   - 目录链接（win32 走 junction、POSIX 走 symlink，都不需要特权 —— 见 test/lib/iso.mjs）
//     让服务照常读到真实日志，但**只读**：服务对 agent 目录从来只读，索引与配置全落在隔离目录里，
//     真实索引一个字节不动。
// 量的是四个时刻（都换算成「ping 之后过了多久」，即页面打开后要等多久）：
//   SSE 连上 / 首个 scanning 进度事件 / 首个快照（有数据）/ 扫描结束（done 事件）。
// 首屏进度（B1）改造前：冷启动 SSE 要 ~3.8s 才被 accept（事件循环被同步首扫占死），页面只能显示「重连中…」。
//
// 注意：本机 file cache 会让同一组数据第二次跑快不少，别把单次数字当准数，看量级。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { linkDir } from './lib/iso.mjs';

const SRC = fileURLToPath(new URL('../agent-acta-server.mjs', import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : process.argv[i + 1]; };
const REPEAT = Number(arg('repeat', 1));
const ONLY = arg('only', null);

// 与服务端 DEFAULT_AGENTS / 自动发现对得上的几个大目录（体积最大的那几个，小目录量不出来）
const LINKS = ['atomcode/sessions', 'claude/projects', 'codebuddy/projects', 'workbuddy/projects',
  'codex/sessions', 'gemini/tmp', 'cursor/projects'];
const picked = ONLY ? LINKS.filter(l => String(ONLY).split(',').some(n => l.startsWith(n))) : LINKS;
if (!picked.length) { console.error('--only 没匹配上任何目录，可选：' + LINKS.join(', ')); process.exit(1); }

const REAL = os.homedir();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function linkProfile(home) {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const made = [];
  for (const rel of picked) {
    const src = path.join(REAL, '.' + rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(home, '.' + rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const r = linkDir(src, dst);
    if (r.ok) made.push(rel); else console.warn('链接失败 ' + rel + '（跳过）：' + r.error);
  }
  return made;
}

// 量页面真正经历的那几个时刻：
//   tPing  /api/ping 应答（端口活了，hook 只等这个）
//   tSse   /api/events 响应头+首字节到达（页面「连上」的时刻；首扫阻塞时它会一直躺在 backlog 里）
//   tScan  首个 scanning 进度事件（页面能显示「扫描中 N/M」的时刻）
//   tSnap  首个 /api/snapshot 返回（页面有数据的时刻；现在提前 markReady，冷启动也该很快）
// warm=true 时复用同一个隔离 profile（里面已有索引）
async function run(home, port, warm) {
  const env = { ...process.env, USERPROFILE: home, HOME: home, AGENT_LOG_PORT: String(port) };
  const t0 = Date.now();
  const child = spawn(process.execPath, [SRC], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.unref();
  const U = 'http://127.0.0.1:' + port;
  let tPing = 0, tSse = 0, tScan = 0, tSnap = 0, total = 0, donePhase = false;
  for (let i = 0; i < 400; i++) { try { if ((await fetch(U + '/api/ping')).ok) { tPing = Date.now() - t0; break; } } catch {} await sleep(20); }

  // ping 之后立刻开 SSE（与页面同序：先连再拉快照），后台读流直到服务退出
  const ctrl = new AbortController();
  const reading = (async () => {
    const r = await fetch(U + '/api/events', { signal: ctrl.signal });
    tSse = Date.now() - t0;
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = raw.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          const j = JSON.parse(line.slice(6));
          if (j.type === 'scanning') {
            if (!tScan) tScan = Date.now() - t0;
            if (j.phase === 'done') donePhase = true;
          }
        }
      }
    } catch {}
  })();

  // 并发拉快照（页面 loadSnapshot 的位置）
  for (let i = 0; i < 1200; i++) {
    try { const r = await fetch(U + '/api/snapshot?limit=1'); if (r.ok) { const j = await r.json(); tSnap = Date.now() - t0; total = j.total; break; } } catch {}
    await sleep(25);
  }
  // 等扫描真正结束（拿 done 事件），最多再等 20s —— 「进度收尾」也是验收项
  let tDone = 0;
  for (let i = 0; i < 800 && !donePhase; i++) await sleep(25);
  if (donePhase) tDone = Date.now() - t0;
  // 扫完再取一次总数：上面那次快照是「页面刚打开」时的，首扫分片后它拿到的是旧索引（冷启动时是 0）
  try { const r = await fetch(U + '/api/snapshot?limit=1'); if (r.ok) total = (await r.json()).total; } catch {}
  ctrl.abort();
  await reading.catch(() => {});

  await fetch(U + '/api/shutdown', { method: 'POST' }).catch(() => {});
  await sleep(900);   // 等它落盘索引再退干净，否则热启动那一轮会读不到
  return { tPing, tSse, tScan, tSnap, tDone, total, warm };
}

const line = (tag, r) => {
  // 页面视角：连上 SSE 的时刻 / 有数据的时刻 / 能显示进度的时刻 / 扫描真正结束的时刻
  const d = k => (r[k] ? r[k] - r.tPing : -1);
  return tag + '：ping ' + r.tPing + 'ms ｜ SSE 连上 ' + r.tSse + 'ms(' + d('tSse') + ') ｜ 首个进度事件 '
    + (r.tScan ? r.tScan + 'ms(' + d('tScan') + ')' : '无') + ' ｜ 有数据 ' + r.tSnap + 'ms(' + d('tSnap') + ') ｜ 扫完 '
    + (r.tDone ? r.tDone + 'ms(' + d('tDone') + ')' : '未收到') + ' ｜ 条目 ' + r.total;
};

const home = path.join(os.tmpdir(), 'firstscan-bench-home');
console.log('挂 junction：' + linkProfile(home).join(', ') + '\n');
console.log('括号里是「ping 之后过了多久」= 页面打开后要等多久\n');
try {
  for (let i = 1; i <= REPEAT; i++) {
    const tag = REPEAT > 1 ? '（第 ' + i + ' 轮）' : '';
    console.log(line('冷启动' + tag, await run(home, 14651, false)));
    console.log(line('热启动' + tag, await run(home, 14651, true)));
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
  console.log('\n隔离环境已清理；真实索引与配置未被触碰。');
}
