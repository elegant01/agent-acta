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
      return h('iframe', {
        // 面板 HTML 必须从 /api 递出：宿主前端在 dsh-app://app 下只把 /api/* 代理到 webServer，
        // 走 /page/ 之类路径会被当成宿主自己的静态资源（§8.6 实测）。同源之后 SSE 也照用。
        title: 'AgentActa',
        src: PAGE_URL,
        style: { width: '100%', height: '100%', border: 0, display: 'block' },
      });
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
    `;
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
      const turnNo = typeof useChat === 'function' ? useChat(snapshot => {
        if (!msgId || !snapshot) return undefined;
        for (const node of snapshot.nodes.values()) {
          const data = node && node.data;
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

    return {
      inject: ['slots'],
      apply(ctx) {
        // 任一步失败都只降级成 console.error：slot API 变了不该把宿主一起拖崩。
        try { ensureCss(); } catch (e) { console.error('[agent-acta] 样式注入失败：', e && e.message); }
        try {
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 900, label: 'AgentActa' }, PanelIcon));
        } catch (e) { console.error('[agent-acta] 侧栏入口注册失败：', e && e.message); }
        try {
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel));
        } catch (e) { console.error('[agent-acta] 面板注册失败：', e && e.message); }
        try {
          ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register(
            { name: 'conversation.chat.assistant-actions', id: 'agent-acta-turn-analysis', order: 100, label: '分析' }, TurnAnalysis));
        } catch (e) { console.error('[agent-acta] 每轮分析入口注册失败：', e && e.message); }
        try {
          ctx.slots.inject('conversation.view', () => ctx.slots.register(
            { name: 'conversation.view', id: 'agent-acta-analysis', order: 20, label: '分析' }, SessionAnalysis));
        } catch (e) { console.error('[agent-acta] 会话分析 tab 注册失败：', e && e.message); }
      },
    };
  },
});
