// 第五轮：验证修法。F = 阴影挪到 #wrap::before 圆形假影（#ball 自身样式全保留）；
// G = box-shadow 换成 filter:drop-shadow（其余全保留）；H = 现状对照（方的）。
const { app, BrowserWindow } = require('electron');

const COMMON = `@keyframes sway{from{transform:translateX(-4%) rotate(-4deg)}to{transform:translateX(4%) rotate(4deg)}}
body{margin:0;background:transparent}
#wrap{height:100vh;display:flex;align-items:center;justify-content:center;position:relative;overflow:visible}
#ball{width:116px;height:116px;border-radius:50%;background:rgba(22,24,31,.9);border:2px solid #3abf7a;
  position:relative;overflow:hidden;transition:border-color .3s;touch-action:none;user-select:none}
.water{position:absolute;left:0;right:0;bottom:0;height:25%;background:linear-gradient(180deg,#4a86ee,#2c5cc0)}
.water::before{content:'';position:absolute;left:-25%;top:-7px;width:150%;height:14px;
  background:rgba(255,255,255,.30);border-radius:50%;animation:sway 3.2s ease-in-out infinite alternate}`;

const PAGES = {
  F: COMMON + `#wrap::before{content:'';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
    width:116px;height:116px;border-radius:50%;box-shadow:0 8px 24px rgba(0,0,0,.5)}`,
  G: COMMON + `#ball{filter:drop-shadow(0 8px 12px rgba(0,0,0,.5))}`,
  H: COMMON + `#ball{box-shadow:0 8px 24px rgba(0,0,0,.5)}`,
};

app.whenReady().then(() => {
  const bg = new BrowserWindow({ width: 1920, height: 1080, x: 0, y: 0, frame: false });
  bg.loadURL('data:text/html,<html><body style="margin:0;background:#fff"></body></html>');
  Object.keys(PAGES).forEach((k, i) => {
    const w = new BrowserWindow({
      width: 200, height: 200, x: 250 + i * 400, y: 400,
      frame: false, transparent: true, hasShadow: false, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true },
    });
    w.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html><html><head><style>${PAGES[k]}</style></head><body><div id="wrap"><div id="ball"><div class="water"></div></div></div></body></html>`));
  });
  setTimeout(() => app.quit(), 10000);
});
app.on('window-all-closed', () => app.quit());
