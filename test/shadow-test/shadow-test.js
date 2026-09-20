// 阴影对照实验：同一个透明无边框窗，6 种配置各开一格，截屏对比哪种没有正方形 DWM 阴影。
// 用法: electron shadow-test.js   （窗口排一排铺在屏幕右上，10 秒后自己退出）
const { app, BrowserWindow } = require('electron');

const VARIANTS = [
  { name: 'A-baseline',   opts: {}, note: '现状: resizable:true + hasShadow:false' },
  { name: 'B-noresize',   opts: { resizable: false }, note: '不可缩放' },
  { name: 'C-setbounds',  opts: {}, setBoundsAfter: true, note: 'resizable:true, 显示后再 setBounds(模拟收球)' },
  { name: 'D-noresize-setbounds', opts: { resizable: false }, setBoundsAfter: true, note: '不可缩放 + setBounds' },
  { name: 'E-sethasshadow-after', opts: {}, setBoundsAfter: true, hasShadowAfter: true, note: 'setBounds 后再 setHasShadow(false)' },
  { name: 'F-thickframe-off', opts: { resizable: false, thickFrame: false }, note: '不可缩放 + thickFrame:false' },
];

const HTML = 'data:text/html,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:transparent;display:flex;align-items:center;justify-content:center;height:100vh">
<div style="width:116px;height:116px;border-radius:50%;background:rgba(22,24,31,.9);border:2px solid #3c3;box-shadow:0 8px 24px rgba(0,0,0,.5)"></div>
</body></html>`);

app.whenReady().then(() => {
  VARIANTS.forEach((v, i) => {
    const w = new BrowserWindow({
      width: 140, height: 140, x: 400 + i * 170, y: 300,
      frame: false, transparent: true, hasShadow: false,
      alwaysOnTop: true, skipTaskbar: true,
      backgroundColor: '#00000000',
      resizable: true, ...v.opts,
      webPreferences: { contextIsolation: true },
    });
    w.removeMenu();
    w.loadURL(HTML);
    if (v.setBoundsAfter) w.once('ready-to-show', () => {
      w.setBounds({ x: 400 + i * 170, y: 300, width: 140, height: 140 });
      if (v.hasShadowAfter) w.setHasShadow(false);
    });
  });
  setTimeout(() => app.quit(), 12000);
});
app.on('window-all-closed', () => app.quit());
