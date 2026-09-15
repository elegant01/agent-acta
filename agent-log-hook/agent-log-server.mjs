#!/usr/bin/env node
// Agent 请求日志聚合服务
// 聚合 atomcode / codebuddy / workbuddy / claude / codearts 等多款 AI agent 的本地日志，
// 增量扫描 + 内存索引 + HTTP API + SSE 实时推送。后台常驻, http://127.0.0.1:14570
// 用法:
//   node agent-log-server.mjs           前台常驻（服务本体）
//   node agent-log-server.mjs --ensure  确保服务在跑（已在跑则幂等退出）——agent hook / npm bin 用
//   node agent-log-server.mjs --open    等价 --ensure --open：起服务 + 打开浏览器（隐式进拉起模式）
//   node agent-log-server.mjs --stop    停掉已在跑的服务（优雅关闭，先落盘索引；拿不到响应才按 pid 强杀）
//   node agent-log-server.mjs --where           打印自身安装路径 + 两段可直接抄的 hook 命令
//   node agent-log-server.mjs --install-hooks   把「会话启动时 --ensure」写进 atomcode / claude 的 hook 配置
//   node agent-log-server.mjs --uninstall-hooks 移除上面写入的 hook
//      上面两条可加 --agent atomcode,claude 限定目标，加 --dry 只报不改
//   代码位置随意（自定位）；用户数据（config/index）固定在 ~/.atomcode/agent-log/
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ARGV = process.argv.slice(2);
const OPEN_URL = ARGV.includes('--open'); // 拉起后顺带打开浏览器（替代原来的 autostart.vbs）
// 拉起模式：不启服务本体，只保证它在跑（替代原来的 ensure.vbs）。
// --open 隐式进拉起模式：否则 `agentlog --open` 会把服务跑在前台占住终端、且永远走不到 openBrowser——
// 用户看到的「起服务 + 自动开页面」就变成了「卡住 + 什么都不开」。裸跑（无参数）仍是前台常驻。
const ENSURE = ARGV.includes('--ensure') || OPEN_URL;
const SHOW_WHERE = ARGV.includes('--where');            // 只打印自身路径与 hook 命令，给别人配 hook 用
const INSTALL_HOOKS = ARGV.includes('--install-hooks');  // 把 hook 写进 atomcode / claude 的配置
const UNINSTALL_HOOKS = ARGV.includes('--uninstall-hooks');
const DRY_RUN = ARGV.includes('--dry');                  // 与上面两条搭配：只报要改什么，不落盘
const STOP = ARGV.includes('--stop');                    // 停掉已在跑的服务（唯一的停止入口）
const AGENT_FILTER = (() => {                            // --agent atomcode,claude
  const i = ARGV.indexOf('--agent');
  if (i < 0) return null;
  return (ARGV[i + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
})();

const HOME = os.homedir();
const PORT = Number(process.env.AGENT_LOG_PORT || 14570);
const ROOT = path.dirname(fileURLToPath(import.meta.url));       // 脚本所在目录（页面/vendor 相对它定位）
const DATA_DIR = path.join(HOME, '.atomcode', 'agent-log');      // 用户数据目录（与插件代码分离，升级不冲配置）
const CONFIG_FILE = path.join(DATA_DIR, 'agent-log-config.json');
const INDEX_DIR = path.join(DATA_DIR, 'index');
// --stop 的兜底线索；判活仍以端口为准。按端口分文件：换 AGENT_LOG_PORT 起第二个实例时不会互相覆盖
const PID_FILE = path.join(DATA_DIR, 'server-' + PORT + '.pid');
const PAGE_FILE = path.join(ROOT, 'agent-log-page.html');
const VENDOR_DIR = path.join(ROOT, 'vendor');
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
// 注：codebuddy / workbuddy 以前用 kind=trace，读到的只是会话注册表 + 每条 trace 的空壳记录
//     （tin/tout/preview 全空），真正的逐轮 token 与内容在 projects/ 下的 jsonl 里，故改用它。
const DEFAULT_AGENTS = {
  atomcode:  { kind: 'atomcode', sessions: path.join(HOME, '.atomcode', 'sessions') },
  codebuddy: { kind: 'buddyjsonl', sessions: path.join(HOME, '.codebuddy', 'projects') },
  workbuddy: { kind: 'buddyjsonl', sessions: path.join(HOME, '.workbuddy', 'projects') },
};
// 启动/扫描时自动发现名单（命中 candidateBases+sniffBase 即注册 source:auto），保留扩展位
const KNOWN_AGENTS = ['claude', 'codex', 'cursor', 'trae', 'qoder', 'opencode', 'gemini', 'copilot', 'windsurf', 'codearts'];
// 带 off 增量语义的 kind：index 只持久化这些；meta/trace 无 off，每次启动重扫重建 entries（勿改，见需求书 §4.7）
const OFF_KINDS = new Set(['jsonl', 'claude', 'buddyjsonl', 'codearts', 'codex']);
// 解析器修订号：某个 kind 的「落盘 turns 内容」口径变了就 +1（否则老 index 恢复出来的条目还是旧口径，
// 只有重扫才更新，表现为「改了代码重启还是老样子」）。只给需要保护的 kind 写；没写的表示不校验。
const PARSER_REV = { buddyjsonl: 2 };

const agentConfs = new Map(); // name -> {kind, sessions, traces, builtin, enabled, source, missing}

function agentsList() {
  return [...agentConfs].map(([name, c]) => ({
    name, kind: c.kind, sessions: c.sessions || null, traces: c.traces || null,
    builtin: !!c.builtin, enabled: c.enabled !== false, source: c.source || (c.builtin ? 'builtin' : 'manual'),
    missing: !!c.missing,
  }));
}

function saveConfig() {
  const agents = {};
  for (const [n, c] of agentConfs) agents[n] = {
    kind: c.kind, sessions: c.sessions || null, traces: c.traces || null,
    builtin: !!c.builtin, enabled: c.enabled !== false, source: c.source || (c.builtin ? 'builtin' : 'manual'),
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // scanMs / idleExitMs 是顶层设置（与 agents 同级），同样属于用户意图，重启后保持
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ v: 3, scanMs, idleExitMs, agents }, null, 2));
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

function loadConfig() {
  agentConfs.clear();
  let j = null;
  try { j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  // 预置只在「没有配置」时发生（全新安装 / v1 老配置迁移）。
  // v2/v3 配置就是用户意图的完整快照：删过的 agent 不能再被这里重新塞回来（否则又是删不掉）。
  if (!j || j.v === 1) {
    for (const [n, c] of Object.entries(DEFAULT_AGENTS)) agentConfs.set(n, { ...c, builtin: true, enabled: true, source: 'builtin' });
  }
  if (j && (j.v === 2 || j.v === 3)) {
    // 扫描节奏：只接受白名单值，坏值回落到默认（0 = 不实时更新/暂停定时扫描）
    if (SCAN_CHOICES.includes(j.scanMs)) scanMs = j.scanMs;
    if (IDLE_CHOICES.includes(j.idleExitMs)) idleExitMs = j.idleExitMs;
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
}

// ---------------- 跨平台路径探测 ----------------
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

// 各平台候选根目录：win / mac / linux / harmonyos(ohos 走 POSIX 分支)
// 名字别名：codeart 的真实目录是 codearts-agent（华为 CodeArts IDE）
const NAME_ALIASES = { codeart: ['codearts-agent'], codearts: ['codearts-agent'] };
function candidateBases(name) {
  const bases = [];
  for (const n of [name, ...(NAME_ALIASES[name] || [])]) {
    bases.push(path.join(HOME, '.' + n)); // 全平台通用约定
    if (process.platform === 'win32') {
      if (process.env.APPDATA) bases.push(path.join(process.env.APPDATA, n));
      if (process.env.LOCALAPPDATA) bases.push(path.join(process.env.LOCALAPPDATA, n));
    } else if (process.platform === 'darwin') {
      bases.push(path.join(HOME, 'Library', 'Application Support', n));
      bases.push(path.join(HOME, '.config', n));
    } else { // linux / ohos(HarmonyOS) / 其他 POSIX
      bases.push(path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), n));
      bases.push(path.join(HOME, '.local', 'share', n));
    }
  }
  return [...new Set(bases)];
}

function hasCodeartsLogs(logsDir) {
  try { return fs.readdirSync(logsDir).some(n => /^CodeArts Agent-.*\.log$/i.test(n)); } catch { return false; }
}

function hasTraceFiles(tracesDir) {
  try {
    for (const d of fs.readdirSync(tracesDir)) {
      const dd = path.join(tracesDir, d);
      if (!isDir(dd)) continue;
      try { if (fs.readdirSync(dd).some(n => n.startsWith('trace_') && n.endsWith('.json'))) return true; } catch {}
    }
  } catch {}
  return false;
}

// codex CLI: <base>/sessions/YYYY/MM/DD/rollout-<时间>-<uuid>.jsonl（按日期三层嵌套）
function hasCodexRollouts(dir, depth = 0) {
  let names; try { names = fs.readdirSync(dir); } catch { return false; }
  if (names.some(n => /^rollout-.*\.jsonl$/.test(n))) return true;
  if (depth >= 3) return false;
  for (const n of names) {
    const p = path.join(dir, n);
    if (isDir(p) && hasCodexRollouts(p, depth + 1)) return true;
  }
  return false;
}

function hasClaudeJsonl(projectsDir) {
  try {
    for (const d of fs.readdirSync(projectsDir)) {
      const dd = path.join(projectsDir, d);
      if (!isDir(dd)) continue;
      try { if (fs.readdirSync(dd).some(n => n.endsWith('.jsonl'))) return true; } catch {}
    }
  } catch {}
  return false;
}

// buddy 型（codebuddy / workbuddy）与 claude 型同为 projects/<slug>/*.jsonl，靠记录判别：
// claude 顶层是 {"type":"user"|"assistant"}（"message" 是嵌套对象），buddy 顶层是 {"type":"message","role":...}
// 这是每个扫描周期都会跑的嗅探路径，读盘量必须小：最多看 3 个目录 × 2 个文件 × 头 16KB
function hasBuddyJsonl(projectsDir) {
  try {
    let dirs = 0;
    for (const d of fs.readdirSync(projectsDir)) {
      const dd = path.join(projectsDir, d);
      if (!isDir(dd)) continue;
      if (++dirs > 3) break;
      let names; try { names = fs.readdirSync(dd).filter(n => n.endsWith('.jsonl')).slice(0, 2); } catch { continue; }
      for (const n of names) {
        try {
          const head = fs.readFileSync(path.join(dd, n), 'utf8').slice(0, 16384);
          for (const line of head.split('\n')) {
            if (!line.includes('"type":"message"')) continue;
            try { const j = JSON.parse(line); if (j.type === 'message' && (j.role === 'user' || j.role === 'assistant')) return true; } catch {}
          }
        } catch {}
      }
    }
  } catch {}
  return false;
}

// 嗅探某个根目录的日志结构，返回 {kind, sessions, traces} 或 null
//   claude 型: <base>/projects/<项目slug>/*.jsonl（sessions 字段存 projects 目录）
//   buddy 型:  同上目录结构，但记录格式不同（codebuddy / workbuddy）
//   codearts 型: <base>/User/logs/CodeArts Agent-*.log（sessions 字段存 logs 目录）
function sniffBase(base) {
  if (!isDir(base)) return null;
  const sessions = path.join(base, 'sessions');
  const traces = path.join(base, 'traces');
  const projects = path.join(base, 'projects');
  const caLogs = path.join(base, 'User', 'logs');
  if (isDir(caLogs) && hasCodeartsLogs(caLogs)) return { kind: 'codearts', sessions: caLogs, traces: null };
  // buddy 先于 trace：这类目录（codebuddy/workbuddy）同时有 traces，但 traces 只是空壳，projects 才是正文
  if (isDir(projects) && hasBuddyJsonl(projects)) return { kind: 'buddyjsonl', sessions: projects, traces: null };
  if (isDir(traces) && hasTraceFiles(traces)) return { kind: 'trace', sessions: isDir(sessions) ? sessions : null, traces };
  if (isDir(projects) && hasClaudeJsonl(projects)) return { kind: 'claude', sessions: projects, traces: null };
  if (isDir(sessions) && hasCodexRollouts(sessions)) return { kind: 'codex', sessions, traces: null };
  if (isDir(sessions)) return { kind: 'atomcode', sessions, traces: null };
  // 直接给的就是 projects 目录（或形如 projects 的目录：<slug>/*.jsonl）
  if (hasBuddyJsonl(base)) return { kind: 'buddyjsonl', sessions: base, traces: null };
  if (hasClaudeJsonl(base)) return { kind: 'claude', sessions: base, traces: null };
  if (path.basename(base).toLowerCase() === 'projects') return { kind: 'claude', sessions: base, traces: null };
  if (path.basename(base).toLowerCase() === 'sessions') return { kind: 'atomcode', sessions: base, traces: null };
  if (path.basename(base).toLowerCase() === 'logs' && hasCodeartsLogs(base)) return { kind: 'codearts', sessions: base, traces: null };
  return null;
}

function confAvailable(c) {
  return (c.sessions && isDir(c.sessions)) || (c.traces && isDir(c.traces));
}

// 同一份日志目录只允许一个 agent 扫：用户手工加的 codeart 和自动发现的 codearts 指向同一个
// codearts-agent 目录，两个都注册会重复扫/重复灌条目，自动发现这边让位（手工配置优先）
function dirTaken(conf, self) {
  const norm = p => (p ? (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)) : '');
  for (const [n, c] of agentConfs) {
    if (n === self) continue;
    if (conf.sessions && norm(c.sessions) === norm(conf.sessions)) return n;
    if (conf.traces && norm(c.traces) === norm(conf.traces)) return n;
  }
  return null;
}

// 自动发现：KNOWN_AGENTS 名单逐个探测；已注册的 source:auto 条目目录消失/被他人占用则自动摘除（不报错）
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
        const base = path.dirname(cur.sessions);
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
}

function addAgent(rawName, manualPath) {
  const name = String(rawName || '').trim().toLowerCase();
  if (!/^[\w][\w-]{0,31}$/.test(name)) return { ok: false, error: '名称需为 1-32 位字母/数字/下划线/中划线' };
  if (agentConfs.has(name)) return { ok: false, error: '已存在同名 agent' };
  if (manualPath) {
    const p = String(manualPath).trim();
    if (p.startsWith('\\\\') || p.startsWith('//')) return { ok: false, error: '不支持网络盘 / UNC 路径' };
    const conf = sniffBase(path.resolve(p));
    if (!conf) return { ok: false, error: '指定路径下未识别到日志结构（需含 sessions/ 或 traces/ 目录）', tried: [manualPath] };
    agentConfs.set(name, { ...conf, builtin: false, enabled: true, source: 'manual' });
    return { ok: true, name, ...conf, source: path.resolve(p) };
  }
  const tried = [];
  for (const base of candidateBases(name)) {
    tried.push(base);
    const conf = sniffBase(base);
    if (conf) { agentConfs.set(name, { ...conf, builtin: false, enabled: true, source: 'manual' }); return { ok: true, name, ...conf, source: base }; }
  }
  return { ok: false, error: '未找到该 agent 的日志目录', tried };
}

// 清除某 agent 的全部内存状态（files/entries/srcs/pidCwd），并排队 SSE remove 事件
function purgeAgent(name) {
  for (const [p, f] of files) if (f.agent === name) files.delete(p);
  for (const [id, e] of entries) if (e.agent === name) { entries.delete(id); srcs.delete(id); removedIds.push(id); }
  for (const k of [...pidCwd.keys()]) if (k.startsWith(name + '|')) pidCwd.delete(k);
  sortedCache = null;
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

// ---------------- state ----------------
const files = new Map();    // path -> {agent,kind,m,s,off,data}
const entries = new Map();  // id -> entry(stats only)
const srcs = new Map();     // id -> {file, turn, msgIndex, kind}
const pidCwd = new Map();   // "agent|pid" -> cwd
const dirty = new Set();    // entry ids changed since last broadcast
const removedIds = [];      // entry ids removed since last broadcast
const agentNotices = [];    // [{added:name}|{removed:name}] since last broadcast
const sseClients = new Set();
let bseq = 0;               // SSE/快照单调序号（前端乱序保护）
let lastActivity = Date.now(); // 最近一次「有人看」或「有新日志」，空闲自停据此判断（见 checkIdle）
let sortedCache = null;     // snapshot 排序缓存（addEntry/purge 时置脏）
const kindDirty = new Set();// 待落盘的 index 分片 kind

function addEntry(id, e, src) {
  entries.set(id, { id, ...e });
  srcs.set(id, src);
  dirty.add(id);
  sortedCache = null;
}
function sumModel(ts, key) { return (ts.model_usage || []).reduce((a, m) => a + (m.tokens?.[key] || 0), 0); }

// ---------------- index 持久化（按 kind 分片，仅 OFF_KINDS） ----------------
function loadIndex() {
  let n = 0;
  const restore = (arr, rev) => {
    for (const [p, f] of arr || []) {
      if (!OFF_KINDS.has(f.kind)) continue;
      // 解析器改过口径的 kind：老 rev 的 state 直接丢弃（让它重扫），否则恢复出来的是旧口径条目
      const need = PARSER_REV[f.kind];
      if (need != null && rev !== need) continue;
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
function markKind(kind) { if (OFF_KINDS.has(kind)) { kindDirty.add(kind); scheduleSave(); } }

// ---------------- atomcode ----------------
function expandMeta(agent, metaPath, base, jsonlRef, data) {
  const jsonlPath = jsonlRef ? jsonlRef[0] : metaPath.slice(0, -5) + '.jsonl';
  const turnTs = jsonlRef ? (files.get(jsonlRef[0])?.data?.turnTs || {}) : {};
  const preview = jsonlRef ? (files.get(jsonlRef[0])?.data?.preview || {}) : {};
  const md5ish = metaPath.replace(/[\\/:]/g, '~');
  for (const t of data.turns) {
    // 确定性 id：meta 每轮都会变、会重扫，自增 id 会导致同一轮重复灌入（曾放大到 67 份）
    const id = 'a#' + md5ish + '#' + t.turn_id;
    addEntry(id, {
      agent, project: data.project || '(未知项目)', session: data.name || base,
      time: turnTs[t.turn_id] || data.updated || data.created || 0,
      dur: t.dur, status: t.errored ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total: t.total,
      ctx: t.ctx, rounds: t.rounds, tools: t.tools, calls: null, // atomcode meta 无 LLM 次数，隐藏而非显示 0
      models: t.models, preview: preview[t.turn_id] || '',
    }, { file: jsonlPath, turn: Number(t.turn_id), kind: 'atomcode' });
  }
}

// ---------------- claude（~/.claude/projects/<slug>/*.jsonl） ----------------
// 逐行增量解析 transcript：user 文本消息开新 turn，assistant 累加 usage/tools
function claudeUserText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts = content.filter(b => b && b.type === 'text').map(b => b.text || '');
    return texts.join('\n');
  }
  return '';
}
function claudeIsToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every(b => b && (b.type === 'tool_result'));
}
// /clear、!命令 等命令消息不是 LLM 请求，不产生 turn（扫描与详情两处必须同一口径，否则轮次对不上）
function claudeIsCommandText(text0) {
  const t = String(text0).trimStart();
  return t.startsWith('<command-name>') || t.startsWith('<local-command');
}

function claudeIdBase(fp) { return 'c#' + fp.replace(/[\\/:]/g, '~') + '#'; }
function emitClaudeTurns(agent, fp, slug, data, fromIdx) {
  const idBase = claudeIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    const total = t.tin + t.tout + t.tcache;
    addEntry(idBase + t.idx, {
      agent, project: data.cwd || slug, session: path.basename(fp, '.jsonl'),
      time: t.time, dur: Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total,
      ctx: 0, rounds: t.calls, tools: t.tools, calls: t.calls, // claude: rounds=calls=轮内 assistant 消息数
      models: t.models, preview: t.preview,
    }, { file: fp, turn: t.idx, kind: 'claude' });
  }
}

// ---------------- 目录列表缓存（dir mtime 不变则复用 names，省去每 3s 全量 readdir） ----------------
// 注意：dir mtime 只在文件增删/改名时变；文件内容增长靠逐文件 stat 捕捉，不受影响
const dirCache = new Map(); // path -> {m, names}
function listDirCached(dir) {
  let st; try { st = fs.statSync(dir); } catch { dirCache.delete(dir); return null; }
  if (!st.isDirectory()) return null;
  const c = dirCache.get(dir);
  if (c && c.m === st.mtimeMs) return c.names;
  let names; try { names = fs.readdirSync(dir); } catch { return null; }
  dirCache.set(dir, { m: st.mtimeMs, names });
  return names;
}

function scanClaude(agent, root) {
  const slugs = listDirCached(root);
  if (!slugs) return;
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    if (!isDir(dir)) continue;
    const names = listDirCached(dir);
    if (!names) continue;
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const fp = path.join(dir, n);
      let fst; try { fst = fs.statSync(fp); } catch { continue; }
      const key = fp, m = fst.mtimeMs, s = fst.size;
      const prev = files.get(key);
      if (prev && prev.m === m && prev.s === s) {
        // 重启后 entries 为空但 files 状态被恢复：从状态直接重建条目，不重扫文件
        if (prev.data?.turns?.length && !entries.has(claudeIdBase(fp) + (prev.data.turns.length - 1))) emitClaudeTurns(agent, fp, slug, prev.data, 0);
        continue;
      }
      const off = prev?.off || 0;
      const data = prev?.data || { cwd: '', turns: [], emitted: 0 };
      if (s <= off) { files.set(key, { agent, kind: 'claude', m, s, off, data }); markKind('claude'); continue; }
      try {
        const fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(s - off);
        fs.readSync(fd, buf, 0, s - off, off);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl < 0) { files.set(key, { agent, kind: 'claude', m, s, off, data }); markKind('claude'); continue; } // 尚无完整行
        const chunk = text.slice(0, lastNl);
        const newOff = off + lastNl + 1;
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.cwd && !data.cwd) data.cwd = j.cwd;
          const ts = j.timestamp ? Date.parse(j.timestamp) : 0;
          if (j.type === 'user') {
            const content = j.message?.content;
            if (claudeIsToolResultOnly(content)) continue; // 工具结果不开新轮
            const text0 = claudeUserText(content);
            if (!text0) continue;
            if (claudeIsCommandText(text0)) continue; // 命令消息不算请求
            data.turns.push({
              idx: data.turns.length, time: ts, lastTs: ts,
              tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0,
              models: [], mids: [], err: false, preview: text0.replace(/\s+/g, ' ').slice(0, 300),
            });
          } else if (j.type === 'assistant' && data.turns.length) {
            const cur = data.turns[data.turns.length - 1];
            // 同一 message.id 可能因续写出现多行，去重避免 token 翻倍（mids 用数组而非 Set，index 落盘可直接 JSON 化）
            const mid = j.message?.id;
            if (mid) {
              if (cur.mids.includes(mid)) continue;
              cur.mids.push(mid);
            }
            const u = j.message?.usage || {};
            cur.tin += u.input_tokens || 0;
            cur.tout += u.output_tokens || 0;
            cur.tcache += (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            cur.calls++;
            const model = j.message?.model;
            if (model && !cur.models.includes(model)) cur.models.push(model);
            const blocks = j.message?.content;
            if (Array.isArray(blocks)) cur.tools += blocks.filter(b => b && b.type === 'tool_use').length;
            if (j.isApiErrorMessage) cur.err = true;
            if (ts) cur.lastTs = ts;
          }
        }
        files.set(key, { agent, kind: 'claude', m, s, off: newOff, data });
        markKind('claude');
        // 从最后一个已发轮起重发（进行中的轮会被原地更新）
        emitClaudeTurns(agent, fp, slug, data, Math.max(0, data.emitted - 1));
        data.emitted = data.turns.length;
      } catch {}
    }
  }
}
// ---------------- buddy jsonl（codebuddy / workbuddy：<base>/projects/<slug>/<sessionId>.jsonl） ----------------
// 与 claude 同族的逐行 jsonl，但记录类型不同：
//   {"type":"message","role":"user"|"assistant"} 开轮/正文
//   {"type":"function_call"} / {"type":"function_call_result"}（callId 配对）/ {"type":"reasoning"}
//   {"type":"turn-metrics","durationMs","tokenDelta"} 一轮收尾 → 精确耗时
//   {"type":"ai-title","aiTitle"} 会话标题
// 两个必须知道的格式坑：
//   1) 用户真实输入常被包在 <system-reminder>（IDE 注入）里，真正的 prompt 在 <user_query> 中
//      （workbuddy 几乎全是这种），codebuddy 多数是裸文本 —— 先取 user_query，再剥 system-reminder 段。
//   2) token 用量挂在「每次 LLM 调用」的记录上，既可能在 message:assistant 也可能在 function_call，
//      按 providerData.messageId 去重累加（实测累加值 == turn-metrics.tokenDelta，可互相校验）；
//      且 usage.input_tokens 含缓存命中，要减去 cache_read_input_tokens 才与 claude 口径一致。
const BUDDY_SKIP_RE = /^(<command-name>|<local-command|<system-reminder|<cb_summary>)/;

function buddyUserText(content) {
  const blocks = Array.isArray(content) ? content : [];
  const raw = blocks.map(b => (typeof b === 'string' ? b : String(b?.text || ''))).join('\n');
  if (!raw.trim()) return '';
  const q = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw);
  if (q && q[1].trim()) return q[1].replace(/\s+/g, ' ').trim();
  const rest = raw.replace(/<system-reminder[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!rest || BUDDY_SKIP_RE.test(rest)) return ''; // 纯注入/命令消息不开新轮（与详情同口径）
  return rest;
}

function buddyUsage(j) {
  const u = j.message?.usage || j.providerData?.usage;
  const raw = j.providerData?.rawUsage;
  if (!u && !raw) return null;
  const inAll = u?.input_tokens ?? raw?.prompt_tokens ?? 0;
  // 两处都有可能带缓存命中数，取大者（口径：input_tokens 含缓存）
  const cache = Math.max(u?.cache_read_input_tokens || 0, raw?.prompt_tokens_details?.cached_tokens || 0);
  const tout = u?.output_tokens ?? raw?.completion_tokens ?? 0;
  return { tin: Math.max(0, inAll - cache), tout, tcache: cache };
}

// 一条 LLM 调用的用量（调用可能是 assistant 文本，也可能是 function_call，共用一个 messageId）
function buddyCall(j) {
  const pd = j.providerData || {};
  return { mid: pd.messageId || j.id || null, model: pd.requestModelName || pd.model || '', usage: buddyUsage(j) };
}

// 预览文案：后台任务通知 / 队友消息 / 压缩摘要同样会开轮（它们确实在烧 token），但预览要把 XML 标签换成看得懂的字
function buddyPreview(t) {
  const tn = /<task-notification>([\s\S]*?)<\/task-notification>/.exec(t);
  if (tn) {
    const s = /<summary>([\s\S]*?)<\/summary>/.exec(tn[1]);
    return ('[后台任务] ' + (s ? s[1] : tn[1])).replace(/\s+/g, ' ').trim();
  }
  const tm = /<teammate-message[^>]*>([\s\S]*?)<\/teammate-message>/.exec(t);
  if (tm) return ('[队友消息] ' + tm[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (/^<(cb_summary|conversation_history_summary)>/.test(t)) return ('[历史摘要] ' + t.replace(/<\/?[a-z_]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return t.replace(/\s+/g, ' ').trim();
}

function buddyIdBase(fp) { return 'b#' + fp.replace(/[\\/:]/g, '~') + '#'; }

function emitBuddyTurns(agent, fp, slug, data, fromIdx) {
  const idBase = buddyIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    addEntry(idBase + t.idx, {
      agent, project: data.cwd || slug, session: data.sessionId || path.basename(fp, '.jsonl'),
      time: t.time, dur: t.dur || Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total: t.tin + t.tout + t.tcache,
      ctx: 0, rounds: t.calls, tools: t.tools, calls: t.calls, // 同 claude：rounds=calls=轮内 LLM 调用数
      models: t.models, preview: t.preview, name: data.title || null, // name=会话标题（无模型信息时前端用它兜底）
    }, { file: fp, turn: t.idx, kind: 'buddyjsonl' });
  }
}

function scanBuddy(agent, root) {
  const slugs = listDirCached(root);
  if (!slugs) return;
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    if (!isDir(dir)) continue;
    const names = listDirCached(dir);
    if (!names) continue;
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const fp = path.join(dir, n);
      let fst; try { fst = fs.statSync(fp); } catch { continue; }
      const key = fp, m = fst.mtimeMs, s = fst.size;
      const prev = files.get(key);
      if (prev && prev.m === m && prev.s === s) {
        // 重启后 entries 为空但 files 状态被恢复：从状态直接重建条目，不重扫文件
        if (prev.data?.turns?.length && !entries.has(buddyIdBase(fp) + (prev.data.turns.length - 1))) emitBuddyTurns(agent, fp, slug, prev.data, 0);
        continue;
      }
      const off = prev?.off || 0;
      const data = prev?.data || { cwd: '', title: '', sessionId: '', turns: [], emitted: 0 };
      if (s <= off) { files.set(key, { agent, kind: 'buddyjsonl', m, s, off, data }); markKind('buddyjsonl'); continue; }
      try {
        const fd = fs.openSync(fp, 'r');
        const buf = Buffer.alloc(s - off);
        fs.readSync(fd, buf, 0, s - off, off);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl < 0) { files.set(key, { agent, kind: 'buddyjsonl', m, s, off, data }); markKind('buddyjsonl'); continue; } // 尚无完整行
        const newOff = off + lastNl + 1;
        for (const line of text.slice(0, lastNl).split('\n')) {
          if (!line.trim()) continue;
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.cwd && !data.cwd) data.cwd = j.cwd;
          if (j.sessionId) data.sessionId = j.sessionId;
          if (j.type === 'ai-title' && j.aiTitle) data.title = String(j.aiTitle).slice(0, 60);
          if (j.type === 'message' && j.role === 'user') {
            const t0 = buddyUserText(j.content);
            if (!t0) continue;
            const ts = j.timestamp || 0;
            data.turns.push({
              idx: data.turns.length, time: ts, lastTs: ts, dur: 0,
              tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, mids: [], models: [], err: false,
              preview: buddyPreview(t0).slice(0, 300),
            });
            continue;
          }
          const cur = data.turns[data.turns.length - 1];
          if (!cur) continue;
          if (j.type === 'turn-metrics') {
            // 一轮收尾：durationMs 是从本轮开始到此刻的真实耗时（比相邻时间戳推算准）
            cur.dur = j.durationMs || 0;
          } else if (j.type === 'function_call') {
            cur.tools++;
          } else if (j.type !== 'message' && j.type !== 'function_call_result') {
            continue;
          }
          const c = buddyCall(j);
          if (c.mid && cur.mids.includes(c.mid)) {
            // 同一次 LLM 调用的多条记录（正文 + 工具调用）已计过用量
          } else if (c.usage) {
            cur.mids.push(c.mid);
            cur.calls++;
            cur.tin += c.usage.tin; cur.tout += c.usage.tout; cur.tcache += c.usage.tcache;
          }
          if (c.model && !cur.models.includes(c.model)) cur.models.push(c.model);
          if (j.status === 'error' || j.status === 'failed') cur.err = true;
          if (j.timestamp) cur.lastTs = Math.max(cur.lastTs, j.timestamp);
        }
        files.set(key, { agent, kind: 'buddyjsonl', m, s, off: newOff, data });
        markKind('buddyjsonl');
        // 从最后一个已发轮起重发（进行中的轮会被原地更新）
        emitBuddyTurns(agent, fp, slug, data, Math.max(0, data.emitted - 1));
        data.emitted = data.turns.length;
      } catch {}
    }
  }
}

// ---------------- codex（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl） ----------------
// 事件流：session_meta(cwd) → event_msg/task_started(开轮, 带 model_context_window)
//        → response_item/function_call|message(reasoning) → event_msg/token_count(逐次 LLM 用量)
//        → event_msg/task_complete | turn_aborted(收轮)
// 用户真实输入只认 event_msg/user_message（response_item/message 里混着 <permissions instructions> 等注入内容）
function codexIdBase(fp) { return 'x#' + fp.replace(/[\\/:]/g, '~') + '#'; }

function codexTokenUsage(j) {
  const u = j.payload?.info;
  if (!u) return null;
  const d = u.last_token_usage || u.total_token_usage; // last = 本次调用增量
  if (!d) return null;
  return { tin: d.input_tokens || 0, tout: (d.output_tokens || 0) + (d.reasoning_output_tokens || 0), tcache: (d.cached_input_tokens || 0) + (d.cache_write_input_tokens || 0) };
}

function emitCodexTurns(agent, fp, data, fromIdx) {
  const idBase = codexIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    addEntry(idBase + t.idx, {
      agent, project: data.cwd || '(未知项目)', session: data.sessionId || path.basename(fp).replace(/^rollout-|\.jsonl$/g, ''),
      time: t.time, dur: Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total: t.tin + t.tout + t.tcache,
      ctx: t.ctx || 0, rounds: t.calls, tools: t.tools, calls: t.calls,
      models: t.models, preview: t.preview,
    }, { file: fp, turn: t.idx, kind: 'codex' });
  }
}

function scanCodexFile(agent, fp, names) {
  let fst; try { fst = fs.statSync(fp); } catch { return false; }
  const key = fp, m = fst.mtimeMs, s = fst.size;
  const prev = files.get(key);
  if (prev && prev.m === m && prev.s === s) {
    if (prev.data?.turns?.length && !entries.has(codexIdBase(fp) + (prev.data.turns.length - 1))) emitCodexTurns(agent, fp, prev.data, 0);
    return true;
  }
  const off = prev?.off || 0;
  const data = prev?.data || { cwd: '', sessionId: '', turns: [], emitted: 0 };
  if (s <= off) { files.set(key, { agent, kind: 'codex', m, s, off, data }); markKind('codex'); return true; }
  try {
    const fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(s - off);
    fs.readSync(fd, buf, 0, s - off, off);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) { files.set(key, { agent, kind: 'codex', m, s, off, data }); markKind('codex'); return true; }
    const newOff = off + lastNl + 1;
    for (const line of text.slice(0, lastNl).split('\n')) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      const p = j.payload || {};
      const ts = j.timestamp ? Date.parse(j.timestamp) : 0;
      const cur = data.turns[data.turns.length - 1];
      if (j.type === 'session_meta') {
        if (p.cwd) data.cwd = p.cwd;
        if (p.id) data.sessionId = p.id;
      } else if (p.type === 'task_started') {
        data.turns.push({
          idx: data.turns.length, time: p.started_at ? p.started_at * 1000 : ts, lastTs: p.started_at ? p.started_at * 1000 : ts,
          tin: 0, tout: 0, tcache: 0, tools: 0, calls: 0, ctx: p.model_context_window || 0,
          models: [], mids: [], err: false, preview: '', user: '',
        });
      } else if (p.type === 'user_message' && cur) {
        const text0 = String(p.message || '');
        if (text0 && !cur.preview) { cur.preview = text0.replace(/\s+/g, ' ').slice(0, 300); cur.user = text0.slice(0, 3000); }
      } else if (p.type === 'token_count' && cur) {
        const u = codexTokenUsage(j);
        if (u) { cur.tin += u.tin; cur.tout += u.tout; cur.tcache += u.tcache; cur.calls++; }
        if (ts) cur.lastTs = ts;
      } else if (j.type === 'turn_context' && cur) {
        const mdl = p.model || p.model_id;
        if (mdl && !cur.models.includes(mdl)) cur.models.push(mdl);
      } else if (j.type === 'response_item') {
        if (!cur) continue;
        if (p.type === 'function_call' || p.type === 'custom_tool_call') cur.tools++;
        else if (p.type === 'message') {
          const mdl = p.model;
          if (mdl && !cur.models.includes(mdl)) cur.models.push(mdl);
        }
      } else if (p.type === 'turn_aborted' && cur) {
        if (ts) cur.lastTs = ts;
      } else if (p.type === 'task_complete' && cur) {
        if (ts) cur.lastTs = ts;
        if (p.error) cur.err = true;
      }
      if (cur && ts && ts > cur.lastTs) cur.lastTs = ts;
    }
    files.set(key, { agent, kind: 'codex', m, s, off: newOff, data });
    markKind('codex');
    emitCodexTurns(agent, fp, data, Math.max(0, data.emitted - 1));
    data.emitted = data.turns.length;
  } catch {}
  return true;
}

// 日期三层目录递归；用 listDirCached 做目录 mtime 短路
function scanCodex(agent, root) {
  const walk = (dir, depth) => {
    const names = listDirCached(dir);
    if (!names) return;
    for (const n of names) {
      const fp = path.join(dir, n);
      if (n.endsWith('.jsonl')) { if (/^rollout-/.test(n)) scanCodexFile(agent, fp); continue; }
      if (depth < 4 && isDir(fp)) walk(fp, depth + 1);
    }
  };
  walk(root, 0);
}

// ---------------- codearts（%APPDATA%/codearts-agent/User/logs/CodeArts Agent-*.log） ----------------
// 文本日志，opencode 风格事件：
//   【AgentCore question】partsInfo {sessionID, model.modelID, parts[text]}  → 用户开新轮
//   【AgentCore updated tokens】 tokens:[...],"input":N,"output":N,...         → 每次 LLM 调用的 token（跟在 step-finish 后）
//   type: tool info {...}                                                       → 工具调用事件
const CA_TS = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.\d{3}/;
const CA_TOKENS = /"input":(\d+),"output":(\d+),"reasoning":(\d+),"cache":\{"write":(\d+),"read":(\d+)\}/;

function codeartsIdBase(fp) { return 'ca#' + fp.replace(/[\\/:]/g, '~') + '#'; }
function emitCodeartsTurns(agent, fp, data, fromIdx) {
  const idBase = codeartsIdBase(fp);
  for (let i = fromIdx; i < data.turns.length; i++) {
    const t = data.turns[i];
    const total = t.tin + t.tout + t.tcache;
    addEntry(idBase + t.idx, {
      agent, project: 'codearts-agent', session: t.session || path.basename(fp, '.log'),
      time: t.time, dur: Math.max(0, t.lastTs - t.time), status: t.err ? 'error' : 'ok',
      tin: t.tin, tout: t.tout, tcache: t.tcache, total,
      ctx: 0, rounds: t.calls.length, tools: t.tools, calls: t.calls.length,
      models: t.models, preview: t.preview,
    }, { file: fp, turn: t.idx, kind: 'codearts' });
  }
}

function scanCodearts(agent, root) {
  const names = listDirCached(root);
  if (!names) return;
  for (const n of names) {
    if (!/^CodeArts Agent-.*\.log$/i.test(n)) continue;
    const fp = path.join(root, n);
    let fst; try { fst = fs.statSync(fp); } catch { continue; }
    const key = fp, m = fst.mtimeMs, s = fst.size;
    const prev = files.get(key);
    if (prev && prev.m === m && prev.s === s) {
      if (prev.data?.turns?.length && !entries.has(codeartsIdBase(fp) + (prev.data.turns.length - 1))) emitCodeartsTurns(agent, fp, prev.data, 0);
      continue;
    }
    const off = prev?.off || 0;
    const data = prev?.data || { turns: [], emitted: 0 };
    if (s <= off) { files.set(key, { agent, kind: 'codearts', m, s, off, data }); markKind('codearts'); continue; }
    try {
      const fd = fs.openSync(fp, 'r');
      const buf = Buffer.alloc(s - off);
      fs.readSync(fd, buf, 0, s - off, off);
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) { files.set(key, { agent, kind: 'codearts', m, s, off, data }); markKind('codearts'); continue; }
      const newOff = off + lastNl + 1;
      for (const line of text.slice(0, lastNl).split('\n')) {
        const tsm = line.match(CA_TS);
        const ts = tsm ? Date.parse(tsm[1].replace(' ', 'T')) : 0; // 日志是本地时间
        const cur = data.turns[data.turns.length - 1];
        if (line.includes('【AgentCore question】')) {
          const pi = line.indexOf('partsInfo ');
          let q = null;
          if (pi >= 0) { try { q = JSON.parse(line.slice(pi + 10)); } catch {} }
          const text0 = (q?.parts || []).filter(p => p && p.type === 'text').map(p => String(p.text || '')).join('\n');
          if (!text0) continue;
          data.turns.push({
            idx: data.turns.length, time: ts, lastTs: ts,
            session: q?.sessionID || '', models: q?.model?.modelID ? [q.model.modelID] : [],
            tin: 0, tout: 0, tcache: 0, tools: 0, err: false,
            user: text0.slice(0, 3000), preview: text0.replace(/\s+/g, ' ').slice(0, 300),
            calls: [],
          });
        } else if (line.includes('【AgentCore updated tokens】') && cur) {
          const tm = line.match(CA_TOKENS);
          if (tm) {
            const tin = +tm[1], tout = +tm[2], tcache = +tm[4] + +tm[5];
            cur.tin += tin; cur.tout += tout; cur.tcache += tcache;
            cur.calls.push({ model: cur.models[0] || '', tin, tout, tcache, dur: ts && cur.lastTs ? Math.max(0, ts - cur.lastTs) : 0 });
          }
          if (ts) cur.lastTs = ts;
        } else if (line.includes('type: tool info') && cur) {
          cur.tools++;
        } else if (line.includes('"session.error"') && cur) {
          cur.err = true;
        }
        if (cur && ts && ts > cur.lastTs) cur.lastTs = ts;
      }
      files.set(key, { agent, kind: 'codearts', m, s, off: newOff, data });
      markKind('codearts');
      emitCodeartsTurns(agent, fp, data, Math.max(0, data.emitted - 1));
      data.emitted = data.turns.length;
    } catch {}
  }
}
// ---------------- trace 型（codebuddy / workbuddy） ----------------
function scanTraces(agent, root) {
  const pids = listDirCached(root);
  if (!pids) return;
  for (const pid of pids) {
    const dir = path.join(root, pid);
    if (!isDir(dir)) continue;
    resolveCwd(agent, pid);
    const tnames = listDirCached(dir);
    if (!tnames) continue;
    for (const n of tnames) {
      if (!n.startsWith('trace_') || !n.endsWith('.json')) continue;
      const fp = path.join(dir, n);
      let fst; try { fst = fs.statSync(fp); } catch { continue; }
      const key = fp, m = fst.mtimeMs, s = fst.size;
      const prev = files.get(key);
      if (prev && prev.m === m && prev.s === s) continue;
      let data = null;
      try {
        const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const t = j.trace || {};
        data = {
          pid: t.workerPid || pid, startedAt: t.startedAt ? Date.parse(t.startedAt) : 0,
          dur: t.duration || 0, status: t.status || 'ok', total: t.totalTokens || 0,
          sessionId: t.sessionId || '', prompt: String(t.prompt || '').slice(0, 300),
          name: String(t.name || t.agentName || '').slice(0, 120), nollm: !t.modelInfo,
          models: t.modelInfo?.models || [], tin: t.modelInfo?.totalInputTokens || 0,
          tout: t.modelInfo?.totalOutputTokens || 0, tcache: t.modelInfo?.totalCachedTokens || 0,
          calls: t.modelInfo?.callCount || 0,
          tools: (j.spans || []).filter(sp => sp.toolName).length, // 只算有 toolName 的 span（原 spanCount 含非工具 span，虚高）
        };
      } catch { continue; }
      files.set(key, { agent, kind: 'trace', m, s, off: 0, data });
      const cwd = pidCwd.get(agent + '|' + data.pid) || '(未知项目)';
      addEntry('t#' + fp.replace(/[\\/:]/g, '~'), {
        agent, project: cwd, session: data.sessionId || ('pid ' + data.pid),
        time: data.startedAt, dur: data.dur, status: data.status === 'ok' ? 'ok' : 'error',
        tin: data.tin, tout: data.tout, tcache: data.tcache, total: data.total,
        ctx: 0, rounds: null, tools: data.tools, calls: data.calls, // trace 无轮概念，rounds 隐藏
        models: data.models, preview: data.prompt, name: data.name, nollm: data.nollm,
      }, { file: fp, kind: 'trace' });
    }
  }
}

function resolveCwd(agent, pid) {
  const key = agent + '|' + pid;
  if (pidCwd.has(key)) return;
  const sessions = agentConfs.get(agent)?.sessions;
  if (!sessions) { pidCwd.set(key, '(未知项目)'); return; }
  const fp = path.join(sessions, pid + '.json');
  try {
    const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
    pidCwd.set(key, j.cwd || '(未知项目)');
  } catch { pidCwd.set(key, '(未知项目)'); }
}

// ---------------- scan loop ----------------
function scanAll() {
  try {
    discoverAgents();
    for (const [agent, conf] of agentConfs) {
      try {
        if (conf.enabled === false) continue; // 禁用不参与扫描
        // manual/builtin 目录消失：标 missing 保留；source:auto 的已在 discoverAgents 摘除
        conf.missing = !confAvailable(conf);
        if (conf.missing) continue;
        if (conf.kind === 'trace') {
          if (conf.traces) scanTraces(agent, conf.traces);
        } else if (conf.kind === 'codearts') {
          if (conf.sessions) scanCodearts(agent, conf.sessions);
        } else if (conf.kind === 'claude') {
          if (conf.sessions) scanClaude(agent, conf.sessions);
        } else if (conf.kind === 'buddyjsonl') {
          if (conf.sessions) scanBuddy(agent, conf.sessions);
        } else if (conf.kind === 'codex') {
          if (conf.sessions) scanCodex(agent, conf.sessions);
        } else if (conf.sessions) {
          const hashes = listDirCached(conf.sessions);
          if (!hashes) continue;
          for (const hash of hashes) {
            const dir = path.join(conf.sessions, hash);
            if (!isDir(dir)) continue;
            const names = listDirCached(dir);
            if (!names) continue;
            scanAtomcodeDir(agent, names, dir);
          }
        }
      } catch (e) { console.error('[' + agent + ']', e.message); }
    }
    evictIfNeeded();
    broadcast();
  } catch (e) { console.error('[scan]', e.message); }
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
  sortedCache = null;
  console.log('[lru] evicted to', entries.size);
}

// 拆出的单目录处理（旧格式 .json 2026-09-14 起不再扫描：无统计信息，纯噪音）
// 顺序：先 jsonl（提供轮次时间戳/预览），再 meta（expandMeta 依赖 jsonl 数据），否则首扫全是无预览条目
function scanAtomcodeDir(agent, names, dir) {
  const metas = [], jsonls = new Map();
  for (const n of names) {
    const fp = path.join(dir, n);
    let fst; try { fst = fs.statSync(fp); } catch { continue; }
    if (!fst.isFile()) continue;
    if (n.endsWith('.meta')) metas.push([fp, fst]);
    else if (n.endsWith('.jsonl')) jsonls.set(n.slice(0, -6), [fp, fst]);
  }
  for (const [base, [fp, fst]] of jsonls) {
    const key = fp, m = fst.mtimeMs, s = fst.size;
    const prev = files.get(key);
    if (prev && prev.m === m && prev.s === s) continue;
    const off = prev?.off || 0;
    let data = prev?.data || { turnTs: {}, preview: {} };
    if (s <= off) continue;
    try {
      const fd = fs.openSync(fp, 'r');
      const buf = Buffer.alloc(s - off);
      fs.readSync(fd, buf, 0, s - off, off);
      fs.closeSync(fd);
      const text = buf.toString('utf8');
      // 只推进到最后一个完整行，避免半截行被吞（旧版 off=size+shift 每次追加丢一条）
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) { files.set(key, { agent, kind: 'jsonl', m, s, off, data }); continue; }
      const newOff = off + lastNl + 1;
      for (const line of text.slice(0, lastNl).split('\n')) {
        const tm = line.match(/"turn_id":(\d+)/), tsm = line.match(/"ts":(\d+)/);
        if (!tm || !tsm) continue;
        const tid = tm[1];
        if (!data.turnTs[tid]) data.turnTs[tid] = Number(tsm[1]);
        if (!data.preview[tid]) {
          const um = line.match(/"user":"((?:[^"\\]|\\.)*)"/);
          if (um) data.preview[tid] = um[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\u[\dA-Fa-f]{4}/g, '·').slice(0, 200);
        }
      }
      files.set(key, { agent, kind: 'jsonl', m, s, off: newOff, data });
      markKind('jsonl');
    } catch {}
  }
  for (const [fp, fst] of metas) {
    const base = path.basename(fp).slice(0, -5);
    const key = fp, m = fst.mtimeMs, s = fst.size;
    const prev = files.get(key);
    if (prev && prev.m === m && prev.s === s) continue;
    let data = null;
    try {
      const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
      data = {
        project: j.working_dir || '', name: j.name || '', created: j.created_at || 0, updated: j.updated_at || 0,
        turns: (j.turn_stats || []).map(t => ({
          turn_id: t.turn_id, dur: t.duration_ms || 0, total: t.total_tokens || 0,
          tin: sumModel(t, 'input'), tout: sumModel(t, 'output'), tcache: sumModel(t, 'cached_input'),
          ctx: t.ctx_window || 0, rounds: t.round_count || 0, tools: t.tool_call_count || 0,
          errored: !!t.errored, models: (t.model_usage || []).map(x => x.model_id).filter(Boolean),
        })),
      };
    } catch { continue; }
    files.set(key, { agent, kind: 'meta', m, s, off: 0, data });
    expandMeta(agent, fp, base, jsonls.get(base), data);
  }
}

// ---------------- content on demand ----------------
function trunc(s, full, flag) {
  s = String(s ?? '');
  if (full || s.length <= 800) return s;
  flag.t = true;
  return s.slice(0, 800);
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
      if (out) out.v = version;
      return out || { user: '', assistant: '', tools: [], v: version };
    }
    if (src.kind === 'claude') {
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1, prevTs = 0;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      const seenMid = new Set();
      const texts = [];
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
                  t.output = trunc(typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x?.text || '').join('\n') : JSON.stringify(c)), full, fo);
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
          // 同一 message.id 的续写行只取第一条
          const mid = j.message?.id;
          if (mid && seenMid.has(mid)) continue;
          if (mid) seenMid.add(mid);
          // 每次 LLM 调用 = 一条 assistant 消息：usage 全量在此，耗时≈与上一事件的时间差
          const u = j.message?.usage || {};
          out.calls.push({
            model: j.message?.model || '',
            tin: u.input_tokens || 0, tout: u.output_tokens || 0,
            tcache: (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0,
          });
          if (ts) prevTs = ts;
          const blocks = j.message?.content;
          if (!Array.isArray(blocks)) continue;
          for (const b of blocks) {
            if (!b) continue;
            if (b.type === 'text' && b.text) texts.push(b.text);
            else if (b.type === 'tool_use') {
              const fi = {};
              out.tools.push({ name: b.name || '?', tid: b.id || null, input: trunc(JSON.stringify(b.input ?? ''), full, fi), inputTrunc: !!fi.t, output: '', error: null });
            }
          }
        }
        if (turnIdx > src.turn) break;
      }
      out.assistant = texts.join('\n');
      return out;
    }
    if (src.kind === 'buddyjsonl') {
      const lines = fs.readFileSync(src.file, 'utf8').split('\n');
      let turnIdx = -1, prevTs = 0;
      const out = { user: '', assistant: '', tools: [], calls: [], v: version };
      const texts = [];
      const byMid = new Set();   // 同一次 LLM 调用的多条记录只算一次用量
      const byCallId = new Map(); // function_call_result 按 callId 精确回填（并行调用不错位）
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
            out.calls.push({ model: c.model, tin: c.usage.tin, tout: c.usage.tout, tcache: c.usage.tcache, dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0 });
          }
          for (const b of (Array.isArray(j.content) ? j.content : [])) if (b && b.type === 'output_text' && b.text) texts.push(String(b.text));
        } else if (j.type === 'function_call') {
          const c = buddyCall(j);
          if (c.usage && !(c.mid && byMid.has(c.mid))) {
            if (c.mid) byMid.add(c.mid);
            out.calls.push({ model: c.model, tin: c.usage.tin, tout: c.usage.tout, tcache: c.usage.tcache, dur: ts && prevTs ? Math.max(0, ts - prevTs) : 0 });
          }
          const fi = {};
          const tool = {
            name: j.name || '?', tid: j.callId || null, ts,
            input: trunc(String(j.arguments ?? ''), full, fi), inputTrunc: !!fi.t,
            output: '', error: null,
          };
          out.tools.push(tool);
          if (tool.tid) byCallId.set(tool.tid, tool);
        } else if (j.type === 'function_call_result') {
          // callId 精确配对；无 id 时退回第一个空 output（旧格式）
          const t = (j.callId && byCallId.get(j.callId)) || out.tools.find(x => !x.output);
          if (t) {
            const o = j.output;
            const fo = {};
            t.output = trunc(typeof o === 'string' ? o : String(o?.text ?? JSON.stringify(o ?? '')), full, fo);
            t.outputTrunc = !!fo.t;
            if (j.status && j.status !== 'completed') t.error = j.status;
            if (ts && t.ts) t.dur = Math.max(0, ts - t.ts); // 工具自身耗时：调用 → 结果
          }
        } else {
          continue;
        }
        if (ts) prevTs = ts;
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
        if (p.type === 'user_message') { if (!out.user) out.user = String(p.message || ''); continue; }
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
            t.output = trunc(p.output ?? p.content, full, fo);
            t.outputTrunc = !!fo.t;
          }
        }
      }
      out.assistant = texts.join('\n');
      return out;
    }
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
  } catch (e) { return { user: '[内容读取失败: ' + e.message + ']', assistant: '', tools: [] }; }
  return null;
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

// ---------------- 退出（--stop / /api/shutdown / 空闲自停 共用） ----------------
// 落盘索引 → 断开 SSE → 删 pid 文件 → 退出。SSE 是长连接，只 server.close() 进程退不掉。
let shuttingDown = false;
function shutdown(why) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[agent-log-server] shutting down: ' + why);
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
  if (!sortedCache) sortedCache = [...entries.values()].sort((a, b) => (b.time || 0) - (a.time || 0));
  return sortedCache;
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
          if (out.ok) { saveConfig(); scanAll(); }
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
        if (out.ok) scanAll();
      } catch (e) { out = { ok: false, error: e.message }; }
      res.statusCode = out.ok ? 200 : 400;
      res.end(JSON.stringify(out));
    });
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
  if (u.pathname === '/') {
    try { const html = fs.readFileSync(PAGE_FILE); res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); }
    catch { res.statusCode = 500; res.end('page file missing: ' + PAGE_FILE); }
    return;
  }
  if (u.pathname.startsWith('/vendor/')) {
    const name = path.basename(u.pathname); // 防目录穿越
    const fp = path.join(VENDOR_DIR, name);
    const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.svg': 'image/svg+xml' };
    try {
      const buf = fs.readFileSync(fp);
      res.setHeader('Content-Type', MIME[path.extname(name)] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.end(buf);
    } catch { res.statusCode = 404; res.end('not found'); }
    return;
  }
  if (u.pathname === '/api/snapshot') {
    const limit = Math.min(Number(u.searchParams.get('limit')) || SNAPSHOT_LIMIT, 10000);
    // scan=1：手动刷新按钮用。暂停定时扫描时也照样先扫一轮，让「刷新」真的刷新到新日志
    const forceScan = u.searchParams.get('scan') === '1';
    whenReady(() => {
      if (res.writableEnded) return;
      if (forceScan) scanNow();
      const all = sortedEntries();
      const { agents, projects } = counts();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ seq: bseq, total: entries.size, scanMs, idleExitMs, agents, projects, entries: all.slice(0, limit), shown: Math.min(limit, all.length) }));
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
    whenReady(() => { if (!res.writableEnded) sseWrite(res, { type: 'hello', seq: bseq, total: entries.size, scanMs, idleExitMs, agents: agentsList() }); });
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
  scanTimer = setTimeout(() => { scanTimer = null; runScan(); scheduleNextScan(); }, scanMs);
}
function runScan() {
  // scanAll 内部已在末尾 broadcast()，这里不要再推一次（会把脏集合读空）
  try { scanAll(); } catch (e) { console.error('[scan]', e.message); }
}
// 外部触发的即时扫描（新增/禁用 agent、手动刷新），暂停状态下也执行
function scanNow() { runScan(); scheduleNextScan(); }

function startScanning() {
  if (scanStarted) return;
  scanStarted = true;
  try { loadIndex(); } catch (e) { console.error('[index]', e.message); }
  discoverAgents();
  scanAll();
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
const HOOK_NAME = 'agent-log';
const HOOK_TIMEOUT_MS = 15000;
const HOOK_AGENTS = ['atomcode', 'claude'];

function hookTargets() {
  return [
    { agent: 'atomcode', file: path.join(HOME, '.atomcode', 'hooks.json'), home: path.join(HOME, '.atomcode') },
    { agent: 'claude', file: path.join(HOME, '.claude', 'settings.json'), home: path.join(HOME, '.claude') },
  ];
}
const isOurs = s => typeof s === 'string' && s.includes('agent-log-server.mjs');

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
  console.log(install ? '安装 agent-log hook：' : '移除 agent-log hook：');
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

function printWhere() {
  console.log('server    : ' + SELF_PATH);
  console.log('页面      : ' + PAGE_FILE);
  console.log('数据/配置 : ' + DATA_DIR);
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
async function runEnsure() {
  if (await portOpen()) { if (OPEN_URL) openBrowser(); return; } // 已在跑：幂等退出
  // process.execPath = 真实 node.exe（不是 npm 的 .cmd shim），detached 后与宿主会话无关
  spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let i = 0; i < 24; i++) { await sleep(250); if (await portOpen()) break; } // 最多等 ~6s，端口一监听就返回
  if (OPEN_URL) openBrowser();
}

// ---------------- --stop 停止服务 ----------------
// 服务原本「拉起来就永不退出」：没有任何停止入口，只能 netstat 找端口占用者再 taskkill（还容易杀错）。
// 判活一律以「端口是否还监听」为准，不信 pid 文件 —— 被 taskkill /F 过的进程会留下陈旧 pid 文件。
function readPidFile() {
  try { const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : 0; } catch { return 0; }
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
    try { fs.unlinkSync(PID_FILE); } catch {}  // 顺手清掉陈旧 pid 文件
    console.log('[agent-log] 服务没在运行（端口 ' + PORT + ' 空闲）');
    return 0;
  }
  await postShutdown();
  if (await waitPortClosed(5000)) { console.log('[agent-log] 已停止（端口 ' + PORT + ' 已释放）'); return 0; }
  // 优雅关闭没生效：可能是老版本实例（没有 /api/shutdown），也可能事件循环正被首扫堵着
  const own = readPidFile();
  const listeners = listenerPids();
  let victims = listeners.includes(own) ? [own] : [];
  if (!victims.length) {
    // pid 文件对不上（陈旧 / 被别人覆盖）—— 只有在确认监听者就是本服务时才敢强杀，
    // 否则 AGENT_LOG_PORT 指错时会把别人的进程杀掉
    if (!listeners.length) { console.error('[agent-log] 端口 ' + PORT + ' 被占用，但找不到监听进程的 pid，请手动处理'); return 1; }
    if (!(await pingOk())) {
      console.error('[agent-log] 端口 ' + PORT + ' 被占用，但监听者不响应 /api/ping、也不匹配 pid 文件，疑似别的程序 —— 未强杀，请手动确认');
      return 1;
    }
    victims = listeners;
  }
  for (const pid of victims) { console.log('[agent-log] 强制结束 pid ' + pid); killPid(pid); }
  if (await waitPortClosed(5000)) {
    try { fs.unlinkSync(PID_FILE); } catch {}
    console.log('[agent-log] 已停止（端口 ' + PORT + ' 已释放）');
    return 0;
  }
  console.error('[agent-log] 停止失败：端口 ' + PORT + ' 仍被占用');
  return 1;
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
if (ENSURE) {
  await runEnsure();
  process.exit(0);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
loadConfig();
server.on('error', e => {
  // 幂等：已在运行则静默退出（hook / 自启每次会话都会拉起）
  if (e.code === 'EADDRINUSE') { console.log('[agent-log-server] already running, exit'); process.exit(0); }
  console.error('[agent-log-server]', e.message); process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('[agent-log-server] listening on http://127.0.0.1:' + PORT + ' (data: ' + DATA_DIR + ')');
  // 写完 pid 文件才算「本实例持有端口」；EADDRINUSE 分支在上面已退出，不会走到这
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {}
  setInterval(checkIdle, 30000); // 空闲自停检查（阈值最短 30min，30s 精度够；没开启时直接返回）
});
