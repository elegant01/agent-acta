// comate（百度 Comate）解析器回归测试。
//
// 覆盖（与 minimax / cursor 同款骨架）：
//   A. 自动发现：~/.comate-engine/store 真路径被 candidateBases 铺出、sniffBase 经 hasComateSessions
//      （内容判据：chat_session_* 文件首部含 "sessionUuid"）认成 comate 并注册；
//      ~/.comate（IDE 壳）不误接；
//   B. 解析：user(payload.query) 开轮 / assistant 按 userMessageId 回指配对 / 逐轮模型名取
//      payload.model.displayName / 上下文占用取 assistant.tokenUsage（ctx=limit, ctxUsed=used）/
//      TOOL 元素计数 + toolNames / status 映射（cancelled→aborted, inProgress→进行中, failed→error）/
//      token 恒 0 且 calls/rounds 为 null（源里没有逐次 token，不印假 0）；
//   C. 详情：/api/entry 重读会话文件按 src.turn 切，正文 / 工具 / callsNote 都在；
//   D. 增量：会话文件被**整份重写**（追加一轮后 mtime/size 变）→ 下一轮扫描多出一条、旧条目不漂移；
//   E. 手动添加：POST /api/agents 指定 store 路径应识别成功。
//
//   node comate-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(ROOT, '..', 'agent-acta-server.mjs');
const PORT = 14633;

const work = path.join(os.tmpdir(), 'al-comate-' + Date.now());
const profile = path.join(work, 'profile');
// 生产路径摆法：~/.comate-engine/store/<chat_session_<uuid>> 平铺
const store = path.join(profile, '.comate-engine', 'store');
fs.mkdirSync(store, { recursive: true });
// IDE 壳目录（不该被误接）
fs.mkdirSync(path.join(profile, '.comate', 'skills', '.system'), { recursive: true });
fs.mkdirSync(path.join(profile, '.comate', 'data'), { recursive: true });
fs.writeFileSync(path.join(profile, '.comate', 'data', 'globalStorage.json'), '{}');
fs.mkdirSync(path.join(profile, 'AppData', 'Roaming', 'Comate', 'User'), { recursive: true });

const T0 = 1790221818084;  // 会话 ctime（毫秒，2026-09 真实量级）
const U1 = 'e3c027a3-2278-4489-a9a6-9ad6f8c2d909';

// —— 元素构造辅助（模块顶层：sess() 的调用方也要用它们拼轮次数组）——
const el = (children, duration) => ({ metrics: { duration }, children });
const text = t => ({ type: 'TEXT', end: true, content: t });
const reason = t => ({ type: 'REASON', end: true, content: t, startTime: T0 + 3600 });
const tool = (id, name, state, out) => ({ id, type: 'TOOL', toolName: name, toolState: state, params: { file_path: 'x' }, result: { output: out || '' } });

// —— 造一份最小但形状完整的会话文件（v2 实测字段全部带上）——
// 参数化轮次，D 组「整份重写」时追加一轮再写回。
function sess(turnstile) {
  const msgs = [];
  const user = (id, query, model, at) => msgs.push({
    id, role: 'user', status: 'success', content: query,
    payload: { query, model: { displayName: model, modelId: 'mid-' + model }, metrics: { model: 'Zulu' } },
    requestedAt: at,
  });
  const asst = (uid, status, ctxUsed, ctxLimit, elements, endAt) => msgs.push({
    id: 'a-' + uid, v2: true, role: 'assistant', status, userMessageId: uid,
    // completedAt 是**轮末时刻**（epoch 毫秒）；elements 里的 startTime 也是 epoch、
    // metrics.duration 才是时长 —— 三者单位不同，混用过一次（卡片上出现过 56 年的耗时），故分开造。
    ...(endAt ? { completedAt: endAt } : {}),
    tokenUsage: { contextUsed: ctxUsed, contextLimit: ctxLimit },
    elements,
  });

  turnstile.forEach(([query, model, at, status, ctxUsed, ctxLimit, elements, endAt], i) => {
    const uid = 'u' + i;
    user(uid, query, model, at);
    asst(uid, status, ctxUsed, ctxLimit, elements, endAt);
  });
  return JSON.stringify({
    source: 'AgentConversation', sessionUuid: U1, messages: msgs,
    title: '测试会话', ctime: T0, utime: T0 + 60000,
    workspaceDirectory: 'f:\\centos\\fixture', workspaceId: 'f:\\centos\\fixture',
    deviceType: 'Local',
  });
}

const fp1 = path.join(store, 'chat_session_' + U1);
const write = txt => fs.writeFileSync(fp1, txt);
// 三轮：success（2 工具）/ cancelled（1 工具，aborted）/ inProgress（1 工具执行中）
write(sess([
  ['第一轮问一下', 'Deepseek V4 Flash', T0, 'success', 48080, 200000,
    [el([reason('想'), text('答'), tool('t1', 'read_file', 'executed', '内容'), tool('t2', 'grep_content', 'executed', '命中')], 9000)],
    T0 + 12000],   // ← 轮末真值 12s；这一轮的 reason 元素 startTime = T0+3600（epoch），两档故意给不同值
  ['第二轮打断', 'Auto', T0 + 30000, 'cancelled', 51200, 200000,
    [el([text('说到一半'), tool('t3', 'run_command', 'executed', 'ok')], 3000)]],
  ['第三轮进行中', 'Auto', T0 + 60000, 'inProgress', 59381, 1024000,
    [el([text('部分'), tool('t4', 'read_file', 'executing', '')], 1200)]],
]));

// 手动添加用例（E 组）：把 store 复制一份放别处，验「直接指 store 路径」也认
const manualStore = path.join(work, 'manual-store');
fs.mkdirSync(manualStore, { recursive: true });
fs.writeFileSync(path.join(manualStore, 'chat_session_' + U1), fs.readFileSync(fp1, 'utf8'));

const env = { ...process.env, AGENT_LOG_PORT: String(PORT), USERPROFILE: profile, HOME: profile,
  APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local') };
const log = fs.openSync(path.join(work, 'server.log'), 'w');
const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', log, log], windowsHide: true });
const base = 'http://127.0.0.1:' + PORT;
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return await r.json(); };
const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return await r.json(); };

let snap = { total: 0, entries: [], agents: {}, projects: {} };
try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/ping')).ok) break; } catch {} await sleep(400); }
  for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if ((snap.agents?.comate || 0) > 0) break; await sleep(500); }

  let fail = 0;
  const ok = (n, c, x = '') => { if (!c) fail++; console.log((c ? '  ✓ ' : '  ✗ ') + n + (x ? '  ' + x : '')); };

  // —— A. 自动发现 ——
  const agents = await get('/api/agents');
  const me = (agents || []).find(a => a.name === 'comate');
  ok('A) comate 被自动发现并注册', !!me && me.kind === 'comate', me ? me.kind + ' @ ' + me.sessions : '(未注册)');
  ok('A) 嗅探认的是 .comate-engine/store（不是 ~/.comate）',
    !!me && String(me.sessions).replace(/\\/g, '/').includes('.comate-engine/store'), me ? String(me.sessions) : '(未注册)');

  // —— B. 解析 ——
  const mine = snap.entries.filter(e => e.agent === 'comate');
  ok('B) 三轮全部入库', mine.length === 3, '条目 ' + mine.length);
  ok('B) 项目名取 workspaceDirectory', mine.every(e => e.project === 'f:\\centos\\fixture'), mine[0]?.project);
  ok('B) 会话标题进 name', mine.every(e => e.name === '测试会话'), mine[0]?.name);
  const byPrev = q => mine.find(e => e.preview === q);
  const t1 = byPrev('第一轮问一下'), t2 = byPrev('第二轮打断'), t3 = byPrev('第三轮进行中');
  ok('B) 三轮的 preview 都取到用户输入', !!t1 && !!t2 && !!t3, mine.map(e => e.preview).join(' | '));
  ok('B) 轮时间取 requestedAt', !!t1 && t1.time === T0 && !!t2 && t2.time === T0 + 30000,
    t1 ? new Date(t1.time).toISOString() : '(无条目)');
  // 耗时三档（comate:2）：completedAt → 元素末点 epoch → 轮首 + Σ duration。
  // 第一轮的 reason 带 startTime = T0+3600（epoch 毫秒），旧写法把它当时长加到轮首上，
  // 卡片上就出现过 dur≈1.79e12ms（≈56 年，渲染成「29837037m50s」）—— 下面两条就是钉这个的。
  ok('B) 轮耗时优先取 completedAt − requestedAt（不采信更小的元素 epoch）',
    !!t1 && t1.dur === 12000, t1 ? 'dur=' + t1.dur : '(无条目)');
  ok('B) 缺 completedAt 的轮退回 Σ metrics.duration', !!t2 && t2.dur === 3000, 'dur=' + (t2 && t2.dur));
  ok('B) 没有任何一轮的 dur 大到像时间戳（epoch 不许当时长）',
    mine.every(e => e.dur >= 0 && e.dur < 86400000), mine.map(e => e.dur).join(','));
  ok('B) 逐轮模型名取 payload.model.displayName', t1?.models?.[0] === 'Deepseek V4 Flash' && t2?.models?.[0] === 'Auto',
    (t1?.models || []).join(',') + ' / ' + (t2?.models || []).join(','));
  ok('B) 上下文占用/容量取 tokenUsage', !!t1 && t1.ctx === 200000 && t1.ctxUsed === 48080, t1 ? t1.ctxUsed + '/' + t1.ctx : '(无条目)');
  ok('B) token 恒 0（源里没有逐次 token，如实写 0 不冒充）', !!t1 && t1.tin === 0 && t1.tout === 0 && t1.total === 0);
  ok('B) calls/rounds 留 null（不印假 0，同 cursor）', !!t1 && t1.calls === null && t1.rounds === null,
    t1 ? 'calls=' + JSON.stringify(t1.calls) : '(无条目)');
  ok('B) 工具计数精确（第一轮 2 个、第三轮 1 个）', t1?.tools === 2 && t3?.tools === 1,
    't1=' + t1?.tools + ' t3=' + t3?.tools);
  ok('B) success 轮 status=ok', t1?.status === 'ok', t1?.status);
  ok('B) cancelled 轮标 aborted', !!t2 && t2.aborted === true && t2.finished === true && t2.status === 'ok',
    t2 ? 'aborted=' + t2.aborted : '(无条目)');
  ok('B) inProgress 轮未 finished', !!t3 && t3.finished === false, t3 ? 'finished=' + t3.finished : '(无条目)');

  // —— C. 详情 ——
  const det = await get('/api/entry?id=' + encodeURIComponent(t1.id));
  ok('C) 详情正文拼出 TEXT 片段', String(det.assistant || '').includes('答'), JSON.stringify(det.assistant || '').slice(0, 60));
  ok('C) 详情工具名齐全', (det.tools || []).map(x => x.name).join(',') === 'read_file,grep_content',
    (det.tools || []).map(x => x.name).join(','));
  ok('C) callsNote 说明「源里没有逐次 token」', String(det.callsNote || '').includes('contextUsed'), (det.callsNote || '').slice(0, 50));
  ok('C) 详情 v 带解析器指纹', /^C\d+/.test(String(det.v || '')), String(det.v || ''));

  // —— D. 增量（整份重写）：追加一轮后同文件 mtime/size 变 → 新条目出现、旧条目不漂 ——
  write(sess([
    ['第一轮问一下', 'Deepseek V4 Flash', T0, 'success', 48080, 200000,
      [el([text('答'), tool('t1', 'read_file', 'executed', '内容'), tool('t2', 'grep_content', 'executed', '命中')], 9000)]],
    ['第二轮打断', 'Auto', T0 + 30000, 'cancelled', 51200, 200000,
      [el([text('说到一半'), tool('t3', 'run_command', 'executed', 'ok')], 3000)]],
    ['第三轮进行中', 'Auto', T0 + 60000, 'inProgress', 59381, 1024000,
      [el([text('部分'), tool('t4', 'read_file', 'executing', '')], 1200)]],
    ['第四轮新增', 'Auto', T0 + 90000, 'success', 61000, 1024000,
      [el([text('完'), tool('t5', 'edit_file', 'executed', 'done')], 2000)]],
  ]));
  for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if ((snap.agents?.comate || 0) >= 4) break; await sleep(500); }
  const mine2 = snap.entries.filter(e => e.agent === 'comate');
  ok('D) 整份重写后新增轮被扫到（4 条）', mine2.length === 4, '条目 ' + mine2.length);
  ok('D) 旧条目 id 不漂移（第一轮还是同一个 id）',
    mine2.some(e => e.id === t1.id), mine2.map(e => e.preview).join(' | '));

  // —— E. 手动添加：直接指 store 路径 ——
  const manual = await post('/api/agents', { name: 'comate-manual', path: manualStore });
  ok('E) 手动添加 store 路径识别成功', manual.ok === true, manual.ok ? '' : manual.error);
  if (manual.ok) {
    for (let i = 0; i < 20; i++) { snap = await get('/api/snapshot?limit=500'); if ((snap.agents?.['comate-manual'] || 0) > 0) break; await sleep(500); }
    // manualStore 的副本是在 D 组重写**之前**拷的，那份 fixture 只有 3 轮 —— 期望 3 不是 4
    ok('E) 手动 agent 也扫出条目（副本是重写前的 3 轮版）', (snap.agents?.['comate-manual'] || 0) === 3, '条目 ' + (snap.agents?.['comate-manual'] || 0));
    await fetch(base + '/api/agents?name=comate-manual', { method: 'DELETE' });
  }

  console.log(fail ? '\n✗ ' + fail + ' 项失败' : '\n✓ comate 接入全绿');
  process.exitCode = fail ? 1 : 0;
} finally {
  try { await fetch(base + '/api/shutdown', { method: 'POST' }); } catch { try { process.kill(child.pid); } catch {} }
  await sleep(600);
  try { process.kill(child.pid); } catch {}
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
