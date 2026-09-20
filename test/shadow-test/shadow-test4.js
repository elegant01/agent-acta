// 第四轮：逐因子复刻真实 #ball —— 找出把圆阴影「掰方」的元凶。
// 每个变体都是 116px 球 + box-shadow:0 8px 24px rgba(0,0,0,.5)，白底。
const { app, BrowserWindow } = require('electron');

function page(innerOpts) {
  const { overflow = true, water = true, anim = true, trans = true } = innerOpts;
  return 'data:text/html,' + encodeURIComponent(`<!doctype html><html><head><style>
@keyframes sway{from{transform:translateX(-4%) rotate(-4deg)}to{transform:translateX(4%) rotate(4deg)}}
body{margin:0;background:transparent;display:flex;align-items:center;justify-content:center;height:100vh}
#ball{width:116px;height:116px;border-radius:50%;background:rgba(22,24,31,.9);border:2px solid #3abf7a;
  box-shadow:0 8px 24px rgba(0,0,0,.5);position:relative;${overflow ? 'overflow:hidden;' : ''}${trans ? 'transition:border-color .3s;' : ''}touch-action:none;user-select:none}
.water{position:absolute;left:0;right:0;bottom:0;height:25%;background:linear-gradient(180deg,#4a86ee,#2c5cc0)}
.water::before{content:'';position:absolute;left:-25%;top:-7px;width:150%;height:14px;
  background:rgba(255,255,255,.30);border-radius:50%;${anim ? 'animation:sway 3.2s ease-in-out infinite alternate' : ''}}
</style></head><body><div id="ball">${water ? '<div class="water"></div>' : ''}</div></body></html>`);
}

const VARIANTS = [
  { name: 'A-full',    opts: {} },
  { name: 'B-noanim',  opts: { anim: false } },
  { name: 'C-nooverflow', opts: { overflow: false } },
  { name: 'D-bare',    opts: { water: false, anim: false, trans: false, overflow: false } },
  { name: 'E-notrans', opts: { trans: false } },
];

app.whenReady().then(() => {
  const bg = new BrowserWindow({ width: 1920, height: 1080, x: 0, y: 0, frame: false });
  bg.loadURL('data:text/html,<html><body style="margin:0;background:#fff"></body></html>');
  VARIANTS.forEach((v, i) => {
    const w = new BrowserWindow({
      width: 200, height: 200, x: 150 + i * 330, y: 400,
      frame: false, transparent: true, hasShadow: false, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true },
    });
    w.loadURL(page(v.opts));
  });
  setTimeout(() => app.quit(), 10000);
});
app.on('window-all-closed', () => app.quit());
