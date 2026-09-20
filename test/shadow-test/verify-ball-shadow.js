// 第六轮：不靠截屏（桌面锁屏时 CopyFromScreen 只能拍到锁屏）—— 用 webContents.capturePage()
// 取窗口合成后的像素，再在进程里合成到白底上量化 + 落图。
//
// 三个变体只差一个因子，阴影参数**完全相同**（0 6px 18px rgba(0,0,0,.38)）：
//   H    = #ball 自己挂 box-shadow + transition:border-color + 内部波浪动画   （旧现状）
//   F    = 阴影挪到 #wrap::before 的圆形假影，transition 与动画全部保留        （现修法）
//   BARE = #ball 挂 box-shadow，没有 transition、没有动画                      （公认画得出圆）
// 判据：dy = 球心往下多少 px（球径 116，球下沿在 dy≈58）
//   · 圆阴影 —— dy 过 58 之后迅速收窄
//   · 方阴影 —— dy 到 58~70 还铺着接近整条球径
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = 'F:\\centos\\agentLog\\.arts\\shadow-verify';
const WIN = 240;
const BALL = 116;
const C = WIN / 2;
const SHADOW = '0 6px 18px rgba(0,0,0,.38)';

const COMMON = `
@keyframes sway{from{transform:translateX(-4%) rotate(-4deg)}to{transform:translateX(4%) rotate(4deg)}}
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{background:transparent;display:flex;align-items:center;justify-content:center}
#wrap{position:relative;width:${BALL}px;height:${BALL}px;display:flex;align-items:center;justify-content:center}
#ball{position:relative;width:${BALL}px;height:${BALL}px;border-radius:50%;overflow:hidden;
  background:rgba(22,24,31,.9);border:2px solid #3abf7a;touch-action:none;user-select:none}
.water{position:absolute;left:0;right:0;bottom:0;height:25%;background:linear-gradient(180deg,#4a86ee,#2c5cc0)}
.water::before{content:'';position:absolute;left:-25%;top:-7px;width:150%;height:14px;
  background:rgba(255,255,255,.30);border-radius:50%;animation:sway 3.2s ease-in-out infinite alternate}
`;
const NOANIM = `.water::before{animation:none}`;

const VARIANTS = {
  H: COMMON + `#ball{transition:border-color .3s;box-shadow:${SHADOW}}`,
  F: COMMON + `#ball{transition:border-color .3s}
#wrap::before{content:'';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
  width:${BALL}px;height:${BALL}px;border-radius:50%;box-shadow:${SHADOW}}`,
  BARE: COMMON + NOANIM + `#ball{transition:none;box-shadow:${SHADOW}}`,
};

// 落成临时 html 再 file:// 加载 —— Electron 44 不再接受顶层 data: URL 导航（ERR_FAILED，本轮踩过）
function pageFile(name, css) {
  const f = path.join(OUT, name + '.html');
  fs.writeFileSync(f, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="wrap"><div id="ball"><div class="water"></div></div></div></body></html>`);
  return f;
}

// BGRA + alpha 合成到白底 → 灰度
function compositeOverWhite(img, w, h) {
  const buf = img.toBitmap();
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const b = buf[i * 4], g = buf[i * 4 + 1], r = buf[i * 4 + 2], a = buf[i * 4 + 3] / 255;
    lum[i] = 0.114 * (b * a + 255 * (1 - a)) + 0.587 * (g * a + 255 * (1 - a)) + 0.299 * (r * a + 255 * (1 - a));
  }
  return lum;
}
// 顺便把白底灰度落成 PNG，人眼复核用
function saveLumPng(lum, w, h, file) {
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = Math.max(0, Math.min(255, Math.round(lum[i])));
    out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
  }
  fs.writeFileSync(file, require('electron').nativeImage.createFromBuffer(out, { width: w, height: h }).toPNG());
}

function rowWidths(lum, w) {
  const rows = [];
  for (let dy = 58; dy <= 78; dy += 2) {
    const y = Math.round(C + dy);
    let lo = -1, hi = -1;
    for (let x = 0; x < w; x++) if (lum[y * w + x] < 243) { if (lo < 0) lo = x; hi = x; }
    rows.push({ dy, width: lo < 0 ? 0 : hi - lo + 1 });
  }
  return rows;
}
const mad = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const wins = {}, lum = {};
  let i = 0;
  for (const [name, css] of Object.entries(VARIANTS)) {
    const win = new BrowserWindow({
      width: WIN, height: WIN, x: 60 + i++ * 300, y: 60,
      frame: false, transparent: true, hasShadow: false, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true, backgroundThrottling: false },
    });
    win.showInactive();
    await win.loadFile(pageFile(name, css)).catch(e => console.log('load fail ' + name + ': ' + e.message));
    wins[name] = win;
  }
  await new Promise(r => setTimeout(r, 3000));   // 等波浪动画真的跑起来

  for (const [name, win] of Object.entries(wins)) {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, name + '.png'), img.toPNG());
    lum[name] = compositeOverWhite(img, WIN, WIN);
    saveLumPng(lum[name], WIN, WIN, path.join(OUT, name + '-white.png'));
  }

  console.log('\n阴影行宽（球径 116，球下沿 dy≈58）:');
  const keys = Object.keys(VARIANTS);
  console.log('dy  ' + keys.map(k => k.padStart(7)).join(''));
  for (let r = 0; r < lum.H.length; r++) { /* noop */ }
  const rows = Object.fromEntries(keys.map(k => [k, rowWidths(lum[k], WIN)]));
  for (let r = 0; r < rows.H.length; r++) {
    console.log(String(rows.H[r].dy).padEnd(4) + keys.map(k => String(rows[k][r].width).padStart(7)).join(''));
  }
  console.log('\n与基准 BARE 的像素差（只看 dy>58 的阴影区）:');
  for (const k of keys) {
    if (k === 'BARE') continue;
    let s = 0, n = 0;
    for (let y = C + 58; y < WIN; y++) for (let x = 0; x < WIN; x++) { s += Math.abs(lum[k][y * WIN + x] - lum.BARE[y * WIN + x]); n++; }
    console.log(`  ${k} vs BARE: 平均差 ${(s / n).toFixed(2)}`);
  }
  console.log('\n图: ' + OUT + '\\{H,F,BARE}-white.png');
  app.quit();
});
app.on('window-all-closed', () => app.quit());
