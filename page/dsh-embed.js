// DSH 会话内嵌视图（R34）：把「请求日志」那一张张卡片原样搬进 DSH 宿主。
// 两种载体（查询串由插件 iframe src 带进来，页面据此走内嵌分支、不挂主应用）：
//   ?embed=session&key=<sessionId>&agent=dsh  —— 顶部「分析」tab：整个会话的日志卡片列表
//   ?embed=turn&key=<sessionId>&turn=<n>&agent=dsh —— 每轮回复尾部动作行的「分析」按钮：这一轮的卡片（默认展开）
//
// 为什么不是另写一套卡片：卡片布局、字号、配色必须与日志页**逐像素一致**（用户 2026-12-07 明确：
// 「就是把日志列表里的内容搬到这边展示 不用改布局」）。所以这里只做三件事 —— 拉数据、喂 aa-log-card、
// 接它的事件；任何一张卡片的画法都不在本文件里重写。
//
// 数据：轮次列表走 /api/session（服务端 sessionAgg 已带 turn / rounds / toolNames 等卡片要的字段），
// 轮次正文仍走 /api/entry 懒加载（点开哪轮才取哪轮，与日志页同一口径）。
window.AACTA = window.AACTA || {};
AACTA.DshEmbed = {
  name: 'aa-dsh-embed',
  template: `
  <el-config-provider :locale="zhCn">
    <main class="main embed-main">
      <div v-if="loading" class="embed-skel" aria-busy="true">
        <div class="skel-card" v-for="i in 3" :key="i">
          <div class="skel-line w35"></div>
          <div class="skel-line"></div>
          <div class="skel-line"></div>
          <div class="skel-line w55"></div>
        </div>
      </div>
      <div v-else-if="error" class="empty embed-error">
        <div>{{ error }}</div>
        <el-button size="small" plain @click="retry">重试</el-button>
      </div>
      <template v-else>
        <!-- 会话 tab 顶部一行汇总（只加在壳层，卡片布局不动）；失败数可点，直接跳到第一条失败/中断的轮 -->
        <div v-if="mode !== 'turn' && entries.length" class="embed-summary">
          <b v-if="aggName" class="embed-sess-name">{{ aggName }}</b>
          <span>{{ entries.length }} 轮</span>
          <span class="sep">·</span>
          <span>总 token {{ fmtN(sumTokens) }}</span>
          <span class="sep">·</span>
          <span>总耗时 {{ fmtDur(sumDur) }}</span>
          <template v-if="failCount">
            <span class="sep">·</span>
            <span class="embed-fail" title="跳到第一条失败/中断的轮" @click="jumpFail">失败/中断 {{ failCount }} 轮</span>
          </template>
        </div>
        <aa-log-card v-for="e in visible" :key="e.id" v-memo="memo(e)"
          :e="e" :expanded="expandedId === e.id" :detail="detailOf(e.id)" :secs="secs"
          :call-open="callOpen" :tool-json-fold="toolJsonFold" :full-ids="fullIds"
          :title-of="titleOf" :is-live="isLive" :compare-sel="compareSet.has(e.id)"
          :allow-compare="mode !== 'turn'"
          @toggle="toggle" @open-session="onOpenSession" @collapse="collapse" @load-full="loadFull"
          @fold-json="foldJson" @fold-callout="foldCallOut" @toggle-sec="toggleSec"
          @reload-detail="reloadDetail" @export-detail="exportDetail" @export-repro="exportRepro"
          @compare="onCompare"></aa-log-card>
        <el-button v-if="shown < entries.length" plain @click="shown += 50">加载更多（还有 {{ entries.length - shown }} 条）</el-button>
        <div v-if="!entries.length" class="empty embed-error">
          <div>这个会话还没有可展示的轮次（日志可能已滚出，或索引尚未就绪）</div>
          <el-button size="small" plain @click="retry">重试</el-button>
        </div>
      </template>
      <!-- I9 两轮对比：卡片上的「对比」在这里也能用（弹层组件原样复用，本文件不重画） -->
      <aa-dialog-compare :visible="cmpVisible" @update:visible="cmpVisible = $event" :req="cmpReq"></aa-dialog-compare>
    </main>
  </el-config-provider>`,
  props: {
    mode: { type: String, default: 'session' },  // 'session' | 'turn'
    skey: { type: String, default: '' },          // DSH 宿主的 sessionId
    turnNo: { type: Number, default: 0 },         // turn 模式：宿主的 turn 号（1 起）
    agent: { type: String, default: '' },         // 可选：按 agent 精确收窄（宿主侧固定传 dsh）
  },
  setup(props) {
    const zhCn = (typeof ElementPlusLocaleZhCn !== 'undefined') ? ElementPlusLocaleZhCn : undefined;
    const loading = Vue.ref(true);
    const error = Vue.ref('');
    // 「分析」常在服务冷扫 / 当前轮刚落盘的窗口里打开：一次性报错或空列表都会吓人，
    // 所以这里静默重试几次，失败到头才出错误态（带「重试」按钮）。
    const retryN = Vue.ref(0);
    const MAX_RETRY = 6;
    let retryTimer = null;
    const entries = Vue.ref([]);
    const shown = Vue.ref(50);
    const expandedId = Vue.ref(null);
    const details = Vue.reactive({});
    const secOpen = Vue.reactive({});
    const callOpen = Vue.ref(new Set());
    const toolJsonFold = Vue.ref(new Set());
    const fullIds = Vue.ref(new Set());
    const compareSet = Vue.ref(new Set());
    const cmpVisible = Vue.ref(false);
    const cmpReq = Vue.ref(null);
    const SEC_N = { tools: 6, calls: 12, spans: 10 };

    // 会话 tab 顶部汇总：数字全部来自 /api/session 的会话级聚合，不在前端重算
    const agg = Vue.reactive({ name: '', tin: 0, tout: 0, tcache: 0, dur: 0 });
    const aggName = Vue.computed(() => agg.name || '');
    const sumTokens = Vue.computed(() => (agg.tin || 0) + (agg.tout || 0) + (agg.tcache || 0));
    const sumDur = Vue.computed(() => agg.dur || 0);
    const failCount = Vue.computed(() => entries.value.filter(e => e.status !== 'ok' || e.aborted).length);

    // 切 tab 回来时宿主会重建 iframe：滚动位置 / 展开项 / 已加载条数存 sessionStorage（按会话分开）
    const SESS_KEY = props.mode === 'session' ? ('aacta-embed:' + (props.skey || '')) : '';
    let restore = null;
    try { restore = SESS_KEY ? JSON.parse(sessionStorage.getItem(SESS_KEY) || 'null') : null; } catch {}
    let restorePending = !!(restore && (restore.id || restore.y || restore.shown));
    let scrollDone = false;
    let persistAt = 0;
    let scrollerEl = null;
    function persistNow() {
      if (!SESS_KEY) return;
      const el = (scrollerEl && document.body.contains(scrollerEl)) ? scrollerEl : document.querySelector('.embed-main');
      if (!el) return;   // 卸载后 DOM 已摘：别把记录覆盖成 0
      try {
        sessionStorage.setItem(SESS_KEY, JSON.stringify({
          y: el.scrollTop, id: expandedId.value || null, shown: shown.value,
        }));
      } catch {}
    }

    async function getJSON(url) {
      const r = await fetch(url);
      let j = null;
      try { j = await r.json(); } catch {}
      if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
      return j;
    }
    const fetchDetail = (id, full) => getJSON('/api/entry?id=' + encodeURIComponent(id) + (full ? '&full=1' : ''));

    const visible = Vue.computed(() => entries.value.slice(0, shown.value));
    const detailOf = id => details[id];
    const isLive = () => false;   // 不亮主页面那条「该 agent 最新一轮」提示：内嵌页靠 SSE/轮询自己刷新
    const titleOf = e => {
      const mt = modelText(e.models);
      if (mt) return mt;
      if (e.name) return e.name;
      if (e.nollm) return '(非 LLM 调用)';
      if (e.legacy) return '(旧格式 · 无统计)';
      if (e.aborted) return '(已打断)';
      return '(无模型信息)';
    };
    const secs = Vue.computed(() => {
      const id = expandedId.value, d = id ? details[id] : null;
      if (!id || !d) return null;
      const mk = (k, list) => {
        const n = SEC_N[k], more = list.length > n, open = !!secOpen[id + ':' + k];
        return { more, open, items: (open || !more) ? list : list.slice(0, n), rest: more ? list.length - n : 0 };
      };
      return { spans: mk('spans', d.spans || []), calls: mk('calls', d.calls || []), tools: mk('tools', d.tools || []) };
    });
    const memo = e => [e, expandedId.value === e.id, details[e.id],
      !!secOpen[e.id + ':spans'], !!secOpen[e.id + ':calls'], !!secOpen[e.id + ':tools'],
      callOpen.value, toolJsonFold.value, fullIds.value.has(e.id), compareSet.value.has(e.id)];

    const listSig = list => list.map(e => e.id + ':' + (e.time || 0) + ':' + (e.dur || 0) + ':' + (e.status || '') + ':' + (e.finished ? 1 : 0)).join('|');
    let lastSig = '';

    // SSE（/api/events）：只认「本 agent + 本会话」的脏条目，触发节流后的整份重拉。
    // 不直接用事件里的 entries 拼列表：卡片字段与 /api/session 投影要保持同一口径，重拉最稳。
    let es = null;
    let sseTimer = null;
    function sseRelevant(msg) {
      if (!msg) return false;
      const sk = props.skey;
      const skAlt = sk ? (sk.startsWith('session-') ? sk.slice(8) : 'session-' + sk) : '';
      if (msg.type === 'update') return (msg.entries || []).some(e => e && (!props.agent || e.agent === props.agent) && (e.session === sk || e.session === skAlt));
      if (msg.type === 'remove') return (msg.ids || []).some(id => String(id).includes(props.skey));
      if (msg.type === 'resync') return true;
      return false;
    }
    function scheduleLoad() {
      if (document.hidden || sseTimer) return;
      sseTimer = setTimeout(() => { sseTimer = null; load(); }, 400);
    }
    function scheduleRetry(delay) {
      if (retryTimer) return;
      retryTimer = setTimeout(() => { retryTimer = null; load(); }, delay || 2500);
    }
    function retryOrFail(msg) {
      if (retryN.value < MAX_RETRY) { retryN.value++; loading.value = true; scheduleRetry(); return; }
      error.value = msg;
      loading.value = false;
    }
    function retry() {
      retryN.value = 0;
      error.value = '';
      loading.value = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      load();
    }

    async function load() {
      try {
        const j = await getJSON('/api/session?key=' + encodeURIComponent(props.skey)
          + (props.agent ? '&agent=' + encodeURIComponent(props.agent) : ''));
        if (!j || j.ok === false) {
          retryOrFail((j && j.error) || '未找到该会话（可能已被淘汰出索引）');
          return;
        }
        let list = j.entries || [];
        if (props.mode === 'turn') {
          const n = Number(props.turnNo) || 0;
          let hit = list.find(e => e.turn === n);
          // 老服务没有 turn 字段时的兜底：sessionAgg 按时间正序，第 n 号轮就在第 n 个位置上
          if (!hit && n > 0) hit = list[n - 1] || null;
          list = hit ? [hit] : [];
          if (hit && expandedId.value !== hit.id) {
            expandedId.value = hit.id;
            try { details[hit.id] = prepDetail(await fetchDetail(hit.id, false)); }
            catch (e) { details[hit.id] = { user: '[加载失败: ' + e.message + ']', assistant: '', tools: [] }; }
          }
        }
        if (!list.length) {
          // 轮次还没落盘 / 索引未就绪：单轮视图安静重试几次，别一打开就报空
          if (props.mode === 'turn' && retryN.value < 5) { retryN.value++; scheduleRetry(1800); return; }
          entries.value = list; lastSig = listSig(list);
          loading.value = false; error.value = ''; retryN.value = 0;
          agg.name = j.name || '';
          agg.tin = j.tin || 0; agg.tout = j.tout || 0; agg.tcache = j.tcache || 0; agg.dur = j.dur || 0;
          return;
        }
        agg.name = j.name || '';
        agg.tin = j.tin || 0; agg.tout = j.tout || 0; agg.tcache = j.tcache || 0; agg.dur = j.dur || 0;
        loading.value = false; error.value = ''; retryN.value = 0;
        const sig = listSig(list);
        if (sig === lastSig) return;
        lastSig = sig;
        entries.value = list;
        error.value = '';
        // 首次加载后还原上次的展开项/条数（滚动位置在 finally 里补）
        if (restorePending) {
          restorePending = false;
          if (restore.shown) shown.value = Math.max(shown.value, restore.shown);
          if (restore.id && list.some(e => e.id === restore.id)) {
            expandedId.value = restore.id;
            if (!details[restore.id]) {
              try { details[restore.id] = prepDetail(await fetchDetail(restore.id, false)); } catch {}
            }
          }
        }
        // 展开着的轮跟着刷新（进行中的轮每几秒都在长正文）
        if (expandedId.value && details[expandedId.value]) {
          const still = list.some(e => e.id === expandedId.value);
          if (!still) { expandedId.value = null; }
          else if (list.find(e => e.id === expandedId.value && !e.finished)) {
            try {
              const d = await fetchDetail(expandedId.value, fullIds.value.has(expandedId.value));
              if (detailSig(details[expandedId.value]) !== detailSig(d)) details[expandedId.value] = prepDetail(d);
            } catch {}
          }
        }
      } catch (e) {
        retryOrFail('会话加载失败：' + e.message);
      } finally {
        if (!loading.value && !scrollDone && restore && restore.y) {
          scrollDone = true;
          Vue.nextTick(() => {
            const el = document.querySelector('.embed-main');
            if (el) el.scrollTop = restore.y;
          });
        }
      }
    }

    async function jumpFail() {
      const idx = entries.value.findIndex(e => e.status !== 'ok' || e.aborted);
      if (idx < 0) return;
      if (shown.value < idx + 1) shown.value = idx + 1;
      const id = entries.value[idx].id;
      if (expandedId.value !== id) await toggle(id);
      await Vue.nextTick();
      const el = document.getElementById('card-' + id);
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }

    async function toggle(id) {
      expandedId.value = expandedId.value === id ? null : id;
      if (expandedId.value && !details[id]) {
        try { details[id] = prepDetail(await fetchDetail(id, false)); }
        catch (e) { details[id] = { user: '[加载失败: ' + e.message + ']', assistant: '', tools: [] }; }
      }
    }
    async function collapse(id, ev) {
      const card = ev && ev.target && ev.target.closest ? ev.target.closest('.card') : null;
      if (expandedId.value === id) expandedId.value = null;
      await Vue.nextTick();
      if (card) card.scrollIntoView({ block: 'nearest' });
    }
    async function loadFull(id) {
      if (fullIds.value.has(id)) return;
      fullIds.value = new Set(fullIds.value).add(id);
      try { details[id] = prepDetail(await fetchDetail(id, true)); } catch (e) { ElementPlus.ElMessage.error(e.message); }
    }
    async function reloadDetail(id) {
      try {
        const d = await fetchDetail(id, fullIds.value.has(id));
        if (details[id] && detailSig(details[id]) === detailSig(d)) return;
        details[id] = prepDetail(d);
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    }
    function toggleSec(k) { const id = expandedId.value; if (id) secOpen[id + ':' + k] = !secOpen[id + ':' + k]; }
    function foldJson(id, i, dir) {
      const key = id + ':' + i + ':' + dir, s = new Set(toolJsonFold.value);
      s.has(key) ? s.delete(key) : s.add(key); toolJsonFold.value = s;
    }
    function foldCallOut(id, i) {
      const key = id + ':' + i, s = new Set(callOpen.value);
      s.has(key) ? s.delete(key) : s.add(key); callOpen.value = s;
    }

    function onCompare(e) {
      const s = new Set(compareSet.value);
      s.has(e.id) ? s.delete(e.id) : s.add(e.id);
      compareSet.value = s;
      if (s.size === 2) {
        const list = entries.value;
        const a = list.find(x => x.id === [...s][0]);
        const b = list.find(x => x.id === [...s][1]);
        if (a && b) { cmpReq.value = { a, b }; cmpVisible.value = true; compareSet.value = new Set(); }
      }
    }
    function onOpenSession() {
      ElementPlus.ElMessage.info('已在当前会话内；完整时间线请看顶部「对话」页');
    }

    // 导出：与日志页同一份服务端数据（/api/entry?full=1、/api/repro），只是文件名带内嵌入口的说明
    function exportFilename(ext) {
      const d = new Date(), p = n => String(n).padStart(2, '0');
      return 'agent-acta-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
        + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.' + ext;
    }
    async function exportDetail(id) {
      const e = entries.value.find(x => String(x.id) === String(id));
      if (!e) { ElementPlus.ElMessage.warning('无法导出：找不到该条目'); return; }
      try {
        const d = await getJSON('/api/entry?id=' + encodeURIComponent(e.id) + '&full=1');
        const payload = {
          meta: {
            exportedAt: new Date().toISOString(),
            id: e.id, agent: e.agent, project: e.project, session: e.session,
            time: fmtTime(e.time), status: e.status, durationMs: e.dur, models: modelText(e.models),
            totalTokens: e.total || 0, note: '单条完整详情导出（full=1，内容未截断；来自 DSH 会话内嵌视图）',
          },
          entry: d,
        };
        downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), exportFilename('entry-' + String(e.id).replace(/[^A-Za-z0-9_\-.]/g, '_').slice(0, 40) + '.json'));
      } catch (err) { ElementPlus.ElMessage.error('详情导出失败：' + (err && err.message ? err.message : String(err))); }
    }
    async function exportRepro(id) {
      const e = entries.value.find(x => String(x.id) === String(id));
      if (!e) { ElementPlus.ElMessage.warning('无法导出复现包：找不到该条目'); return; }
      try {
        const filters = ['入口：DSH 会话内嵌视图（' + (props.mode === 'turn' ? '第 ' + props.turnNo + ' 轮' : '整个会话') + '）'];
        const url = '/api/repro?id=' + encodeURIComponent(e.id) + '&filters=' + encodeURIComponent(JSON.stringify(filters));
        const data = await getJSON(url);
        if (!data || !data.ok) throw new Error((data && data.error) || '服务端返回异常');
        const safeId = String(e.id).replace(/[^A-Za-z0-9_\-.]/g, '_').slice(0, 40);
        const rawText = (data.raw && data.raw.lines)
          ? data.raw.lines.join('\n')
          : ('# 原始片段不可用：' + ((data.raw && data.raw.note) || '未知原因') +
            (data.raw && data.raw.file ? '\n# 原始路径：' + data.raw.file : ''));
        const readme =
          'AgentActa 单轮「复现包」\n' +
          '====================\n' +
          '这是某一轮 agent 请求日志的一键复现包，用于贴进聊天 / 提 bug 时带上完整上下文。\n\n' +
          '包含文件：\n' +
          '- repro-meta.json  条目元信息 + 服务/页面 build 指纹（version/build/pageBuild/parserRev）+ 导出时的筛选条件\n' +
          '- repro-raw.jsonl 该轮在原始日志文件里的原始片段（行号与磁盘一致，可直接拷出复现）\n' +
          '- repro-parsed.json 该轮完整解析结果（含工具明细、逐次调用，未截断）\n' +
          '- README.txt  本说明\n\n' +
          '筛选条件（导出那一刻的页面状态，自证「当时按什么条件看的」）：\n' +
          filters.map(f => '  - ' + f).join('\n') + '\n\n' +
          '原始片段说明：' + ((data.raw && data.raw.note) || '') + '\n';
        const files = [
          { name: 'repro-meta.json', text: JSON.stringify(data.meta, null, 2) },
          { name: 'repro-raw.jsonl', text: rawText },
          { name: 'repro-parsed.json', text: JSON.stringify(data.parsed, null, 2) },
          { name: 'README.txt', text: readme },
        ];
        downloadBlob(makeZip(files), exportFilename('repro-' + safeId + '.zip'));
        ElementPlus.ElMessage.success('复现包已导出（含解析结果 + build 指纹 + 筛选条件）');
      } catch (err) { ElementPlus.ElMessage.error('复现包导出失败：' + (err && err.message ? err.message : String(err))); }
    }

    Vue.provide('getJSON', getJSON);
    let timer = null;
    let onScroll = null;
    Vue.onMounted(() => {
      load();
      // 事件驱动（/api/events）：本会话有条目变化就重拉，进行中的轮几秒级跟进。
      if (typeof EventSource !== 'undefined') {
        es = new EventSource('/api/events');
        es.onmessage = ev => {
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch {}
          if (msg && sseRelevant(msg)) scheduleLoad();
        };
      }
      // 轮询兜底（SSE 断开/宿主不支持时仍能长出来）
      if (props.mode === 'session') timer = setInterval(() => { if (!document.hidden) load(); }, 15000);
      if (SESS_KEY) {
        onScroll = () => {
          const now = Date.now();
          if (now - persistAt < 300) return;
          persistAt = now;
          persistNow();
        };
        scrollerEl = document.querySelector('.embed-main');
        if (scrollerEl) scrollerEl.addEventListener('scroll', onScroll, { passive: true });
      }
      document.title = props.mode === 'turn' ? 'AgentActa · 本轮分析' : 'AgentActa · 会话分析';
    });
    Vue.onUnmounted(() => {
      if (timer) clearInterval(timer);
      if (es) { try { es.close(); } catch {} es = null; }
      if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (onScroll && scrollerEl) scrollerEl.removeEventListener('scroll', onScroll);
      persistNow();
    });

    return {
      zhCn, loading, error, retry, entries, visible, shown, expandedId, details, secs, callOpen, toolJsonFold,
      fullIds, compareSet, cmpVisible, cmpReq, detailOf, titleOf, isLive, memo,
      aggName, sumTokens, sumDur, failCount, jumpFail,
      toggle, collapse, loadFull, reloadDetail, toggleSec, foldJson, foldCallOut, onCompare, onOpenSession,
      exportDetail, exportRepro,
      // 模板只能看见 setup return 的键：shared.js 的格式化函数要逐个转交（同 log-card.js 的教训）
      fmtN, fmtDur, fmtPct, fmtTime, hasTok, fmtDurBig, fmtCredits, ctxUsed, ctxPct, prettyJson, copyRaw,
      agentColor, agentLetter, isQoder, toolList, toolText, modelText, prepDetail,
    };
  },
};
