// 跨平台回归（R34）：**在 Windows 上**验证「换到 mac / Linux 会怎样」。
//
// 为什么需要它：candidateBases 里 darwin / linux 两条分支在这台开发机（Windows）上永远跑不到，
// 真机又不在手边 —— 于是它们长期是「写是写了、没人验过」的状态，而自动发现一旦铺错目录，
// 症状是「侧栏某个 agent 一直 0 条」，最容易被当成「我没装/它没写日志」而不查。
// 注入 platform / home / env 之后，这两条分支至少能被钉在测试里，而不是靠读代码猜。
//
// 两件事分开验：
//   ① 候选目录展开（纯计算，注入平台就能在 Windows 上跑）
//   ② 搜索索引记录的**平台归属与剪枝**（search.mjs 的 foreignPath / sourceAlive）——
//      把 ~/.agent-acta 搬去另一台机器/另一个平台后，记录按绝对路径认人，路径全对不上，
//      载入时必须剪掉，否则盘上留一堆永远解析不出条目的死重。
//
// 断言按**路径分段**比较，不比整串：path.join 在本机是 win32 语义（分隔符是 `\`），
// 注入一个 POSIX home 也不会变出正斜杠。分段比较同样抓得住真正的错（铺错目录），
// 顺带还证明代码里没有硬编码分隔符。
//
//   node test/platform-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_TEST = path.dirname(fileURLToPath(import.meta.url));   // test/ 自身（[6] 静态体检要扫同目录的脚本）
// 两个模块都用 URL 相对导入：脚本被从哪个 cwd 拉起都不影响（runner 是从 test/ 下 spawn 的）
const D = await import(new URL('../parsers/discovery.mjs', import.meta.url).href);
const S = await import(new URL('../search.mjs', import.meta.url).href);

let fail = 0;
const ok = (n, c, extra = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (extra ? '  ' + extra : '')); };

// 路径分段比较（分隔符两种都认）
const segs = p => String(p).split(/[\\/]+/).filter(Boolean);
const endsWith = (base, ...want) => {
  const b = segs(base), w = want.flatMap(segs);
  return b.length >= w.length && w.every((x, i) => b[b.length - w.length + i].toLowerCase() === x.toLowerCase());
};
const has = (list, ...want) => list.some(x => endsWith(x, ...want));
const hasSeg = (list, seg) => list.some(x => segs(x).some(s => s.toLowerCase() === seg.toLowerCase()));
const show = list => list.map(p => '      ' + p).join('\n');

// 两个平台的家目录与各自的「应用数据目录」都挑成不会与真实取值撞车的假值，
// 免得某天真的跑在 mac 上时，断言被本机真实路径的巧合蒙混过去。
const WIN_HOME = 'C:\\Users\\tester';
const MAC_HOME = '/Users/tester';
const NIX_HOME = '/home/tester';
const WIN_ENV = {
  APPDATA: WIN_HOME + '\\AppData\\Roaming',
  LOCALAPPDATA: WIN_HOME + '\\AppData\\Local',
};
const win = { platform: 'win32', home: WIN_HOME, env: WIN_ENV };
const mac = { platform: 'darwin', home: MAC_HOME, env: {} };
const nix = { platform: 'linux', home: NIX_HOME, env: {} };

console.log('[1] 各平台候选根目录（注入式，Windows 上可跑）');
{
  const w = D.candidateBases('claude', win);
  ok('win32：~/.claude + %APPDATA% + %LOCALAPPDATA%', has(w, WIN_HOME, '.claude') && has(w, WIN_ENV.APPDATA, 'claude') && has(w, WIN_ENV.LOCALAPPDATA, 'claude'), '\n' + show(w));
  ok('win32：不铺 mac 的 Library/Application Support', !has(w, 'Library', 'Application Support'));

  const m = D.candidateBases('claude', mac);
  ok('darwin：~/.claude + ~/Library/Application Support + ~/.config',
    has(m, MAC_HOME, '.claude') && has(m, MAC_HOME, 'Library', 'Application Support', 'claude') && has(m, MAC_HOME, '.config', 'claude'), '\n' + show(m));
  ok('darwin：不铺 AppData（那是 Windows 的写法）', !hasSeg(m, 'AppData'));

  const l = D.candidateBases('claude', nix);
  ok('linux：~/.claude + ~/.config + ~/.local/share',
    has(l, NIX_HOME, '.claude') && has(l, NIX_HOME, '.config', 'claude') && has(l, NIX_HOME, '.local', 'share', 'claude'), '\n' + show(l));
  ok('linux：不铺 AppData', !hasSeg(l, 'AppData'));

  // XDG_CONFIG_HOME 要真的被尊重（Linux 上最常见的自定义）
  const lx = D.candidateBases('claude', { platform: 'linux', home: NIX_HOME, env: { XDG_CONFIG_HOME: NIX_HOME + '/.xdg' } });
  ok('linux：XDG_CONFIG_HOME 覆盖 ~/.config', has(lx, NIX_HOME, '.xdg', 'claude'));

  // 注释里写着「鸿蒙 PC 的 platform 不是 win32 也不是 darwin，落最后一个分支」——钉住这句承诺
  const oh = D.candidateBases('claude', { platform: 'ohos', home: NIX_HOME, env: {} });
  ok('ohos/其他 POSIX 走与 linux 同一套 XDG 约定', has(oh, NIX_HOME, '.config', 'claude') && has(oh, NIX_HOME, '.local', 'share', 'claude'));
}

console.log('[2] 名字别名：装了也认不出 = 与没装一样');
{
  // 这几家的真实目录名与我们的 kind 名不一致，别名断了就自动发现不到（历史故障：qoder-cn）
  ok('codeart → codearts-agent', hasSeg(D.candidateBases('codeart', mac), 'codearts-agent'));
  ok('kimi → kimi-code', hasSeg(D.candidateBases('kimi', mac), '.kimi-code'));
  ok('trae → Trae CN（桌面版目录名带空格）', hasSeg(D.candidateBases('trae', win), 'Trae CN'));
  ok('traework → Trae SOLO（旧名）', hasSeg(D.candidateBases('traework', win), 'Trae SOLO'));
  ok('qoder → qoder-cn', hasSeg(D.candidateBases('qoder', mac), '.qoder-cn'));
}

console.log('[3] 深处的真根与平台独有的补丁路径');
{
  const w = D.candidateBases('doubao', win);
  ok('doubao（win32）：LOCALAPPDATA 下那条深路径', has(w, WIN_ENV.LOCALAPPDATA, 'DoubaoWork', 'User Data', 'Default', '.doubaowork', 'agent_mode', 'workspace'), '\n' + show(w));
  ok('doubao（darwin）：不铺 Windows 安装位置', !hasSeg(D.candidateBases('doubao', mac), 'DoubaoWork'));

  ok('minimax：真根在 v2/sessions（顶层只有配置）', hasSeg(D.candidateBases('minimax', nix), 'sessions')
    && has(D.candidateBases('minimax', nix), NIX_HOME, '.minimax', 'v2', 'sessions'));
  ok('opencode：~/.local/share（Windows 上也在这儿，三平台都补）',
    has(D.candidateBases('opencode', win), WIN_HOME, '.local', 'share', 'opencode')
    && has(D.candidateBases('opencode', nix), NIX_HOME, '.local', 'share', 'opencode'));
  ok('kilo：~/.local/share（KiloCode 同走 XDG，Windows 上也在这儿）',
    has(D.candidateBases('kilo', win), WIN_HOME, '.local', 'share', 'kilo')
    && has(D.candidateBases('kilo', nix), NIX_HOME, '.local', 'share', 'kilo'));
  ok('hermes：HERMES_HOME 可整体改写 home', has(
    D.candidateBases('hermes', { platform: 'darwin', home: MAC_HOME, env: { HERMES_HOME: '/opt/hermes' } }), '/opt/hermes'));

  // 「只给诊断看、不参与自动发现」那条纪律：probe-only 的目录**不能**进 candidateBases，
  // 否则目录里随便一个 sessions/ 会被兜底分支认成 atomcode，侧栏显示 0 条。
  ok('probe-only 的候选只进诊断、不进自动发现',
    hasSeg(D.probeBases('kimi', mac), 'kimi-desktop-updater') && !hasSeg(D.candidateBases('kimi', mac), 'kimi-desktop-updater'));
}

console.log('[4] 「这个源还属于本机吗」：路径归属判定（剪枝的判据）');
{
  const f = S.foreignPath;
  ok('win32 看 POSIX 绝对路径 = 外来', f('/home/u/a.jsonl', 'win32'));
  ok('win32 看本机路径 = 不是外来', !f('C:\\Users\\u\\a.jsonl', 'win32'));
  ok('linux 看 Windows 路径 = 外来（反斜杠写法）', f('C:\\Users\\u\\a.jsonl', 'linux'));
  ok('linux 看 Windows 路径 = 外来（正斜杠写法）', f('C:/Users/u/a.jsonl', 'linux'));
  ok('linux 看 UNC 路径 = 外来', f('\\\\srv\\share\\a.jsonl', 'linux'));
  ok('linux 看 POSIX 路径 = 不是外来', !f('/home/u/a.jsonl', 'linux'));
  // 伪路径源标识（cursor / gemini 那两家）绝不能被判成外来：它们根本不是文件系统路径。
  ok('伪路径源标识一律不算外来', !f('cursor:dir', 'linux') && !f('cursor:C:\\d', 'win32') && !f('cursor:/home/u/x', 'linux'));
}

console.log('[5] 搜索索引载入剪枝（换平台/换机器后自愈）');
{
  const work = path.join(os.tmpdir(), 'al-platform-' + Date.now());
  const sdir = path.join(work, 'search');
  fs.mkdirSync(sdir, { recursive: true });

  const alive = path.join(work, 'alive.jsonl');            // 真在盘上
  fs.writeFileSync(alive, 'x\n');
  const gone = path.join(work, 'gone.jsonl');              // 绝对路径、盘上没有（换平台搬来的那种）
  const chainKnown = path.join(work, 'chain-known.jsonl'); // 盘上没有，但扫描链认得它（临时读不到，别剪）
  const pseudo = 'cursor:C:/some/proj';                    // 伪路径源标识

  const entries = new Map(), srcs = new Map(), files = new Map();
  for (const [id, file, turn] of [['e1', alive, '0'], ['e2', gone, '0'], ['e3', chainKnown, '0'], ['e4', pseudo, '0']]) {
    entries.set(id, { id, agent: 'claude', time: 1000, project: 'p' });
    srcs.set(id, { file, turn, kind: 'claude' });
  }
  files.set(chainKnown, { agent: 'claude', kind: 'claude', m: 5, s: 5, off: 5, data: { turns: [] } });

  // tf 三态各留一份样本（I6）：有失败 = map、核对过没失败 = 0、这个键缺失 = 未索引（未知）。
  const rec = (f, tf) => ({ a: 'claude', f, sig: 'sig:' + f, t: { 0: '正文-' + path.basename(f) }, tf: tf === undefined ? undefined : { 0: tf } });
  fs.writeFileSync(path.join(sdir, 'claude.json'), JSON.stringify({
    v: S.SHARD_V, rev: null,
    files: [rec(alive, { Bash: 2 }), rec(gone, { Bash: 2 }), rec(chainKnown, 0), rec(pseudo)],
  }));

  S.initSearch({
    dataDir: work, entries, srcs, files, parserRev: {}, maxChars: 8000, readOnly: false,
    entryContent: id => ({ user: '正文-' + path.basename(srcs.get(id).file), assistant: '', tools: [] }),
  });

  const L = S.loadSearch();
  ok('① 源不在本机（绝对路径 + 盘上没有）的记录被剪掉', L.pruned === 1, `pruned=${L.pruned} files=${L.files}`);
  ok('② 真在盘上的记录留着', L.files === 3, `files=${L.files}`);
  ok('② 扫描链认得的源即使盘上不在也**不剪**（临时读不到 ≠ 没了）', L.pruned === 1);
  ok('② 伪路径源标识不剪', L.files === 3);
  ok('③ 剪掉的记录不再可查（解析不出条目 id 的东西留着只会让 A 虚高）', S.searchStatus().entries === 3, `entries=${S.searchStatus().entries}`);
  ok('③ 状态里如实报出剪枝数（换台机器后 A 变小要有个解释）', S.searchStatus().pruned === 1);

  // I6：剪枝之外，这一节顺手钉住「三态在载入后仍然分得开」。为什么钉在这儿而不是 tool-fail-test：
  // 那三种态在**内存分片**里最容易互相冒充（未索引被读成 0 = 假绿），而载入/剪枝正是它最容易错位的一步。
  ok('③ tf 三态载入后仍分得开：有失败 / 核对过没失败 / 未索引',
    JSON.stringify(S.toolFailsOf('e1')) === '{"Bash":2}' && S.toolFailsOf('e3') === 0 && S.toolFailsOf('e4') === undefined,
    JSON.stringify([S.toolFailsOf('e1'), S.toolFailsOf('e3'), S.toolFailsOf('e4')]));
  ok('③ 被剪掉那条的 tf 也不再可查（源不在了 = 未知，不是 0）', S.toolFailsOf('e2') === undefined,
    JSON.stringify(S.toolFailsOf('e2')));

  // 落盘：借下一次写把盘上的死记录也清掉（不是只在内存里消失）
  const saved = S.saveSearch(['claude']);
  const after = JSON.parse(fs.readFileSync(path.join(sdir, 'claude.json'), 'utf8'));
  ok('④ 落盘后盘上只剩活记录', saved.ok && after.files.length === 3, `files=${after.files.length}`);
  ok('④ 被剪的正是那一条（不是随机少了一条）', !after.files.some(x => x.f === gone));

  // 只读库模式（MCP 进程）：内存里照样剪（查询口径一致），但盘上一个字都不写
  S.initSearch({
    dataDir: work, entries, srcs, files, parserRev: {}, maxChars: 8000, readOnly: true,
    entryContent: () => ({ user: 'u', assistant: '', tools: [] }),
  });
  fs.writeFileSync(path.join(sdir, 'claude.json'), JSON.stringify({
    v: S.SHARD_V, rev: null, files: [rec(alive, 0), rec(gone, 0)],
  }));
  const L2 = S.loadSearch();
  const ro = S.saveSearch(['claude']);
  const raw = JSON.parse(fs.readFileSync(path.join(sdir, 'claude.json'), 'utf8'));
  ok('⑤ LIB 模式：内存里剪（pruned 照样报）', L2.pruned === 1, `pruned=${L2.pruned}`);
  ok('⑤ LIB 模式：盘上一个字都不写', ro.skipped === true && raw.files.length === 2, `skipped=${ro.skipped} files=${raw.files.length}`);

  fs.rmSync(work, { recursive: true, force: true });
}

// [6] 静态体检：跨平台改造在 test/ 里留下的两类「用了但没 import」。
// 为什么要单查这个：`node --check` 只做语法检查，这类错是**运行到那一行才炸**的 ReferenceError ——
// 而 real / release / slow / none 四组的脚本**默认清单里根本不跑**，于是它们能一直坏着没人知道。
// 2026-09-23 一晚栽了两次：`migrate-datadir-test` 用了 linkDir 没 import；`traedb-test` /
// `opencode-sqlite-test` 本来就有 `import { pathToFileURL } from 'node:url'`，批量替换据此以为
// 「已经 import 过 fileURLToPath」，结果漏了绑定。两处都是**跑真机/慢组时才炸**的类型。
console.log('[6] 静态体检：跨平台改造的两类符号都 import 了吗');
{
  const importedIn = (src, sym) => new RegExp(String.raw`import[^;]*\b` + sym + String.raw`\b[^;]*from`).test(src);
  const bad = [];
  for (const fn of fs.readdirSync(path.join(ROOT_TEST)).filter(f => f.endsWith('.mjs')).sort()) {
    const src = fs.readFileSync(path.join(ROOT_TEST, fn), 'utf8');
    for (const sym of ['linkDir', 'fileURLToPath']) {
      if (new RegExp(String.raw`\b` + sym + String.raw`\s*\(`).test(src) && !importedIn(src, sym)) bad.push(fn + '（' + sym + '）');
    }
  }
  ok('每个用到 linkDir / fileURLToPath 的脚本都 import 了', bad.length === 0, bad.join('、'));
}

console.log(fail ? '\n✗ 跨平台（R34）' + fail + ' 项失败' : '\n✓ 跨平台（R34）：三平台候选目录 + 别名 + 伪路径 + 换平台的索引自愈都对');
process.exit(fail ? 1 : 0);
