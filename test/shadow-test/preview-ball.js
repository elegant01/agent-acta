// 悬浮球预览：直接加载真实的 agent-acta-widget.html，用 JS 强行打上 float+ball，
// 填一组样例数字，capturePage 取像素。给「改样式 → 看效果」用，比截屏快（桌面锁着也能跑）。
// 用法: electron preview-ball.js [输出前缀] [窗口宽] [窗口高] [--card]
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const PAGE = path.resolve(__dirname, '..', '..', 'agent-acta-widget.html');
const OUT = 'F:\\centos\\agentLog\\.arts\\ball-preview';
const args = process.argv.slice(2).filter(a => a !== '.');
const prefix = args.find(a => !a.startsWith('--') && !/^\d+$/.test(a)) || 'ball';
const nums = args.filter(a => /^\d+$/.test(a)).map(Number);
const ZOOM = 3;                       // 窗口开 3 倍大 + 页面放大 3 倍 = 布局不变、像素 3 倍
const W = (nums[0] || 140) * ZOOM, H = (nums[1] || 140) * ZOOM;
const CARD = args.includes('--card');

// 白底 / 深灰底各一张 —— 阴影在白底上才看得出来
const BACKDROPS = { white: [255, 255, 255], slate: [232, 234, 237] };

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const win = new BrowserWindow({
    width: W, height: H, x: 100, y: 100, frame: false, transparent: true,
    // ⚠️ 必须 show —— show:false 时 capturePage 时不时吐回注入前的那一帧（本轮踩过两次）
    hasShadow: false, resizable: false, skipTaskbar: true, show: true,
    backgroundColor: '#00000000',
    webPreferences: { contextIsolation: true, backgroundThrottling: false },
  });
  win.webContents.setZoomFactor(ZOOM);
  await win.loadURL('file:///' + PAGE.replace(/\\/g, '/') + '?float=1' + (CARD ? '' : '&mode=ball'));
  await new Promise(r => setTimeout(r, 400));
  await win.webContents.executeJavaScript(`
    document.documentElement.classList.add('float');
    ${CARD ? '' : "document.documentElement.classList.add('ball');"}
    const bt = document.getElementById('ball-total'); if (bt) bt.textContent = '543.4万';
    const bs = document.getElementById('ball-sub');   if (bs) bs.textContent = '今日 79 条';
    const b  = document.getElementById('ball');        if (b) b.style.setProperty('--fill', '42');
    const tt = document.getElementById('today-total'); if (tt) tt.textContent = '543.4万 tok';
    const ts = document.getElementById('today-sub');   if (ts) ts.innerHTML = '<b>79</b> 条 · <span class="tin">入 12.3万</span> <span class="tout">出 4.5万</span>';
    const at = document.getElementById('all-total');   if (at) at.textContent = '1.82亿 tok';
    const as = document.getElementById('all-sub');     if (as) as.innerHTML = '<b>3012</b> 条';
    document.getElementById('stale').style.display = 'none';
    'ok'
  `);
  // --css=文件：把一段覆盖样式注进去 —— 试球的样子不用改真页面，来回比快
  const cssArg = args.find(a => a.startsWith('--css='));
  if (cssArg) {
    const css = fs.readFileSync(cssArg.slice(6), 'utf8');
    await win.webContents.insertCSS(css);
  }
  await new Promise(r => setTimeout(r, 1200));   // 让波浪动画跑起来
  console.log('state: ' + await win.webContents.executeJavaScript(
    `document.documentElement.className + ' | #ball ' + getComputedStyle(document.getElementById('ball')).display
     + ' ' + JSON.stringify(document.getElementById('ball').getBoundingClientRect())`));

  const img = await win.webContents.capturePage();
  const scale = 3;
  for (const [name, [r, g, b]] of Object.entries(BACKDROPS)) {
    const small = img.resize({ width: W, height: H });
    const buf = small.toBitmap();   // BGRA
    const out = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      const a = buf[i * 4 + 3] / 255;
      out[i * 4] = Math.round(buf[i * 4] * a + b * (1 - a));
      out[i * 4 + 1] = Math.round(buf[i * 4 + 1] * a + g * (1 - a));
      out[i * 4 + 2] = Math.round(buf[i * 4 + 2] * a + r * (1 - a));
      out[i * 4 + 3] = 255;
    }
    const flat = nativeImage.createFromBuffer(out, { width: W, height: H });
    const file = path.join(OUT, `${prefix}-${name}.png`);
    fs.writeFileSync(file, flat.resize({ width: W * scale, height: H * scale, quality: 'best' }).toPNG());
    console.log('saved ' + file);
  }
  app.quit();
});
app.on('window-all-closed', () => app.quit());
