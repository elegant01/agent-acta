// AgentActa 的 DSH 客户端垫片（I11 批 3）。手写纯 ESM-free 的 .js：宿主把插件 client 原样拼成普通 <script>，
// react 由浏览器的模块表提供，所以这里没有 JSX、也没有构建步骤（实测见 DSH-PLUGIN-PLAN.md §8.4/§8.6）。
// __ModuleLoader__.load 的 id 必须等于包名，且同一个 id 只能注册一次（重复注册宿主会抛）。
window.__ModuleLoader__.load({
  id: '@yxzpro/agent-acta',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PANEL_ID = 'agent-acta';
    // 面板入口：由服务端**同源递出**面板 HTML（宿主前端在 dsh-app://app，只代理 /api/*，
    // 而 iframe 302 到 http 口是跨源、实测被拦成空白 —— 见 DSH-PLUGIN-PLAN.md §8.6 第七轮）。
    // 页面里的 /page/、/vendor/ 引用由服务端递送时翻译成 /api/agent-acta/asset?p=…，浏览器侧一行都不用改。
    // ?dsh=1 是给页面读的载体标记：iframe 的文档 URL 就是它，顶栏据此不渲染「悬浮卡片」（宿主里 /api/client 没注册）。
    const PAGE_URL = '/api/agent-acta/entry?dsh=1';

    // ---- 极简 store：多个槽位共享一份状态（面板地址 / 搜索弹层 / 今日用量） ----
    // 不用 useSyncExternalStore，手动订阅在 0.2.2 / 0.3 两代 React 都稳。
    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        get: () => value,
        set: (next) => {
          value = next;
          for (const fn of [...listeners]) { try { fn(); } catch { /* 单个订阅者失败不影响其他 */ } }
        },
        subscribe: (fn) => {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
      };
    }
    function useStore(store) {
      const [, force] = React.useState(0);
      React.useEffect(() => store.subscribe(() => force((n) => n + 1)), [store]);
      return store.get();
    }

    // 面板 iframe 地址：平时是 PAGE_URL；从「搜索 / 用量 / 同类会话」点进来时带上页面的深链 hash。
    // 页面 restoreFromHash 只认 hash（#q= / #agent= / #from= / #view=），查询串留给服务端入口本身。
    const panelSrc = createStore(PAGE_URL);
    const searchState = createStore({ open: false });
    let layoutRef = null; // 由 apply() 填：ctx.layout.selectPanel(PANEL_ID)

    // 每次深链都换一个 _aa 序号：只改 hash 不触发 iframe 重新加载，而页面只在启动时
    // restoreFromHash 一次 —— 面板已经开着时改 hash 不会生效，必须让 src 的查询串也变。
    let deepSeq = 0;
    function openPanel(hash) {
      deepSeq += 1;
      panelSrc.set(PAGE_URL + '&_aa=' + deepSeq + (hash ? (hash.charAt(0) === '#' ? hash : '#' + hash) : ''));
      try {
        if (layoutRef && typeof layoutRef.selectPanel === 'function') layoutRef.selectPanel(PANEL_ID);
      } catch (e) {
        console.error('[agent-acta] 切到面板失败：', e && e.message);
      }
    }

    // ---- 数值格式化（只服务面板分栏与徽标，不改页面口径） ----
    const fmtTok = (n) => {
      n = Number(n) || 0;
      if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B';
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
      if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
      return String(Math.round(n));
    };
    const fmtDur = (ms) => {
      ms = Number(ms) || 0;
      if (!ms) return '—';
      const s = Math.round(ms / 1000);
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm';
      return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
    };
    const dayStr = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const todayHash = () => {
      const a = new Date(); a.setHours(0, 0, 0, 0);
      return '#from=' + dayStr(a) + '&to=' + dayStr(a);
    };

    function Glyph({ d, viewBox }) {
      return h('svg', { viewBox: viewBox || '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
        h('path', { d, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }
    const ICO_TOK = 'M4 19V10M10 19V5M16 19v-6M22 19V8';
    const ICO_TURN = 'M4 7h16M4 12h10M4 17h13';
    const ICO_CLOCK = 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z';
    const ICO_OPEN = 'M9 6l6 6-6 6';
    const ICO_PEER = 'M5 4h9l5 5v11H5V4Zm9 0v5h5';
    const ICO_SEARCH = 'M10.5 17a6.5 6.5 0 1 1 0-13 6.5 6.5 0 0 1 0 13Zm5-1.4L21 21';

    // 会话面板的行：标记照 dsh-client-ui-session-panel 的 data-row-part 约定，
    // 这样图列、文字、尾部与宿主其它分栏对齐；onClick 时 body 用 <button>，否则用 <span>。
    function PanelRow({ icon, text, trailing, title, onClick, muted, err }) {
      const parts = [
        icon ? h('span', { key: 'i', 'data-row-part': 'icon', 'aria-hidden': true }, icon) : null,
        h('span', {
          key: 'c', 'data-row-part': 'content',
          className: muted ? 'aacta-row-muted' : err ? 'aacta-row-err' : undefined,
        }, text),
      ];
      const body = onClick
        ? h('button', { type: 'button', 'data-row-part': 'body', title: title || undefined, onClick }, parts)
        : h('span', { 'data-row-part': 'body', title: title || undefined }, parts);
      return h('div', { 'data-session-panel-row': '' },
        body,
        trailing != null ? h('span', { 'data-row-part': 'trailing' }, String(trailing)) : null);
    }

    // 没有 icon 这个注册参数 —— 注册的组件本身就是侧栏那颗图标，宿主按 { size, active } 喂它。
    function PanelIcon({ size, active }) {
      const s = size || 18;
      return h('svg', {
        width: s, height: s, viewBox: '0 0 24 24', 'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.6 },
      },
        h('circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M7.5 13.5h2.2l1.4-4 1.9 6.4 1.4-2.4h2.1', fill: 'none', stroke: active ? 'currentColor' : 'currentColor', strokeWidth: 1.6, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    }

    function Panel() {
      // 地址来自共享 store：搜索 / 用量 / 同类会话入口会把它换成带深链 hash 的同一入口，
      // 面板已挂载时 iframe 随之重载到对应视图。平时就是 PAGE_URL。
      const src = useStore(panelSrc);
      return h('div', { className: 'aacta-wrap' },
        // 顶栏只放「跨 Agent 搜索」这一件事：标题栏那边的位置让给主题/Buddy 的会话内搜索，
        // 两个放大镜不再并排（一个搜当前对话，一个搜全部历史，入口分开了）。
        h('div', { className: 'aacta-top' },
          h('span', null, '全部 Agent 的历史日志'),
          h('button', {
            type: 'button', className: 'aacta-top-btn',
            title: '在全部 Agent 的历史日志中搜索（默认不限时间）',
            onClick: () => searchState.set({ open: true }),
          }, h(Glyph, { d: ICO_SEARCH }), '搜全部日志')),
        h('iframe', {
          // 面板 HTML 必须从 /api 递出：宿主前端在 dsh-app://app 下只把 /api/* 代理到 webServer，
          // 走 /page/ 之类路径会被当成宿主自己的静态资源（§8.6 实测）。同源之后 SSE 也照用。
          title: 'AgentActa',
          src,
          style: { width: '100%', border: 0, display: 'block' },
        }));
    }

    // ---- R34：会话内的两个入口（每轮「分析」按钮 + 顶部「分析」tab）----
    // 视图本体就是日志页那张卡片：iframe 带 ?embed=… 进 page/dsh-embed.js 的分支，
    // 卡片模板/样式一个字节都不重写（用户口径：「把日志列表里的内容搬过来，不用改布局」）。
    // 宿主只负责开一个位置 + 一层深色壳，颜色用宿主令牌（--dsw-alias-*），不另起一套皮肤。
    const CSS = `
    /* order:100 把按钮排到行尾 endInfo（usage + 时间）之后，紧挨时间显示。 */
    .aacta-tail-btn{order:100;display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;
      color:var(--dsw-alias-label-tertiary,#8b9096);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);
      line-height:calc(24px + var(--dsh-content-font-delta,0px));padding:2px 8px;
      border-radius:6px;cursor:pointer;font-family:inherit;white-space:nowrap}
    .aacta-tail-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.07));
      color:var(--dsw-alias-label-secondary,#adb2b8)}
    .aacta-tail-btn svg{width:14px;height:14px;display:block}
    .aacta-ov{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:2147483000;display:flex;
      align-items:center;justify-content:center;padding:24px}
    .aacta-panel{width:min(880px,94vw);height:min(80vh,760px);background:var(--dsw-alias-bg-layer-1,#232324);
      border:1px solid rgba(255,255,255,.12);border-radius:12px;display:flex;flex-direction:column;
      overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.55)}
    .aacta-panel-h{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;
      color:var(--dsw-alias-label-primary,#f9fafb);font-size:13px;border-bottom:1px solid rgba(255,255,255,.08)}
    .aacta-panel-h .t{font-weight:500}
    .aacta-panel-x{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#adb2b8);
      font-size:16px;line-height:1;cursor:pointer;padding:4px 6px;border-radius:6px}
    .aacta-panel-x:hover{background:rgba(255,255,255,.08);color:#fff}
    .aacta-panel-x[disabled]{opacity:.35;cursor:default;background:transparent;color:var(--dsw-alias-label-secondary,#adb2b8)}
    .aacta-panel-nav{display:flex;align-items:center;gap:2px}
    .aacta-panel iframe{flex:1;width:100%;border:0;display:block;background:#fff}
    .aacta-view{height:100%;min-height:320px;display:flex}
    .aacta-view iframe{flex:1 1 auto;width:100%;border:0;display:block;background:#fff}
    /* 「分析」tab 是只读视图，不需要聊天 composer：宿主给它挂了稳定标记 data-composer-seat，
       只在分析视图挂载期间隐藏（切回对话/阅读时组件卸载、属性摘掉、composer 原样回来）。 */
    html[data-aacta-analysis] [data-composer-seat]{display:none !important}
    /* 会话面板分栏 / 侧栏徽标 / 标题栏搜索入口 / 搜索弹层（0.3 新槽位） */
    .aacta-row-muted{color:var(--dsw-alias-label-tertiary,#8b9096)}
    .aacta-row-err{color:var(--dsw-alias-state-error,#f87171)}
    .aacta-badge{font-size:11px;line-height:1;color:var(--dsw-alias-label-tertiary,#8b9096);white-space:nowrap}
    .aacta-badge-dot{display:block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#8b9096)}
    /* 面板自己的顶栏：只承载「搜全部日志」，不占标题栏的位置。 */
    .aacta-wrap{height:100%;display:flex;flex-direction:column}
    .aacta-top{display:flex;align-items:center;justify-content:space-between;gap:8px;
      flex:0 0 auto;padding:6px 10px;border-bottom:1px solid rgba(255,255,255,.08);
      background:var(--dsw-alias-bg-layer-1,#232324);color:var(--dsw-alias-label-tertiary,#8b9096);
      font-size:12px}
    .aacta-top-btn{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;
      border-radius:6px;border:1px solid rgba(255,255,255,.14);background:transparent;
      color:var(--dsw-alias-label-secondary,#adb2b8);font-size:12px;cursor:pointer;font-family:inherit}
    .aacta-top-btn:hover{background:rgba(255,255,255,.06);color:var(--dsw-alias-label-primary,#f9fafb)}
    .aacta-top-btn svg{width:13px;height:13px;display:block}
    .aacta-wrap iframe{flex:1 1 auto;min-height:0;width:100%;border:0;display:block;background:#fff}
    .aacta-search-ov{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.45);display:flex;
      align-items:flex-start;justify-content:center;padding:16vh 16px 16px}
    .aacta-search-box{width:min(560px,94vw);background:var(--dsw-alias-bg-layer-1,#232324);
      color:var(--dsw-alias-label-primary,#f9fafb);border:1px solid rgba(255,255,255,.12);border-radius:12px;
      box-shadow:0 24px 64px rgba(0,0,0,.5);padding:14px;font-size:13px}
    .aacta-search-h{font-weight:500;margin-bottom:10px}
    .aacta-search-in{width:100%;box-sizing:border-box;height:34px;border-radius:8px;padding:0 10px;
      border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.05);color:inherit;
      font-size:13px;outline:none;font-family:inherit}
    .aacta-search-in:focus{border-color:var(--dsw-alias-label-link,#4f8cff)}
    .aacta-search-tip{margin-top:8px;font-size:11px;color:var(--dsw-alias-label-tertiary,#8b9096);
      display:flex;align-items:center;justify-content:space-between;gap:10px}
    .aacta-search-re{display:inline-flex;align-items:center;gap:4px;cursor:pointer;user-select:none}
    .aacta-search-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
    .aacta-btn{height:28px;padding:0 12px;border-radius:7px;border:1px solid rgba(255,255,255,.16);
      background:transparent;color:inherit;font-size:12px;cursor:pointer;font-family:inherit}
    .aacta-btn:hover{background:rgba(255,255,255,.06)}
    .aacta-btn.primary{background:var(--dsw-alias-bg-accent,#4f8cff);border-color:transparent;color:#fff}
    .aacta-btn[disabled]{opacity:.45;cursor:default}
    `;
    // ---- 今日用量：一份 /api/daily?range=today 同时喂「会话面板分栏」与「侧栏徽标」 ----
    // 60 秒内复用；请求失败也广播（组件据此显示可重试的错误行，而不是一直转圈）。
    const today = { data: null, err: '', at: 0, inflight: null, listeners: new Set() };
    function emitToday() { for (const fn of [...today.listeners]) { try { fn(); } catch { /* 忽略单个订阅者 */ } } }
    function loadToday(force) {
      if (today.inflight) return;
      if (!force && today.data && Date.now() - today.at < 60000) return;
      today.inflight = fetch('/api/daily?range=today', { cache: 'no-store' })
        .then((r) => r.json().then((j) => ({ r, j })))
        .then(({ r, j }) => {
          if (!j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
          today.data = j; today.err = '';
        })
        .catch((e) => { today.err = (e && e.message) || String(e); })
        .finally(() => { today.inflight = null; today.at = Date.now(); emitToday(); });
    }
    // immediate=false 用于侧栏徽标：它在宿主启动后立刻挂载，延迟几秒再要数据，
    // 避免和 UI 首帧抢事件循环（hosted 扫描是异步的，但没必要赶这一下）。
    function useToday(immediate) {
      const [, force] = React.useState(0);
      React.useEffect(() => {
        const fn = () => force((n) => n + 1);
        today.listeners.add(fn);
        let kick = null;
        if (immediate) loadToday(false);
        else kick = setTimeout(() => loadToday(false), 5000);
        const timer = setInterval(() => loadToday(true), 120000);
        return () => { today.listeners.delete(fn); clearTimeout(kick); clearInterval(timer); };
      }, [!!immediate]);
      return today;
    }

    // 会话面板的「AgentActa 用量」分栏。行点击把主面板切到「今天」的日志窗口。
    function UsageSection() {
      const t = useToday(true);
      const totals = t.data && t.data.totals;
      if (t.err && !totals) {
        return h(PanelRow, {
          text: '读取失败 · 点此重试', err: true, trailing: '↻',
          title: t.err,
          onClick: () => loadToday(true),
        });
      }
      if (!totals) return h(PanelRow, { text: '正在读取今日用量…', muted: true });
      const title = '输入 ' + fmtTok(totals.tin) + ' · 输出 ' + fmtTok(totals.tout) + ' · 缓存 ' + fmtTok(totals.tcache)
        + '（全 Agent 解析口径；DSH 本机数字以宿主/Buddy 为准）';
      return h(React.Fragment, null,
        h(PanelRow, {
          key: 'tok', icon: h(Glyph, { d: ICO_TOK }), text: '今日 Token',
          trailing: fmtTok(totals.total), title: title + '（点击在 AgentActa 中打开今天）',
          onClick: () => openPanel(todayHash()),
        }),
        h(PanelRow, {
          key: 'cnt', icon: h(Glyph, { d: ICO_TURN }), text: '今日轮次',
          trailing: String(totals.count || 0),
          title: '模型调用 ' + (totals.calls || 0) + ' 次 · 工具 ' + (totals.tools || 0) + ' 次',
          onClick: () => openPanel(todayHash()),
        }),
        h(PanelRow, {
          key: 'dur', icon: h(Glyph, { d: ICO_CLOCK }), text: '今日耗时',
          trailing: fmtDur(totals.dur),
          onClick: () => openPanel(todayHash()),
        }),
        h(PanelRow, {
          key: 'open', icon: h(Glyph, { d: ICO_OPEN }), text: '打开 AgentActa',
          trailing: '', onClick: () => openPanel(todayHash()),
        }));
    }

    // ---- 同项目同类会话：从当前 DSH 会话找到 project，再列同项目其它 agent 最近 5 个会话 ----
    // /api/session 按 key 聚合（agent=dsh 收窄）拿 project；/api/sessions 再按项目筛选。
    const peersCache = new Map(); // sid -> { at, rows, err }
    function PeersSection(props) {
      const sid = props && props.sessionId;
      const [nonce, setNonce] = React.useState(0);
      const [st, setSt] = React.useState({ loading: false, rows: [], err: '' });
      React.useEffect(() => {
        if (!sid) return undefined;
        let dead = false;
        const cached = peersCache.get(sid);
        if (nonce === 0 && cached && Date.now() - cached.at < 60000) {
          setSt({ loading: false, rows: cached.rows, err: cached.err });
          return undefined;
        }
        setSt({ loading: true, rows: [], err: '' });
        (async () => {
          try {
            const r1 = await fetch('/api/session?key=' + encodeURIComponent(sid) + '&agent=dsh', { cache: 'no-store' });
            const j1 = await r1.json();
            if (!j1 || !j1.ok) throw new Error((j1 && j1.error) || ('HTTP ' + r1.status));
            const project = j1.project || j1.projectKey || '';
            // 项目为空时不能把 project='' 发出去：那等于「不筛选」，会把全机所有会话混进来。
            if (!project) {
              peersCache.set(sid, { at: Date.now(), rows: [], err: '' });
              if (!dead) setSt({ loading: false, rows: [], err: '' });
              return;
            }
            const r2 = await fetch('/api/sessions?project=' + encodeURIComponent(project) + '&range=30d&limit=100', { cache: 'no-store' });
            const j2 = await r2.json();
            if (!j2 || !j2.ok) throw new Error((j2 && j2.error) || ('HTTP ' + r2.status));
            const rows = (j2.sessions || [])
              .filter((s) => s && s.agent !== 'dsh' && s.key !== sid)
              .sort((a, b) => (b.to || 0) - (a.to || 0))
              .slice(0, 5);
            peersCache.set(sid, { at: Date.now(), rows, err: '' });
            if (!dead) setSt({ loading: false, rows, err: '' });
          } catch (e) {
            const msg = (e && e.message) || String(e);
            peersCache.set(sid, { at: Date.now(), rows: [], err: msg });
            if (!dead) setSt({ loading: false, rows: [], err: msg });
          }
        })();
        return () => { dead = true; };
      }, [sid, nonce]);
      if (!sid) return null;
      if (st.loading) return h(PanelRow, { text: '正在读取同项目会话…', muted: true });
      if (st.err) {
        return h(PanelRow, {
          text: '读取失败 · 点此重试', err: true, trailing: '↻', title: st.err,
          onClick: () => { peersCache.delete(sid); setNonce((n) => n + 1); },
        });
      }
      if (!st.rows.length) return null;
      return h(React.Fragment, null, ...st.rows.map((s) => {
        const name = s.name || (s.key ? String(s.key).slice(0, 8) : '未命名会话');
        // 列表口径是 30 天，深链也得带上 range=30d，否则页面会按默认「最近 2 天」再筛一遍。
        const hash = '#view=sess&range=30d&agent=' + encodeURIComponent(s.agent)
          + (s.project ? '&project=' + encodeURIComponent(s.project) : '');
        return h(PanelRow, {
          key: s.agent + '/' + s.key, icon: h(Glyph, { d: ICO_PEER }),
          text: s.agent + ' · ' + name,
          trailing: (s.turns || 0) + ' 轮',
          title: (s.project || '') + '\n' + name,
          onClick: () => openPanel(hash),
        });
      }));
    }

    // ---- 跨 Agent 全文搜索：入口在面板自己的顶栏，弹层挂 shell.overlay ----
    // 提交后把主面板切到页面深链 #q=…；「不限时间」与正则各有页面口径（restoreFromHash / pendingSearch）。
    // 入口不放会话标题栏：那里已经有主题/Buddy 的「会话内搜索」，两个放大镜并排会分不清搜哪一层。
    function SearchOverlay() {
      const s = useStore(searchState);
      const [q, setQ] = React.useState('');
      const [re, setRe] = React.useState(false);
      React.useEffect(() => {
        if (!s.open) return undefined;
        setQ(''); setRe(false);
        const onKey = (e) => { if (e.key === 'Escape') searchState.set({ open: false }); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [s.open]);
      if (!s.open) return null;
      const close = () => searchState.set({ open: false });
      const submit = () => {
        const v = q.trim();
        if (!v) return;
        close();
        openPanel('#q=' + encodeURIComponent(v) + (re ? '&re=1' : ''));
      };
      return h('div', {
        className: 'aacta-search-ov',
        onMouseDown: (e) => { if (e.target === e.currentTarget) close(); },
      },
        h('div', { className: 'aacta-search-box', role: 'dialog', 'aria-modal': true, 'aria-label': 'AgentActa 全文搜索' },
          h('div', { className: 'aacta-search-h' }, '搜索全部 Agent 日志'),
          h('input', {
            className: 'aacta-search-in', autoFocus: true, value: q,
            placeholder: '输入关键词或正则，回车搜索',
            onChange: (e) => setQ(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } },
          }),
          h('div', { className: 'aacta-search-tip' },
            h('span', null, '本机全部 Agent 的历史日志 · 默认不限时间'),
            h('label', { className: 'aacta-search-re' },
              h('input', { type: 'checkbox', checked: re, onChange: (e) => setRe(e.target.checked) }), '正则')),
          h('div', { className: 'aacta-search-actions' },
            h('button', { type: 'button', className: 'aacta-btn', onClick: close }, '取消'),
            h('button', { type: 'button', className: 'aacta-btn primary', disabled: !q.trim(), onClick: submit }, '搜索'))));
    }

    function ensureCss() {
      if (document.getElementById('agent-acta-dsh-css')) return;
      const st = document.createElement('style');
      st.id = 'agent-acta-dsh-css';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    function AnalysisIcon() {
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
        h('path', { d: 'M4 20V10M10 20V4M16 20v-7M22 20H2', strokeLinecap: 'round' }));
    }
    // 每轮回复尾部的「分析」按钮（conversation.chat.assistant-actions）。
    // 该槽位渲染在宿主消息动作行内、与 copy/branch/时间同一行；order:100 让它落在时间后面。
    // 槽位只给 messageId，轮号用 useChat 快照反查（assistant 行的 data.turn）。
    function TurnAnalysis(props) {
      const [open, setOpen] = React.useState(false);
      const [viewTurn, setViewTurn] = React.useState(null);
      const [turns, setTurns] = React.useState(null);
      const msgId = props.messageId;
      const sid = props.sessionId;
      const useChat = props.useChat;
      // by='final'：助手消息的动作行（原来只有这一支）；by='user'：用户提问的动作行（0.3 的 user-actions）。
      // 用户消息的 data 里没有 turn 字段，轮号在节点 location 上（ConversationLocation.turn）。
      const by = props.by === 'user' ? 'user' : 'final';
      const turnNo = typeof useChat === 'function' ? useChat(snapshot => {
        if (!msgId || !snapshot) return undefined;
        for (const node of snapshot.nodes.values()) {
          if (!node) continue;
          const data = node.data;
          if (by === 'user') {
            if (node.kind !== 'user' && node.kind !== 'steering') continue;
            if (!data || String(data.messageId) !== String(msgId)) continue;
            // ConversationLocation 的 turn 是 TurnLocation 对象（{ turn: number, … }），不是数字；
            // kind 为 session 时没有 turn。别在这里写 typeof === 'number' —— 那会静默永远找不到。
            const loc = node.location;
            const tl = loc && (loc.kind === 'turn' || loc.kind === 'step') ? loc.turn : null;
            const t = tl && typeof tl === 'object' ? tl.turn : tl;
            if (typeof t === 'number' && t > 0) return t;
            continue;
          }
          const fin = data && data.finalNode;
          if (fin && fin.messageId === msgId) return data.turn;
        }
        return undefined;
      }) : undefined;
      const cur = viewTurn || turnNo;
      // Esc 关闭；←/→ 翻相邻轮（轮表来自 /api/session，和嵌入页同一口径）。
      React.useEffect(() => {
        if (!open) return;
        const step = d => {
          const i = turns ? turns.indexOf(cur) : -1;
          const j = i + d;
          if (i >= 0 && j >= 0 && j < turns.length) setViewTurn(turns[j]);
        };
        const onKey = e => {
          if (e.key === 'Escape') setOpen(false);
          else if (e.key === 'ArrowLeft') step(-1);
          else if (e.key === 'ArrowRight') step(1);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open, turns, cur]);
      React.useEffect(() => {
        if (!open || !sid) return undefined;
        let dead = false;
        fetch('/api/session?key=' + encodeURIComponent(sid) + '&agent=dsh')
          .then(r => r.json())
          .then(j => {
            if (dead || !j || !Array.isArray(j.entries)) return;
            const list = j.entries.map((e, i) => (typeof e.turn === 'number' ? e.turn : i + 1));
            setTurns([...new Set(list)].sort((a, b) => a - b));
          })
          .catch(() => {});
        return () => { dead = true; };
      }, [open, sid]);
      if (!turnNo || !sid) return null;
      const idx = turns ? turns.indexOf(cur) : -1;
      const hasPrev = idx > 0;
      const hasNext = idx >= 0 && idx < turns.length - 1;
      const src = PAGE_URL + '&embed=turn&agent=dsh&key=' + encodeURIComponent(sid) + '&turn=' + encodeURIComponent(cur);
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'aacta-tail-btn', title: '在 AgentActa 里看这一轮的完整日志卡片',
          onClick: () => { setViewTurn(turnNo); setOpen(true); } },
          h(AnalysisIcon), '分析'),
        open ? h('div', { className: 'aacta-ov', onClick: () => setOpen(false) },
          h('div', { className: 'aacta-panel', onClick: e => e.stopPropagation() },
            h('div', { className: 'aacta-panel-h' },
              h('span', { className: 't' }, '本轮分析 · 第 ' + cur + ' 轮' + (turns ? ' / 共 ' + turns.length + ' 轮' : '')),
              h('span', { className: 'aacta-panel-nav' },
                h('button', { type: 'button', className: 'aacta-panel-x', title: '上一轮 (←)', disabled: !hasPrev,
                  onClick: () => { if (hasPrev) setViewTurn(turns[idx - 1]); } }, '‹'),
                h('button', { type: 'button', className: 'aacta-panel-x', title: '下一轮 (→)', disabled: !hasNext,
                  onClick: () => { if (hasNext) setViewTurn(turns[idx + 1]); } }, '›'),
                h('button', { type: 'button', className: 'aacta-panel-x', title: '关闭 (Esc)', onClick: () => setOpen(false) }, '×'))),
            h('iframe', { title: 'AgentActa 本轮分析', src })))
        : null);
    }
    // 两条动作行共用同一个组件，只在「用哪种节点找轮号」上分叉。
    function AssistantTurnAction(props) { return h(TurnAnalysis, { ...props, by: 'final' }); }
    function UserTurnAction(props) { return h(TurnAnalysis, { ...props, by: 'user' }); }
    // 顶部「分析」tab（conversation.view）：整个会话的日志卡片列表。
    // 宿主把 composer（聊天输入框）常驻在视图区下方；分析页是只读的，挂载期间把它收掉。
    function SessionAnalysis(props) {
      const sid = props.sessionId;
      React.useEffect(() => {
        if (!sid) return undefined;
        document.documentElement.setAttribute('data-aacta-analysis', '1');
        return () => document.documentElement.removeAttribute('data-aacta-analysis');
      }, [sid]);
      if (!sid) return null;
      const src = PAGE_URL + '&embed=session&agent=dsh&key=' + encodeURIComponent(sid);
      return h('div', { className: 'aacta-view' },
        h('iframe', { title: 'AgentActa 会话分析', src }));
    }

    // 侧栏 AgentActa 行尾的今日轮次；wide=false（收起导轨）时只留一个点。
    function PanelBadge(props) {
      const t = useToday(false);
      const n = t.data && t.data.totals ? (t.data.totals.count || 0) : null;
      if (n == null) return null;
      if (props && props.wide === false) {
        return n > 0 ? h('span', { className: 'aacta-badge-dot', 'aria-hidden': true }) : null;
      }
      return h('span', { className: 'aacta-badge' }, n + ' 轮');
    }

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        // 任一步失败都只降级成 console.error：slot API 变了不该把宿主一起拖崩。
        try { ensureCss(); } catch (e) { console.error('[agent-acta] 样式注入失败：', e && e.message); }
        // layout 服务：把「搜索 / 用量 / 同类会话」的结果送到主面板。取不到也不影响面板本身。
        try { layoutRef = ctx.layout || (ctx.get && ctx.get('layout')) || null; } catch { layoutRef = null; }
        try {
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 900, label: 'AgentActa' }, PanelIcon));
        } catch (e) { console.error('[agent-acta] 侧栏入口注册失败：', e && e.message); }
        try {
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel));
        } catch (e) { console.error('[agent-acta] 面板注册失败：', e && e.message); }
        try {
          ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register(
            { name: 'conversation.chat.assistant-actions', id: 'agent-acta-turn-analysis', order: 100, label: '分析' }, AssistantTurnAction));
        } catch (e) { console.error('[agent-acta] 每轮分析入口注册失败：', e && e.message); }
        // 0.3 user-actions：用户提问行尾部同款「分析」，打开的是同一轮卡片。
        try {
          ctx.slots.inject('conversation.chat.user-actions', () => ctx.slots.register(
            { name: 'conversation.chat.user-actions', id: 'agent-acta-user-analysis', order: 100, label: '分析' }, UserTurnAction));
        } catch (e) { console.error('[agent-acta] 用户消息分析入口注册失败：', e && e.message); }
        // 侧栏 AgentActa 行尾的今日轮次（收起导轨时只留一个点）。
        try {
          ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register(
            { name: 'sidebar.panellist.trailing', id: PANEL_ID }, PanelBadge));
        } catch (e) { console.error('[agent-acta] 侧栏徽标注册失败：', e && e.message); }
        // 搜索弹层挂在 shell.overlay（root 层）；入口在 AgentActa 面板顶栏，不占会话标题栏。
        try {
          ctx.slots.inject('shell.overlay', () => ctx.slots.register(
            { name: 'shell.overlay', id: 'agent-acta-search-modal', order: 500 }, SearchOverlay));
        } catch (e) { console.error('[agent-acta] 搜索弹层注册失败：', e && e.message); }
        // 0.3 会话面板分栏：今日用量 + 同项目同类会话（面板只在 Chat 视图出现）。
        try {
          ctx.slots.inject('conversation.session.panel.section', function* () {
            yield ctx.slots.register(
              { name: 'conversation.session.panel.section', id: 'agent-acta-usage', order: 155, label: 'AgentActa · 全 Agent 用量' }, UsageSection);
            yield ctx.slots.register(
              { name: 'conversation.session.panel.section', id: 'agent-acta-peers', order: 160, label: '同项目同类会话' }, PeersSection);
          });
        } catch (e) { console.error('[agent-acta] 会话面板分栏注册失败：', e && e.message); }
        try {
          ctx.slots.inject('conversation.view', () => ctx.slots.register(
            { name: 'conversation.view', id: 'agent-acta-analysis', order: 20, label: '分析' }, SessionAnalysis));
        } catch (e) { console.error('[agent-acta] 会话分析 tab 注册失败：', e && e.message); }
      },
    };
  },
});
