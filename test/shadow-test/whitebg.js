const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const bg = new BrowserWindow({ width: 1920, height: 1080, x: 0, y: 0, frame: false });
  bg.loadURL('data:text/html,<html><body style="margin:0;background:#fff"></body></html>');
  setTimeout(() => app.quit(), 15000);
});
