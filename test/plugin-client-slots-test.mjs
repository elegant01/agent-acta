// 0.3 槽位扩展的客户端冒烟哨兵：plugin/client.js 在「假宿主」里能不能装配起来。
//
//   node test/plugin-client-slots-test.mjs
//
// 为什么要有它：client.js 是宿主用普通 <script> 加载的手写模块，**没有构建、没有类型检查**。
// 一次手滑（槽位名拼错、在 apply 里访问不存在的 ctx 成员、组件渲染即抛）在真机上表现为
// 「面板不出现」甚至整块侧栏异常，而页面其余部分照常，很难归因。这里不与真宿主通信：
// 用 vm 提供 window/document，用极简 React（createElement/useState/useEffect）执行模块，
// 再让 apply() 在假 ctx 上把每条注册走一遍、把每个组件无 props 渲染一遍。
//
// 它守的是三件事：
//   ① 模块形状与注入服务（slots + layout）没变；
//   ② 每个 register 的 name 都真的先 inject 过，且同一槽位内 id 不重复；
//   ③ 组件函数在最小 props 下不抛（包括 0.3 的会话面板分栏 / 搜索弹层 / 用户消息动作）。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'plugin', 'client.js'), 'utf8');

let bad = 0;
const ok = (n, c, d = '') => { if (!c) bad++; console.log(`  ${c ? '✅' : '❌'} ${n}${d ? '  — ' + d : ''}`); };

// ---- 极简 React：组件只要求 h/useState/useEffect/Fragment ----
const React = {
  Fragment: Symbol('react.fragment'),
  createElement(type, props, ...children) {
    const p = { ...(props || {}) };
    if (children.length) p.children = children.length === 1 ? children[0] : children;
    return { type, props: p };
  },
  useState(init) { return [init, () => {}]; },
  useEffect() { /* 冒烟里不跑副作用，避免真发 fetch */ },
};

// ---- 假宿主：window.__ModuleLoader__ / document / 计时器 / fetch ----
let mod = null;
const windowObj = {
  __ModuleLoader__: {
    load(loaded) { mod = loaded; },
  },
};
const documentObj = {
  getElementById: () => null,
  createElement: () => ({}),
  head: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
  documentElement: { setAttribute() {}, removeAttribute() {} },
};
const sandbox = {
  window: windowObj,
  document: documentObj,
  console,
  fetch: () => Promise.reject(new Error('冒烟哨兵不发网络请求')),
  setTimeout: () => 0,
  clearTimeout() {},
  setInterval: () => 0,
  clearInterval() {},
};
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'plugin/client.js' });

console.log('\n[1] 模块形状');
ok('__ModuleLoader__.load 被调用', !!mod);
ok('id 等于包名', !!mod && mod.id === '@yxzpro/agent-acta', mod ? mod.id : '');
ok('factory 可执行并返回 { inject, apply }',
  !!mod && typeof mod.factory === 'function'
  && (() => { const m = mod.factory((id) => { if (id === 'react') return React; throw new Error('unexpected require ' + id); }); return m && typeof m.apply === 'function' && Array.isArray(m.inject); })());

const plugin = mod.factory((id) => {
  if (id === 'react') return React;
  throw new Error('unexpected require ' + id);
});

console.log('\n[2] 服务注入');
ok("inject 恰好是 ['slots', 'layout']", JSON.stringify(plugin.inject) === JSON.stringify(['slots', 'layout']), JSON.stringify(plugin.inject));

// ---- 假 ctx：inject 视为「槽位已声明」立刻执行；register 记账 ----
const injected = [];
const registered = [];
const selected = [];
const ctx = {
  layout: { selectPanel(id) { selected.push(id); } },
  get(name) { return name === 'layout' ? this.layout : undefined; },
  slots: {
    inject(name, cb) {
      injected.push(name);
      const out = cb();
      if (out && typeof out.next === 'function') { for (const _ of out) { /* generator 式多条注册 */ } }
      return () => {};
    },
    register(opts, comp) {
      registered.push({ opts, comp });
      return () => {};
    },
  },
};

let applied = true;
try { plugin.apply(ctx); } catch (e) { applied = false; console.log('    apply 抛了：' + (e && e.message)); }

console.log('\n[3] 注册清单（0.3 新增槽位一个都不能少）');
ok('apply 不抛', applied);
const byName = new Map();
for (const r of registered) {
  const n = r.opts && r.opts.name;
  if (!byName.has(n)) byName.set(n, []);
  byName.get(n).push(r);
}
const expect = [
  'sidebar.panellist',
  'main',
  'conversation.chat.assistant-actions',
  'conversation.chat.user-actions',
  'sidebar.panellist.trailing',
  'shell.overlay',
  'conversation.session.panel.section',
  'conversation.view',
];
for (const name of expect) {
  const rows = byName.get(name) || [];
  ok('已注册 ' + name + (name === 'conversation.session.panel.section' ? ' ×2' : ''), rows.length >= (name === 'conversation.session.panel.section' ? 2 : 1), rows.length + ' 条');
  ok(name + ' 先 inject 过', injected.includes(name));
}
{
  let dup = '';
  for (const [name, rows] of byName) {
    const ids = rows.map(r => r.opts.id != null ? 'id:' + r.opts.id : r.opts.key != null ? 'key:' + r.opts.key : '');
    const seen = new Set();
    for (const id of ids) {
      if (!id) continue;
      if (seen.has(id)) dup += name + ' ' + id + ' ; ';
      seen.add(id);
    }
  }
  ok('同一槽位里 id/key 不重复（重复宿主会抛）', !dup, dup);
}

console.log('\n[4] 组件最小渲染（不抛、关键入口形状对）');
const comp = (name, pred) => {
  const rows = (byName.get(name) || []).filter(pred || (() => true));
  return rows.length ? rows[0].comp : null;
};
function renderTree(el, visit) {
  if (!el) return;
  // 我们自己写的组件在树里是函数 type；冒烟里就地调一次，才能看到它们真正返回的 DOM 形状。
  if (el.type && typeof el.type === 'function') { renderTree(el.type(el.props), visit); return; }
  visit(el);
  const kids = el && el.props && el.props.children;
  const list = Array.isArray(kids) ? kids : kids != null ? [kids] : [];
  for (const k of list) if (k && k.type) renderTree(k, visit);
}
function findEl(el, pred) {
  let hit = null;
  renderTree(el, (n) => { if (!hit && pred(n)) hit = n; });
  return hit;
}
function treeText(el) {
  let out = '';
  renderTree(el, (n) => {
    const p = n.props || {};
    if (typeof p.text === 'string') out += p.text;
    const c = p.children;
    if (typeof c === 'string') out += c;
    if (Array.isArray(c)) for (const x of c) if (typeof x === 'string') out += x;
  });
  return out;
}

try {
  const icon = comp('sidebar.panellist');
  ok('侧栏图标可渲染', !!icon && icon({ size: 18, active: true }) != null);

  const panel = comp('main');
  const panelEl = panel && panel({});
  const panelFrame = panelEl && findEl(panelEl, n => n.type === 'iframe');
  const panelText = panelEl ? treeText(panelEl) : '';
  ok('主面板 = 顶栏 + iframe，iframe src 指向同源入口',
    !!panelFrame && /^\/api\/agent-acta\/entry\?dsh=1/.test(panelFrame.props.src) && panelText.includes('搜全部日志'),
    panelFrame ? String(panelFrame.props.src) : '');

  const badge = comp('sidebar.panellist.trailing');
  ok('侧栏徽标可渲染（未取到数据时返回 null）', !!badge && badge({ wide: true }) === null);

  const usage = comp('conversation.session.panel.section', r => r.opts.id === 'agent-acta-usage');
  ok('用量分栏可渲染（加载态行）', !!usage && treeText(usage({})) .includes('正在读取'), usage ? treeText(usage({})) : '');

  const usageReg = (byName.get('conversation.session.panel.section') || []).find(r => r.opts.id === 'agent-acta-usage');
  ok('用量分栏 order=155、标题标明「全 Agent」',
    !!usageReg && usageReg.opts.order === 155 && String(usageReg.opts.label).includes('全 Agent'));

  const peers = comp('conversation.session.panel.section', r => r.opts.id === 'agent-acta-peers');
  ok('同类会话分栏无会话时返回 null', !!peers && peers({ sessionId: null }) === null);

  ok('搜索入口不再占用会话标题栏角落（避免与 Buddy 会话内搜索并排）',
    !byName.has('conversation.session.header.corner'));

  const overlay = comp('shell.overlay');
  ok('搜索弹层关闭时不渲染', !!overlay && overlay({}) === null);

  const userAction = comp('conversation.chat.user-actions');
  const snapshot = {
    nodes: new Map([
      // 真形状：location.turn 是 TurnLocation 对象，不是轮号数字。
      ['n1', { kind: 'user', data: { messageId: 'm1' }, location: { kind: 'step', turn: { turn: 3 }, step: {} } }],
    ]),
  };
  const userEl = userAction && userAction({ messageId: 'm1', sessionId: 'session-1', useChat: (sel) => sel(snapshot) });
  ok('用户消息动作能按 messageId 找到轮号并渲染「分析」',
    !!userEl && treeText(userEl).includes('分析'), userEl ? treeText(userEl) : 'null');

  const assistantAction = comp('conversation.chat.assistant-actions');
  const assistantEl = assistantAction && assistantAction({
    messageId: 'a1', sessionId: 'session-1',
    useChat: (sel) => sel({ nodes: new Map([['n2', { kind: 'assistant-step', data: { turn: 2, finalNode: { messageId: 'a1' } } }]]) }),
  });
  ok('助手消息动作仍按 finalNode 找轮号', !!assistantEl && treeText(assistantEl).includes('分析'));

  const view = comp('conversation.view');
  const viewEl = view && view({ sessionId: 'session-1' });
  ok('会话分析 tab 的 iframe 带 embed=session',
    !!viewEl && JSON.stringify(viewEl).includes('embed=session'));
} catch (e) {
  ok('组件冒烟不抛', false, e && e.message);
}

console.log('');
if (bad) { console.error(`❌ ${bad} 条断言未通过`); process.exit(1); }
console.log('✅ 客户端槽位冒烟：模块形状 / 注册清单 / 组件最小渲染 全部通过');
