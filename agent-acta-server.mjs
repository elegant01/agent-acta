#!/usr/bin/env node
// Agent 请求日志聚合服务
// 聚合 atomcode / codebuddy / workbuddy / claude / codex / codearts / gemini / cursor / kimi / dsh 等多款 AI agent 的本地日志，
// 增量扫描 + 内存索引 + HTTP API + SSE 实时推送。后台常驻, http://127.0.0.1:14570
// 用法（`agentacta` 是装好之后的命令名；在源码目录里直接跑就是 node agent-acta-server.mjs）:
//   agentacta                    前台常驻（服务本体）
//   agentacta --ensure           确保服务在跑（已在跑则幂等退出）——agent hook / npm bin 用
//   agentacta --open             等价 --ensure --open：起服务 + 打开浏览器（隐式进拉起模式）
//   agentacta --client           起桌面悬浮卡片（无边框置顶小窗：今日/累计 token + 最新卡片流 + 水球模式）。
//                                首次执行会把 Electron 运行时（~100MB）装到 ~/.agent-acta/widget-runtime/，
//                                默认走 npmmirror（ELECTRON_MIRROR 可覆盖）；装一次，之后只是启动。
//                                卡片开着 = 有 SSE 连接 = 服务不会空闲自停。关卡片点悬停露出的 ✕
//   agentacta --stop             停掉已在跑的服务（优雅关闭，先落盘索引；拿不到响应才按 pid 强杀）
//   agentacta --where            打印自身安装路径 + 两段可直接抄的 hook 命令
//   agentacta --version, -v      打印版本号 + 服务脚本指纹（用来判断端口上跑的是不是这一版）
//   agentacta --help, -h         打印这段用法
//   agentacta --install-hooks    把「会话启动时 --ensure」写进 atomcode / claude 的 hook 配置
//   agentacta --uninstall-hooks  移除上面写入的 hook
//      上面两条可加 --agent atomcode,claude 限定目标，加 --dry 只报不改
//   认不出来的参数直接报错退出——不会默默变成「起一个前台服务」占住端口和终端
//   代码位置随意（自定位）；用户数据（config/index/pid）固定在 ~/.agent-acta/，与任何 agent 的安装目录无关
//   —— 2.0.0 起从 ~/.agent-log/ 搬过来（再往前是 ~/.atomcode/agent-log/，两条老位置都认），下次启动服务时自动搬
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// ---------------- 解析器（parsers/，2026-09-17 从本文件拆出，纯搬家零逻辑改动） ----------------
import { files, entries, srcs, pidCwd, dirty, removedIds, agentNotices, kindDirty, sorted,
         OFF_KINDS, PARSER_REV, CTX_WINDOW_KINDS, CTX_WINDOWS_DEFAULT, ctxUser, ctxWindows,
         loadCtxWindows, setSaveHook, markKind, modelName, modelList, windowOf, toText, trunc,
         listDirCached, sqliteMod, isDir, isFile, loadModelDisplayMap } from './parsers/shared.mjs';
import { scanAtomcodeDir, atomcodeDirs, datalogCalls, sumModel } from './parsers/atomcode.mjs';
import { scanTraces, resolveCwd, setAgentConfs } from './parsers/trace.mjs';
import { scanClaude, claudeUserText, claudeIsToolResultOnly, claudeIsCommandText } from './parsers/claude.mjs';
import { scanBuddy, buddyUserText, buddyCall, buddyPreview } from './parsers/buddy.mjs';
import { scanCodex, scanCodexFile, codexUserText, codexTokenUsage } from './parsers/codex.mjs';
import { scanKimi, scanKimiFile, stripKimiMeta } from './parsers/kimi.mjs';
import { scanDsh, DSH_ZSTD_OK } from './parsers/dsh.mjs';
import { scanCodearts } from './parsers/codearts.mjs';
import { scanGemini } from './parsers/gemini.mjs';
import { scanCursor, cursorTranscriptFiles, CURSOR_NO_USAGE_NOTE, CURSOR_MODEL_NOTE } from './parsers/cursor.mjs';
import { scanZcode, zcodeScanErr } from './parsers/zcode.mjs';
import { scanOpencode, opencodeScanErr, opencodeEntryContent } from './parsers/opencode.mjs';
import { scanTraecode, scanTraework, traeEntryContent } from './parsers/tracecode.mjs';
import { scanTraeDb, traeDbErr, traeDbEntryContent } from './parsers/traedb.mjs';
import { scanCopilot, copilotScanErr } from './parsers/copilot.mjs';
import { scanGeneric, genericEntryContent, validateGenericRules, genericRulesHash } from './parsers/generic.mjs';
import { sniffBase, candidateBases, probeBases, kimiDesktopSessionsRoots, kimiWires, kimiWireIn, isKimiWire,
         dshSessionFile, hasDshSessions, zcodeDbVerify, zcodeDbFile,
         opencodeDbFile, opencodeDbVerify,
         traeDbFile, traeLogKindOf, traeLogsFromDb,
         hasCodeartsLogs, hasTraceFiles, hasCodexRollouts, hasClaudeJsonl, hasBuddyJsonl,
         hasGeminiSessions, hasCursorTranscripts, hasKimiSessions, hasTraeRendererLogs } from './parsers/discovery.mjs';

const ARGV = process.argv.slice(2);
const OPEN_URL = ARGV.includes('--open'); // 拉起后顺带打开浏览器（替代原来的 autostart.vbs）
// 拉起模式：不启服务本体，只保证它在跑（替代原来的 ensure.vbs）。
// --open 隐式进拉起模式：否则 `agentacta --open` 会把服务跑在前台占住终端、且永远走不到 openBrowser——
// 用户看到的「起服务 + 自动开页面」就变成了「卡住 + 什么都不开」。裸跑（无参数）仍是前台常驻。
const ENSURE = ARGV.includes('--ensure') || OPEN_URL;
const SHOW_WHERE = ARGV.includes('--where');            // 只打印自身路径与 hook 命令，给别人配 hook 用
const INSTALL_HOOKS = ARGV.includes('--install-hooks');  // 把 hook 写进 atomcode / claude 的配置
const UNINSTALL_HOOKS = ARGV.includes('--uninstall-hooks');
const DRY_RUN = ARGV.includes('--dry');                  // 与上面两条搭配：只报要改什么，不落盘
const STOP = ARGV.includes('--stop');                    // 停掉已在跑的服务（唯一的停止入口）
const CLIENT = ARGV.includes('--client');                // 起桌面悬浮卡片（Electron 壳，首跑自动装运行时）
const SHOW_VERSION = ARGV.includes('--version') || ARGV.includes('-v');
const HELP = ARGV.includes('--help') || ARGV.includes('-h');
const AGENT_FILTER = (() => {                            // --agent atomcode,claude
  const i = ARGV.indexOf('--agent');
  if (i < 0) return null;
  return (ARGV[i + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
})();

// 参数校验：认不出来的参数不能静默忽略。
// 静默的代价不是「没反应」而是「有副作用」——所有开关都落空，就会一路走到文件末尾的默认分支＝
// 前台常驻起服务，于是 `agentacta --versoin`（任何 typo 同理）会占住 14570 端口和当前终端，
// 而使用者以为自己只是在查个版本。--version / --help 恰是最常被敲的两个参数，以前连它们都在这个坑里。
// 校验必须早于任何副作用（建数据目录 / 抢端口 / 写 hook），所以放在这里而不是 dispatch 里。
// 退出码用 2：跟「跑起来了但失败」（1）分开，脚本好分辨是参数写错了还是执行错了。
const KNOWN_FLAGS = ['--open', '--ensure', '--where', '--stop', '--install-hooks', '--uninstall-hooks',
  '--dry', '--agent', '--client', '--version', '--help', '-v', '-h'];
const FLAGS_WITH_VALUE = ['--agent'];   // 吃一个值的参数：它的值不算「未知参数」，别误报
{
  const unknown = [];
  for (let i = 0; i < ARGV.length; i++) {
    if (FLAGS_WITH_VALUE.includes(ARGV[i])) { i++; continue; }
    if (!KNOWN_FLAGS.includes(ARGV[i])) unknown.push(ARGV[i]);
  }
  if (unknown.length) {
    console.error('[agent-acta] 不认识的参数：' + unknown.join(' '));
    console.error('[agent-acta] 支持的参数见：agentacta --help');
    process.exit(2);
  }
}

const HOME = os.homedir();
const QODER_RUNS_DIR = path.join(HOME, '.qoder-cn', 'logs', 'runs'); // qodercli.log 所在，模型名映射来源
const PORT = Number(process.env.AGENT_LOG_PORT || 14570);
const ROOT = path.dirname(fileURLToPath(import.meta.url));       // 脚本所在目录（页面/vendor 相对它定位）
// 用户数据目录：~/.agent-acta —— 跟 ~/.claude / ~/.codex / ~/.kimi-code 同一层规则，
// 与代码位置无关（换机器、重装、升级都不冲配置），也**不依赖任何别的产品的安装目录**。
// 2026-09-18 之前它固定在 ~/.atomcode/agent-log/：那时它还只是个「看 atomcode 每轮 token」的小工具，
// 名字顺着宿主的窝叫；现在它聚合十几个 agent，「放在 atomcode 目录里」既误导、又会被 atomcode 的
// 卸载程序连锅端走（配置里那些手工 agent 与 traeKey 是用户唯一带不走的东西）。老数据由 migrateDataDir 自动搬。
const DATA_DIR = path.join(HOME, '.agent-acta');
// 旧位置（按「越新越靠前」排）：只读来搬迁与兼容，**绝不再往里写**。
// 每搬一次家就往这里加一条 —— 跨代升级（比如从没装过 1.9.0、数据还躺在 ~/.atomcode/agent-log 的机器）
// 靠它一步到位，不必先经过中间那一代。
const LEGACY_DATA_DIRS = [
  path.join(HOME, '.agent-log'),             // 1.9.0 ~ 1.x：命令还叫 agentlog 的那个时代
  path.join(HOME, '.atomcode', 'agent-log'), // 1.9.0 之前：顺着 atomcode 的窝叫
];
const LEGACY_CONFIG_NAME = 'agent-log-config.json';                // 旧配置文件名（新名是 config.json）
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const INDEX_DIR = path.join(DATA_DIR, 'index');
// --stop 的兜底线索；判活仍以端口为准。按端口分文件：换 AGENT_LOG_PORT 起第二个实例时不会互相覆盖
const PID_FILE = path.join(DATA_DIR, 'server-' + PORT + '.pid');
const PAGE_FILE = path.join(ROOT, 'agent-acta-page.html');
// 桌面小卡片页（/widget）：与主页同一进程伺候、同一套指纹注入，但**不引共享片段**——
// 卡片不做项目筛选，用不上 projKey；依赖越少，这张小页挂掉的面越小。
const WIDGET_FILE = path.join(ROOT, 'agent-acta-widget.html');
const VENDOR_DIR = path.join(ROOT, 'vendor');

// 本进程跑的到底是哪一版代码 —— 用命令来辨认（版本号 + 服务脚本内容指纹）。
//
// 为什么非要有这个东西：`npm i -g <新版 tgz>` 换掉的是**磁盘上的文件**，换不掉**已经在跑的进程**。
// 而服务是从磁盘现读 agent-acta-page.html 的，于是升级后会出现最难查的一种状态：
// **页面是新的、接口是旧的** —— 页面点「用量统计」请求 /api/daily，旧服务不认识这条路由，
// 落到兜底 404 返回纯文本 'not found'，页面再 r.json() 就报「Unexpected token 'o'」；
// 同一台机器上 .cursor 也扫不到、手动加也加不上（旧服务的 sniffBase 里根本没有 cursor 分支）。
// 现象看着是三件不相干的事，根子是同一个：旧进程占着端口。
//
// 指纹取脚本内容而不是 package.json 的版本号：版本号要人记得改，改了也可能只动页面不动服务端；
// 内容指纹不需要任何人维护，改了哪个字节数都对不上。12 位 SHA1 前缀的碰撞概率在这里可以忽略。
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }   // 源码目录/被裁剪的安装：拿不到版本号不影响指纹判等
})();
const BUILD = (() => {
  try { return crypto.createHash('sha1').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12); }
  catch { return 'unknown'; }
})();
const SNAPSHOT_LIMIT = 2000;
const DEFAULT_SCAN_MS = 3000;     // 前端可在 UI 上调；0 = 暂停定时扫描（手动刷新仍可用）
const SCAN_CHOICES = [0, 1000, 2000, 3000, 5000, 10000];
let scanMs = DEFAULT_SCAN_MS;      // 当前扫描节奏（config 持久化）
// 空闲自停：页面全关 + 没有任何新日志持续这么久，服务自己退出（0 = 永不，默认关）。
// 挂着 `--ensure` hook 的情况下退出无副作用——下次开会话又会把它拉起来。
const IDLE_CHOICES = [0, 1800000, 7200000, 21600000]; // 关 / 30min / 2h / 6h
// AGENT_LOG_IDLE_MS：临时覆盖（不落盘、不受白名单限制），调试用——不然验一次要等半小时
const IDLE_ENV = Number(process.env.AGENT_LOG_IDLE_MS || 0) > 0 ? Number(process.env.AGENT_LOG_IDLE_MS) : 0;
let idleExitMs = 0;
const MAX_ENTRIES = 20000;        // 内存条目上限（LRU 淘汰最旧）
const EVICT_BATCH = 2000;         // 触发淘汰时一次降到上限 - EVICT_BATCH
const KEEP_MIN_PER_AGENT = 200;   // 淘汰时每个 agent 至少保留的最近条数

// 默认 agent（原"内置"）：全部走 config，可禁用、可覆盖路径；builtin:true 不可删除只能禁用
//   kind=atomcode:   sessions/<hash>/*.meta + *.jsonl
//   kind=trace:      sessions/<pid>.json + traces/<pid>/trace_*.json
//   kind=buddyjsonl: projects/<项目slug>/<sessionId>.jsonl（codebuddy / workbuddy 的会话正文）
//   kind=gemini:     tmp/<项目slug>/{chats/session-*.json 会话正文, logs.json 提示词流水}
//   kind=cursor:     projects/<项目slug>/agent-transcripts/<会话uuid>/<同名>.jsonl（纯对话，无 token/时间戳）
// 注：codebuddy / workbuddy 以前用 kind=trace，读到的只是会话注册表 + 每条 trace 的空壳记录
//     （tin/tout/preview 全空），真正的逐轮 token 与内容在 projects/ 下的 jsonl 里，故改用它。
const DEFAULT_AGENTS = {
  atomcode:  { kind: 'atomcode', sessions: path.join(HOME, '.atomcode', 'sessions') },
  codebuddy: { kind: 'buddyjsonl', sessions: path.join(HOME, '.codebuddy', 'projects') },
  workbuddy: { kind: 'buddyjsonl', sessions: path.join(HOME, '.workbuddy', 'projects') },
};
// 启动/扫描时自动发现名单（命中 candidateBases+sniffBase 即注册 source:auto），保留扩展位
// traework 与 trae 都在名单里：装在同一台机器上的两个产品（Trae CN / Trae Work / Trae SOLO）
// 各自走 NAME_ALIASES 中的不同别名，被 sniffBase 区分成 tracecode 与 tracework 两个 kind。
const KNOWN_AGENTS = ['claude', 'codex', 'cursor', 'trae', 'traework', 'qoder', 'opencode', 'gemini', 'copilot', 'windsurf', 'codearts', 'kimi', 'dsh', 'zcode'];

const agentConfs = new Map(); // name -> {kind, sessions, sessionsExtra?, traces, builtin, enabled, source, missing}

// 一个 agent 的**全部**日志根。配置模型原本只有 `sessions` 一个根，但 kimi 是反例：
// kimi-code CLI 的 `~/.kimi-code` 与 Kimi 桌面版内嵌的 `runtime/kimi-code/home` 是两个
// 完全独立的目录（本机一个在 C 盘、一个在 E 盘），只认一个就等于**静默丢一半数据**。
// 所以加 `sessionsExtra` 承载「额外的、同格式的根」：**只增不改** —— sessions 仍是主根，
// 其余 8 个 agent 不写这个字段，行为与从前逐字一致（rootsOf 对单根返回只含一项的数组）。
// 没有做成「sessions 直接支持数组」，是因为 conf.sessions 在配置读写 / 目录占用判定 / 诊断
// 等十几处被当作字符串用，全改成数组的爆炸半径太大；多一个可选字段是能一眼看明白的最小改法。
function rootsOf(c) {
  if (!c) return [];
  const extra = Array.isArray(c.sessionsExtra) ? c.sessionsExtra : [];
  return [...new Set([c.sessions, ...extra].filter(Boolean))];
}

function agentsList() {
  return [...agentConfs].map(([name, c]) => {
    const o = {
      name, kind: c.kind, sessions: c.sessions || null, traces: c.traces || null,
      sessionsExtra: c.sessionsExtra || null,
      builtin: !!c.builtin, enabled: c.enabled !== false, source: c.source || (c.builtin ? 'builtin' : 'manual'),
      missing: !!c.missing,
    };
    // traedb（trae/traework）的密钥状态：页面靠这三个字段决定「解密」按钮的形态与提示。
    // 只回「有没有 / 读不读得动 / 能不能抓」，**永远不回密钥本身**（接口不必外泄）。
    if (c.kind === 'traedb') {
      o.hasKey = !!c.traeKey;
      o.traeErr = traeDbErr.get(name) || null;
      o.captureSupported = traeCaptureSupported();
    }
    return o;
  });
}

let configMissingWithLegacy = false; // 见 loadConfig 里的保险丝说明；saveConfig 据此拒绝落盘

function saveConfig() {
  // 保险丝：本次一条配置都没读到，而老配置还躺在旧位置 —— 说明数据目录没搬完（或搬岔了）。
  // 这时落盘 = 把默认预置写成用户的配置：手工加的 agent、traeKey、ctxWindows 全被顶掉，
  // 用户刻意删掉的 agent 还会复活（loadConfig 开头那条红线）。宁可这一次不落盘。
  if (configMissingWithLegacy) {
    console.error('[config] 拒绝写盘：本次没读到任何配置，而老配置还在 ' + (legacyWithConfig() || LEGACY_DATA_DIRS.join(' / ')) +
      ' —— 多半是数据目录没搬完。把那里的配置拷到 ' + CONFIG_FILE + ' 后再启动服务。');
    return;
  }
  const agents = {};
  for (const [n, c] of agentConfs) {
    agents[n] = {
      kind: c.kind, sessions: c.sessions || null, traces: c.traces || null,
      builtin: !!c.builtin, enabled: c.enabled !== false, source: c.source || (c.builtin ? 'builtin' : 'manual'),
    };
    if (c.sessionsExtra && c.sessionsExtra.length) agents[n].sessionsExtra = c.sessionsExtra;
    // traedb 的解密密钥（64 位十六进制）。属于**用户意图**：库换个新版本/新机器时用户唯一要带过来的东西。
    // 只在有值时落盘（别的 agent 配置里不该凭空多一行）；agentsList() 不返回它 —— 接口不必外泄密钥。
    if (c.traeKey) agents[n].traeKey = c.traeKey;
    // R18 generic-jsonl：声明式规则、目录摆法与口径版本属于**用户意图**，随 config 落盘。
    // rulesHash 不是用户写的 —— 是 loadConfig 校验时算好挂上来的，这里照原样带回去，
    // 下次启动拿它判断「rules 改了没」（改了就 bump rulesRev → 旧 index 状态整份失效重扫）。
    if (c.kind === 'generic-jsonl') {
      if (c.rules) agents[n].rules = c.rules;
      if (c.sniff) agents[n].sniff = c.sniff;
      agents[n].rulesRev = c.rulesRev || 1;
      if (c.rulesHash) agents[n].rulesHash = c.rulesHash;
    }
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // scanMs / idleExitMs 是顶层设置（与 agents 同级），同样属于用户意图，重启后保持
    // ctxWindows 只写**用户显式声明**的那几条，不写内置默认（否则以后改默认值会被旧配置压住）；
    // 空表干脆不写这个键，免得用户没改过窗口表、配置文件里却凭空多出一行
    const cfg = { v: 3, scanMs, idleExitMs, agents };
    if (Object.keys(ctxUser).length) cfg.ctxWindows = ctxUser;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) { console.error('[config] save failed', e.message); }
}

// v2 的旧预置（codebuddy/workbuddy 走 trace）。v3 起改用 buddyjsonl（projects 正文）。
// 迁移只动「一字未改的旧预置」：kind 与两条路径都与旧默认一致、且新目录真实存在；用户改过的一律不碰。
const LEGACY_PRESETS = {
  codebuddy: { kind: 'trace', sessions: path.join(HOME, '.codebuddy', 'sessions'), traces: path.join(HOME, '.codebuddy', 'traces') },
  workbuddy: { kind: 'trace', sessions: path.join(HOME, '.workbuddy', 'sessions'), traces: path.join(HOME, '.workbuddy', 'traces') },
};
const samePath = (a, b) => (a || '') === (b || '');

function migratePresets() {
  const moved = [];
  for (const [name, oldP] of Object.entries(LEGACY_PRESETS)) {
    const c = agentConfs.get(name);
    if (!c || c.kind !== oldP.kind || !samePath(c.sessions, oldP.sessions) || !samePath(c.traces, oldP.traces)) continue;
    const next = DEFAULT_AGENTS[name];
    if (!next || !isDir(next.sessions)) continue; // 新版目录不存在（旧版产品）：保持原样，别把能用的配置改废
    agentConfs.set(name, { ...c, kind: next.kind, sessions: next.sessions, traces: next.traces || null });
    moved.push(name);
  }
  if (moved.length) console.log('[config] migrated v2 -> v3 presets:', moved.join(', '));
  return moved.length;
}

// R15：历史手动添加的 kimi-code 配置归一化为 kimi（需求书验收——不分裂为两个 agent）。
// 规则：有 kimi-code、无 kimi → 整条改名（保留 enabled/source 等全部字段）；
//       两者都在 → kimi 已被自动发现接管，删掉 kimi-code 避免并列。
// 复用 migratePresets 的「启动时一次性迁移 + 落盘」模式；迁移后索引里的旧 agent 名条目
// 会在下次扫描时因 agent 名对不上而被 evictStale/重扫自然淘汰，无需手搬数据。
function migrateKimiRename() {
  let moved = false;
  const old = agentConfs.get('kimi-code');
  if (old) {
    agentConfs.delete('kimi-code');
    if (!agentConfs.has('kimi')) agentConfs.set('kimi', old);
    moved = true;
  }
  // 已改过名的也可能带着旧 kind（上一版迁移只改名没纠正 kind）：sessions 指向 .kimi-code 的
  // 一律按 kimi 的 wire.jsonl 结构重认，kind 本来就是 kimi 的不动
  const cur = agentConfs.get('kimi');
  if (cur && cur.kind !== 'kimi' && cur.sessions && /kimi/i.test(String(cur.sessions))) {
    agentConfs.set('kimi', { ...cur, kind: 'kimi', sessions: path.join(HOME, '.kimi-code', 'sessions') });
    moved = true;
  }
  if (moved) console.log('[config] migrated kimi-code -> kimi (kind=' + agentConfs.get('kimi')?.kind + ')');
  return moved;
}

function migrateCopilotKind() {
  const cur = agentConfs.get('copilot');
  if (!cur) return false;
  for (const base of candidateBases('copilot')) {
    const conf = sniffBase(base);
    if (!conf || conf.kind !== 'copilot') continue;
    const same = cur.kind === conf.kind && samePath(cur.sessions, conf.sessions) && samePath(cur.traces, conf.traces);
    if (same) return false;
    agentConfs.set('copilot', { ...cur, kind: conf.kind, sessions: conf.sessions, traces: conf.traces || null });
    console.log('[config] migrated copilot kind/path:', cur.kind + ' -> ' + conf.kind, '(' + conf.sessions + ')');
    return true;
  }
  return false;
}

// Copilot 初接入前可能已有一个自动项被旧的通用探测误接到错误父目录；候选路径命中真实格式时纠正它。
function migrateCopilotKindAndPath() {
  return migrateCopilotKind();
}

// dsh 接入前，本机那条 dsh 是**手工加的**、kind 填的是 atomcode（当时没有解析器，这是唯一办法）。
// 现在有了真解析器，这些老配置必须纠正过来，否则它们挡在自动发现前面（discoverAgents 见名字已存在
// 就不接管），侧栏会一直是 0 条 —— 正是 kimi 当年「升级过的机器上完全看不出来」的翻版。
//
// 判据取**内容**而不是名字/路径：这个条目指向的目录（或它下面的 sessions/）里确实躺着 dsh 的
// 会话文件，才算它是 dsh。这样两种历史填法都能覆盖 —— 填 sessions 目录本身（本机就是这样）、
// 填 .dsh 基目录、以及用户把它命名成了别的名字。不看名字也顺带避免了「同名但不是 dsh」的误伤：
// 目录里没有 dsh 会话文件就一律不动。
// 安全性：一个目录里真有 dsh 会话文件时，原来的 kind 本来就读不出任何东西（否则也不用纠正了），
// 所以这个纠正不会让任何**原本能用**的配置变坏。
function migrateDshKind() {
  let moved = false;
  for (const [name, conf] of [...agentConfs]) {
    if (conf.kind === 'dsh' || !conf.sessions) continue;
    const s = String(conf.sessions);
    if (!hasDshSessions(s) && !hasDshSessions(path.join(s, 'sessions'))) continue;
    agentConfs.set(name, { ...conf, kind: 'dsh' });
    console.log('[config] migrated dsh kind:', name, conf.kind, '-> dsh');
    moved = true;
  }
  return moved;
}

// Trae 系解析器升级：SQLCipher 库现在能读了（见 parsers/traedb.mjs），老配置（tracecode/tracework，
// sessions 指向 logs 目录）要改接 database.db —— 库里有 token/工具/正文，renderer.log 只有事件骨架。
// 与 discoverAgents 的重嗅探是同一件事的两条路：source:auto 的条目靠重嗅探自愈，这里专门兜
// **手工添加**的（source:manual 不参与重嗅探，不迁移就是永远读不到库里的东西）。
// 判据取**实际文件**（traeDbFile 沿候选路径找 database.db），不看配置里怎么命名；
// 密钥没配的场景由主文件自动回退 renderer.log —— 迁过来至少不会比现在差。
function migrateTraeKind() {
  let moved = false;
  for (const [name, conf] of [...agentConfs]) {
    if (conf.kind !== 'tracecode' && conf.kind !== 'tracework') continue;
    if (!conf.sessions) continue;
    const db = traeDbFile(String(conf.sessions)) || traeDbFile(path.dirname(String(conf.sessions)));
    if (!db) continue;
    agentConfs.set(name, { ...conf, kind: 'traedb', sessions: db });
    console.log('[config] migrated trae kind:', name, conf.kind, '-> traedb', '(' + db + ')');
    moved = true;
  }
  return moved;
}

function loadConfig() {
  agentConfs.clear();
  let j = null;
  try { j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {
    // 回退：**同目录**下的旧文件名。覆盖两种人 —— 手工把老目录拷到新路径的，以及老版本刚写过的。
    // 读到就顺手改名为 config.json（与 loadIndex 把旧单文件索引改名成 .bak 同一套路）：
    // 否则下次还走回退，而且会出现「读的是旧名、写的是新名」两份配置。
    try {
      const old = path.join(DATA_DIR, LEGACY_CONFIG_NAME);
      j = JSON.parse(fs.readFileSync(old, 'utf8'));
      try { fs.renameSync(old, CONFIG_FILE); console.log('[config] 配置文件名 ' + LEGACY_CONFIG_NAME + ' 已改为 config.json'); } catch {}
    } catch {}
  }
  // 保险丝（见 saveConfig 开头）：读到配置就一切照常；一条都没读到、而老配置还在旧位置 → 禁止落盘。
  // 它防的不是「搬迁逻辑写错了」，而是「搬迁逻辑将来被改错了」—— 那条链一旦走通是不可逆的。
  configMissingWithLegacy = !j && !!legacyWithConfig();
  // 预置只在「没有配置」时发生（全新安装 / v1 老配置迁移）。
  // v2/v3 配置就是用户意图的完整快照：删过的 agent 不能再被这里重新塞回来（否则又是删不掉）。
  if (!j || j.v === 1) {
    for (const [n, c] of Object.entries(DEFAULT_AGENTS)) agentConfs.set(n, { ...c, builtin: true, enabled: true, source: 'builtin' });
  }
  if (j && (j.v === 2 || j.v === 3)) {
    // 扫描节奏：只接受白名单值，坏值回落到默认（0 = 不实时更新/暂停定时扫描）
    if (SCAN_CHOICES.includes(j.scanMs)) scanMs = j.scanMs;
    if (IDLE_CHOICES.includes(j.idleExitMs)) idleExitMs = j.idleExitMs;
    loadCtxWindows(j.ctxWindows); // 上下文窗口表：模型名（或前缀）-> 容量，认不出的留 0
    for (const [n, c] of Object.entries(j.agents || {})) {
      // builtin 仅作展示标记（预置项），不再决定能否删除
      const isPreset = Object.prototype.hasOwnProperty.call(DEFAULT_AGENTS, n);
      agentConfs.set(n, { ...c, builtin: isPreset, enabled: c.enabled !== false });
    }
    if (j.v === 2 && migratePresets()) saveConfig();
  } else if (j && j.v === 1) {
    // v1 无损迁移：custom -> agents，source:manual
    for (const [n, c] of Object.entries(j.custom || {})) agentConfs.set(n, { ...c, builtin: false, enabled: true, source: 'manual' });
    console.log('[config] migrated v1 -> v2');
    saveConfig();
  }
  // R15：无论哪个版本，都把历史 kimi-code 改名为 kimi（改了就落盘）
  const migrated = migrateKimiRename();
  const migratedCopilot = migrateCopilotKindAndPath();
  // dsh 同理：手工加的那条要把 kind 从 atomcode 纠正过来（见 migrateDshKind）
  // trae 系同理：tracecode/tracework 的老配置改接 SQLCipher 库（见 migrateTraeKind）
  // R18：generic-jsonl 的规则校验 + 口径版本管理（loadIndex 之前必须做完 —— 恢复 index 要拿
  // rulesRev/rulesHash 逐文件比对；这里必须在首次 loadIndex 前把 rulesHash 算好挂到 conf 上）
  const genericChanged = validateGenericConfigs();
  if (migrateDshKind() || migrateTraeKind() || migrated || migratedCopilot || genericChanged) saveConfig();
}

// R18：generic-jsonl 声明式规则的集中校验与版本管理。每个 kind=generic-jsonl 的 agent：
//   1) rules 过 validateGenericRules —— 校验失败回落 enabled:false，错误明细挂在 rulesErrors 上
//      （诊断页据此说出**具体哪条 rule 坏了**，不静默扫出 0 条；修好规则后错误清除，
//      enabled 仍要用户手动恢复 —— 避免「改对一个字段就让停用的 agent 自己上线」的意外）；
//   2) rulesHash 变了（= 落盘 turns 口径变了）自动 bump rulesRev。不靠人记 bump：
//      index 恢复按 rr/rh 逐文件比对，版本对不上整份丢弃重扫，不会出现「半新半旧」。
function validateGenericConfigs() {
  let changed = false;
  for (const [name, c] of agentConfs) {
    if (c.kind !== 'generic-jsonl') continue;
    const errs = validateGenericRules(c.rules);
    const hash = genericRulesHash(c.rules || {});
    if (!c.rulesRev) c.rulesRev = 1;                       // 首次声明
    else if (c.rulesHash && c.rulesHash !== hash) c.rulesRev++;  // rules 变了
    if (c.rulesHash !== hash) changed = true;
    c.rulesHash = hash;
    if (errs.length) {
      if (c.enabled !== false) {
        console.error('[config] generic-jsonl 规则校验失败，回落禁用：' + name + ' —— ' +
          errs.map(e => e.rule + '：' + e.msg).join('；'));
      }
      c.enabled = false;
      c.rulesErrors = errs;
    } else if (c.rulesErrors && c.rulesErrors.length) {
      delete c.rulesErrors;
      changed = true;
    }
  }
  return changed;
}

// ---------------- 环境诊断（/api/diagnose） ----------------
// 给每个候选 agent 逐个候选目录报「在不在 / 认成什么格式 / 没认出来是为什么 / 接没接上」。
// 目的：把「目录就在那、但格式没识别」这种静默情况显式暴露出来，补解析器有的放矢（见需求书 §3.6）。
// 只在用户点开诊断时调用，不做缓存。
const DB_RE = /\.(db|sqlite|sqlite3|vscdb)$/i;
function dirHint(base) {
  let names; try { names = fs.readdirSync(base).slice(0, 60); } catch { return null; }
  if (!names.length) return '空目录';
  const sq = names.filter(n => DB_RE.test(n));
  // 数据库常常放在子目录里（cursor 的就是 <base>/ai-tracking/ai-code-tracking.db），
  // 只扫顶层会把「这里其实有 sqlite」漏掉——而 A3 的决策正需要看到它。往下探一层，限量扫。
  for (const n of names.slice(0, 12)) {
    if (sq.length >= 3) break;
    if (!isDir(path.join(base, n))) continue;
    let sub; try { sub = fs.readdirSync(path.join(base, n)).slice(0, 40); } catch { continue; }
    for (const s of sub) if (DB_RE.test(s)) sq.push(n + '/' + s);
  }
  const head = names.slice(0, 8).map(n => (isDir(path.join(base, n)) ? n + '/' : n)).join(' ');
  let out = '顶层：' + head + (names.length > 8 ? ' …' : '') +
    (sq.length ? '；含 sqlite 数据库（' + sq.slice(0, 3).join(', ') + '）——零依赖原则下读不了，需先决策' : '');
  // cursor 的常见「路径明明对、却一条也扫不到」：它的 projects/<slug>/ 里，**只有跑过 Agent 模式的项目**
  // 才有 agent-transcripts/；只聊过天的项目只有 mcps/ 和 terminals/。
  // 这不是解析器坏了，也不是路径写错了 —— 直接说出来，省得往那两个方向查。
  const projDir = path.join(base, 'projects');
  if (isDir(projDir)) {
    try {
      let withT = 0, without = 0;
      for (const s of fs.readdirSync(projDir).slice(0, 60)) {
        if (!isDir(path.join(projDir, s))) continue;
        if (isDir(path.join(projDir, s, 'agent-transcripts'))) withT++; else without++;
      }
      if (!withT && without) out += '；projects/ 下有 ' + without + ' 个项目目录，但没有一个含 agent-transcripts —— Cursor 的 Chat 不落这个目录，只有 Agent 模式的会话才写，说明这台机器上还没跑过 Agent 会话';
      else if (withT) out += '；projects/ 下有 ' + withT + ' 个项目含 agent-transcripts（有 Agent 会话）';
    } catch {}
  }
  return out;
}

function diagnose() {
  const cnt = counts().agents;
  const rows = [];
  const describe = (name, conf, cands) => {
    const row = {
      name, registered: !!conf, enabled: conf ? conf.enabled !== false : null,
      kind: conf?.kind || null, sessions: conf?.sessions || null, traces: conf?.traces || null,
      source: conf?.source || null, missing: !!(conf && conf.missing), entries: cnt[name] || 0,
      ownedBy: conf ? (dirTaken(conf, name) || null) : null, candidates: cands,
      ruleErrors: conf?.rulesErrors || null,   // R18 generic-jsonl：坏规则明细（诊断页要能说出哪条 rule 坏了）
    };
    const hit = cands.find(c => c.kind && !c.probe);   // 探路路径不算「认出来了」，见 PROBE_ONLY_BASES
    if (!conf) {
      // 认出来了但没注册给它：多半是同一份目录已经被别的 agent 接了（如手工加的 codeart 与
      // 自动发现名单里的 codearts 指向同一个 codearts-agent 目录），别误报成「需要写新解析器」
      const owner = hit ? dirTaken({ sessions: hit.sessions, traces: null }, name) : null;
      if (hit && owner) {
        row.state = 'owned';
        row.stateText = '已由 ' + owner + ' 接入';
        row.note = '同一份目录（' + hit.path + '），避免重复扫描所以不让 ' + name + ' 再接一次';
      } else if (hit) {
        row.state = 'unrecognized';
        row.stateText = '目录在但未识别';
        row.note = hit.path + ' —— 嗅探没认出来，需要新增解析器';
      } else {
        // 「目录在但整棵子树都没认出来」和「压根没装」必须分开：前者正是要补解析器的目标
        // （cursor/copilot 就是这一类），混进灰色「未安装」里就等于又静默了。
        const any = cands.find(c => c.exists);
        if (any) {
          row.state = 'unrecognized';
          row.stateText = '目录在但未识别';
          row.note = any.path + ' —— ' + (any.probe
            ? '这是尚未接入的变体（探路路径，不参与自动发现），需要先拿到它的日志样本再写解析器'
            : '目录在，但整棵子树都没被认成已知格式，需要新增解析器');
        } else {
          row.state = 'absent'; row.stateText = '未安装'; row.note = '候选目录都不存在';
        }
      }
    } else if (!row.enabled) {
      row.state = 'disabled'; row.stateText = '已禁用';
      // generic-jsonl 的「被禁用」多半不是手关的：rules 校验失败在 loadConfig 阶段回落 enabled:false。
      // 不把坏的是哪条说清楚，用户面对一片空白只会以为路径写错了 —— 这里把 rule 名和原因逐条列出。
      row.note = (row.ruleErrors && row.ruleErrors.length)
        ? '声明式规则校验失败，已回落禁用（修好 config 里的 rules 后再手动启用）：' +
          row.ruleErrors.map(e => e.rule + ' —— ' + e.msg).join('；')
        : '在页面上被手动关掉了，不参与扫描';
    } else if (row.missing) {
      row.state = 'missing'; row.stateText = '目录消失'; row.note = '配置里的目录（' + (row.sessions || row.traces) + '）现在不存在';
    } else if (!row.entries) {
      row.state = 'empty'; row.stateText = '已接入 · 0 条';
      // dsh 的 zstd 需要 Node 22.15+。这一条必须**单独说**：笼统的「格式细节对不上」会把排查方向
      // 指向「去看日志里长什么样」，而真正该做的是升级 Node —— 换个版本的 Node 就全好了。
      row.note = (row.kind === 'dsh' && !DSH_ZSTD_OK)
        ? '目录认出来了，但 dsh 的会话是 zstd 压缩的，解压接口要 Node 22.15+（当前 ' + process.version +
          ' 的 zlib 里没有 zstdDecompressSync）——升级 Node 即可，不是路径或格式的问题'
        : (row.kind === 'zcode' && zcodeScanErr.get(name))
          ? '数据库认出来了，但最近一次读取失败：' + zcodeScanErr.get(name) +
            '（库被别的进程独占锁定、文件损坏或 schema 变了都会走到这里；面板会保留上一轮读到的数据，恢复后自动跟上）'
          : (row.kind === 'opencode' && opencodeScanErr.get(name))
            ? 'OpenCode 库认出来了，但最近一次读取失败：' + opencodeScanErr.get(name) +
              '（库被别的进程独占锁定、文件损坏或 schema 变了都会走到这里；面板会保留上一轮读到的数据，恢复后自动跟上）'
          : (row.kind === 'traedb' && traeDbErr.get(name))
            ? 'SQLCipher 库认出来了，但读不出来：' + traeDbErr.get(name) +
              '（库里是 Trae 的完整会话记录；没配 traeKey 时只能用 renderer.log 的骨架数据，' +
              '密钥的获取办法见 README「Trae 的 SQLCipher 库」一节）'
            : (row.kind === 'copilot' && copilotScanErr.get(name))
              ? 'Copilot 目录认出来了，但最近一次读取用量库失败：' + copilotScanErr.get(name) +
                '（正文仍会从 session-state/*/events.jsonl 解析；用量库恢复后自动补齐）'
            : (row.kind === 'traedb' )
              ? '库认出来了、也能解密，但一条会话都没解析出来（库可能是空的，或 schema 与已知版本不同）'
              : '目录认出来了、也在扫，但一条都没解析出来——多半是格式细节对不上';
    } else {
      row.state = 'ok'; row.stateText = '已接入'; row.note = row.kind + ' · ' + row.entries + ' 条';
      // 库读不出来、回退 renderer.log 时条目是有的（所以落在 ok 行），但必须把「为什么是日志数据」说清：
      // 不写的话这一行看着完全正常，用户不会知道卡片上少了 token 与工具明细是因为密钥没配。
      if (row.kind === 'traedb' && traeDbErr.get(name)) {
        const active = traeLogKindOf(row.sessions || '');
        row.note += '（已回退 ' + active + ' 日志解析：' + traeDbErr.get(name) + '）';
      }
    }
    return row;
  };
  for (const name of KNOWN_AGENTS) {
    const cands = [];
    // 探路路径排在**最后**：它们只用来「让人看见这台机器上有没有这个变体、里面长什么样」，
    // 不参与自动发现（原因见 PROBE_ONLY_BASES），所以就算被 sniffBase 兜底认成别的 kind，
    // 也不会盖过前面那些真候选 —— describe() 里 hit 取的是第一个 kind 非空的，就是为这个排序。
    // kimi 已注册时，把它**实际在扫的全部根**也列进来（桌面版那份 home 不在任何候选路径里，
    // 是从 daimon-storage.json 推出来的）——「我明明装了桌面版，怎么没数据」靠这行自查。
    // ⚠️ 这些是 **sessions 目录本身**，不是「基目录」，不能再丢给 sniffBase：
    // 它会把 basename==='sessions' 的路径按兜底分支判成 atomcode（本轮就踩到过）。
    // 所以直接按已知的 kind 报，不嗅探。
    const actual = name === 'kimi' ? rootsOf(agentConfs.get(name)) : [];
    for (const p of actual) {
      cands.push({
        path: p, exists: isDir(p), kind: agentConfs.get(name)?.kind || null, sessions: p,
        probe: false, known: true, hint: null,
        reason: isDir(p) ? null : '目录不存在（配置里还记着，下次扫描会摘掉）',
      });
    }
    const real = candidateBases(name).filter(p => !actual.includes(p)).map(p => ({ path: p, probe: false }));
    const probe = probeBases(name).map(p => ({ path: p, probe: true }));
    for (const { path: base, probe: isProbe } of [...real, ...probe]) {
      const exists = isDir(base);
      let conf = null, err = null;
      if (exists) { try { conf = sniffBase(base); } catch (e) { err = e.message; } }
      let hint = null;
      if (exists && !conf) { try { hint = dirHint(base); } catch {} }
      cands.push({
        path: base, exists, kind: conf ? conf.kind : null, sessions: conf ? conf.sessions : null,
        probe: isProbe,   // 探路路径：诊断照列，自动发现不碰（见 PROBE_ONLY_BASES）
        reason: err ? ('嗅探报错：' + err) : (!exists ? '目录不存在' : (conf ? null : '目录存在但未识别到已知日志结构')),
        hint,
      });
    }
    rows.push(describe(name, agentConfs.get(name), cands));
  }
  // 名单外的手工项（如 codeart）也列出来，否则「我加的 agent 跑哪去了」没法自查
  for (const [name, conf] of agentConfs) {
    if (KNOWN_AGENTS.includes(name)) continue;
    rows.push(describe(name, conf, [{ path: conf.sessions || conf.traces || '', exists: confAvailable(conf), kind: conf.kind, sessions: conf.sessions || null, reason: null, hint: null }]));
  }
  rows.sort((a, b) => (b.entries - a.entries) || a.name.localeCompare(b.name));
  // version/build 一起报出去：「我装的是新版、为什么没有新功能」这类问题，第一步就得能看出**正在伺候你的服务**是哪一版
  // platform 一起报出去：这份诊断经常是**别的机器**（mac / Linux / 鸿蒙 PC）上截的图，
  // 而候选路径是按 process.platform 分支展开的 —— 不写平台，收到截图的人没法判断
  // 「这条路径不存在」是在哪套约定下不存在的，也没法确认鸿蒙 PC 的 Node 到底报什么值。
  return { home: HOME, platform: process.platform, port: PORT, dataDir: DATA_DIR, version: VERSION, build: BUILD, known: KNOWN_AGENTS, agents: rows };
}

// 自动发现：KNOWN_AGENTS 名单逐个探测；已注册的 source:auto 条目目录消失/被他人占用则自动摘除（不报错）
// 同一份日志目录只允许一个 agent 扫：用户手工加的 codeart 和自动发现的 codearts 指向同一个
// codearts-agent 目录，两个都注册会重复扫/重复灌条目，自动发现这边让位（手工配置优先）
// （重组脚本误删后对照备份补回）
function dirTaken(conf, self) {
  const norm = p => (p ? (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)) : '');
  for (const [n, c] of agentConfs) {
    if (n === self) continue;
    if (conf.sessions && rootsOf(c).some(p => norm(p) === norm(conf.sessions))) return n;
    if (conf.traces && norm(c.traces) === norm(conf.traces)) return n;
  }
  return null;
}

// 配置里的根是否真的存在（missing 判定）；重组脚本误删后对照备份补回
function confAvailable(c) {
  // zcode / traedb / opencode 的根是**数据库文件**而不是目录（sessions 存的是 db 路径）
  if (c.kind === 'zcode' || c.kind === 'traedb' || c.kind === 'opencode') return !!(c.sessions && isFile(c.sessions));
  return rootsOf(c).some(isDir) || (c.traces && isDir(c.traces));
}

function discoverAgents() {
  for (const name of KNOWN_AGENTS) {
    const cur = agentConfs.get(name);
    if (cur) {
      const owner = cur.source === 'auto' ? dirTaken(cur, name) : null;
      if (cur.source === 'auto' && (!confAvailable(cur) || owner)) {
        purgeAgent(name);
        agentConfs.delete(name);
        saveConfig();
        agentNotices.push({ removed: name });
        console.log('[discover] removed (' + (owner ? 'dir owned by ' + owner : 'dir gone') + '):', name);
        continue;
      }
      // source:auto 的 kind 可能因解析器升级而过时（如 codex 早期被当成 atomcode），重新嗅探自愈
      if (cur.source === 'auto' && cur.sessions) {
        const base = cur.kind === 'copilot' ? cur.sessions : path.dirname(cur.sessions);
        const re = sniffBase(base);
        if (re && (re.kind !== cur.kind || re.sessions !== cur.sessions)) {
          const old = cur.kind;
          cur.kind = re.kind; cur.sessions = re.sessions; cur.traces = re.traces;
          purgeAgent(name);
          saveConfig();
          console.log('[discover] kind updated:', name, old + ' -> ' + re.kind);
        }
      }
      continue;
    }
    for (const base of candidateBases(name)) {
      const conf = sniffBase(base);
      if (!conf) continue;
      const owner = dirTaken(conf, name);
      if (owner) { console.log('[discover] skip', name, '(dir already served by', owner + ')'); break; }
      agentConfs.set(name, { ...conf, builtin: false, enabled: true, source: 'auto' });
      saveConfig();
      agentNotices.push({ added: name });
      console.log('[discover] found:', name, '->', conf.kind, conf.sessions || conf.traces);
      break;
    }
  }
  // kimi 的桌面版根要单独处理两件事 —— 它**不在 candidateBases 里**（得先读桌面版的
  // daimon-storage.json 才知道数据根在哪），所以上面那个候选循环碰不到它：
  //   (a) 机器上**只有桌面版**、没装 kimi-code CLI 时必须靠这里注册
  //       —— 否则「装了桌面版却一条都看不到」，正是需求书要避免的那种静默；
  //   (b) 两者都有时，把桌面版那份挂成额外根。
  // 两者都每轮**重算**：桌面版卸载了、或用户把数据根挪到别的盘，死路径会自己掉出去。
  const kimiRoots = () => kimiDesktopSessionsRoots().filter(r => !dirTaken({ sessions: r, traces: null }, 'kimi'));
  const kimi = agentConfs.get('kimi');
  if (!kimi) {
    const roots = kimiRoots();
    if (roots.length) {
      agentConfs.set('kimi', {
        kind: 'kimi', sessions: roots[0], sessionsExtra: roots.slice(1), traces: null,
        builtin: false, enabled: true, source: 'auto',
      });
      saveConfig();
      agentNotices.push({ added: 'kimi' });
      console.log('[discover] found (desktop): kimi ->', roots.join('  |  '));
    }
  } else {
    const extra = kimiRoots().filter(r => r !== kimi.sessions);
    if ((kimi.sessionsExtra || []).join('\n') !== extra.join('\n')) {
      // 根集合变了就整份重扫：否则旧根的条目会一直留着（evictIfNeeded 只管 LRU 上限，不清死路径）
      purgeAgent('kimi');
      kimi.sessionsExtra = extra;
      saveConfig();
      console.log('[discover] kimi roots:', [kimi.sessions, ...extra].join('  |  '));
    }
  }
}

// 给「没认出来」的路径配一句**原因**。
//
// 为什么必须配：手动添加失败时，原来只回一串路径，而**光看路径什么都判断不出来** ——
// 是目录压根不存在？还是目录在、只是里面不是我们认识的结构？这两种情况的下一步动作完全不同
// （前者让用户确认路径，后者要去看目录里到底是什么），但提示长得一模一样，只能来回猜。
// 措辞与 diagnose() 里那份保持一致（同一套判断，别两处各写一句不一样的话）。
function sniffWhyNot(base, conf) {
  if (conf) return '识别为 ' + conf.kind;                 // 正常走不到（认出来就不会问原因）
  if (!isDir(base)) return '目录不存在';
  try { const h = dirHint(base); return '目录在，但没认出已知结构' + (h ? '：' + h : ''); }
  catch { return '目录在，但没认出已知结构'; }
}

function addAgent(rawName, manualPath) {
  const name = String(rawName || '').trim().toLowerCase();
  if (!/^[\w][\w-]{0,31}$/.test(name)) return { ok: false, error: '名称需为 1-32 位字母/数字/下划线/中划线' };
  if (agentConfs.has(name)) return { ok: false, error: '已存在同名 agent' };
  if (manualPath) {
    const p = String(manualPath).trim();
    if (p.startsWith('\\\\') || p.startsWith('//')) return { ok: false, error: '不支持网络盘 / UNC 路径' };
    const abs = path.resolve(p);
    const conf = sniffBase(abs);
    if (!conf) {
      return {
        ok: false,
        error: '指定路径下未识别到日志结构 —— 原因见下面这行（该目录可以是 agent 根目录，也可以是 sessions / projects 目录本身）',
        tried: [p + ' —— ' + sniffWhyNot(abs, null)],
      };
    }
    agentConfs.set(name, { ...conf, builtin: false, enabled: true, source: 'manual' });
    return { ok: true, name, ...conf, source: abs };
  }
  const tried = [];
  for (const base of candidateBases(name)) {
    const conf = sniffBase(base);
    if (conf) { agentConfs.set(name, { ...conf, builtin: false, enabled: true, source: 'manual' }); return { ok: true, name, ...conf, source: base }; }
    tried.push(base + ' —— ' + sniffWhyNot(base, null));
  }
  return { ok: false, error: '未找到该 agent 的日志目录。下面是逐个试过的路径与各自的原因' + (manualPath ? '' : '（也可以直接在「日志路径」里手动指一个）'), tried };
}

// 清除某 agent 的全部内存状态（files/entries/srcs/pidCwd），并排队 SSE remove 事件
function purgeAgent(name) {
  for (const [p, f] of files) if (f.agent === name) files.delete(p);
  for (const [id, e] of entries) if (e.agent === name) { entries.delete(id); srcs.delete(id); removedIds.push(id); }
  for (const k of [...pidCwd.keys()]) if (k.startsWith(name + '|')) pidCwd.delete(k);
  sorted.cache = null;
}

function removeAgent(name) {
  const conf = agentConfs.get(name);
  if (!conf) return { ok: false, error: '不存在该 agent' };
  // 预置项同样可删：v2 配置是用户意图的完整快照，删掉后 loadConfig 不会再把它塞回来
  purgeAgent(name);
  agentConfs.delete(name);
  saveConfig();
  return { ok: true };
}

function toggleAgent(name, enabled) {
  const conf = agentConfs.get(name);
  if (!conf) return { ok: false, error: '不存在该 agent' };
  enabled = !!enabled;
  if ((conf.enabled !== false) === enabled) return { ok: true, enabled };
  conf.enabled = enabled;
  if (!enabled) purgeAgent(name);
  saveConfig();
  return { ok: true, enabled };
}

// ---------------- index 持久化（按 kind 分片，仅 OFF_KINDS） ----------------
function loadIndex() {
  let n = 0;
  const restore = (arr, rev) => {
    for (const [p, f] of arr || []) {
      if (!OFF_KINDS.has(f.kind)) continue;
      // 解析器改过口径的 kind：老 rev 的 state 直接丢弃（让它重扫），否则恢复出来的是旧口径条目。
      // 例外：generic-jsonl（R18）不按 kind 级 rev 走 —— 同一 kind 下每个 agent 的 rules 各不相同，
      // 口径版本（rulesRev/rulesHash）随 config 按 agent 落盘，这里逐文件比对，对不上整份丢弃重扫。
      if (f.kind === 'generic-jsonl') {
        const gc = agentConfs.get(f.agent);
        if (!gc || gc.kind !== 'generic-jsonl') continue;
        if (f.rr !== gc.rulesRev || f.rh !== gc.rulesHash) continue;
      } else {
        const need = PARSER_REV[f.kind];
        if (need != null && rev !== need) continue;
      }
      // 恢复前校验 mtime/size 与磁盘一致，不一致丢弃让其重扫
      let st; try { st = fs.statSync(p); } catch { continue; }
      if (st.mtimeMs !== f.m || st.size !== f.s) continue;
      if ((f.kind === 'claude' || f.kind === 'buddyjsonl') && f.data?.turns) for (const t of f.data.turns) if (t.mids && !Array.isArray(t.mids)) t.mids = [];
      files.set(p, f); n++;
    }
  };
  // 旧版单文件迁移：agent-log-index.json (v2)
  try {
    const legacy = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'agent-log-index.json'), 'utf8'));
    if (legacy.v === 2) { restore(legacy.files); kindDirty.add('jsonl'); kindDirty.add('claude'); kindDirty.add('buddyjsonl'); kindDirty.add('codearts'); }
    fs.renameSync(path.join(DATA_DIR, 'agent-log-index.json'), path.join(DATA_DIR, 'agent-log-index.json.bak'));
    console.log('[index] migrated legacy single-file index');
  } catch {}
  try {
    for (const fn of fs.readdirSync(INDEX_DIR)) {
      if (!fn.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(INDEX_DIR, fn), 'utf8'));
        restore(j.files, j.rev);
      } catch {}
    }
  } catch {}
  if (n) console.log('[index] loaded', n, 'states');
}
let saveTimer = null;
function scheduleSave() { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveIndex(); }, 5000); }
function saveIndex() {
  if (!kindDirty.size) return;
  try {
    fs.mkdirSync(INDEX_DIR, { recursive: true });
    for (const kind of kindDirty) {
      const arr = [...files.entries()].filter(([, f]) => f.kind === kind);
      const fp = path.join(INDEX_DIR, kind + '.json');
      fs.writeFileSync(fp + '.tmp', JSON.stringify({ v: 2, rev: PARSER_REV[kind], files: arr }));
      fs.renameSync(fp + '.tmp', fp);
    }
    kindDirty.clear();
  } catch (e) { console.error('[index] save failed', e.message); }
}

// 解析器统一走 shared 的 markKind（shared 里 no-op），这里把「该落盘了」接回主文件的调度：
setSaveHook(scheduleSave);
// trace 解析器需要读 agentConfs 拿 sessions 目录（resolveCwd）
setAgentConfs(agentConfs);

// ---------------- scan loop ----------------
// 并发闸门：同步时代「一次 scanAll 跑到底」天然互斥；首扫分片让出事件循环之后，
// 定时扫描 / 手动刷新 / 增删 agent 随时可能插进半路，两个扫描同时写同一份 entries Map。
// 忙的时候分两种处理：
//   queueIfBusy=true（手动刷新 / 增删 agent）：记一个补扫，扫完再补一轮 —— 这类请求必须真的扫到，
//     暂停定时扫描时更是唯一一次机会；
//   queueIfBusy=false（定时轮）：直接跳过 —— 它自己会再排下一次，此刻补一轮纯属浪费。
let scanning = false;
let rescanQueued = false;
const yieldToLoop = () => new Promise(r => setImmediate(r));

function scanAll(queueIfBusy) {
  if (scanning) { if (queueIfBusy) rescanQueued = true; return; }
  scanning = true;
  try { scanAllSync(); } finally { scanning = false; }
}

function scanAllSync() {
  try {
    // qoder 模型名映射增量刷新（只读新出现的 runs 目录）：服务启动后用户换的新模型不用重启就对上名
    loadModelDisplayMap(QODER_RUNS_DIR);
    discoverAgents();
    for (const [agent, conf] of agentConfs) scanOneAgent(agent, conf);
    evictIfNeeded();
    broadcast();
  } catch (e) { console.error('[scan]', e.message); }
}

// 禁用 / 目录消失：两种情况都直接跳过（manual/builtin 目录消失标 missing 保留；source:auto 的已在 discoverAgents 摘除）
function agentScannable(conf) {
  if (conf.enabled === false) return false;
  conf.missing = !confAvailable(conf);
  return !conf.missing;
}

// 「这个 agent 该走哪条扫描分支」集中成一处：scanOneAgent 与分片版各写一份 if/else 迟早走偏
function scanBranch(conf) {
  switch (conf.kind) {
    case 'trace': return { kind: 'trace', list: conf.traces };
    case 'codearts': return { kind: 'codearts', list: conf.sessions };
    case 'claude': return { kind: 'claude', list: conf.sessions };
    case 'generic-jsonl': return { kind: 'generic-jsonl', list: conf.sessions };
    case 'buddyjsonl': return { kind: 'buddyjsonl', list: conf.sessions };
    case 'codex': return { kind: 'codex', list: conf.sessions };
    case 'gemini': return { kind: 'gemini', list: conf.sessions };
    case 'cursor': return { kind: 'cursor', list: conf.sessions };
    case 'dsh': return { kind: 'dsh', list: conf.sessions };
    case 'copilot': return { kind: 'copilot', list: conf.sessions };
    case 'zcode': return { kind: 'zcode', list: conf.sessions }; // list = db.sqlite 文件路径（不是目录）
    case 'opencode': return { kind: 'opencode', list: conf.sessions }; // list = opencode.db 文件路径（不是目录）
    case 'traedb': return { kind: 'traedb', list: conf.sessions }; // list = database.db 文件路径（不是目录）
    // list 只用来判「有没有根可扫」；真正的遍历在 scanOneAgent 里按 rootsOf(conf) 逐个走
    case 'kimi': return { kind: 'kimi', list: rootsOf(conf)[0] || null };
    // tracecode / tracework：sessions 存的是 logs 目录（不是 sessions 子目录），
    // 解析器内部枚举 <timestamp>/window1/renderer.log
    case 'tracecode': return { kind: 'tracecode', list: conf.sessions };
    case 'tracework': return { kind: 'tracework', list: conf.sessions };
    default: return { kind: 'atomcode', list: conf.sessions }; // 未分类 kind = 原子码式「hash 会话目录」
  }
}

// Trae 的两个数据源（SQLCipher 库 / renderer.log）覆盖同一批会话，同时上线就是每轮两张重复卡片，
// 所以任何时刻只保留一边的条目：扫完当前这一边后，把这个 agent 名下**另一边的**条目清掉。
// 必须按 entries 里的实际存在清，不能只看内存 files —— tracecode 在 OFF_KINDS 里，它的文件状态
// 会从 index 恢复，光看内存会漏掉「上一版进程留下的条目」。
function purgeTraeOtherSide(agent, keepKind) {
  for (const [id, e] of entries) {
    if (e.agent !== agent) continue;
    const k = srcs.get(id)?.kind;
    if ((k === 'traedb' || k === 'tracecode' || k === 'tracework') && k !== keepKind) {
      entries.delete(id); srcs.delete(id); removedIds.push(id);
    }
  }
  sorted.cache = null;
}

// traedb 的取数编排：库优先，读不出来回退 renderer.log（同一个 agent 名下接着用，不另起 agent）。
//   库能读（ok / empty）→ 用库，清掉日志那边的旧条目；
//   库读不出来（nokey / fail）→ 回退日志（kind 与 logs 目录都由 db 路径反推），清掉库这边的旧条目。
// 为什么回退而不是只报错：没配密钥的人升级后看到的应与从前一样（renderer.log 那套），而不是一片空白；
// 加密参数变了/库暂时被写坏时也是同理 —— 有骨架看总好过没有，诊断页同时写着原因（traeDbErr）。
function scanTraeAgent(agent, conf, onlyFile) {
  const r = scanTraeDb(agent, conf.sessions, conf.traeKey);
  if (r === 'ok' || r === 'empty') { purgeTraeOtherSide(agent, 'traedb'); return; }
  const logKind = traeLogKindOf(conf.sessions);
  const logs = traeLogsFromDb(conf.sessions);
  if (!logs) return;   // 库读不出来、日志也没有：交给诊断页说原因，这里没有别的可做
  if (logKind === 'tracework') scanTraework(agent, logs, onlyFile);
  else scanTraecode(agent, logs, onlyFile);
  purgeTraeOtherSide(agent, logKind);
}

function scanOneAgent(agent, conf, onlyFile) {
  try {
    if (!agentScannable(conf)) return;
    const b = scanBranch(conf);
    if (!b.list) return;
    if (b.kind === 'trace') scanTraces(agent, b.list);
    else if (b.kind === 'codearts') scanCodearts(agent, b.list, onlyFile);
    else if (b.kind === 'claude') scanClaude(agent, b.list, onlyFile);
    // generic-jsonl（R18）：声明式接入的 claude 同族逐行 jsonl，rules/sniff 全在 conf 上
    else if (b.kind === 'generic-jsonl') scanGeneric(agent, conf, b.list, onlyFile);
    else if (b.kind === 'buddyjsonl') scanBuddy(agent, b.list, onlyFile);
    else if (b.kind === 'codex') scanCodex(agent, b.list);
    else if (b.kind === 'gemini') scanGemini(agent, b.list);
    else if (b.kind === 'cursor') scanCursor(agent, b.list);
    else if (b.kind === 'dsh') scanDsh(agent, b.list);
    // Copilot：正文在 session-state/*/events.jsonl，用量由同根 session-store.db 补齐；ide/*.lock 不是会话正文。
    else if (b.kind === 'copilot') scanCopilot(agent, b.list);
    else if (b.kind === 'zcode') scanZcode(agent, b.list);
    // OpenCode：会话全在一个明文 SQLite 库里（不需要解密），按 db+wal 签名整库只读重读
    else if (b.kind === 'opencode') scanOpencode(agent, b.list);
    // traedb：库优先 + 读不出来回退 renderer.log（两边的取舍见 scanTraeAgent）
    else if (b.kind === 'traedb') scanTraeAgent(agent, conf, onlyFile);
    // kimi 可能有多个根（CLI 的 ~/.kimi-code + 桌面版的 runtime/kimi-code/home），逐个扫
    else if (b.kind === 'kimi') for (const root of rootsOf(conf)) scanKimi(agent, root);
    // tracecode / tracework：sessions 是 logs 根目录，解析器内部枚举 <timestamp>/window1/renderer.log
    else if (b.kind === 'tracecode') scanTraecode(agent, b.list, onlyFile);
    else if (b.kind === 'tracework') scanTraework(agent, b.list, onlyFile);
    else for (const dir of atomcodeDirs(b.list)) {
      const names = listDirCached(dir);
      if (!names) continue;
      scanAtomcodeDir(agent, names, dir);
    }
  } catch (e) { console.error('[' + agent + ']', e.message); }
}

// 分片粒度：这三个 kind 在真实数据上一整段就有 0.7~1.3s（本机实测 claude 1.16s / buddyjsonl 1.02s /
// codearts 0.70s），而它们慢的原因都是「一个目录里堆了几十个上百个会话文件」
// （.claude/projects 里一个项目 86 个、.codebuddy/projects 里一个项目 100 个、codearts 20 个 .log 共 69MB），
// 所以按目录切还不够，要切到**单个文件**。其余 kind 一段几十 ms，切了只是白添调用，整段同步扫完。
const SLICE_BY_FILE = new Set(['claude', 'buddyjsonl', 'codearts']);

// 切片清单 = 这些 kind 下面要挨个扫的文件。非目标文件也列进去无所谓：
// 扫描器自己会按扩展名/正则跳过，多出来的是一次几十微秒的空调用。
function sliceFiles(kind, root) {
  const out = [];
  if (kind === 'codearts') {
    for (const n of listDirCached(root) || []) out.push(path.join(root, n));
    return out;
  }
  for (const slug of listDirCached(root) || []) {
    const dir = path.join(root, slug);
    for (const n of listDirCached(dir) || []) out.push(path.join(dir, n));
  }
  return out;
}

// 原子码的切片：一个 hash 目录里可能堆着几千个会话文件（本机实测 2200 个，单这一坨就 ~0.6s），
// 按目录切不够，要按「同一目录下的一批会话」再切。
// 关键约束：一个会话的 .jsonl 和 .meta 必须落在同一批 —— scanAtomcodeDir 用同批的 jsonls
// 给 meta 补轮次时间戳/预览，拆开首扫就会全变成无预览条目（且下次 meta 没变不再重扫，不会自愈）。
// 所以按「去掉扩展名后的会话名」分组，再按组切批，而不是直接切文件列表。
function atomcodeBatches(names, size) {
  const groups = new Map(); // 会话名 -> 它的文件（.jsonl + .meta）
  for (const n of names) {
    const base = n.replace(/\.(jsonl|meta)$/, '');
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(n);
  }
  const out = [];
  let cur = [];
  for (const files of groups.values()) {
    for (const f of files) cur.push(f);
    if (cur.length >= size) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}

// 让出的粒度按**时间预算**而不是「每个单位让一次」。
// 本机实测：Windows 上单次 setImmediate 往返约 1.5ms，按文件让（几百次）会凭空多花 ~0.4s，
// 热启动的整轮重扫从 554ms 涨到 943ms —— 页面就得在「扫描中」多待半秒。
// 改成「攒够 ~40ms 才让一次」：最坏请求延迟仍被压在几十 ms，让出次数降到个位数。
const SLICE_BUDGET_MS = 40;
function makeSlicer() {
  let deadline = Date.now() + SLICE_BUDGET_MS;
  return async function tick() {
    if (Date.now() < deadline) return;
    await yieldToLoop();
    deadline = Date.now() + SLICE_BUDGET_MS;
  };
}

// 首扫专用：单个 agent 的分片扫描。原子码按「一批会话文件」拆，claude/buddy/codearts 按单个会话文件拆，
// 其余 kind 单个体量小，直接交给同步版 —— 免得把简单路径也改成 async 引新 bug。
async function scanAgentChunked(agent, conf) {
  if (!agentScannable(conf)) return;
  const b = scanBranch(conf);
  if (!b.list) return;
  const tick = makeSlicer();
  if (b.kind === 'atomcode') {
    for (const dir of atomcodeDirs(b.list)) {
      const names = listDirCached(dir);
      if (!names) continue;
      for (const batch of atomcodeBatches(names, 100)) {
        scanAtomcodeDir(agent, batch, dir);
        await tick();
      }
    }
    return;
  }
  if (!SLICE_BY_FILE.has(b.kind)) { scanOneAgent(agent, conf); return; }
  for (const fp of sliceFiles(b.kind, b.list)) {
    scanOneAgent(agent, conf, fp);
    await tick();
  }
}

// 首扫分片版：每扫完一个 agent 让出一次事件循环 —— 这是本任务的关键。
// 同步跑几秒会把事件循环占死，页面连不上（TCP backlog 里躺着）、进度事件发出去也没人收。
// 只有首扫走这里；定时/手动补扫仍走同步版（一轮就几十~几百 ms，拆开只会让「扫描中」每个周期闪一次）。
async function scanAllChunked() {
  if (scanning) { rescanQueued = true; return; }
  scanning = true;
  scanState = { done: 0, total: agentConfs.size, agent: '' };
  try {
    loadModelDisplayMap(QODER_RUNS_DIR);
    discoverAgents();
    scanState.total = agentConfs.size;
    scanEvent('start');
    let done = 0;
    for (const [agent, conf] of agentConfs) {
      scanState.agent = agent;
      scanEvent('progress');       // 即将扫谁（done 是「已完成」数）
      await yieldToLoop();         // 让出：页面能连上、旧索引数据能查、hook 的 ping 能应答
      await scanAgentChunked(agent, conf);
      scanState.done = ++done;
      scanState.agent = '';
      broadcast();                 // 每段扫完推一次 —— 数据逐步出现，不是等全部扫完才一起冒出来
      scanEvent('progress');
    }
    evictIfNeeded();
    broadcast();
  } catch (e) { console.error('[scan]', e.message); }
  finally {
    scanning = false;
    scanState = null;
    scanEvent('done');
    if (rescanQueued) { rescanQueued = false; scanAll(true); } // 首扫期间被挡下的补扫（增删 agent / 手动刷新）
  }
}

// 当前扫描进度（null = 没在扫）。挂给 /api/events 的 hello：页面中途连上时靠它拿到进度，
// 否则要等到下一个分段才有事件（冷启动第一段就是 ~1.5s）。
// 进度不是「脏条目」，不进 dirty —— broadcast() 在没客户端时会把 dirty 清空，所以直接写给当前连着的人。
let scanState = null;
function scanEvent(phase) {
  if (!sseClients.size) return;
  const msg = { type: 'scanning', seq: ++bseq, phase, done: scanState ? scanState.done : 0, total: scanState ? scanState.total : 0, agent: scanState ? scanState.agent : '' };
  for (const res of [...sseClients]) sseWrite(res, msg);
}

// entries LRU：超上限淘汰最旧，但每个 agent 至少保留最近 KEEP_MIN_PER_AGENT 条
function evictIfNeeded() {
  if (entries.size <= MAX_ENTRIES) return;
  const perAgent = {};
  for (const e of entries.values()) perAgent[e.agent] = (perAgent[e.agent] || 0) + 1;
  const asc = [...entries.values()].sort((a, b) => (a.time || 0) - (b.time || 0));
  const target = MAX_ENTRIES - EVICT_BATCH;
  for (const e of asc) {
    if (entries.size <= target) break;
    if ((perAgent[e.agent] || 0) <= KEEP_MIN_PER_AGENT) continue;
    entries.delete(e.id); srcs.delete(e.id); removedIds.push(e.id); perAgent[e.agent]--;
  }
  sorted.cache = null;
  console.log('[lru] evicted to', entries.size);
}


function entryContent(id, full) {
  const src = srcs.get(id);
  if (!src) return null;
  const fstate = files.get(src.file);
  const version = fstate ? fstate.m + ':' + (fstate.off || 0) : null; // 前端据此判断进行中轮是否需重取
  try {
    if (src.kind === 'atomcode') {
      let out = null;
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.turn_id !== src.turn) continue;
        if (!out) out = { user: '', assistant: '', tools: [] };
        if (j.user && !out.user) out.user = String(j.user);
        // 一轮多 round：assistant 逐行累加（原为覆盖，中间输出会丢）
        if (j.assistant) out.assistant = out.assistant ? out.assistant + '\n\n---\n\n' + j.assistant : String(j.assistant);
        for (const tl of j.tools || []) {
          const fi = {}, fo = {};
          out.tools.push({ name: tl.name, input: trunc(tl.args, full, fi), inputTrunc: !!fi.t, output: trunc(tl.result, full, fo), outputTrunc: !!fo.t, error: !!tl.is_error });
        }
      }
      if (!out) out = { user: '', assistant: '', tools: [] };
      // 逐次 LLM 调用明细来自 datalog（sessions 里没有这个粒度），没有就空数组 → 页面那块不渲染。
      // 注意：sessions 的 .jsonl 可能是 0 字节（实测有这种会话），此时上面循环啥也没读到，
      // 但 datalog 照旧能给明细，所以 calls 必须挂在「读不到正文」这个分支之外。
      out.calls = datalogCalls(src, (entries.get(id)?.models || [])[0]);
      // 卡片上写着「N 次 LLM」却一条明细都拿不出来时，得说清为什么——不然看着像坏了。
      // 两种情况分开写：开关/目录压根没开（用户能去开），和这一轮恰好没落盘（只能等）。
      if (!out.calls.length) {
        const rc = entries.get(id)?.calls || 0;
        if (rc > 0) out.callsNote = datalogDir()
          ? `这一轮没有 datalog 记录（${rc} 次调用只剩轮级汇总）`
          : 'datalog 未开启（默认关闭），拿不到逐次明细';
      }
      out.v = version;
      return out;
    }
    if (src.kind === 'claude') {
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1, prevTs = 0;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      // 一次 API 响应（一个 message.id）在转录里**不是一个记录**：更常见的是一种区块一条记录，
      // 每条都带同一份 usage。实测一份本机会话：33 个 mid 里，[thinking] 一条、每个 [tool_use]
      // 各一条，于是「正文/工具块不在首条上」是常态而不是例外（15 份样本里 694 个带正文的 mid，
      // 687 个的正文不在首条上）。
      //   → 所以按 mid **归并**：调用只计一次（取首条，它带 usage 与耗时基准），区块全部收下。
      // 旧写法是「见过这个 mid 就 continue」，等于只认首条：症状是详情里「AI 输出」与
      // 「工具调用」整块空掉（calls 却照常显示，因为调用正是在首条上记的），看着像解析器没接上。
      const callByMid = new Map();   // mid -> 这一行明细（同时用于把正文回填到对应调用）
      const textByMid = new Map();   // mid -> 这次调用自己产出的正文
      const toolIds = new Set();     // tool_use 的 id：同一块被写进多条记录时不去重就是重复的工具行
      const texts = [];
      let anon = 0;                  // 没有 message.id 的记录：各算各的，别互相吞
      for (const line of lines) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'user') {
          const content = j.message?.content;
          // 工具结果按 tool_use_id 精确回填到对应工具（并行调用时不再错位；无 id 时退回第一个空 output）
          if (Array.isArray(content) && content.length && content.every(b => b && b.type === 'tool_result')) {
            if (turnIdx === src.turn) {
              if (j.timestamp) prevTs = Date.parse(j.timestamp) || prevTs;
              for (const b of content) {
                const t = (b.tool_use_id && out.tools.find(x => x.tid === b.tool_use_id)) || out.tools.find(x => !x.output);
                if (t) {
                  const c = b.content;
                  const fo = {};
                  t.output = trunc(c, full, fo);   // 内容块的拆解统一交给 toText()，这里不再各写一份
                  t.outputTrunc = !!fo.t;
                  if (b.is_error) t.error = 'error';
                }
              }
            }
            continue;
          }
          const text0 = claudeUserText(content);
          if (!text0) continue;
          if (claudeIsCommandText(text0)) continue; // 与 scanClaude 同口径跳过命令消息
          turnIdx++;
          if (turnIdx === src.turn) { out.user = text0; prevTs = j.timestamp ? Date.parse(j.timestamp) : 0; }
          continue;
        }
        if (j.type === 'assistant' && turnIdx === src.turn) {
          const ts = j.timestamp ? Date.parse(j.timestamp) : 0;
          const mid = j.message?.id || ('#' + (anon++));
          // 每次 LLM 调用只记一次：usage 与耗时基准取首条（较新的记录里 usage 各条相同，
          // 耗时仍是「首条时间 − 上一事件」，不能随第 N 条记录往后挪）
          let call = callByMid.get(mid);
          if (!call) {
            const u = j.message?.usage || {};
            call = {
              model: j.message?.model || '',
              tin: u.input_tokens || 0, tout: u.output_tokens || 0,
              tcache: (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
              dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0,
            };
            callByMid.set(mid, call);
            out.calls.push(call);
            if (ts) prevTs = ts;
          }
          const blocks = j.message?.content;
          if (!Array.isArray(blocks)) continue;
          for (const b of blocks) {
            if (!b) continue;
            if (b.type === 'text' && b.text) {
              texts.push(b.text);
              // 这次调用自己说了什么（而不是整轮拼起来的那坨）——「LLM 调用明细」展开就看这段
              const seg = String(b.text);
              textByMid.set(mid, textByMid.has(mid) ? textByMid.get(mid) + '\n' + seg : seg);
            } else if (b.type === 'tool_use') {
              if (b.id && toolIds.has(b.id)) continue;   // 同一块被重复写进多条记录
              if (b.id) toolIds.add(b.id);
              // 这次调用发起了哪些工具。没有工具的那几次不建空数组 ——
              // 否则每条明细都多一个 "tools":[] 白占带宽。
              const tname = b.name || '?';
              if (call.tools) call.tools.push(tname);
              else call.tools = [tname];
              const fi = {};
              out.tools.push({ name: b.name || '?', tid: b.id || null, input: trunc(JSON.stringify(b.input ?? ''), full, fi), inputTrunc: !!fi.t, output: '', error: null });
            }
          }
        }
        if (turnIdx > src.turn) break;
      }
      // 正文回填放在循环外：同一次响应的正文可能落在**任意一条**记录上（687/694 不在首条），
      // 边读边挂的话，只有「正文恰好与 usage 同条」的那 1% 能挂上。
      for (const [mid, call] of callByMid) {
        const seg = textByMid.get(mid);
        if (!seg) continue;
        const ft = {};
        call.text = trunc(seg, full, ft); call.textTrunc = !!ft.t;
      }
      out.assistant = texts.join('\n');
      return out;
    }
    // R18 generic-jsonl：声明式详情 —— 用同一套 rules 重读转录重建正文（工具输出回填不做，
    // 见 parsers/generic.mjs 的能力声明）。
    if (src.kind === 'generic-jsonl') {
      const e0 = entries.get(id);
      const conf = e0 ? agentConfs.get(e0.agent) : null;
      if (!conf || conf.kind !== 'generic-jsonl' || !conf.rules) {
        return { user: '', assistant: '', tools: [], calls: [], v: version, note: '该 agent 的声明式规则当前不可用（见环境诊断）' };
      }
      const out = genericEntryContent(src.file, src.turn, full, conf);
      out.v = version;
      return out;
    }
    if (src.kind === 'buddyjsonl') {
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1, prevTs = 0;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      const texts = [];
      const byMid = new Set();   // 同一次 LLM 调用的多条记录只算一次用量
      const byCallId = new Map(); // function_call_result 按 callId 精确回填（并行调用不错位）
      // 正文和用量常常**不在同一条记录上**：纯工具调用那几次的用量挂在 function_call 那条，
      // 正文挂在 message/assistant 那条，两边靠 providerData.messageId 关联。
      // 实测 20 份会话：313 个带正文的 mid，只有 102 个的正文与用量同条。
      // 所以整篇读完再按 mid 回填，别在读到正文的那一刻就往上挂（那时还不知道它属于哪次调用）。
      const callByMid = new Map();  // mid -> 这一行明细
      const textByMid = new Map();  // mid -> 这次调用自己产出的正文
      const toolsByMid = new Map(); // mid -> 这次调用发起了哪些工具（同一次响应并行调几个就有几条记录）
      for (const line of lines) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'message' && j.role === 'user') {
          const t0 = buddyUserText(j.content);
          if (!t0) continue; // 与 scanBuddy 同口径跳过注入/命令消息
          turnIdx++;
          if (turnIdx > src.turn) break;
          if (turnIdx === src.turn) { out.user = t0; prevTs = j.timestamp || 0; }
          continue;
        }
        if (turnIdx !== src.turn) continue;
        const ts = j.timestamp || 0;
        if (j.type === 'message' && j.role === 'assistant') {
          // 与 scanBuddy 同一口径：只在「带用量的记录」上按 messageId 去重计一次
          const c = buddyCall(j);
          if (c.usage && !(c.mid && byMid.has(c.mid))) {
            if (c.mid) byMid.add(c.mid);
            const call = { model: c.model, tin: c.usage.tin, tout: c.usage.tout, tcache: c.usage.tcache, dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0 };
            out.calls.push(call);
            if (c.mid) callByMid.set(c.mid, call);
          }
          for (const b of (Array.isArray(j.content) ? j.content : [])) {
            if (!b || b.type !== 'output_text' || !b.text) continue;
            const seg = String(b.text);
            texts.push(seg);
            // 正文记在当前记录自己的 mid 上（与上面记调用用的是同一个 messageId）
            if (c.mid) textByMid.set(c.mid, textByMid.has(c.mid) ? textByMid.get(c.mid) + '\n' + seg : seg);
          }
        } else if (j.type === 'function_call') {
          const c = buddyCall(j);
          if (c.usage && !(c.mid && byMid.has(c.mid))) {
            if (c.mid) byMid.add(c.mid);
            const call = { model: c.model, tin: c.usage.tin, tout: c.usage.tout, tcache: c.usage.tcache, dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0 };
            out.calls.push(call);
            if (c.mid) callByMid.set(c.mid, call);
          }
          const fi = {};
          const tool = {
            name: j.name || '?', tid: j.callId || null, ts,
            input: trunc(j.arguments ?? '', full, fi), inputTrunc: !!fi.t,   // 过 toText（trunc 内），别在这里 String() 掉对象
            output: '', error: null,
          };
          out.tools.push(tool);
          if (tool.tid) byCallId.set(tool.tid, tool);
          if (c.mid) {
            const arr = toolsByMid.get(c.mid);
            if (arr) arr.push(tool.name); else toolsByMid.set(c.mid, [tool.name]);
          }
        } else if (j.type === 'function_call_result') {
          // callId 精确配对；无 id 时退回第一个空 output（旧格式）
          const t = (j.callId && byCallId.get(j.callId)) || out.tools.find(x => !x.output);
          if (t) {
            const o = j.output;
            const fo = {};
            t.output = trunc(o, full, fo);   // 同 claude：内容块/对象的拆解统一交给 toText()
            t.outputTrunc = !!fo.t;
            if (j.status && j.status !== 'completed') t.error = j.status;
            if (ts && t.ts) t.dur = Math.max(0, ts - t.ts); // 工具自身耗时：调用 → 结果
          }
        } else {
          continue;
        }
        if (ts) prevTs = ts;
      }
      for (const [mid, call] of callByMid) {
        const seg = textByMid.get(mid);
        if (seg) {
          const ft = {};
          call.text = trunc(seg, full, ft); call.textTrunc = !!ft.t;
        }
        const tl = toolsByMid.get(mid);
        if (tl && tl.length) call.tools = tl;
      }
      out.assistant = texts.join('\n');
      return out;
    }
    if (src.kind === 'codex') {
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      const texts = [];
      const byCall = new Map(); // call_id -> tool（精确配对 input/output）
      for (const line of lines) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        const p = j.payload || {};
        if (p.type === 'task_started') { turnIdx++; continue; }
        if (turnIdx !== src.turn) { if (turnIdx > src.turn) break; continue; }
        // 同扫描侧：认 user_message 与 item_completed 两种方言（codexUserText 里有两者的样本）
        if (p.type === 'user_message' || p.type === 'item_completed') { if (!out.user) out.user = codexUserText(p); continue; }
        if (p.type === 'token_count') {
          const u = codexTokenUsage(j);
          if (u) out.calls.push({ model: '', tin: u.tin, tout: u.tout, tcache: u.tcache, dur: 0 });
          continue;
        }
        if (p.type === 'task_complete') { if (p.last_agent_message && !texts.length) texts.push(String(p.last_agent_message)); continue; }
        if (j.type !== 'response_item') continue;
        if (p.type === 'message' && p.role === 'assistant') {
          for (const c of p.content || []) if (c && (c.text || c.type === 'output_text')) texts.push(String(c.text || ''));
        } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
          const fi = {};
          const t = { name: p.name || p.tool_name || '?', tid: p.call_id || null, input: trunc(p.arguments ?? p.input, full, fi), inputTrunc: !!fi.t, output: '', error: null };
          out.tools.push(t);
          if (t.tid) byCall.set(t.tid, t);
        } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
          const t = (p.call_id && byCall.get(p.call_id)) || out.tools.find(x => !x.output);
          if (t) {
            const fo = {};
            // 这里就是同事截图里那两行 `[object Object],[object Object]` 的入口：
            // 较新版本的 codex 把 output 写成内容块数组，原来 trunc 里的 String() 直接把它串成了那样。
            t.output = trunc(p.output ?? p.content, full, fo);
            t.outputTrunc = !!fo.t;
          }
        }
      }
      out.assistant = texts.join('\n');
      return out;
    }
    if (src.kind === 'kimi') {
      // 与扫描同口径：turn.prompt 起轮，context.append_loop_event 里的 tool.call/result、text 落详情
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      const texts = new Map();  // uuid -> 正文片段（按出现顺序，见 content.part 那段注释）
      const byCall = new Map(); // toolCallId -> tool（tool.result 精确回填）
      for (const line of lines) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'turn.prompt') {
          turnIdx++;
          if (turnIdx > src.turn) break;
          // 与扫描同口径：桌面版注入的 <meta …/> 前缀在这里也要剥掉，否则详情里的「用户输入」是那行注入物
          if (turnIdx === src.turn && !out.user) out.user = stripKimiMeta(toText(j.input));
          continue;
        }
        if (turnIdx !== src.turn) continue;
        if (j.type === 'usage.record' && j.usage && j.usageScope === 'turn') {
          const u = j.usage;
          out.calls.push({ model: j.model || '', tin: (u.inputOther || 0) + (u.input || 0), tout: u.output || 0, tcache: (u.inputCacheRead || 0) + (u.inputCacheCreation || 0), dur: 0 });
          continue;
        }
        if (j.type !== 'context.append_loop_event' || !j.event) continue;
        const ev = j.event;
        if (ev.type === 'text') {
          // 老写法（原样保留）：正文直接挂在 event 上
          const t0 = toText(ev.text ?? ev.content);
          if (t0) texts.push(t0);
        } else if (ev.type === 'content.part' && ev.part) {
          // **实际形状**（CLI protocol 1.3 与桌面版 1.4 实测一致）：正文与思考都包在
          // `event.part` 里，`part.type` 是 'text' | 'think'。原来只认 `ev.type === 'text'`，
          // 而 ev.type 永远是 'content.part' —— 那个分支从接入起就没命中过，所以 kimi 的详情
          // 一直**没有助手正文**（卡片能出数字、能出用户输入，唯独正文那一段是空的）。
          // 这里只取正文；think 是模型推理过程，与其它 agent 一样不落详情。
          // 按 uuid 去重：实测两个版本都不重复写，但万一将来改成流式覆盖写，直接 push 会拼出重复正文。
          if (ev.part.type === 'text') {
            const t0 = toText(ev.part.text ?? ev.part.content);
            if (t0) texts.set(ev.uuid || ('#' + texts.size), t0);
          }
        } else if (ev.type === 'tool.call') {
          const fi = {};
          const t = { name: ev.name || '?', tid: ev.toolCallId || null, input: trunc(ev.args ?? ev.arguments, full, fi), inputTrunc: !!fi.t, output: '', error: null };
          out.tools.push(t);
          if (t.tid) byCall.set(t.tid, t);
        } else if (ev.type === 'tool.result') {
          const t = (ev.toolCallId && byCall.get(ev.toolCallId)) || out.tools.find(x => !x.output);
          if (t) {
            const fo = {};
            t.output = trunc(ev.result ?? ev.output, full, fo);
            t.outputTrunc = !!fo.t;
            t.error = !!(ev.error || ev.result?.is_error);
          }
        }
      }
      out.assistant = [...texts.values()].join('\n\n---\n\n');
      return out;
    }
    if (src.kind === 'gemini') {
      // 扫描时已把整轮（用户文本 / 回复正文 / 工具 / 逐次调用）解析进内存：直接读，不重解析文件。
      // 扫描与详情共用同一份数据，天然不存在「快照与详情对不上」的口径问题。
      const st = files.get(src.file);
      const t = st?.data?.turns?.[src.turn];
      if (!t) return null;
      const tools = t.tools.map(x => {
        const fi = {}, fo = {};
        return {
          name: x.name, tid: x.tid, error: x.error,
          input: trunc(x.input, full, fi), inputTrunc: !!fi.t,
          output: trunc(x.output, full, fo), outputTrunc: !!fo.t,
        };
      });
      // 逐次正文（callList[].text）在扫描时就存好了，这里只按同一套 800 字截断过一遍：
      // 缓存里的那份必须保持原文，否则 full=1 二次拉取拿到的还是截断过的（同 tools 的处理）
      const calls = t.callList.map(c => {
        if (!c.text) return c;
        const ft = {};
        const s = trunc(c.text, full, ft);
        return ft.t ? { ...c, text: s, textTrunc: true } : c;
      });
      return { user: t.user, assistant: t.assistant, tools, calls, v: 'g' + (st.data.rev || 0) };
    }
    if (src.kind === 'cursor') {
      // 同 gemini：扫描时已把整轮解析进内存，直接读，扫描与详情不可能对不上
      const st = files.get(src.file);
      const t = st?.data?.turns?.[src.turn];
      if (!t) return null;
      // 详情里必须说清「为什么这张卡片上全是 0」，否则用户只会看到一屏的 0、合理地去怀疑解析器坏了。
      // 这不是解析缺口 —— 转录文件里真的只有 role + text（见 CURSOR_NO_USAGE_NOTE）。
      // 模型名拿到与否决定说哪一段：拿到了就说清「模型名从哪来」，没拿到就解释为什么连模型名都没有。
      const note = (t.models && t.models.length) ? CURSOR_MODEL_NOTE : CURSOR_NO_USAGE_NOTE;
      return { user: t.user, assistant: t.assistant, tools: [], calls: [], callsNote: note, v: 'r' + (st.data.rev || 0) };
    }
    if (src.kind === 'copilot') {
      const st = files.get(src.file);
      const t = st?.data?.turns?.[src.turn];
      if (!t) return null;
      const tools = (t.tools || []).map(x => {
        const fi = {}, fo = {};
        return {
          name: x.name, tid: x.tid, error: x.error, dur: x.dur || 0,
          input: trunc(x.input, full, fi), inputTrunc: !!fi.t,
          output: trunc(x.output, full, fo), outputTrunc: !!fo.t,
        };
      });
      const calls = (t.callList || []).map(c => ({ ...c }));
      const out = {
        user: t.user || '', assistant: (t.texts || []).join('\n\n---\n\n'),
        tools, calls, v: 'c' + (st.data.rev || 0), events: [],
      };
      if (t.err && t.errMsg) out.callsNote = '这一轮没有成功拿到模型回复：' + t.errMsg;
      return out;
    }
    if (src.kind === 'dsh') {
      // 同 gemini / cursor：扫描时已把整轮（用户输入 / 正文 / 工具 / 逐次调用）解析进内存，直接读。
      // 扫描与详情共用同一份数据，天然不存在「快照与详情对不上」的口径问题。
      const st = files.get(src.file);
      const t = st?.data?.turns?.[src.turn];
      if (!t) return null;
      const tools = t.tools.map(x => {
        const fi = {}, fo = {};
        return {
          name: x.name, tid: x.tid, error: x.error,
          input: trunc(x.input, full, fi), inputTrunc: !!fi.t,
          output: trunc(x.output, full, fo), outputTrunc: !!fo.t,
        };
      });
      const out = {
        user: t.user, assistant: t.texts.join('\n\n---\n\n'),
        tools, calls: t.callList, v: 'd' + (st.data.rev || 0),
        // 轨迹（R6）：本轮按真实时间顺序的事件流。call/result 的 i 与上面 tools[] 同下标，
        // 所以页面可以直接复用 tools[i] 的入参/返回（含 800 字截断标记与 full=1 的不截断），
        // 不必给事件再写一套正文通道。
        events: t.events || [],
      };
      // 失败轮必须说清「为什么全 0」：dsh 的失败调用不落用量，卡片上会是 0 次调用 + token 全 0，
      // 看着像解析器没接上。把源头给的错误原文带出来，方向就明确了（本机那个会话 4 轮全是网关 405）。
      if (t.err && t.errMsg) out.callsNote = '这一轮没有成功拿到模型回复：' + t.errMsg;
      return out;
    }
    if (src.kind === 'zcode') {
      // 同 gemini / dsh：扫描时已把整轮（用户输入 / 正文 / 工具 / 逐次调用 / 事件流）解析进内存，直接读。
      // 扫描与详情共用同一份数据，天然不存在「快照与详情对不上」的口径问题。
      const st = files.get(src.file);
      const t = st?.data?.turns?.[src.turn];
      if (!t) return null;
      const tools = t.tools.map(x => {
        const fi = {}, fo = {};
        return {
          name: x.name, tid: x.tid, error: x.error, dur: x.dur || 0,
          input: trunc(x.input, full, fi), inputTrunc: !!fi.t,
          output: trunc(x.output, full, fo), outputTrunc: !!fo.t,
        };
      });
      // 逐次正文（callList[].text）与 dsh/gemini 同口径：缓存里保持原文，输出时按 800 字截断
      const calls = t.callList.map(c => {
        if (!c.text) return c;
        const ft = {};
        const s = trunc(c.text, full, ft);
        return ft.t ? { ...c, text: s, textTrunc: true } : c;
      });
      const out = {
        user: t.user, assistant: t.texts.join('\n\n---\n\n'),
        tools, calls, v: 'z' + (st.data.rev || 0),
        // 逐事件时间线（EVENT_AGENTS 里有 zcode）：call/result 的 i 与上面 tools[] 同下标
        events: t.events || [],
        // 非文本 part（状态事件 / 推理长度锚点 / 未知类型的结构化 JSON）——未知类型不静默丢弃
        others: (t.others || []).map(o => ({ type: o.type, t: o.t, json: full ? o.json : o.json.slice(0, 800) })),
      };
      if (t.err && t.errMsg) out.callsNote = '这一轮没有成功拿到模型回复：' + t.errMsg;
      return out;
    }
    // opencode：同 zcode —— 扫描时已把整轮（用户输入 / 正文 / 工具 / 逐次调用 / 事件流）解析进内存，直接读
    if (src.kind === 'opencode') return opencodeEntryContent(src, full);
    if (src.kind === 'codearts') {
      // 扫描时已把每轮的用户文本与逐次调用存进 files 数据，直接读内存
      const t = files.get(src.file)?.data?.turns?.[src.turn];
      return t ? { user: t.user || '', assistant: '', tools: [], calls: t.calls || [], v: version } : null;
    }
    if (src.kind === 'trace') {
      const j = JSON.parse(fs.readFileSync(src.file, 'utf8'));
      const t = j.trace || {};
      const tools = (j.spans || []).filter(sp => sp.toolName).slice(0, 100).map(sp => {
        const fi = {}, fo = {};
        return {
          name: sp.toolName, dur: sp.duration || 0,
          error: sp.error || sp.status !== 'ok' ? (sp.error || sp.status) : null,
          input: trunc(sp.toolInput, full, fi), inputTrunc: !!fi.t, output: trunc(sp.toolOutput, full, fo), outputTrunc: !!fo.t,
        };
      });
      // generation span = 每次 LLM 调用；源头只有耗时/状态，无单次 token
      const calls = (j.spans || []).filter(sp => sp.type === 'generation').slice(0, 100).map(sp => ({
        model: '', dur: sp.duration || 0,
        error: sp.error || sp.status !== 'ok' ? (sp.error || sp.status) : null,
      }));
      // 按 parentId 组装两层（workflow -> span），平铺输出带 depth 供前端缩进
      const spans = j.spans || [];
      const byParent = new Map();
      for (const sp of spans) {
        const p = sp.parentId || '';
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(sp);
      }
      const tree = [];
      const walk = (pid, depth) => {
        for (const sp of byParent.get(pid) || []) {
          if (tree.length >= 200) return;
          tree.push({
            depth, name: String(sp.name || sp.toolName || sp.type || 'span').slice(0, 120),
            type: sp.type || '', dur: sp.duration || 0,
            error: sp.error || (sp.status && sp.status !== 'ok' ? sp.status : null),
          });
          if (depth < 3 && (sp.spanId || sp.id)) walk(sp.spanId || sp.id, depth + 1); // span 的唯一键是 spanId（不是 id）
        }
      };
      walk('', 0);
      // parentId 指向不存在根时的兜底（防整棵丢失）
      if (!tree.length && spans.length) for (const sp of spans.slice(0, 200)) tree.push({ depth: 0, name: String(sp.name || sp.type || 'span').slice(0, 120), type: sp.type || '', dur: sp.duration || 0, error: sp.error || null });
      return { user: String(t.prompt || ''), assistant: '', tools, calls, spans: tree, v: version };
    }
    // traedb：同 zcode —— 扫描时已把整轮（用户输入 / 正文 / 工具 / 逐次调用 / 事件流）解析进内存，直接读
    if (src.kind === 'traedb') return traeDbEntryContent(src, full);
    // tracecode / tracework：详情从 renderer.log 重解析指定 sessionId 的全部事件
    //（扫描只存了 entry 概要，详情页要逐事件展开；与 codearts/codex 同款「重读文件按 turn 过滤」）
    if (src.kind === 'tracecode' || src.kind === 'tracework') {
      return traeEntryContent(src, full) || { user: '', assistant: '', tools: [] };
    }
  } catch (e) { return { user: '[内容读取失败: ' + e.message + ']', assistant: '', tools: [] }; }
  return null;
}

// ---------------- 项目归一化 + 时间窗口（跨端共享，需求书 R12） ----------------
// 同一套口径要在两处跑：服务端（按项目/范围过滤窗口）与页面（项目下拉分组、直播增量该不该进窗）。
// 页面是单文件 HTML、共享不了模块 —— 以前两边各抄一份、靠注释提醒人工同步，漂了就是静默的
// 筛选错位（点项目 0 条、「今天」各算各的）。现在**唯一来源是下面这段字符串**（R12）：
// 服务端自己 eval 一份用；GET / 时把它原样注入页面的 __AGENT_LOG_SHARED__ 占位符，页面不再持有副本。
// 于是「改了一处忘了另一处」在结构上不可能 —— 只剩一处。test/shared-snippet-test.mjs 守住
// 「页面不许再出现本地副本」这条；改本段代码等于同时改两端，无需同步、也无 rev 义务（不落盘）。
const SHARED_JS = `
// 同一个项目会被各家 agent 写成不同样子（\`F:\\centos\\next-admin\` / \`f:\\centos\\next-admin\` /
// cursor 那种盘符与分隔符全退化成 \`-\` 的 slug）。去掉所有非字母数字再比就全都归一了，
// 不必去猜 slug 的原路径。条目不落盘原文改写 —— 归一只作用在「项目」这个筛选维度。
const projNorm = p => String(p || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const projKey = p => projNorm(p) || String(p); // 名字里一个字母数字都没有时退回原名
// 符号 range（today/7d/30d）→ 窗口起点的 ms（本地时区自然日 0 点）；没传/不认识 → null（不限，
// 宁可全给，也不要静默返回一张空表）。页面传符号而不是算好的时间戳：标签页挂过午夜后「今天」得跟着走，
// 每次用到现算。用 setDate 递减而不是减 86400000 —— 有夏令时的时区里一天不是恒等于 24 小时。
const rangeDayStart = range => {
  const n = { today: 1, '7d': 7, '30d': 30 }[range];
  if (!n) return null;
  const d = new Date(); d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (n - 1));
  return d.getTime();
};
`;
// 服务端自己的一份：与注入页面的是同一个字符串，不存在第二份实现。
// 语法写错了会在这里当场抛出来（启动即失败）—— 这就是 R12 要的「主动发现」。
const { projNorm, projKey, rangeDayStart } = new Function(SHARED_JS + '\nreturn { projNorm, projKey, rangeDayStart };')();

// ---------------- 时间范围（C2） ----------------
// 页面传的是**符号**（today / 7d / 30d）而不是算好的时间戳：标签页挂过午夜之后，「今天」得跟着走。
// 每次请求现算边界，于是「页面上写的范围」和「服务端实际过滤的范围」永远是同一个（传时间戳就会错开）。
// 边界一律取**本地时区的自然日**：今天 = 当地 0 点 → 现在；近 7 天 = 今天 + 前 6 个自然日（含今天共 7 天）。
// 窗口起点的算法在共享片段 rangeDayStart 里（见上，与页面同一份代码）；这里只补上界与展示标签。
const RANGE_LABEL = { today: '今天', '7d': '近 7 天', '30d': '近 30 天' };
function rangeBounds(range) {
  const from = rangeDayStart(range);
  if (from == null) return null;   // 不认识的取值 = 不限（宁可全给，也不要静默返回一张空表）
  return { from, to: Date.now(), label: RANGE_LABEL[range] };
}
// 显式日期区间（YYYY-MM-DD，本地自然日）：页面「用量统计」的 from→to 选择器走这里。
// 与符号 range 同一套本地自然日口径；两者都给时以显式区间为准（符号只是「没选区间时的默认」）。
function customBounds(from, to) {
  const p = s => /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  const a = p(from), b = p(to);
  if (!a || !b) return null;
  const dayStart = m => new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  const dayEnd = m => { const d = new Date(+m[1], +m[2] - 1, +m[3]); d.setDate(d.getDate() + 1); return d.getTime() - 1; };
  const lo = Math.min(dayStart(a), dayStart(b)), hi = Math.max(dayEnd(a), dayEnd(b));   // 起止选反了也容错
  const loS = lo === dayStart(a) ? from : to, hiS = lo === dayStart(a) ? to : from;
  return { from: lo, to: hi, label: loS + ' ~ ' + hiS };
}
// 按天分桶用**同一套本地自然日**口径（否则「今天」这个桶会跨到昨天去，柱状图与范围筛选对不上）
const dayKey = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

// R10：合并单值键与多值键 —— agents= / projects=（逗号分隔合集）优先；没传多值键时回落单值 agent= / project=（语义不变）。
const multiParam = (u, single, multi) => {
  const m = (u.searchParams.get(multi) || '').trim();
  return m || (u.searchParams.get(single) || '');
};

// 快照与按天聚合**共用同一套筛选口径**（agent / 项目 / 时间范围），区别只在下游：
// 快照还要再切「条/页」这个显示窗口，聚合要的是**整个筛选集**——不能被 2000 条的窗口截断，
// 否则「今天烧了多少」会随着条/页档位变来变去。
// agent / project 筛选值兼容多值：R10 独立多选下拉传 `agents=a,b` / `projects=k1,k2`（逗号分隔），
// 老的单值键 agent= / project= 语义不变（单值天然是"逗号分隔的一项"）。空段忽略。
function filterEntries(agentFilter, projectFilter, range, from, to) {
  let all = sortedEntries();
  const aset = new Set(String(agentFilter || '').split(',').map(s => s.trim()).filter(Boolean));
  if (aset.size) all = all.filter(e => aset.has(e.agent));
  const pset = new Set(String(projectFilter || '').split(',').map(s => s.trim()).filter(Boolean));
  if (pset.size) all = all.filter(e => pset.has(projKey(e.project)));
  const rb = customBounds(from, to) || rangeBounds(range);
  if (rb) all = all.filter(e => e.time >= rb.from && e.time <= rb.to);
  return { list: all, rb };
}

// ---------------- 按天聚合（C2） ----------------
function newBucket(day) {
  return { day, count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, maxDur: 0, calls: 0, tools: 0, agents: {} };
}
function dailyAgg(agentFilter, projectFilter, range, from, to) {
  const { list, rb } = filterEntries(agentFilter, projectFilter, range, from, to);
  const map = new Map();
  for (const e of list) {
    const k = dayKey(e.time);
    let o = map.get(k);
    if (!o) { o = newBucket(k); map.set(k, o); }
    o.count++;
    o.tin += e.tin || 0; o.tout += e.tout || 0; o.tcache += e.tcache || 0;
    const dur = e.dur || 0;
    o.dur += dur;
    if (dur > o.maxDur) o.maxDur = dur;
    o.calls += e.calls || 0; o.tools += e.tools || 0;
    o.agents[e.agent] = (o.agents[e.agent] || 0) + 1;
  }
  // 没有日志的自然日补 0：柱状图的 x 轴必须是**连续的自然日**，把空天跳掉会把时间轴压扁、
  // 「隔了两周没干活」看起来和「连着两天」一样。
  const days = [];
  let capped = 0;
  if (list.length || rb) {
    const firstT = rb ? rb.from : list[list.length - 1].time;   // list 是按时间降序的
    const lastT = rb ? rb.to : list[0].time;
    const cur = new Date(firstT); cur.setHours(0, 0, 0, 0);
    const stop = new Date(lastT); stop.setHours(0, 0, 0, 0);
    // 上限只是防病态跨度（几年前的日志 + 今天会拉出上千根柱子）：超了丢最旧的并如实报出来，
    // 不静默截断 —— 悄悄少算一段历史比图难看严重得多。
    const MAX_DAYS = 400;
    if ((stop.getTime() - cur.getTime()) / 86400000 > MAX_DAYS) { cur.setTime(stop.getTime() - MAX_DAYS * 86400000); cur.setHours(0, 0, 0, 0); capped = 1; }
    let guard = 0;
    while (cur.getTime() <= stop.getTime() && guard++ < 5000) {
      const k = dayKey(cur.getTime());
      days.push(map.get(k) || newBucket(k));
      cur.setDate(cur.getDate() + 1);
    }
  }
  const totals = newBucket('');
  for (const o of days) {
    // 合计按三项**现算**，不累加条目里的 total 字段：「输入 + 输出 + 缓存 = 合计」由构造保证，
    // 免得哪天某个解析器的 total 口径漂了，图表上又出现「合计 < 输入」那种算不通的数（§12 的教训）。
    o.total = o.tin + o.tout + o.tcache;
    totals.count += o.count; totals.tin += o.tin; totals.tout += o.tout; totals.tcache += o.tcache;
    totals.dur += o.dur; totals.calls += o.calls; totals.tools += o.tools;
    if (o.maxDur > totals.maxDur) totals.maxDur = o.maxDur;
  }
  totals.total = totals.tin + totals.tout + totals.tcache;
  return {
    ok: true,
    range: range || 'all',
    label: rb ? rb.label : '全部时间',
    from: days.length ? days[0].day : null,
    to: days.length ? days[days.length - 1].day : null,
    daysCapped: capped ? 1 : 0,     // 1 = 跨度过大，只统计了最近 400 天
    days, totals,
  };
}

// ---------------- 按模型聚合（C2 续） ----------------
// 与按天聚合同一套筛选、同样不吃「条/页」窗口，只是分桶维度换成模型。
//
// 归一：**只按小写**（`Deepseek-V4-Flash` 与 `deepseek-v4-flash` 是同一个模型的两写法，本机 5 组）。
// 为什么不做得更"聪明"（去空格/去连字符）：那会把 `hy4 preview` 与 `hy4-preview` 并掉（这俩看着也该并），
// 但同样的规则也会把 `gpt-5.4` 与 `gpt-54` 并掉 —— 宁可少并，也不要并错。显示名仍取组内最多的写法。
//
// 归属：一条轮次挂多个模型时（本机 20/4717），token **全部归给 models[0]**（数据里它就是主模型），
// 并把条数回在 multi 里让页面写出来 —— 不静默挑一个。这样 Σ(各模型) == 合计 永真，能进对账脚本。
function modelAgg(agentFilter, projectFilter, range, from, to) {
  const { list } = filterEntries(agentFilter, projectFilter, range, from, to);
  const map = new Map();
  let noModel = 0, noModelTotal = 0, noModelCredits = 0, multi = 0;
  for (const e of list) {
    const ms = e.models || [];
    if (!ms.length) { noModel++; noModelTotal += e.total || 0; noModelCredits += e.credits || 0; continue; }   // 本机实测这些条目 total 恒为 0；但不假设，如实累出来
    if (ms.length > 1) multi++;
    const name = String(ms[0]);
    const k = name.toLowerCase();
    let o = map.get(k);
    if (!o) { o = { key: k, count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, calls: 0, tools: 0, credits: 0, nameCounts: {}, agents: {} }; map.set(k, o); }
    o.count++;
    o.nameCounts[name] = (o.nameCounts[name] || 0) + 1;
    o.tin += e.tin || 0; o.tout += e.tout || 0; o.tcache += e.tcache || 0;
    o.dur += e.dur || 0; o.calls += e.calls || 0; o.tools += e.tools || 0;
    o.credits += e.credits || 0;   // qoder 的 token 恒 0、真实用量在 credits（见 parsers/claude.mjs），不进 total、单独成列
    o.agents[e.agent] = (o.agents[e.agent] || 0) + 1;
  }
  const models = [...map.values()];
  for (const o of models) {
    o.total = o.tin + o.tout + o.tcache;   // 同按天聚合：合计现算，四个数必然自洽
    // 显示名取组内条目最多的写法（并列取字典序小的，保证每次算出来一致）—— 与项目下拉同一套规则
    const names = Object.keys(o.nameCounts);
    names.sort((a, b) => (o.nameCounts[b] - o.nameCounts[a]) || a.localeCompare(b));
    o.label = names[0];
    o.names = names;
    delete o.nameCounts;
  }
  // 排序：token 多的在前；token 并列（或都为 0）时按条目数，再按名字，保证每次算出来顺序一致
  models.sort((a, b) => (b.total - a.total) || (b.count - a.count) || a.label.localeCompare(b.label));
  const totals = models.reduce((a, o) => ({
    count: a.count + o.count, tin: a.tin + o.tin, tout: a.tout + o.tout, tcache: a.tcache + o.tcache,
    dur: a.dur + o.dur, calls: a.calls + o.calls, tools: a.tools + o.tools, credits: a.credits + o.credits,
  }), { count: 0, tin: 0, tout: 0, tcache: 0, total: 0, dur: 0, calls: 0, tools: 0, credits: 0 });
  totals.total = totals.tin + totals.tout + totals.tcache;
  totals.credits += noModelCredits;   // credits 与 count 同一口径：Σ(各模型) + noModel = 全部
  // totals 覆盖**整个筛选集**（把没有模型记录的条目也算进 count），这样它与 /api/daily 的 totals 永远相等 ——
  // 同一屏里两个「合计条目数」差着一千多，看着就是错账。那部分 token 恒为 0，只是条目数要算上。
  // 于是口径是：Σ(各模型.count) + noModel == totals.count。
  totals.noModel = noModel;
  totals.count += noModel;
  return {
    ok: true, range: range || 'all', models, totals,
    // noModel 的条目单独计数、不进任何模型行：没有模型可归属，混进模型表只会让「条目数」对不上。
    // 页面把它作为**单独一行**显示出来，这样「各模型 + 无模型 = 全部」是能对得上账的。
    noModel, noModelTotal, multi,
  };
}

// ---------------- 按会话聚合（R6） ----------------
// session 值来自各解析器落的条目字段（e.session），同一会话的多轮共享同一个值。
// 返回该 session 的全部轮次（时间正序）+ 会话级汇总。轮次正文不在这里给——前端拿到 id 列表后
// 仍走 /api/entry 懒加载，避免一个大会话一次性读爆。
function sessionAgg(sessionKey, agentFilter, projectFilter) {
  if (!sessionKey) return null;
  const list = [];
  for (const e of entries.values()) {
    if (e.session !== sessionKey) continue;
    // agent / project 是**可选**收窄：都不传 == 老行为（只按 session 匹配）。
    // 为什么需要能传：session 值跨 agent、跨项目**都不保证唯一** —— 各解析器口径不同
    // （claude/buddy 用文件名、codex/dsh/kimi/gemini/cursor 用 sessionId、atomcode 用 .meta 的 name），
    // 本机实测 atomcode 就有不同项目下的同名 session（取的是标题）。只按 session 匹配会把
    // 两个不相干的会话并成一个，汇总数也就跟着错。
    // 保留「不传就照旧」是为了不改坏页面上已有的会话时间线弹层。
    if (agentFilter && e.agent !== agentFilter) continue;
    // project 参数按**归一化后的 key** 比（与 /api/daily、/api/models、页面项目下拉同一口径）；
    // 顺手也接受原始写法（projKey 幂等，两种都能命中），省得调用方纠结该传哪种。
    if (projectFilter) {
      const pk = projKey(e.project);
      if (pk !== projectFilter && pk !== projKey(projectFilter)) continue;
    }
    list.push(e);
  }
  if (!list.length) return null;
  list.sort((a, b) => a.time - b.time);   // 时间正序：会话时间线要从头看到尾
  const agg = {
    session: sessionKey,
    count: list.length,
    tin: 0, tout: 0, tcache: 0, dur: 0, calls: 0, tools: 0,
    agents: {}, projects: {},
    from: list[0].time, to: list[list.length - 1].time,
    models: [],
  };
  const modelSet = new Set();
  for (const e of list) {
    agg.tin += e.tin || 0; agg.tout += e.tout || 0; agg.tcache += e.tcache || 0;
    agg.dur += e.dur || 0; agg.calls += e.calls || 0; agg.tools += e.tools || 0;
    agg.agents[e.agent] = (agg.agents[e.agent] || 0) + 1;
    agg.projects[e.project] = (agg.projects[e.project] || 0) + 1;
    for (const m of e.models || []) modelSet.add(m);
  }
  agg.models = [...modelSet];
  // ctx / ctxUsed / credits / ctxRatio / compacts / compPre / compPost 按需透传：
  // qoder 的 token 恒为 0、真实用量在积分与上下文占比（见 parsers/claude.mjs 的 emitClaudeTurns），
  // 会话视图的逐轮用量图靠这些字段决定画「积分模式」还是「token 模式」；普通 agent 这些键是
  // undefined，JSON 序列化时自动丢掉，响应体积零增量。
  agg.entries = list.map(e => ({ id: e.id, time: e.time, dur: e.dur, status: e.status, preview: e.preview, agent: e.agent, project: e.project, nollm: e.nollm, tin: e.tin, tout: e.tout, tcache: e.tcache, total: e.total, models: e.models, calls: e.calls, tools: e.tools, ctx: e.ctx, ctxUsed: e.ctxUsed, credits: e.credits, ctxRatio: e.ctxRatio, compacts: e.compacts, compPre: e.compPre, compPost: e.compPost }));
  return { ok: true, ...agg };
}

// ---------------- 会话列表聚合（R6） ----------------
// 与 sessionAgg 的分工：那个给「**一个**会话的轮次」（页面弹层用），这个给「**会话列表** + 会话级汇总」。
//
// 为什么必须服务端算：会话级汇总（累计 token / 总耗时 / 起止）要覆盖**全量索引**，而页面手里
// 只有最多 5000 条的窗口，客户端分组会漏会话、汇总会偏。这里与 /api/daily、/api/models 一样
// **不吃「条/页」窗口** —— 聚合口径不能随显示档位变。
//
// 聚合键是 agent + session，**不是只用 session**：各解析器对 session 的取值口径不同
// （claude/buddy 用文件名、codex/dsh/kimi/gemini/cursor 用 sessionId、atomcode 用 .meta 的 name），
// 跨 agent 不保证唯一，只按 session 归并会把不同 agent 的同名会话错误合并。
// 注意 sessionAgg（/api/session?key=）仍是「只按 session 匹配」的老口径 —— 本次**不动它**，
// 免得改坏页面上已有的会话时间线弹层。
// 「这个来源的解析器会产出逐事件轨迹（events[]）」的能力名单 —— 目前有 dsh / zcode / traedb / opencode。
// ⚠️ 名单里是 **kind**（条目 srcs 里存的来源 kind），不是 agent 名：两者不总是一回事
//    （trae 系列 agent 名是 trae/traework，DB 解析 kind 是 traedb；dsh/zcode/opencode 恰好同名）。
// 页面靠 /api/sessions 的 hasTimeline 决定要不要挂「没有逐事件时间」的告警；把名单收在这里，
// 是为了让「接一个新 agent」这件事只需要改**一行**，而不是去满仓库找散落的 agent === 'dsh'。
const EVENT_AGENTS = new Set(['dsh', 'zcode', 'traedb', 'opencode']);

function sessionsAgg(agentFilter, projectFilter, range, from, to, limit) {
  const { list } = filterEntries(agentFilter, projectFilter, range, from, to);
  const map = new Map();
  for (const e of list) {
    const sk = e.session || '';
    if (!sk) continue;                    // 没有会话标识的条目归不了组：如实跳过，不塞进一个假会话
    // 聚合键 = agent + project + session：session 值跨 agent、跨项目都不保证唯一
    // （atomcode 的 session 取的是 .meta 的标题，本机实测不同项目下有重名），
    // 只用 agent+session 会把两个不相干的会话并成一个。
    const key = e.agent + '\u0000' + projKey(e.project) + '\u0000' + sk;
    let o = map.get(key);
    if (!o) {
      o = {
        key: sk, agent: e.agent, project: e.project, projectKey: projKey(e.project), name: e.name || null,
        turns: 0, tin: 0, tout: 0, tcache: 0, dur: 0, calls: 0, tools: 0,
        from: e.time, to: e.time, status: 'ok', modelSet: new Set(), hasTimeline: false,
      };
      map.set(key, o);
    }
    o.turns++;
    o.tin += e.tin || 0; o.tout += e.tout || 0; o.tcache += e.tcache || 0;
    o.dur += e.dur || 0; o.calls += e.calls || 0; o.tools += e.tools || 0;
    if (e.time < o.from) o.from = e.time;
    if (e.time > o.to) o.to = e.time;
    if (e.status === 'error') o.status = 'error';   // 会话里有失败轮就标出来，不静默藏掉
    if (!o.name && e.name) o.name = e.name;          // 标题可能只落在其中几轮上
    // hasTimeline 按**条目来源的 kind** 判（srcs），不按 agent 名 —— 两者不总是一回事：
    // trae 系列 agent 的 DB 解析 kind 是 'traedb'，agent 名却是 trae/traework（详见下方名单注释）。
    if (!o.hasTimeline && EVENT_AGENTS.has(srcs.get(e.id)?.kind)) o.hasTimeline = true;
    for (const m of e.models || []) o.modelSet.add(m);
  }
  const sessions = [...map.values()];
  for (const o of sessions) {
    o.total = o.tin + o.tout + o.tcache;   // 同按天/按模型聚合：合计现算，四个数必然自洽
    o.models = [...o.modelSet];
    delete o.modelSet;
    // 逐事件轨迹的能力声明由上方 EVENT_AGENTS 名单给出（hasTimeline 已在聚合循环里按 srcs.kind 落定）。
    // ⚠️ 这是**能力声明**（一份名单），不是**探测**（没去翻这一轮的 events）—— 所以谁把逐事件接进
    //    别的解析器（claude/codex/kimi，见任务文档 §8 的「明确不在本次范围」），**必须把这个 kind 加进
    //    EVENT_AGENTS**；否则那个 agent 会一边正常渲染轨迹、一边在顶上挂着「没有逐事件时间」的告警。
    //    页面侧另有一道自纠正兜底（真加载到 events 就不显示那条告警，见 agent-acta-page.html 的
    //    sessHasEvents），所以最坏情况是「名单漏更新」，不会是「明明有数据却被藏起来」。
  }
  sessions.sort((a, b) => (b.to - a.to) || String(a.key).localeCompare(String(b.key)));
  const capped = sessions.length > limit;
  return { ok: true, range: range || 'all', count: sessions.length, capped: capped ? 1 : 0, sessions: capped ? sessions.slice(0, limit) : sessions };
}

// ---------------- 排行分析（R8） ----------------
// 只做用量统计没有的两个时延维度：最慢轮 TopN（可跳回原条目）、时延 p50/p95。
// 按 agent/项目/时间范围同一套筛选口径（filterEntries），不吃「条/页」窗口。
function analyzeAgg(agentFilter, projectFilter, range, from, to, topN) {
  const { list } = filterEntries(agentFilter, projectFilter, range, from, to);
  const durs = list.map(e => e.dur || 0).filter(d => d > 0).sort((a, b) => a - b);
  const pct = p => durs.length ? durs[Math.min(durs.length - 1, Math.floor(durs.length * p))] : 0;
  const slowest = [...list].sort((a, b) => (b.dur || 0) - (a.dur || 0))
    .slice(0, topN)
    .map(e => ({ id: e.id, time: e.time, dur: e.dur, agent: e.agent, project: e.project, preview: e.preview, status: e.status, models: e.models, total: e.total }));
  return {
    ok: true,
    count: list.length,
    p50: pct(0.5), p95: pct(0.95),
    maxDur: durs.length ? durs[durs.length - 1] : 0,
    slowest,
  };
}

// ---------------- broadcast ----------------
// 条目被移除后侧栏计数会失真（remove 事件不带全量快照），这里给前端一份权威计数
function counts() {
  const agents = {}, projects = {};
  for (const e of entries.values()) { agents[e.agent] = (agents[e.agent] || 0) + 1; projects[e.project] = (projects[e.project] || 0) + 1; }
  return { agents, projects };
}

function dirtyEntries() {
  const arr = [];
  for (const id of dirty) { const e = entries.get(id); if (e) arr.push(e); }
  dirty.clear();
  return arr;
}
const sseClients = new Set();  // 当前连接的 SSE 页面（/api/events）
let bseq = 0;                  // SSE 事件序号
let lastActivity = Date.now(); // 「有人看」或「有新日志」的活动时刻，空闲自停据此判断（见 checkIdle）
function sseWrite(res, msg) {
  try { res.write('data: ' + JSON.stringify(msg) + '\n\n'); return true; }
  catch { sseClients.delete(res); return false; }
}
function broadcast() {
  // 有新日志就算「有活动」——哪怕页面没开，也要在 checkIdle 里重新计时，
  // 否则「正在跑会话但没开页面」会被误判成空闲（本机 3s 一轮，新条目是常态）。
  if (dirty.size || removedIds.length || agentNotices.length) lastActivity = Date.now();
  if (!sseClients.size) { dirty.clear(); removedIds.length = 0; agentNotices.length = 0; return; }
  const list = dirtyEntries();
  const needCounts = list.length || removedIds.length;
  const c = needCounts ? counts() : null; // 权威计数随事件下发，避免前端本地累加漂移
  if (list.length) {
    if (list.length > 5000) {
      // 单轮变化过大（如整库 rescan），整表重取比逐条补更省
      for (const res of [...sseClients]) sseWrite(res, { type: 'resync', seq: ++bseq });
    } else {
      // 分批推完，不截断 —— 旧版 slice(-500) 会永久丢掉溢出条目
      for (let i = 0; i < list.length; i += 500) {
        const msg = { type: 'update', seq: ++bseq, entries: list.slice(i, i + 500), agents: c.agents, projects: c.projects };
        for (const res of [...sseClients]) sseWrite(res, msg);
      }
    }
  }
  if (removedIds.length) {
    const msg = { type: 'remove', seq: ++bseq, ids: removedIds.splice(0), agents: c.agents, projects: c.projects };
    for (const res of [...sseClients]) sseWrite(res, msg);
  }
  while (agentNotices.length) {
    const n = agentNotices.shift();
    const msg = { type: 'agents', seq: ++bseq, ...n, agents: agentsList() };
    for (const res of [...sseClients]) sseWrite(res, msg);
  }
}
// 设置项（扫描节奏 / 空闲自停）是全局的，改完广播给所有标签页，避免两个页面显示不一致
function broadcastSettings() {
  const msg = { type: 'settings', seq: ++bseq, scanMs, idleExitMs };
  for (const res of [...sseClients]) sseWrite(res, msg);
}
function setScanMs(ms) {
  if (!SCAN_CHOICES.includes(ms)) return { ok: false, error: '不支持的刷新频率（0/1000/2000/3000/5000/10000）' };
  scanMs = ms;
  saveConfig();
  scheduleNextScan();  // 立刻按新节奏重排；0 会清掉定时器 = 不实时更新
  broadcastSettings();
  return { ok: true, scanMs };
}
function setIdleExitMs(ms) {
  if (!IDLE_CHOICES.includes(ms)) return { ok: false, error: '不支持的空闲自停（0/1800000/7200000/21600000）' };
  idleExitMs = ms;
  lastActivity = Date.now(); // 改设置本身就是一次活动，别让改完立刻到期
  saveConfig();
  broadcastSettings();
  return { ok: true, idleExitMs };
}

// ---------------- 上下文窗口表（设置面板那一个入口） ----------------
// 生效表 = 内置默认 + 用户条目；用户条目 value<=0 记作停用（off:true），内置默认也能这样关掉。
function ctxWindowRows() {
  const rows = new Map();
  for (const [k, v] of Object.entries(CTX_WINDOWS_DEFAULT)) rows.set(k, { name: k, value: v, builtin: true, user: false, off: false });
  for (const [k, v] of Object.entries(ctxUser)) {
    const r = rows.get(k) || { name: k, value: 0, builtin: false, user: true, off: false };
    r.user = true;
    if (v > 0) { r.value = v; r.off = false; } else r.off = true;
    rows.set(k, r);
  }
  return [...rows.values()].sort((a, b) => (a.off - b.off) || (b.builtin - a.builtin) || a.name.localeCompare(b.name));
}
// 日志里出现过、但表里查不出窗口的模型 —— 设置面板据此列「待填」，用户不用自己去翻日志抄模型名。
// 只管 CTX_WINDOW_KINDS：别的 agent 自带窗口字段（atomcode 的 .meta、cursor 的 composerData），
// 这张表对它们没用、也不该去覆盖它们。
function ctxUnknownModels() {
  const seen = new Map();
  for (const [id, e] of entries) {
    const s = srcs.get(id);
    if (!s || !CTX_WINDOW_KINDS.has(s.kind)) continue;
    for (const m of (e.models || [])) {
      const name = String(m || '').trim();
      if (!name || windowOf([name])) continue;      // 命中的不算待填
      if (name.startsWith('<')) continue;           // `<synthetic>`：Claude Code 自己造的占位模型名，不是真模型
      seen.set(name, (seen.get(name) || 0) + 1);
    }
  }
  return [...seen].map(([model, n]) => ({ model, n })).sort((a, b) => b.n - a.n);
}
// 改完表要**就地重算**已有条目的 ctx：只改表不回头改条目的话，已经扫出来的卡片要等日志文件下次
// 增长才会变（ctx 是在 emit 那一刻定下的），看着就像没生效。CTX_WINDOW_KINDS 里这几个的 ctx
// 本来就只由这张表决定，直接覆盖即可；别的 agent 的 ctx 来自它们各自的源头，一律不碰。
function applyCtxWindows() {
  let n = 0;
  for (const [id, e] of entries) {
    if (!CTX_WINDOW_KINDS.has(srcs.get(id)?.kind)) continue;
    const w = windowOf(e.models);
    if (w !== e.ctx) { e.ctx = w; dirty.add(id); n++; }
  }
  if (n) { sorted.cache = null; broadcast(); }
  return n;
}
// 整表替换（页面上点保存时提交的就是完整的用户表）。没有值的条目 = 停用，照常写在 ctxUser 里
function setCtxWindows(list) {
  const next = {};
  for (const it of (Array.isArray(list) ? list : [])) {
    const name = String((it && it.name) || '').trim();
    if (!name || name.length > 200) continue;
    const v = Number(it && it.value);
    const val = v > 0 ? Math.round(v) : 0;
    // 页面提交的是**整张表**（含内置行），原封不动提交回来的内置默认不能落盘 ——
    // 否则「没改过」也会变成用户条目，以后改默认值会被旧配置压住，跟 saveConfig 那条约定正好相反。
    // 停用（0）例外：那是一次真实决定，必须存。
    if (val > 0 && CTX_WINDOWS_DEFAULT[name] === val) continue;
    next[name] = val;
  }
  loadCtxWindows(next);
  saveConfig();
  return { ok: true, changed: applyCtxWindows(), windows: ctxWindowRows(), unknown: ctxUnknownModels() };
}

// ---------------- Trae 密钥抓取（页面「解密」按钮的服务端） ----------------
// traeKey 是**每台机器一把**的 32 字节随机密钥，只存在于 Trae 宿主进程的内存里（磁盘上没有、
// 也推不出来，见 README「Trae 的 SQLCipher 库」）。页面按钮 → 这里 spawn tools/grab-trae-key.ps1：
// 脚本先普通权限扫一遍，扫不到就自己弹 UAC 提权重来 —— 提权那一半的 stdout 父进程拿不到，
// 所以双方约定用「结果文件」这种最土也最可靠的方式带回 {ok, key?, error?, message?}。
//   完成信号 = 子进程退出（脚本在提权接管后会等结果文件出现才退，见 ps1 里那段注释）+
//   每次 tick 先试读结果文件（成功/取消提权两个快路径不用等退出）。
// 抓取是**机器级**的：同机 trae/traework 共用一把钥匙，所以不区分 agent，成功后写给所有 traedb 条目。
const TRAE_KEY_RE = /^[0-9a-fA-F]{64}$/;
const CAPTURE_SCRIPT = path.join(ROOT, 'tools', 'grab-trae-key.ps1');
const CAPTURE_MINUTES = 3;   // 提权实例的扫描窗口：Trae 开过库的场景第一圈就命中；3 分钟够用户去 Trae 里发一条消息
let traeCapture = { phase: 'idle', startedAt: 0, finishedAt: 0, error: '', message: '' };
let traeCaptureChild = null, traeCaptureTimer = null, traeCaptureOut = '', traeCaptureChildExit = null;

function traeCaptureSupported() {
  return process.platform === 'win32' && fs.existsSync(CAPTURE_SCRIPT);
}

// 脚本的失败码 → 给用户看的话（必须带下一步动作；服务端组好整句放进 state.message，页面直接 toast）
const CAPTURE_ERRS = {
  'no-trae-process': '没有找到 Trae 进程。先打开 Trae CN（随便发一条 AI 消息），再点一次「解密」。',
  'no-key': '扫描结束仍没抓到密钥。抓取过程中请在 Trae 里发一条 AI 消息（触发它打开数据库），然后重试。',
  'elevation-canceled': '管理员授权被拒绝（UAC 弹窗）。Trae 的宿主进程带反调试，读它的内存必须过一次 UAC —— 重试并在弹窗上点「是」。',
  'scan-error': '抓取脚本出错',
  'timeout': '抓取超时（脚本没在预期时间内写回结果）。请重试；若 Trae 刚启动，先在 Trae 里发一条消息。',
  'script-exit': '抓取脚本退出且没有写回结果（提权弹窗被关掉，或被安全软件/PowerShell 执行策略拦住）。重试一次并在 UAC 弹窗上点「是」；若反复出现，可照 README 的手动命令自查。',
};
function captureErrText(code, detail) {
  // 未知错误码也保留原文：新脚本版本加了码但服务端还没认识时，宁可难看也别吞掉线索
  const base = CAPTURE_ERRS[code] || ('抓取失败（' + code + '）');
  return detail ? base + '（' + detail + '）' : base;
}

function traeCaptureState() {
  return { phase: traeCapture.phase, startedAt: traeCapture.startedAt, finishedAt: traeCapture.finishedAt,
           error: traeCapture.error, message: traeCapture.message, minutes: CAPTURE_MINUTES };
}

function endTraeCapture(phase, error, message) {
  traeCapture.phase = phase;
  traeCapture.finishedAt = Date.now();
  traeCapture.error = error || '';
  traeCapture.message = message || '';
  if (traeCaptureTimer) { clearInterval(traeCaptureTimer); traeCaptureTimer = null; }
  if (traeCaptureOut) {
    const f = traeCaptureOut;
    try { fs.unlinkSync(f); } catch {}   // 结果文件里有明文密钥，读完/放弃即删
    // 放弃时提权实例可能还在扫、稍后才把文件写出来 —— 补一枪，别让密钥文件留在 %TEMP% 里过夜
    setTimeout(() => { try { fs.unlinkSync(f); } catch {} }, 120000).unref?.();
    traeCaptureOut = '';
  }
  traeCaptureChild = null;
  console.log('[trae-capture]', phase, error || '', message || '');
}

// 抓到密钥：写给**所有** traedb 条目（机器级共享一把钥匙），落盘 + 通知 + 重扫。
// 重扫不可省：scanTraeDb 按 (库签名, keyHash) 增量，换了钥匙 keyHash 变了才会重解析。
function applyTraeKey(keyHex) {
  const k = String(keyHex || '').trim().toLowerCase();
  if (!TRAE_KEY_RE.test(k)) return 0;
  let n = 0, first = '';
  for (const [name, c] of agentConfs) {
    if (c.kind !== 'traedb') continue;
    agentConfs.set(name, { ...c, traeKey: k });
    if (!first) first = name;
    n++;
  }
  if (n) {
    saveConfig();
    agentNotices.push({ traeKey: first });
    scanAll(true);
  }
  return n;
}

function clearTraeKeys() {
  let n = 0;
  for (const [name, c] of agentConfs) {
    if (c.kind !== 'traedb' || !c.traeKey) continue;
    const { traeKey, ...rest } = c;
    agentConfs.set(name, rest);
    n++;
  }
  if (n) {
    saveConfig();
    agentNotices.push({ traeKeyCleared: 'trae' });
    scanAll(true);   // 清掉后下一轮扫描会走回 renderer.log 回退（scanTraeDb 的 nokey 分支）
  }
  return n;
}

function startTraeCapture() {
  if (!traeCaptureSupported()) return { ok: false, error: '这个平台/这份安装里没有抓取脚本（tools/grab-trae-key.ps1），只能在 Windows 上从页面抓' };
  if (traeCapture.phase === 'running') return { ok: false, error: '已有一次抓取在进行中，等它结束（或到 Trae 里发一条消息帮它命中）' };
  const outFile = path.join(os.tmpdir(), 'agentacta-traekey-' + process.pid + '-' + Date.now() + '.json');
  let child;
  try {
    child = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CAPTURE_SCRIPT, '-Minutes', String(CAPTURE_MINUTES), '-OutFile', outFile],
      { windowsHide: true, stdio: 'ignore' });
  } catch (e) {
    return { ok: false, error: '启动抓取脚本失败：' + e.message };
  }
  traeCapture = { phase: 'running', startedAt: Date.now(), finishedAt: 0, error: '', message: '' };
  traeCaptureChild = child;
  traeCaptureOut = outFile;
  traeCaptureChildExit = null;
  let exitedAt = 0;
  child.on('exit', code => { exitedAt = Date.now(); traeCaptureChildExit = code; });
  child.on('error', e => {
    // spawn 本身失败（不常见；正常失败都走结果文件/退出码）
    if (traeCapture.phase === 'running') endTraeCapture('error', 'script-exit', captureErrText('script-exit', e.message));
  });
  const startedAt = Date.now();
  traeCaptureTimer = setInterval(() => {
    if (traeCapture.phase !== 'running') return;
    const j = readCaptureResult();
    if (j) return finishFromResult(j);
    // 子进程退了、结果文件却还不在（给文件落盘留 2s 宽限）：脚本被拦/被杀，没别的路径能带回原因了
    if (exitedAt && Date.now() - exitedAt > 2000) {
      return endTraeCapture('error', 'script-exit', captureErrText('script-exit', '退出码 ' + traeCaptureChildExit));
    }
    // 兜底保险丝：理论上子进程自己的等待窗口就有界（见 ps1），这里只防「脚本自己卡死」
    if (Date.now() - startedAt > (CAPTURE_MINUTES * 60 + 300) * 1000) endTraeCapture('error', 'timeout', CAPTURE_ERRS['timeout']);
  }, 1000);
  traeCaptureTimer.unref?.();
  return { ok: true, state: traeCaptureState() };
}

function readCaptureResult() {
  if (!traeCaptureOut) return null;
  let txt;
  try { txt = fs.readFileSync(traeCaptureOut, 'utf8'); } catch { return null; }
  // 脚本用 UTF8(无 BOM) 一次性写全；万一读到半截（别的工具写的），JSON.parse 失败就当没写完，下个 tick 再读
  const j = (() => { try { return JSON.parse(txt.replace(/^\uFEFF/, '')); } catch { return null; } })();
  return j && typeof j === 'object' ? j : null;
}
function finishFromResult(j) {
  if (j.ok && typeof j.key === 'string') {
    if (!TRAE_KEY_RE.test(j.key.trim())) return endTraeCapture('error', 'bad-key', '抓到的密钥格式不对（不是 64 位十六进制），未写入');
    const n = applyTraeKey(j.key);
    if (!n) return endTraeCapture('done', '', '抓到了密钥，但当前没有 traedb 类型的 agent 可写入（先把 trae 添加回来）');
    return endTraeCapture('done', '', '');
  }
  const code = typeof j.error === 'string' && j.error ? j.error : 'scan-error';
  endTraeCapture('error', code, captureErrText(code, typeof j.message === 'string' ? j.message : ''));
}

// 落盘索引 → 断开 SSE → 删 pid 文件 → 退出。SSE 是长连接，只 server.close() 进程退不掉。
let shuttingDown = false;
function shutdown(why) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[agent-acta] shutting down: ' + why);
  // 抓取中的脚本不等它了：留着它只会继续扫内存、把（含明文密钥的）结果文件写到一个没人读的路径上
  if (traeCaptureChild) { try { traeCaptureChild.kill(); } catch {} traeCaptureChild = null; }
  if (traeCaptureTimer) { clearInterval(traeCaptureTimer); traeCaptureTimer = null; }
  if (traeCaptureOut) { try { fs.unlinkSync(traeCaptureOut); } catch {} traeCaptureOut = ''; }
  try { saveIndex(); } catch (e) { console.error('[index]', e.message); }
  for (const res of [...sseClients]) { try { res.end(); } catch {} sseClients.delete(res); }
  // 只删自己那份 pid 文件：第二个实例撞 EADDRINUSE 退出时也会走到这里，别把在跑的那个的文件删了
  try { if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch {}
  try { server.close(); } catch {}
  process.exit(0);
}
// 空闲自停：页面全关（无 SSE 连接）且这段时间没有任何新条目 → 自己退。
// 计时器在 listen 时就挂上（不是等首扫）：被 hook `--ensure` 拉起、之后一直没人打开页面的服务，
// 根本没人发过第一个 HTTP 请求，startScanning 从未执行 —— 挂在它里面就等于永远不自停。
function checkIdle() {
  const limit = IDLE_ENV || idleExitMs;
  if (!limit || sseClients.size) return;
  const idle = Date.now() - lastActivity;
  if (idle >= limit) shutdown('空闲 ' + Math.round(idle / 1000) + 's（无页面连接、无新日志）');
}

// 心跳：防代理/负载均衡掐空闲连接；写失败即清理断开的 client
// （--ensure 模式不挂任何常驻定时器，否则事件循环不空、进程退不掉）
if (!ENSURE) setInterval(() => {
  for (const res of [...sseClients]) { try { res.write(': ping\n\n'); } catch { sseClients.delete(res); } }
}, 25000);

// ---------------- http ----------------
function sortedEntries() {
  if (!sorted.cache) sorted.cache = [...entries.values()].sort((a, b) => (b.time || 0) - (a.time || 0));
  return sorted.cache;
}

function readBody(req, cb) {
  let b = '';
  req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); });
  req.on('end', () => cb(b));
}

// 跨域写保护：无 CORS 头（浏览器跨域读被同源策略拦截）；写操作再校验 Origin 必须同源
function badOrigin(req) {
  const o = req.headers.origin;
  if (!o) return false; // curl / 导航请求无 Origin
  try {
    const ou = new URL(o);
    return !((ou.hostname === '127.0.0.1' || ou.hostname === 'localhost') && ou.port === String(PORT));
  } catch { return true; }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/ping') {
    res.end('ok');
    // ping 的响应已写入 socket，这里再启动首扫 —— 阻塞期间 hook 不会再等
    if (!scanStarted) setTimeout(startScanning, 300);
    return;
  }
  if (u.pathname === '/api/shutdown') {
    // --stop 的优雅通道：先把响应写回 socket，再落盘索引退出（免得把还没落盘的增量偏移丢掉）。
    if (req.method !== 'POST') { res.statusCode = 405; res.end('{"ok":false,"error":"method not allowed"}'); return; }
    if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end('{"ok":true}');
    setTimeout(() => shutdown('收到 /api/shutdown'), 50);
    return;
  }
  if (u.pathname === '/api/diagnose') {
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try { res.end(JSON.stringify({ ok: true, ...diagnose() })); }
      catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }
  if (u.pathname === '/api/agents') {
    if (req.method === 'GET') {
      whenReady(() => {
        if (res.writableEnded) return;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(agentsList()));
      });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method === 'POST') {
      if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
      readBody(req, body => {
        let out;
        try {
          const j = JSON.parse(body || '{}');
          out = addAgent(j.name, j.path);
          if (out.ok) { saveConfig(); scanAll(true); }
        } catch (e) { out = { ok: false, error: e.message }; }
        res.statusCode = out.ok ? 200 : 400;
        res.end(JSON.stringify(out));
      });
      return;
    }
    if (req.method === 'DELETE') {
      if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
      const out = removeAgent(u.searchParams.get('name') || '');
      res.statusCode = out.ok ? 200 : 400;
      res.end(JSON.stringify(out));
      return;
    }
    res.statusCode = 405; res.end('{"ok":false,"error":"method not allowed"}');
    return;
  }
  if (u.pathname === '/api/agents/toggle' && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
    readBody(req, body => {
      let out;
      try {
        const j = JSON.parse(body || '{}');
        out = toggleAgent(j.name, j.enabled);
        if (out.ok) scanAll(true);
      } catch (e) { out = { ok: false, error: e.message }; }
      res.statusCode = out.ok ? 200 : 400;
      res.end(JSON.stringify(out));
    });
    return;
  }
  // Trae 密钥抓取（页面「解密」按钮）：POST 起抓取、GET 查状态。状态里**永远没有密钥** ——
  // 抓到的钥匙由服务端直接写进配置（saveConfig + SSE 通知 + 重扫），页面不需要也不应该看到它。
  if (u.pathname === '/api/trae/capture-key') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method === 'GET') { res.end(JSON.stringify({ ok: true, state: traeCaptureState() })); return; }
    if (req.method === 'POST') {
      if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
      const out = startTraeCapture();
      res.statusCode = out.ok ? 200 : 400;
      res.end(JSON.stringify(out));
      return;
    }
    res.statusCode = 405; res.end('{"ok":false,"error":"method not allowed"}');
    return;
  }
  // 清除已配置的密钥（页面菜单里的「清除密钥」）：删的是**配置**，下一轮扫描自动回退 renderer.log
  if (u.pathname === '/api/trae/clear-key' && req.method === 'POST') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
    if (traeCapture.phase === 'running') { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: '抓取正在进行中，等它结束再清除' })); return; }
    res.end(JSON.stringify({ ok: true, cleared: clearTraeKeys() }));
    return;
  }
  if (u.pathname === '/api/settings') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method === 'GET') { res.end(JSON.stringify({ ok: true, scanMs, choices: SCAN_CHOICES, idleExitMs, idleChoices: IDLE_CHOICES })); return; }
    if (req.method === 'POST') {
      if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
      readBody(req, body => {
        let out;
        try {
          const j = JSON.parse(body || '{}');
          out = 'idleExitMs' in j ? setIdleExitMs(Number(j.idleExitMs)) : setScanMs(Number(j.scanMs));
        } catch (e) { out = { ok: false, error: e.message }; }
        res.statusCode = out.ok ? 200 : 400;
        res.end(JSON.stringify(out));
      });
      return;
    }
    res.statusCode = 405; res.end('{"ok":false,"error":"method not allowed"}');
    return;
  }
  // 版本探针：--ensure 用它判断「端口上正跑着的服务是不是我这版」，页面用它判断「我这张页面配不配得上服务」。
  // 刻意**不走 whenReady**：首扫阻塞事件循环时，ensure 恰恰需要尽快拿到答案（真拿不到会退化成「不问也不杀」）。
  // 上下文窗口表：GET 取当前表 + 「日志里出现过但查不到窗口的模型」，POST 整表替换
  if (u.pathname === '/api/ctxwindows') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method === 'GET') { res.end(JSON.stringify({ ok: true, windows: ctxWindowRows(), unknown: ctxUnknownModels() })); return; }
    if (req.method === 'POST') {
      if (badOrigin(req)) { res.statusCode = 403; res.end('{"ok":false,"error":"forbidden origin"}'); return; }
      readBody(req, body => {
        let out;
        try { out = setCtxWindows(JSON.parse(body || '{}').windows); }
        catch (e) { out = { ok: false, error: e.message }; }
        res.statusCode = out.ok ? 200 : 400;
        res.end(JSON.stringify(out));
      });
      return;
    }
    res.statusCode = 405; res.end('{"ok":false,"error":"method not allowed"}');
    return;
  }
  if (u.pathname === '/api/version') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: true, version: VERSION, build: BUILD, platform: process.platform, pid: process.pid }));
    return;
  }
  if (u.pathname === '/') {
    try {
      // 把本进程的指纹注入页面：页面据此比对「我这张页面」和「正在伺候我的服务」是不是同一版。
      // 页面必须跟着服务端走 —— 浏览器留缓存会让新页面配旧接口（或反过来），症状就是上面 BUILD 注释里那三件事。
      // 同时注入跨端共享片段（R12）：projNorm / projKey / rangeDayStart 的唯一来源是本进程的 SHARED_JS，
      // 页面文件里只有 __AGENT_LOG_SHARED__ 占位符、没有第二份实现 —— 两端漂移在结构上不可能。
      const html = fs.readFileSync(PAGE_FILE, 'utf8')
        .split('__AGENT_LOG_BUILD__').join(BUILD)
        .split('__AGENT_LOG_SHARED__').join(SHARED_JS);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store'); // 本地服务，重取一次的开销可以忽略；缓存带来的错配代价大得多
      res.end(html);
    } catch { res.statusCode = 500; res.end('page file missing: ' + PAGE_FILE); }
    return;
  }
  if (u.pathname === '/widget') {
    try {
      // 桌面小卡片：与 '/' 同一套指纹注入与 no-store（理由见 '/' 路由注释）。
      // 卡片常驻桌面、几天不刷新是常态，指纹比对（hello.build ≠ 页面 meta → 自动 reload）对它更重要。
      const html = fs.readFileSync(WIDGET_FILE, 'utf8')
        .split('__AGENT_LOG_BUILD__').join(BUILD);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(html);
    } catch { res.statusCode = 500; res.end('widget file missing: ' + WIDGET_FILE); }
    return;
  }
  if (u.pathname.startsWith('/vendor/')) {
    // 子目录要跟着走（svg/ 下的品牌图标就是 /vendor/svg/x.svg）。原来用 path.basename 挡穿越，
    // 顺手把所有子目录都拍平了 —— 图标一进目录就全 404，而且 404 是静默的（<img> 挂掉只出现空白）。
    // 改成相对路径 + resolve 后比对前缀：`..` 会被 resolve 吃掉，落在 VENDOR_DIR 外就 404。
    const rel = u.pathname.slice('/vendor/'.length);
    const fp = path.resolve(VENDOR_DIR, rel);
    const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.svg': 'image/svg+xml' };
    if (!fp.startsWith(VENDOR_DIR + path.sep)) { res.statusCode = 404; res.end('not found'); return; }
    try {
      const buf = fs.readFileSync(fp);
      res.setHeader('Content-Type', MIME[path.extname(fp)] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(buf);
    } catch { res.statusCode = 404; res.end('not found'); }
    return;
  }
  if (u.pathname === '/api/snapshot') {
    const limit = Math.min(Number(u.searchParams.get('limit')) || SNAPSHOT_LIMIT, 10000);
    // scan=1：手动刷新按钮用。暂停定时扫描时也照样先扫一轮，让「刷新」真的刷新到新日志
    const forceScan = u.searchParams.get('scan') === '1';
    // agent= / project=：把「最近 N 条」这个窗口**收窄到该筛选内部**，而不是先取全局最近 N 条、再由页面过滤。
    // 不收窄的话，日志整体落在窗口外的 agent / 项目（停更的、条目年代久的）点进去永远是空的，
    // 页面只能写一句「把条/页调大就能看到」——可它明明有数据，这个提示没道理。
    // project= 收到的是页面算好的归一化 key（见 projKey 上方），不是原始项目名。
    // R10：多选下拉走新键 agents= / projects=（逗号分隔合集），单值键仍兼容
    const agentFilter = multiParam(u, 'agent', 'agents');
    const projectFilter = multiParam(u, 'project', 'projects');
    // 边界由服务端每次请求现算（见 rangeBounds），页面挂过午夜也不会拿着昨天的边界过滤。
    // R22：也接受显式 from=/to=（YYYY-MM-DD）自然日区间 —— 与 /api/daily 同一条 filterEntries、
    // 同一套 customBounds 口径（两者同给时显式区间优先），页面不再传算好的时间戳。
    const rangeFilter = u.searchParams.get('range') || '';
    const fromFilter = u.searchParams.get('from') || '';
    const toFilter = u.searchParams.get('to') || '';
    whenReady(() => {
      if (res.writableEnded) return;
      if (forceScan) scanNow();
      const { list, rb } = filterEntries(agentFilter, projectFilter, rangeFilter, fromFilter, toFilter);
      // 计数仍是全量：侧栏与项目下拉要的是全局数字，不能跟着这个窗口缩水
      const { agents, projects } = counts();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ seq: bseq, total: entries.size, scanMs, idleExitMs, agents, projects, range: rangeFilter || 'all', rangeLabel: rb ? rb.label : '全部时间', rangeTotal: list.length, entries: list.slice(0, limit), shown: Math.min(limit, list.length) }));
    });
    return;
  }
  // 按天聚合（C2）：时间范围的**同一个筛选集**上按自然日分桶，给页面「用量统计」用。
  // 注意它与快照的关键区别：这里不切「条/页」窗口 —— 聚合口径不能随显示档位变。
  if (u.pathname === '/api/daily') {
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try { res.end(JSON.stringify(dailyAgg(multiParam(u, 'agent', 'agents'), multiParam(u, 'project', 'projects'), u.searchParams.get('range') || '', u.searchParams.get('from') || '', u.searchParams.get('to') || ''))); }
      catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }
  // 按模型聚合（C2 续）：参数与 /api/daily 完全一致，同样不吃 limit
  if (u.pathname === '/api/models') {
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try { res.end(JSON.stringify(modelAgg(multiParam(u, 'agent', 'agents'), multiParam(u, 'project', 'projects'), u.searchParams.get('range') || '', u.searchParams.get('from') || '', u.searchParams.get('to') || ''))); }
      catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }
  if (u.pathname === '/api/analyze') {
    const agent = multiParam(u, 'agent', 'agents');
    const project = multiParam(u, 'project', 'projects');
    const range = u.searchParams.get('range') || '';
    const from = u.searchParams.get('from') || '', to = u.searchParams.get('to') || '';
    const topN = Math.min(50, Math.max(1, Number(u.searchParams.get('top')) || 10));
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(analyzeAgg(agent, project, range, from, to, topN)));
    });
    return;
  }
  if (u.pathname === '/api/session') {
    const key = u.searchParams.get('key') || '';
    // agent / project 是**可选**参数（不传 = 老行为，只按 session 匹配）。传了才能精确命中
    // 重名的 session —— /api/sessions 就是这么调的，否则同一 agent 下不同项目的同名会话会对不上账。
    const agent = u.searchParams.get('agent') || '';
    const project = u.searchParams.get('project') || '';
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const s = sessionAgg(key, agent, project);
      res.end(JSON.stringify(s || { ok: false, error: '未找到该会话（可能已被淘汰出索引或 session 为空）' }));
    });
    return;
  }
  // 会话列表（R6）：参数与 /api/daily 一致（agent/project/range/from/to），另加 limit。
  // 同样不吃「条/页」窗口 —— 会话级汇总必须覆盖全量索引，否则会和逐轮累加对不上账。
  if (u.pathname === '/api/sessions') {
    const agent = multiParam(u, 'agent', 'agents');
    const project = multiParam(u, 'project', 'projects');
    const range = u.searchParams.get('range') || '';
    const from = u.searchParams.get('from') || '', to = u.searchParams.get('to') || '';
    const limit = Math.min(2000, Math.max(1, Number(u.searchParams.get('limit')) || 200));
    whenReady(() => {
      if (res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try { res.end(JSON.stringify(sessionsAgg(agent, project, range, from, to, limit))); }
      catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }
  if (u.pathname === '/api/entry') {
    const id = u.searchParams.get('id') || '', full = u.searchParams.get('full') === '1';
    whenReady(() => {
      if (res.writableEnded) return;
      const c = entryContent(id, full);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(c || { user: '', assistant: '', tools: [] }));
    });
    return;
  }
  if (u.pathname === '/api/events') {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    sseClients.add(res);
    lastActivity = Date.now(); // 有人打开页面 = 有活动（空闲自停据此判断）
    req.on('close', () => sseClients.delete(res));
    whenReady(() => {
      if (res.writableEnded) return;
      // scanning：中途连上来时立刻显示进度，不用干等下一个分段（冷启动第一段 ~1.5s）
      const scan = scanState && { done: scanState.done, total: scanState.total, agent: scanState.agent };
      // build 一起带上：页面已经开着、服务在背后被重启过（新旧换班）时，这一条能让页面立刻发现自己配错了版本
      sseWrite(res, { type: 'hello', seq: bseq, total: entries.size, scanMs, idleExitMs, build: BUILD, agents: agentsList(), scanning: scan });
    });
    return;
  }
  res.statusCode = 404; res.end('not found');
});

// 首扫就绪闸门：trace 格式没有增量偏移(off)，冷启动必须全量重读，一次能阻塞事件循环 8~10s。
// 要是把它同步放在 listen 回调(或紧邻的 setImmediate)里，端口虽然已 bind 却无法应答，
// ensure 脚本的 ping 轮询就得一直等到 hook timeout 边缘才侥幸通过。
// 所以：/api/ping 立刻应答（hook 只等它），首扫等 ping 响应写到 socket 之后再动；数据类接口排队等首扫完成。
let scanStarted = false, scanReady = false;
const readyWaiters = [];

// 定时扫描用「一次性定时器自续期」而不是 setInterval：
//   1) 改 scanMs 能立刻生效，不用重挂 interval；
//   2) scanAll 是同步阻塞的，间隔若小于单轮耗时 setInterval 会排队堆积，自续期天然不会。
// scanMs === 0 表示暂停（不排下一次），手动刷新走 runScan() 仍可扫。
let scanTimer = null;
function scheduleNextScan() {
  if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  if (!scanMs) return;
  // 定时轮：首扫分片期间撞上了就跳过（忙），下一轮照常排 —— 排队补一轮等于刚扫完立刻再全扫一遍
  scanTimer = setTimeout(() => { scanTimer = null; runScan(false); scheduleNextScan(); }, scanMs);
}
function runScan(queueIfBusy) {
  // scanAll 内部已在末尾 broadcast()，这里不要再推一次（会把脏集合读空）
  try { scanAll(queueIfBusy); } catch (e) { console.error('[scan]', e.message); }
}
// 外部触发的即时扫描（新增/禁用 agent、手动刷新），暂停状态下也执行
function scanNow() { runScan(true); scheduleNextScan(); }

function startScanning() {
  if (scanStarted) return;
  scanStarted = true;
  try { loadIndex(); } catch (e) { console.error('[index]', e.message); }
  discoverAgents();
  // 就绪闸门先放开：索引里的旧数据立刻可查，页面拿到的是「旧数据 + 扫描中」而不是「空白 + 连不上」。
  // scanAllChunked 第一件事是同步置 scanning 占位，之后才让出事件循环，
  // 所以下面 markReady() 放出的等待者（/api/snapshot、/api/events）不会撞上并发扫描。
  scanAllChunked().catch(e => console.error('[scan]', e.message));
  markReady();
  scheduleNextScan();
  setInterval(saveIndex, 60000); // 周期落盘（无改动时直接跳过）
}
function markReady() {
  scanReady = true;
  for (const fn of readyWaiters.splice(0)) { try { fn(); } catch (e) { console.error('[ready]', e.message); } }
}
function whenReady(fn) { if (scanReady) fn(); else { readyWaiters.push(fn); startScanning(); } }

// ---------------- hook 安装 / 卸载（--install-hooks / --uninstall-hooks / --where） ----------------
// 目的：别人装完包（npm i -g <tgz>）不用手抄 JSON，一条命令把「会话启动时 --ensure」写进各 agent 自己的 hook 配置。
// 两条硬约束（都实测踩过）：
//   1) atomcode 的 hook command 不经过 shell —— 引号会被当成路径的一部分，所以既不能加引号、路径也不能含空格；
//   2) claude 的 hook command 走 shell —— 路径含空格时必须加引号。
// 安全约定：目标文件解析失败就整体放弃、一个字都不改；改动前先把原文件备份成 <文件名>.bak。
const SELF_PATH = fileURLToPath(import.meta.url).replace(/\\/g, '/'); // 统一正斜杠：node 与 JSON 都吃得下
// 键名（atomcode 用）。改名前的旧键 `agent-log` 不用单独列：它里面那条命令写着旧文件名，
// 会被下面 isOurs 的双名判据认出来并删掉（见 planAtomcode 的收拢分支）。
const HOOK_NAME = 'agent-acta';
const HOOK_TIMEOUT_MS = 15000;
const HOOK_AGENTS = ['atomcode', 'claude'];

function hookTargets() {
  return [
    { agent: 'atomcode', file: path.join(HOME, '.atomcode', 'hooks.json'), home: path.join(HOME, '.atomcode') },
    { agent: 'claude', file: path.join(HOME, '.claude', 'settings.json'), home: path.join(HOME, '.claude') },
  ];
}
// 「这条 hook 是不是我们写的」——**旧文件名要长期一起认**。
// 判据只看命令里的脚本文件名（与路径无关）。2.0.0 改名时如果只认新名，老机器上已经写好的 hook
// 就既收不拢也卸不掉：--install-hooks 会并列再写一条（claude 变两个 SessionStart、atomcode 留两个键），
// 于是每次开会话都把服务拉两遍，其中一条还指向早已不存在的文件。
const isOurs = s => typeof s === 'string' &&
  (s.includes('agent-acta-server.mjs') || s.includes('agent-log-server.mjs'));

function readJsonFile(file) {
  if (!fs.existsSync(file)) return { data: {} };
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return { data: {} };
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: '顶层不是对象' };
    return { data };
  } catch (e) { return { error: e.message }; }
}
function saveJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); // 只留「改动前一刻」这一份
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// atomcode: ~/.atomcode/hooks.json  {hooks:{<名字>:{event,command,timeout_ms}}}
function planAtomcode(data, install) {
  const j = JSON.parse(JSON.stringify(data));
  if (install && /\s/.test(SELF_PATH)) {
    return { skip: 'atomcode 的 hook 命令不经过 shell、引号会被当路径，当前路径含空格无法写：' + SELF_PATH };
  }
  if (install) {
    if (j.hooks === undefined) j.hooks = {};
    if (!j.hooks || typeof j.hooks !== 'object' || Array.isArray(j.hooks)) return { skip: 'hooks 字段不是对象' };
    // 别的名字但指向本脚本的，也认作已装 → 收拢成标准名，免得一条服务被拉起两次
    for (const [k, v] of Object.entries(j.hooks)) if (k !== HOOK_NAME && isOurs(v && v.command)) delete j.hooks[k];
    j.hooks[HOOK_NAME] = { event: 'session_start', command: `node ${SELF_PATH} --ensure`, timeout_ms: HOOK_TIMEOUT_MS };
  } else {
    if (!j.hooks || typeof j.hooks !== 'object' || Array.isArray(j.hooks)) return { next: j };
    for (const [k, v] of Object.entries(j.hooks)) if (k === HOOK_NAME || isOurs(v && v.command)) delete j.hooks[k];
    if (!Object.keys(j.hooks).length) delete j.hooks;
  }
  return { next: j };
}

// claude: ~/.claude/settings.json  {hooks:{SessionStart:[{hooks:[{type:'command',command,timeout}]}]}}
function planClaude(data, install) {
  const j = JSON.parse(JSON.stringify(data));
  const entry = { type: 'command', command: `node "${SELF_PATH}" --ensure`, timeout: 15 };
  if (install) {
    if (j.hooks === undefined) j.hooks = {};
    if (!j.hooks || typeof j.hooks !== 'object' || Array.isArray(j.hooks)) return { skip: 'hooks 字段不是对象' };
    if (!Array.isArray(j.hooks.SessionStart)) j.hooks.SessionStart = [];
    let found = false;
    for (const group of j.hooks.SessionStart) {
      if (!group || !Array.isArray(group.hooks)) continue;
      for (let i = group.hooks.length - 1; i >= 0; i--) {
        if (!isOurs(group.hooks[i] && group.hooks[i].command)) continue;
        if (found) group.hooks.splice(i, 1);          // 重复条目删掉
        else { group.hooks[i] = entry; found = true; } // 第一个原位更新
      }
    }
    if (!found) j.hooks.SessionStart.push({ hooks: [entry] });
  } else {
    if (!j.hooks || typeof j.hooks !== 'object' || Array.isArray(j.hooks)) return { next: j };
    if (!Array.isArray(j.hooks.SessionStart)) return { next: j };
    j.hooks.SessionStart = j.hooks.SessionStart
      .map(g => (g && Array.isArray(g.hooks)) ? { ...g, hooks: g.hooks.filter(h => !isOurs(h && h.command)) } : g)
      .filter(g => !(g && Array.isArray(g.hooks) && !g.hooks.length));
    if (!j.hooks.SessionStart.length) delete j.hooks.SessionStart;
    if (!Object.keys(j.hooks).length) delete j.hooks;
  }
  return { next: j };
}

function runHooks(install) {
  const unknown = (AGENT_FILTER || []).filter(a => !HOOK_AGENTS.includes(a));
  if (unknown.length) { console.log(`! --agent 只认 ${HOOK_AGENTS.join(' / ')}，不认识：${unknown.join(', ')}`); return 1; }
  const targets = hookTargets().filter(t => !AGENT_FILTER || AGENT_FILTER.includes(t.agent));
  let changed = 0, blocked = 0;
  console.log(install ? '安装 agent-acta hook：' : '移除 agent-acta hook：');
  for (const t of targets) {
    if (!fs.existsSync(t.home)) { console.log(`- ${t.agent}: 跳过（未检测到 ${t.home}）`); continue; }
    const existed = fs.existsSync(t.file);
    const r = readJsonFile(t.file);
    if (r.error) { console.log(`! ${t.agent}: ${t.file} 解析失败（${r.error}）——未改动任何内容`); blocked++; continue; }
    const plan = t.agent === 'claude' ? planClaude(r.data, install) : planAtomcode(r.data, install);
    if (plan.skip) { console.log(`! ${t.agent}: ${plan.skip}`); blocked++; continue; }
    if (JSON.stringify(r.data) === JSON.stringify(plan.next)) { console.log(`= ${t.agent}: ${t.file} 已是最新，无变化`); continue; }
    if (DRY_RUN) { console.log(`~ ${t.agent}: ${t.file} 需要更新（--dry，未写入）`); changed++; continue; }
    saveJsonFile(t.file, plan.next);
    console.log(`✓ ${t.agent}: ${install ? '已写入' : '已移除'} → ${t.file}${existed ? `（备份 ${path.basename(t.file)}.bak）` : ''}`);
    changed++;
  }
  if (DRY_RUN) console.log(`（--dry 预览：${changed} 处待更新，${blocked} 处受阻）`);
  else if (!changed) console.log(blocked ? '未做任何改动。' : '无需改动。');
  if (install && changed && !DRY_RUN) console.log('下次启动这些 agent 的会话时会自动拉起服务；atomcode 可用 `atomcode hooks list` 复核。');
  return blocked ? 1 : 0;
}

// --help 的内容就是本文件开头那段注释，从自身源码读回来，不另抄一份。
// 抄一份的下场可预见：文件头的用法和 --help 的输出会各改各的，最后谁也说不清哪份是真的——
// 跟 BUILD 取脚本内容指纹同一个理由：能不靠人维护的就不靠人维护。
function printUsage() {
  console.log('agent-acta ' + VERSION + ' (' + BUILD + ')');
  console.log('');
  try {
    const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n');
    const from = lines[0].startsWith('#!') ? 1 : 0;   // 跳过 shebang：那是给 shell 看的，不是给用户看的
    for (let i = from; i < lines.length; i++) {
      if (!lines[i].startsWith('//')) break;          // 头部注释到此为止（下一行就是 import）
      console.log(lines[i].replace(/^\/\/ ?/, ''));
    }
  } catch {
    console.log('（读不到自身源码，打不出用法；跑 agentacta --where 可看安装路径与版本指纹）');
  }
}

function printWhere() {
  console.log('server    : ' + SELF_PATH);
  console.log('版本/指纹 : ' + VERSION + ' / ' + BUILD + '（页面上点「环境诊断」也能看到服务自报的版本）');
  console.log('页面      : ' + PAGE_FILE);
  console.log('数据/配置 : ' + DATA_DIR);
  // --where 必须零副作用（不能顺手搬），所以老数据还没搬过来时，这里只把话说清楚：
  // 否则用户按这条路径去找配置、发现目录不存在，会以为配置丢了。
  const pendingLegacy = hasRealConfig(DATA_DIR) ? null : legacyWithConfig();
  if (pendingLegacy) {
    console.log('            （还没搬：老数据仍在 ' + pendingLegacy + '，下次启动服务时自动搬过来）');
  }
  for (const t of hookTargets()) console.log(`${t.agent.padEnd(9)}: ${t.file}${fs.existsSync(t.file) ? '' : '（尚未创建）'}`);
  console.log('');
  console.log('atomcode ~/.atomcode/hooks.json 里的 command（不能带引号）：');
  console.log('  node ' + SELF_PATH + ' --ensure');
  console.log('claude ~/.claude/settings.json 里的 command（走 shell，含空格必须加引号）：');
  console.log('  node "' + SELF_PATH + '" --ensure');
  console.log('');
  console.log('懒得抄就跑：node ' + SELF_PATH + ' --install-hooks');
}

// ---------------- --ensure 拉起模式 ----------------
// 插件 hook（atomcode / claude / …）与 npm bin 都走这里：不再需要 .vbs / .cmd / PowerShell。
// 全程无窗口：hook 进程的 stdio 由宿主接管，服务子进程 detached + windowsHide + stdio ignore。
// 就绪判定用「TCP 是否连得上」而不是 HTTP ping：首扫是同步阻塞事件循环的（trace 格式冷启动要重读 ~1GB），
// 阻塞期间 HTTP 请求一律得不到响应，用它当探针会让 ensure 白等到扫描结束（实测 9.5s，逼近 hook 15s 超时）。
// TCP 连接在 backlog 阶段就由内核完成握手，不受事件循环阻塞影响 —— 端口一旦监听立刻能探到。
function portOpen(ms = 400) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port: PORT });
    const done = ok => { try { s.destroy(); } catch {} resolve(ok); };
    s.setTimeout(ms);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function openBrowser() {
  const url = 'http://127.0.0.1:' + PORT;
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* 打不开浏览器不算失败 */ }
}
// 问一问端口上那个服务是哪一版。三种答案必须分得开：
//   {build}                —— 答了，且自报版本
//   {build:'', old:true}   —— 答了，但**没有 /api/version 这个接口**（拿的是 404 的 'not found'）：旧服务，无歧义
//   null                   —— 没答上来（连不上 / 超时）。**不能当成旧服务**：首扫是同步阻塞事件循环的，
//                             冷启动那 8~10s 里任何 HTTP 请求都得不到响应，此时把一个同版本的健康服务杀掉是纯破坏。
function probeVersion(ms = 2000) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/version', timeout: ms }, r => {
      let s = '';
      r.on('data', d => s += d);
      r.on('end', () => {
        if (r.statusCode !== 200) return resolve({ build: '', old: true });   // 404 = 早于本接口的版本
        try {
          const j = JSON.parse(s);
          resolve({ build: j.build || '', version: j.version || '?', old: !j.build });
        } catch { resolve({ build: '', old: true }); }                        // 答了但不是 JSON：同样不是本版
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// 停掉端口上那个「不是我这版」的服务。复用 --stop 的全部谨慎规则：先走优雅通道，
// 优雅通道不管用（比 1.3.0 还老的版本没有 /api/shutdown）才强杀，且只在**确认监听者就是本服务**时强杀。
async function evictStale() {
  await postShutdown();
  if (await waitPortClosed(4000)) return true;
  const own = readPidFile();
  const listeners = listenerPids();
  let victims = listeners.includes(own) ? [own] : [];
  if (!victims.length) {
    // pid 文件对不上（陈旧 / 被别人覆盖）—— 只有确认监听者就是本服务时才敢杀，
    // 否则 AGENT_LOG_PORT 指错时会把别人的进程杀掉（与 --stop 同一条红线）
    if (!listeners.length) { console.error('[agent-acta] 旧服务停不掉：找不到监听进程的 pid'); return false; }
    if (!(await pingOk())) { console.error('[agent-acta] 端口 ' + PORT + ' 上的监听者不响应 /api/ping，不敢强杀 —— 请手动确认后重试'); return false; }
    victims = listeners;
  }
  for (const pid of victims) { console.log('[agent-acta] 强制结束旧服务 pid ' + pid); killPid(pid); }
  if (await waitPortClosed(4000)) return true;
  console.error('[agent-acta] 旧服务停不掉：端口 ' + PORT + ' 仍被占用');
  return false;
}

function spawnServer() {
  // process.execPath = 真实 node.exe（不是 npm 的 .cmd shim），detached 后与宿主会话无关
  spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
async function runEnsure() {
  if (await portOpen()) {
    const p = await probeVersion();
    // 问不出来时再给一次机会：可能是同版本的服务正卡在首扫里（冷启动全量重读要 8~10s）。
    // 一共探 3 次（2s + 1s + 2s + 1s + 2s ≈ 8s 封顶），仍然问不出来就按「已在跑」处理 ——
    // 宁可漏重启一次，也不能杀掉一个正在干活的服务。hook 的超时是 15s，这条最坏路径留得出余量。
    let cur = p;
    for (let i = 0; i < 2 && !cur; i++) { await sleep(1000); if (!(await portOpen(600))) break; cur = await probeVersion(); }
    if (!cur) { console.log('[agent-acta] 端口 ' + PORT + ' 已被占用但暂时问不出信息（可能正在首扫），按已在运行处理'); if (OPEN_URL) openBrowser(); return; }
    // 同一版：幂等退出（绝大多数情况走这条）。**版本号也要比**：BUILD 只覆盖服务脚本，
    // 「只改了 package.json 的版本号」这种发布不换指纹，不比版本号的话服务会一直自报旧版本号 ——
    // 而「服务自报的版本」正是排障时要看的那一行，报错了比报不出来更误导。
    if (cur.build === BUILD && (!cur.version || cur.version === VERSION)) { if (OPEN_URL) openBrowser(); return; }
    // 不是我这版 —— 这正是「升级了包、旧进程还在跑」的那个状态，必须换班，否则页面新、接口旧
    console.log('[agent-acta] 端口上的服务是另一版（在跑 ' + (cur.version || '?') + '/' + (cur.build || '无版本接口') + '，本版 ' + VERSION + '/' + BUILD + '），自动重启…');
    // 停不干净也照样往下走：下面的 spawn 要么顺利接管（端口已空），要么自己 EADDRINUSE 幂等退出（还占着），不会打架。
    // 反面做法（这里 return）在「优雅关闭成功、只是端口释放得慢」时会让服务彻底没人拉 —— 比停不干净更糟。
    if (!(await evictStale())) console.error('[agent-acta] 自动重启未完全成功：如页面顶部仍提示版本不一致，请手动 agentacta --stop 后再 agentacta --open');
  }
  spawnServer();
  for (let i = 0; i < 24; i++) { await sleep(250); if (await portOpen()) break; } // 最多等 ~6s，端口一监听就返回
  if (OPEN_URL) openBrowser();
}

// ---------------- --client 桌面悬浮卡片 ----------------
// 壳的代码随包走（widget/，就一个 main.js + preload.js），但 Electron 那 ~100MB 二进制**不进包** ——
// 包要保持 0.68MB 零依赖。首次 --client 才把 electron 装进数据目录 widget-runtime/（npm 装，默认走
// npmmirror —— GitHub releases 国内实测卡死；ELECTRON_MIRROR 环境变量可覆盖）。装一次，之后只是 spawn。
// 单实例由壳自己保证（requestSingleInstanceLock）：重复 --client 只是聚焦，不会开第二个。
const CLIENT_DIR = path.join(ROOT, 'widget');
const CLIENT_RUNTIME = path.join(DATA_DIR, 'widget-runtime');
function clientElectronExe() {
  return path.join(CLIENT_RUNTIME, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron');
}
async function runClient() {
  await runEnsure();   // 悬浮窗是服务的客户端：服务不在先拉起来（幂等，已在跑就直接过）
  if (!fs.existsSync(path.join(CLIENT_DIR, 'main.js'))) {
    console.error('[agent-acta] 包里没有 widget/ 壳文件 —— 悬浮卡片需要 2.4.0 以上的包');
    return 1;
  }
  const exe = clientElectronExe();
  if (!fs.existsSync(exe)) {
    console.log('[agent-acta] 首次启动悬浮卡片：安装 Electron 运行时（约 100MB，一次性，装到 ' + CLIENT_RUNTIME + '）…');
    fs.mkdirSync(CLIENT_RUNTIME, { recursive: true });
    const env = { ...process.env };
    if (!env.ELECTRON_MIRROR) env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
    const r = spawnSync('npm', ['install', '--prefix', CLIENT_RUNTIME, 'electron@44', '--no-audit', '--no-fund'],
      { stdio: 'inherit', env, shell: process.platform === 'win32' });
    // npm 装完不一定有二进制：electron 的二进制靠 postinstall（install.js）下载，
    // 而 npm config ignore-scripts=true 时 postinstall 直接被跳过（本机就是这个配置，2026-09-20 踩过）。
    // 所以 install.js 单独补跑一遍 —— 已装好则幂等（有 dist 就直接返回）。
    if (!fs.existsSync(clientElectronExe()) && r.status === 0) {
      console.log('[agent-acta] npm 跳过了 postinstall，单独补跑 electron 二进制下载…');
      spawnSync(process.execPath, [path.join(CLIENT_RUNTIME, 'node_modules', 'electron', 'install.js')],
        { stdio: 'inherit', env, cwd: path.join(CLIENT_RUNTIME, 'node_modules', 'electron') });
    }
    if (!fs.existsSync(clientElectronExe())) {
      console.error('[agent-acta] Electron 运行时安装失败。网络问题可设 ELECTRON_MIRROR 后重试；错误在上方 npm 输出里');
      return 1;
    }
  }
  spawn(exe, [CLIENT_DIR], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, AGENT_LOG_PORT: String(PORT), AGENT_ACTA_DATA_DIR: DATA_DIR },
  }).unref();
  console.log('[agent-acta] 悬浮卡片已启动（重复执行只是聚焦已有窗口）');
  return 0;
}

// ---------------- 数据目录搬迁（旧位置 → ~/.agent-acta，一次性） ----------------
// 每换一次名/换一次窝，就往 LEGACY_DATA_DIRS 里加一条；下面按「越新越靠前」取第一个有真配置的搬。
// 判据盯的是「新目录里有没有**真配置**」，不是「新目录在不在」。空的新目录到处都是：用户手工建的、
// 上次搬到一半留下的、下面那句 mkdirSync 顺手建出来的 —— 它们都会被当成「已经搬好了」，而
// loadConfig() 读不到配置就装载默认预置，首扫一 saveConfig()，用户的 agent 列表 / traeKey /
// ctxWindows 就被默认值顶掉。这是整件事里**唯一不可逆**的损失，所以判据必须落在配置文件本身
// （saveConfig 里另有一道保险丝，防的是这段逻辑将来被改坏）。
//
// 顺序也由这个代价定：**先配置、后其余**。索引搬不动只是下次重扫（索引里存的是「源日志 mtime+size
// → 已解析数据」，源日志没动，条目一条不少）；配置搬不动就是上面那条不可逆链。
//
// 端口门：端口被占 = 已经有实例在跑（多半是旧版，它正在写旧目录）。此时把目录搬走，它下一次
// scheduleSave()/saveConfig() 会把旧目录连同 index/ 整个重建出来，留下两个都在写的目录。所以
// 这一轮干脆不搬 —— 服务本来也起不来，等下一轮真握有端口时再搬。
function hasRealConfig(dir) {
  return isFile(path.join(dir, 'config.json')) || isFile(path.join(dir, LEGACY_CONFIG_NAME));
}
// 第一个「有真配置」的旧位置。多条 legacy 时以新者为准 —— 那份配置一定是搬迁后又被改过的，
// 比老的更接近用户意图；老的那条原样留着，不动它（红线②：搬迁永不删旧东西）。
function legacyWithConfig() {
  for (const d of LEGACY_DATA_DIRS) if (hasRealConfig(d)) return d;
  return null;
}
function parseConfigFile(f) {   // 搬迁验收：能解析、且长得像配置（有 agents 键）
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && typeof j === 'object' && j.agents ? j : null; } catch { return null; }
}
// 尽力搬：目标已有的文件一律不覆盖（合并语义），单个文件失败只记日志、不抛。
// 没有扩展名白名单 —— *.before-* 是配置升级翻车时唯一的对照物，2MB 的 agent-log-index.json.bak
// 是 v2 索引的孤本，.tmp 残留可能是人工恢复的线索，全部照搬，一律不清理。
function moveInto(srcDir, dstDir) {
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.name === LEGACY_CONFIG_NAME || e.name === 'config.json') continue;  // 配置单独在第 ① 步处理
    const s = path.join(srcDir, e.name), d = path.join(dstDir, e.name);
    try {
      if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); moveInto(s, d); }
      else if (!fs.existsSync(d)) { try { fs.renameSync(s, d); } catch { fs.copyFileSync(s, d); } }
    } catch (err) { console.error('[data] 搬迁 ' + s + ' 失败（不影响其它文件）：' + err.message); }
  }
}
async function migrateDataDir() {
  try {
    if (hasRealConfig(DATA_DIR)) return false;            // 新家已有真配置：幂等，旧目录一动不动
    const legacyDir = legacyWithConfig();                 // 旧位置可能有两条（改过两次名），取有新配置的那条
    if (!legacyDir) return false;                         // 全新安装（或旧目录已空）：没有旧数据可搬
    if (await portOpen(400)) {
      console.log('[data] 端口 ' + PORT + ' 上已有实例在跑，本轮不搬数据目录（等它退出，下次启动再搬）');
      return false;
    }
    const legacyCfgSrc = isFile(path.join(legacyDir, 'config.json'))
      ? path.join(legacyDir, 'config.json') : path.join(legacyDir, LEGACY_CONFIG_NAME);
    fs.mkdirSync(DATA_DIR, { recursive: true });          // 合并语义：新目录可能已存在（空目录/半截搬迁）
    // ① 配置先落地：同卷 rename 秒成；旧目录被 junction 指到别的盘时会 EXDEV，退回拷贝
    try { fs.renameSync(legacyCfgSrc, CONFIG_FILE); }
    catch { try { fs.copyFileSync(legacyCfgSrc, CONFIG_FILE); } catch (err) { console.error('[data] 配置拷贝失败：' + err.message); } }
    if (!parseConfigFile(CONFIG_FILE)) {
      // 半截文件比没有更坏（下次会被当成「已有配置」而跳过搬迁）—— 删掉它，留给下次重搬
      try { fs.unlinkSync(CONFIG_FILE); } catch {}
      console.error('[data] 配置没能搬到 ' + CONFIG_FILE + '（老配置仍在 ' + legacyCfgSrc + '）：本次不写入任何默认配置，' +
        '服务可以用，但请手工把那份配置拷到新路径后再启动（否则下次会重试搬迁）。');
      return false;
    }
    // ② 其余尽力搬：index/、pid、*.before-*、agent-log-index.json.bak 都在这一步，搬不动就留在原地
    moveInto(legacyDir, DATA_DIR);
    // ③ 旧位置留一张说明。用**同级文件**而不是在旧路径下重建目录写 MOVED.txt：
    //    重建出来的旧数据目录是个降级陷阱（旧版本跑起来 mkdirSync 成功、配置读不到 → 默认预置静默 0 条）。
    //    文件名 = 那条 legacy 目录自己的名字 + -MOVED.txt（如 ~/.atomcode/agent-log-MOVED.txt、
    //    ~/.agent-log-MOVED.txt），两条 legacy 各留各的，互不覆盖。
    try {
      const legacyParent = path.dirname(legacyDir);
      if (isDir(legacyParent)) {
        fs.writeFileSync(path.join(legacyParent, path.basename(legacyDir) + '-MOVED.txt'),
          'AgentActa 的用户数据目录已搬到：' + DATA_DIR + '\r\n' +
          '本文件是搬迁留下的说明：' + legacyDir + ' 下剩下的空目录与残留文件都可以删。\r\n' +
          '若这里跑的是 2.0.0 之前的旧版服务，请先升级 —— 否则它会当成配置丢了，用默认配置静默跑出 0 条。\r\n');
      }
    } catch {}
    console.log('[data] 数据目录已搬迁：' + legacyDir + ' -> ' + DATA_DIR);
    return true;
  } catch (e) {
    console.error('[data] 搬迁失败（服务照常启动，但本次不会写入任何默认配置）：' + e.message);
    return false;
  }
}

// ---------------- --stop 停止服务 ----------------
// 服务原本「拉起来就永不退出」：没有任何停止入口，只能 netstat 找端口占用者再 taskkill（还容易杀错）。
// 判活一律以「端口是否还监听」为准，不信 pid 文件 —— 被 taskkill /F 过的进程会留下陈旧 pid 文件。
function readPidFile() {
  // 兜底读旧位置：升级后的第一步往往就是 --stop（换班），那时数据目录还在老地方，
  // 那份 pid 文件仍是找到旧实例的线索。判活红线不变：强杀只认端口上的监听者，pid 只是线索。
  for (const f of [PID_FILE, ...LEGACY_DATA_DIRS.map(d => path.join(d, 'server-' + PORT + '.pid'))]) {
    try { const n = Number(fs.readFileSync(f, 'utf8').trim()); if (Number.isInteger(n) && n > 0) return n; } catch {}
  }
  return 0;
}
function removePidFiles() {   // 同上：新位置没有就清掉旧位置的陈旧文件（数据目录迟早搬过来，别留个假的）
  for (const f of [PID_FILE, ...LEGACY_DATA_DIRS.map(d => path.join(d, 'server-' + PORT + '.pid'))]) {
    try { fs.unlinkSync(f); } catch {}
  }
}
function listenerPids() {
  try {
    if (process.platform === 'win32') {
      const out = execSync(`netstat -ano | findstr :${PORT}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return [...new Set(out.split('\n')
        .filter(l => l.includes(':' + PORT) && /LISTENING/i.test(l))
        .map(l => l.trim().split(/\s+/).pop())
        .filter(p => /^\d+$/.test(p) && p !== '0'))];
    }
    const out = execSync(`lsof -ti tcp:${PORT} -sTCP:LISTEN`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return [...new Set(out.split('\n').map(s => s.trim()).filter(s => /^\d+$/.test(s)))];
  } catch { return []; }
}
function killPid(pid) {
  try {
    if (process.platform === 'win32') execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
    else process.kill(pid, 'SIGTERM');
    return true;
  } catch { return false; }
}
async function waitPortClosed(ms) {
  for (let i = 0; i < Math.ceil(ms / 200); i++) { if (!(await portOpen(300))) return true; await sleep(200); }
  return !(await portOpen(300));
}
function postShutdown() {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/shutdown', method: 'POST', timeout: 2500 }, r => {
      r.resume();
      r.on('end', () => resolve(r.statusCode === 200));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}
// 强杀前的最后一道确认：端口上的监听者到底是不是本服务
function pingOk() {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/ping', timeout: 1500 }, r => {
      let s = '';
      r.on('data', d => s += d);
      r.on('end', () => resolve(r.statusCode === 200 && s.trim() === 'ok'));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
async function runStop() {
  if (!(await portOpen(300))) {
    removePidFiles();  // 顺手清掉陈旧 pid 文件
    console.log('[agent-acta] 服务没在运行（端口 ' + PORT + ' 空闲）');
    return 0;
  }
  await postShutdown();
  if (await waitPortClosed(5000)) { console.log('[agent-acta] 已停止（端口 ' + PORT + ' 已释放）'); return 0; }
  // 优雅关闭没生效：可能是老版本实例（没有 /api/shutdown），也可能事件循环正被首扫堵着
  const own = readPidFile();
  const listeners = listenerPids();
  let victims = listeners.includes(own) ? [own] : [];
  if (!victims.length) {
    // pid 文件对不上（陈旧 / 被别人覆盖）—— 只有在确认监听者就是本服务时才敢强杀，
    // 否则 AGENT_LOG_PORT 指错时会把别人的进程杀掉
    if (!listeners.length) { console.error('[agent-acta] 端口 ' + PORT + ' 被占用，但找不到监听进程的 pid，请手动处理'); return 1; }
    if (!(await pingOk())) {
      console.error('[agent-acta] 端口 ' + PORT + ' 被占用，但监听者不响应 /api/ping、也不匹配 pid 文件，疑似别的程序 —— 未强杀，请手动确认');
      return 1;
    }
    victims = listeners;
  }
  for (const pid of victims) { console.log('[agent-acta] 强制结束 pid ' + pid); killPid(pid); }
  if (await waitPortClosed(5000)) {
    removePidFiles();
    console.log('[agent-acta] 已停止（端口 ' + PORT + ' 已释放）');
    return 0;
  }
  console.error('[agent-acta] 停止失败：端口 ' + PORT + ' 仍被占用');
  return 1;
}

if (HELP) {          // 放在所有分支最前：--help 就该是「什么都不干，只回答」
  printUsage();
  process.exit(0);
}
if (SHOW_VERSION) {  // 同上：纯查询，不能有任何副作用（以前它会真的起一个前台服务）
  console.log('agent-acta ' + VERSION + ' (' + BUILD + ')');
  process.exit(0);
}
if (SHOW_WHERE) {
  printWhere();
  process.exit(0);
}
if (STOP) {
  process.exit(await runStop());
}
if (INSTALL_HOOKS || UNINSTALL_HOOKS) {
  process.exit(runHooks(INSTALL_HOOKS));
}
if (CLIENT) {
  process.exit(await runClient());
}
if (ENSURE) {
  await runEnsure();
  process.exit(0);
}

// 老数据搬家。放在这里（默认前台分支）而不是放到最上面的分支派发前，有两个理由：
//   1) --help / --version 必须零副作用，--stop 可能正被用来停一个旧实例、更不能搬；
//   2) 端口被别的实例占着时绝不搬（旧实例下一次落盘会把旧目录重建出来，见 migrateDataDir 的说明）。
await migrateDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });
loadConfig();
// 从 qoder-cn 的 qodercli.log 提取模型名映射（key → display_name），供 modelName 使用。
loadModelDisplayMap(QODER_RUNS_DIR);
server.on('error', async e => {
  // 幂等：已在运行则静默退出（hook / 自启每次会话都会拉起）
  if (e.code === 'EADDRINUSE') {
    // 但「已在跑的那个是别的版本」绝不能静默：直接跑 node agent-acta-server.mjs 的人会看到「服务在跑」
    // 却始终用不上新代码，然后去查页面上的怪现象。这里只报不改 —— 想换班请用 --ensure/--open（它会自动重启）。
    const p = await probeVersion(1500);
    if (p && (p.build !== BUILD || (p.version && p.version !== VERSION))) {
      console.error('[agent-acta] 端口 ' + PORT + ' 上的服务是另一版（在跑 ' + (p.version || '?') + '/' + (p.build || '无版本接口') + '，本版 ' + VERSION + '/' + BUILD + '），本次未启动。');
      console.error('[agent-acta] 换班请跑：agentacta --stop 然后 agentacta --open（或直接 agentacta --open，它会自动重启旧服务）');
    } else console.log('[agent-acta] already running, exit');
    process.exit(0);
  }
  console.error('[agent-acta]', e.message); process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('[agent-acta] listening on http://127.0.0.1:' + PORT + ' (data: ' + DATA_DIR + ')');
  // R12 自检：页面文件必须还带着共享片段占位符。占位符没了 = 页面被换成不走注入机制的旧版/拷贝，
  // 浏览器端会白屏（页面侧另有兜底文案）—— 在这里先喊出来，别等用户报「页面打不开」。
  try {
    if (!fs.readFileSync(PAGE_FILE, 'utf8').includes('__AGENT_LOG_SHARED__'))
      console.error('[agent-acta] ⚠ 页面文件缺少 __AGENT_LOG_SHARED__ 占位符：' + PAGE_FILE + '\n' +
        '  共享片段（projNorm/projKey/rangeDayStart）将无法注入，页面会白屏。页面文件被换成旧版了？');
  } catch (e) {
    console.error('[agent-acta] ⚠ 读不到页面文件 ' + PAGE_FILE + '：' + e.message);
  }
  // 写完 pid 文件才算「本实例持有端口」；EADDRINUSE 分支在上面已退出，不会走到这
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {}
  setInterval(checkIdle, 30000); // 空闲自停检查（阈值最短 30min，30s 精度够；没开启时直接返回）
});
