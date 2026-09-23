// SSE 增量 applyUpdate 的收窄过滤回归测试 —— 钉住「遗留小尾巴」修复（需求文档 §8）：
//   applyUpdate 收窄 all 时只按 fAgent / fProject 过滤，没按 fAgents / fProjects（R10 多选态）——
//   多选态下服务端一次扫描回包（broadcast 对所有 SSE 客户端推全量脏条目）会夹进不属于当前筛选的条目。
//
//   node apply-update-filter-test.mjs
//
// 做法：不重写一份过滤逻辑（那样测的不是页面跑的代码），而是从 agent-acta-page.html 的
// applyUpdate 里**原样抠出** `let list = entries;` 到 fDates 那一行的真实代码段，
// 包成函数后喂各种筛选态。抠不到或语义坏 → 红。
// 自带「改前形态」fixture：旧代码形态（只按单选过滤）在本测试下必须被抓到，证明这测试真的能红。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.join(here, '..', 'agent-acta-page.html');
const html = fs.readFileSync(file, 'utf8');

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

// ---------- 从 applyUpdate 里抠真实过滤段 ----------
const fnAt = html.indexOf('function applyUpdate(');
if (fnAt < 0) { console.error('页面里找不到 function applyUpdate('); process.exit(1); }
const segStart = html.indexOf('let list = entries;', fnAt);
const segEndMark = 'if (fDates.value) list = (list || []).filter(e => rangeTest(e.time));';
const segEnd = html.indexOf(segEndMark, segStart);
if (segStart < 0 || segEnd < 0) { console.error('抠不到 applyUpdate 的过滤段（let list = entries; … fDates 三行）'); process.exit(1); }
const seg = html.slice(segStart, segEnd + segEndMark.length);

// 页面同款 projKey：归一化由 SHARED_JS 注入服务端生成，这里复刻同一口径（小写去空白）。
// 仅用于喂条目，测试焦点是 agent / 多选过滤，project 单选的归一化口径由 shared-snippet-test.mjs 盯。
const projKey = p => String(p || '').trim().toLowerCase();
const mkRangeTest = d => t => {
  if (!d) return true;                       // null = 全部时间（与页面 rangeTest 同口径）
  return (t || 0) >= d[0] && (t || 0) <= d[1];
};

// 把真实代码段包成 (entries, st) => list；st 提供它引用的那几份 ref 的值。
const applyFilter = new Function('entries', 'st', 'projKey', 'rangeTest', `
  const fAgent = { value: st.fAgent };
  const fAgents = { value: st.fAgents };
  const fProject = { value: st.fProject };
  const fProjects = { value: st.fProjects };
  const fDates = { value: st.fDates };
  ${seg}
  return list;
`);

console.log('=== 真实过滤段（从页面抠出，原样执行）===');
console.log(seg.split('\n').map(l => '  | ' + l).join('\n'));

// ---------- 条目 fixture：复刻实测现场（atomcode+claude 窗口混进一条 qoder-cn） ----------
const ENTRIES = [
  { id: 'a1', agent: 'atomcode', project: 'P-one', time: 3000 },
  { id: 'c1', agent: 'claude', project: 'P-One', time: 2000 },   // 同项目不同写法（projKey 归一）
  { id: 'q1', agent: 'qoder-cn', project: 'p-ONE', time: 1000 }, // 窗口外的 agent，归一化后同项目
  { id: 'k1', agent: 'kimi', project: 'P-two', time: 500 },
];
const ids = (st, rows = ENTRIES) => (applyFilter(rows, st, projKey, mkRangeTest(st.fDates)) || []).map(e => e.id);

console.log('\n=== 1. 无筛选 = 全收（all 语义不变）===');
ok('无筛选收下全部 4 条', JSON.stringify(ids({ fAgent: '', fAgents: [], fProject: '', fProjects: [], fDates: null })) === '["a1","c1","q1","k1"]');

console.log('\n=== 2. 单选 agent（改前就支持的路径，不许回退） ===');
ok('单选 claude 只收 claude', JSON.stringify(ids({ fAgent: 'claude', fAgents: [], fProject: '', fProjects: [], fDates: null })) === '["c1"]');

console.log('\n=== 3. 多选 agent —— 本测试的主用例（遗留小尾巴实测场景） ===');
ok('fAgents=[atomcode,claude] 时 qoder-cn / kimi 被挡',
  JSON.stringify(ids({ fAgent: '', fAgents: ['atomcode', 'claude'], fProject: '', fProjects: [], fDates: null })) === '["a1","c1"]');
ok('单选与多选互斥：fAgent 优先（UI 层 pickAgent 会清多选，这里是守卫）',
  JSON.stringify(ids({ fAgent: 'claude', fAgents: ['kimi'], fProject: '', fProjects: [], fDates: null })) === '["c1"]');

console.log('\n=== 4. 多选 project（按 projKey 归一化口径）===');
ok('fProjects=[p-one] 只收归一化同项目的写法',
  JSON.stringify(ids({ fAgent: '', fAgents: [], fProject: '', fProjects: ['p-one'], fDates: null })) === '["a1","c1","q1"]');
ok('单选 project 与多选互斥：fProject 优先',
  JSON.stringify(ids({ fAgent: '', fAgents: [], fProject: 'p-two', fProjects: ['p-one'], fDates: null })) === '["k1"]');

console.log('\n=== 5. fDates 时间窗（改前就支持） ===');
ok('时间窗 [1500,2500] 只收 c1', JSON.stringify(ids({ fAgent: '', fAgents: [], fProject: '', fProjects: [], fDates: [1500, 2500] })) === '["c1"]');
ok('时间窗与多选 agent 叠加', JSON.stringify(ids({ fAgent: '', fAgents: ['atomcode', 'claude'], fProject: '', fProjects: [], fDates: [1500, 3500] })) === '["a1","c1"]');

console.log('\n=== 6. 边界：entries 为 null（服务端 type=update 不带条目的坏消息） ===');
ok('null entries 不抛；无筛选时收空、有筛选时也为空（真实代码随后 !list 即 return）',
  (() => {
    try {
      const a = ids({ fAgent: '', fAgents: [], fProject: '', fProjects: [], fDates: null }, null);
      const b = ids({ fAgent: 'claude', fAgents: [], fProject: '', fProjects: [], fDates: null }, null);
      return Array.isArray(a) && a.length === 0 && Array.isArray(b) && b.length === 0;
    } catch { return false; }
  })());

// ---------- 7. fixture 自测：改前形态必须被抓到（证明这测试真的能红） ----------
// 2026-09-22 修复前的 applyUpdate 过滤段（只按单选过滤，漏 fAgents / fProjects）。
const OLD_SEG = [
  'let list = entries;',
  "if (fAgent.value) list = (list || []).filter(e => e.agent === fAgent.value);",
  "if (fProject.value) list = (list || []).filter(e => projKey(e.project) === fProject.value);",
  "if (fDates.value) list = (list || []).filter(e => rangeTest(e.time));",
].join('\n');
const oldFilter = new Function('entries', 'st', 'projKey', 'rangeTest', `
  const fAgent = { value: st.fAgent };
  const fAgents = { value: st.fAgents };
  const fProject = { value: st.fProject };
  const fProjects = { value: st.fProjects };
  const fDates = { value: st.fDates };
  ${OLD_SEG}
  return list;
`);
console.log('\n=== 7. 改前形态 fixture：多选态夹带必须被本测试抓到 ===');
const oldIds = (oldFilter(ENTRIES, { fAgent: '', fAgents: ['atomcode', 'claude'], fProject: '', fProjects: [], fDates: null }, projKey, mkRangeTest(null)) || []).map(e => e.id);
ok('旧代码在 fAgents=[atomcode,claude] 下夹带了 qoder-cn/kimi（= 本测试抓着它）',
  JSON.stringify(oldIds) === '["a1","c1","q1","k1"]', '旧结果 ' + JSON.stringify(oldIds));

console.log(`\n${bad ? '✗ ' + bad + ' 项失败' : '✓ 全部通过'}  —— applyUpdate 收窄过滤（单选 / R10 多选 / 时间窗）`);
process.exit(bad ? 1 : 0);
