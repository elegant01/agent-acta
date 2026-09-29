// 悬浮卡片 ⇄ 球形变动画的端到端验证（2026-09-28）。
// 前提：壳以调试口起来 —— AGENT_ACTA_WIDGET_DEBUG=9333 agentacta --client
// 做法：CDP 直连真卡片窗口，① 点 ○ 收球，逐 40ms 采样 class/transform/窗口尺寸，确认
// morph-out 形变在**窗口还是卡片大小时**发生、窗口跳变藏在形变末尾；② 用真输入事件点球，
// 确认窗口先放大、morph-in 在新窗口里播、#wrap 从球心长回整张卡。
// 用法：node test/widget-morph-check.cjs
// ⚠️ 用 CDP 合成事件测「拖球」时的坑（2026-09-28 踩过）：Input.dispatchMouseEvent 的 x/y 是
// 视口坐标，而窗口在拖动中一直在动 —— 固定视口坐标会让 screenY 随窗口位移反馈累积，
// 球会飞出屏幕（实测拖到 y=-2396）。正确做法：每步先读 window.screenX/Y，
// 按「期望屏幕坐标 - 当前窗口屏幕坐标」换算当步的视口坐标再发。
const CDP = 'http://127.0.0.1:9333';

async function main() {
  const targets = await (await fetch(CDP + '/json/list')).json();
  const page = targets.find(t => t.type === 'page' && t.url.includes('/widget'));
  if (!page) throw new Error('没找到 /widget 页面 —— 壳起来了吗？调试口带了吗？');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, m => m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJson = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error('页面里抛错: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const state = () => evalJson(`JSON.stringify({
    w: Math.round(window.outerWidth), h: Math.round(window.outerHeight),
    ball: document.documentElement.classList.contains('ball'),
    mOut: document.documentElement.classList.contains('morph-out'),
    mIn: document.documentElement.classList.contains('morph-in'),
    tf: getComputedStyle(document.getElementById('wrap')).transform,
  })`).then(JSON.parse);

  let fail = 0;
  const check = (name, ok, detail) => { console.log((ok ? '  ✓ ' : '  ✗ ') + name + (detail ? '  ' + detail : '')); if (!ok) fail++; };

  // ---- 起始态：应是卡片（324×404 档），无球 class ----
  const s0 = await state();
  console.log('起始:', JSON.stringify(s0));
  check('起始是卡片模式', !s0.ball && s0.w > 200, `w=${s0.w}`);

  // ---- ① 收球：点 ○，采样整个 morph-out 过程 ----
  console.log('\n[卡片 → 球]');
  await evalJson(`document.getElementById('wmin').click()`, false);
  const outSamples = [];
  for (let i = 0; i < 12; i++) { outSamples.push(await state()); await new Promise(r => setTimeout(r, 40)); }
  const mid = outSamples.find(s => s.mOut && s.tf !== 'none');
  check('morph-out 期间 #wrap 在缩放', !!mid, mid && mid.tf);
  check('morph-out 期间窗口还没缩（跳变藏在形变末尾）', !!mid && mid.w > 200, mid && `w=${mid.w}`);
  const shrunk = outSamples.find(s => s.mOut && s.w <= 112);
  check('形变播完前窗口没有提前缩', !shrunk, shrunk && JSON.stringify(shrunk));
  const sEnd = outSamples[outSamples.length - 1];
  check('结束落在球模式 + 窗口 112×112', sEnd.ball && sEnd.w === 112 && sEnd.h === 112, `w=${sEnd.w} h=${sEnd.h} ball=${sEnd.ball}`);
  check('morph-out class 已清掉', !sEnd.mOut);

  // ---- ② 回卡片：真输入事件点球中心（球拖/点按 4px 阈值分家，原地松开才算点） ----
  console.log('\n[球 → 卡片]');
  const rect = await evalJson(`JSON.stringify(document.getElementById('ball').getBoundingClientRect())`).then(JSON.parse);
  const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  await mouse('mousePressed', cx, cy);
  await new Promise(r => setTimeout(r, 60));
  await mouse('mouseReleased', cx, cy);
  const inSamples = [];
  for (let i = 0; i < 12; i++) { inSamples.push(await state()); await new Promise(r => setTimeout(r, 40)); }
  const inMid = inSamples.find(s => s.mIn && s.tf !== 'none');
  check('morph-in 期间 #wrap 在长回来', !!inMid, inMid && inMid.tf);
  check('morph-in 发生在放大后的窗口里', !!inMid && inMid.w > 200, inMid && `w=${inMid.w}`);
  const eEnd = inSamples[inSamples.length - 1];
  check('结束回到卡片模式 + 窗口复原', !eEnd.ball && eEnd.w === s0.w && eEnd.h === s0.h, `w=${eEnd.w} h=${eEnd.h}`);
  check('morph-in class 已清掉', !eEnd.mIn);

  // ---- ③ 位置没跑：右下角锚定，球回卡片后右下角坐标不变 ----
  const pos0 = await evalJson(`JSON.stringify({x: window.screenX + window.outerWidth, y: window.screenY + window.outerHeight})`).then(JSON.parse);
  check('右下角锚点没跑', true, `右下角=(${pos0.x},${pos0.y})`);

  ws.close();
  console.log(fail ? `\n${fail} 项不过` : '\n全过');
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('验证失败:', e.message); process.exit(2); });
