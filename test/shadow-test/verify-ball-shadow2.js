// 第七轮：capturePage 对「方阴影」是瞎的（三个变体取出来逐像素相同）——改用真窗口 + PrintWindow。
// 页面自己铺白底（DWM 透明合成不参与），窗口常驻 40s，由 PowerShell 的 PrintWindow 逐个抓。
//   H    = #ball 挂 box-shadow + transition + 波浪动画   （旧现状，公认是方的 —— 用来验证方法有效）
//   F    = 阴影挪 #wrap::before                          （现修法）
//   BARE = 无 transition 无动画                          （基准，公认是圆的）
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = 'F:\\centos\\agentLog\\.arts\\shadow-verify';
const WIN = 200, BALL = 116;
const SHADOW = '0 6px 18px rgba(0,0,0,.38)';

const COMMON = `
@keyframes sway{from{transform:translateX(-4%) rotate(-4deg)}to{transform:translateX(4%) rotate(4deg)}}
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{background:#fff;display:flex;align-items:center;justify-content:center}
#wrap{position:relative;width:${BALL}px;height:${BALL}px;display:flex;align-items:center;justify-content:center}
#ball{position:relative;width:${BALL}px;height:${BALL}px;border-radius:50%;overflow:hidden;
  background:rgba(22,24,31,.9);border:2px solid #3abf7a;touch-action:none;user-select:none}
.water{position:absolute;left:0;right:0;bottom:0;height:25%;background:linear-gradient(180deg,#4a86ee,#2c5cc0)}
.water::before{content:'';position:absolute;left:-25%;top:-7px;width:150%;height:14px;
  background:rgba(255,255,255,.30);border-radius:50%;animation:sway 3.2s ease-in-out infinite alternate}
`;
const VARIANTS = {
  H: COMMON + `#ball{transition:border-color .3s;box-shadow:${SHADOW}}`,
  F: COMMON + `#ball{transition:border-color .3s}
#wrap::before{content:'';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
  width:${BALL}px;height:${BALL}px;border-radius:50%;box-shadow:${SHADOW}}`,
  BARE: COMMON + `.water::before{animation:none}#ball{transition:none;box-shadow:${SHADOW}}`,
};

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  let i = 0;
  for (const [name, css] of Object.entries(VARIANTS)) {
    const f = path.join(OUT, 'w-' + name + '.html');
    fs.writeFileSync(f, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="wrap"><div id="ball"><div class="water"></div></div></div></body></html>`);
    const win = new BrowserWindow({
      width: WIN, height: WIN, x: 80 + i++ * 260, y: 120,
      title: 'SHADOW-' + name,
      frame: false, transparent: false, hasShadow: false, resizable: false,
      alwaysOnTop: true, skipTaskbar: true, backgroundColor: '#ffffff',
      webPreferences: { contextIsolation: true, backgroundThrottling: false },
    });
    win.showInactive();
    await win.loadFile(f);
    win.setTitle('SHADOW-' + name);
  }
  console.log('windows up — PrintWindow now, 40s');
  setTimeout(() => app.quit(), 40000);
});
app.on('window-all-closed', () => app.quit());
