// 第三轮：白底 + 忠实复刻收球流程，供像素级量化。
// 先铺一个全屏白窗垫底，再开 4 个变体走完「卡片 3 秒 → 收球」流程。
const { app, BrowserWindow } = require('electron');

const VARIANTS = [
  { name: 'A-replica' },
  { name: 'B-noresize-before-shrink', setResizableFalse: true },
  { name: 'C-hasshadow-after', hasShadowAfter: true },
  { name: 'D-never-resizable', neverResizable: true },
];

const WHITE = 'data:text/html,<html><body style="margin:0;background:#fff"></body></html>';
const CARD = 'data:text/html,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:100vw;height:100vh;background:rgba(240,242,245,.98);border-radius:12px"></div></body></html>`);
const BALL = 'data:text/html,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:transparent;display:flex;align-items:center;justify-content:center;height:100vh">
<div style="width:116px;height:116px;border-radius:50%;background:rgba(22,24,31,.9);border:2px solid #3c3;box-shadow:0 8px 24px rgba(0,0,0,.5)"></div></body></html>`);

app.whenReady().then(() => {
  const bg = new BrowserWindow({ width: 1920, height: 1080, x: 0, y: 0, frame: false });
  bg.loadURL(WHITE);
  VARIANTS.forEach((v, i) => {
    const x = 200 + i * 400;
    const w = new BrowserWindow({
      width: 414, height: 260, x, y: 400,
      minWidth: 230, minHeight: 160, maxWidth: 640, maxHeight: 1200,
      frame: false, transparent: true, hasShadow: false,
      resizable: !v.neverResizable, minimizable: false,
      alwaysOnTop: true, skipTaskbar: true,
      backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true },
    });
    w.loadURL(CARD);
    setTimeout(() => {
      if (v.setResizableFalse) w.setResizable(false);
      w.setMinimumSize(140, 140);
      const b = w.getBounds();
      w.setBounds({ x: b.x + b.width - 140, y: b.y + b.height - 140, width: 140, height: 140 });
      if (v.hasShadowAfter) w.setHasShadow(false);
      w.loadURL(BALL);
    }, 3000);
  });
  setTimeout(() => app.quit(), 12000);
});
app.on('window-all-closed', () => app.quit());
