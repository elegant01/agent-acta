// 阴影实验第二轮：忠实复刻真实流程 —— 先开成 414×260 卡片（resizable:true, min/max 约束），
// 显示 3 秒后用真实收球路径（setMinimumSize + setBounds 缩到 140×140）再截屏。
// 对照：B 缩之前 setResizable(false)；C setBounds 之后补 setHasShadow(false)；D 全程 resizable:false。
const { app, BrowserWindow } = require('electron');

const VARIANTS = [
  { name: 'A-replica',   note: '完全复刻现状' },
  { name: 'B-noresize-before-shrink', setResizableFalse: true, note: '缩前关 resizable' },
  { name: 'C-hasshadow-after', hasShadowAfter: true, note: 'setBounds 后补 setHasShadow(false)' },
  { name: 'D-never-resizable', neverResizable: true, note: '创建时 resizable:false（缩放全靠 setSize）' },
];

const CARD = 'data:text/html,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:100vw;height:100vh;background:rgba(240,242,245,.98);border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.4)"></div>
</body></html>`);
const BALL = 'data:text/html,' + encodeURIComponent(`<!doctype html><html><body style="margin:0;background:transparent;display:flex;align-items:center;justify-content:center;height:100vh">
<div style="width:116px;height:116px;border-radius:50%;background:rgba(22,24,31,.9);border:2px solid #3c3;box-shadow:0 8px 24px rgba(0,0,0,.5)"></div>
</body></html>`);

app.whenReady().then(() => {
  VARIANTS.forEach((v, i) => {
    const x = 300 + i * 480;
    const w = new BrowserWindow({
      width: 414, height: 260, x, y: 250,
      minWidth: 230, minHeight: 160, maxWidth: 640, maxHeight: 1200,
      frame: false, transparent: true, hasShadow: false,
      resizable: !v.neverResizable, minimizable: false,
      alwaysOnTop: true, skipTaskbar: true,
      backgroundColor: '#00000000',
      webPreferences: { contextIsolation: true },
    });
    w.loadURL(CARD);
    // 3 秒后走真实收球路径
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
