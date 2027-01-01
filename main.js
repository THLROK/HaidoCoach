import { app, BrowserWindow, protocol, Menu, dialog } from 'electron';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoachApi } from './src/backend.js';
import { createOverlayManager } from './src/overlay-manager.js';

const root = path.dirname(fileURLToPath(import.meta.url));
protocol.registerSchemesAsPrivileged([{ scheme: 'coach', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true,
} }]);
app.setName('海斗教练');
const smokePath = process.argv.find(arg => arg.startsWith('--smoke-report='))?.slice('--smoke-report='.length);
const customUserData = process.argv.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
// Persistent origin and app-owned storage survive app restarts and portable updates.
app.setPath('userData', customUserData || path.join(app.getPath('appData'), 'HaidoCoach'));
const single = smokePath ? true : app.requestSingleInstanceLock();
let win;
let api;
let overlay;
let quitting = false;
if (!single) app.quit();
else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { quitting = true; overlay?.destroy(); api?.close(); });
  app.whenReady().then(start).catch(fatal);
}

async function fatal(error) {
  const text = error?.stack ?? String(error);
  await mkdir(app.getPath('userData'), { recursive: true }).catch(() => {});
  await writeFile(path.join(app.getPath('userData'), 'last-error.log'), text, 'utf8').catch(() => {});
  if (smokePath) await writeFile(smokePath, JSON.stringify({ ok: false, error: text }, null, 2)).catch(() => {});
  else dialog.showErrorBox('海斗教练启动失败', `${error.message ?? error}\n诊断已写入应用数据目录。`);
  app.exit(1);
}

async function start() {
  api = createCoachApi({
    userDataDir: app.getPath('userData'),
    onSessionUpdate: (session, source) => overlay?.onSessionUpdated(session, source),
    onManualScan: scan => overlay?.watchManualScan(scan),
    onOverlayAction: (body) => overlay ? overlay.handleAction(body) : { ok: false, error: '悬浮窗未就绪' },
  });
  protocol.handle('coach', async request => {
    const url = new URL(request.url);
    if (url.hostname !== 'app') return new Response('Not found', { status: 404 });
    if (url.pathname === '/api/aram-mayhem') return api.handle(request);
    const files = {
      '/': ['ui/index.html', 'text/html; charset=utf-8'],
      '/app.js': ['ui/app.js', 'text/javascript; charset=utf-8'],
      '/theme.css': ['ui/theme.css', 'text/css; charset=utf-8'],
      '/overlay.html': ['ui/overlay.html', 'text/html; charset=utf-8'],
      '/overlay.js': ['ui/overlay.js', 'text/javascript; charset=utf-8'],
    };
    const file = files[url.pathname];
    if (!file || !['GET','HEAD'].includes(request.method)) return new Response('Not found', { status: 404 });
    try { return new Response(request.method === 'HEAD' ? null : await readFile(path.join(root, file[0])), { headers: { 'content-type': file[1] } }); }
    catch { return new Response('Application resource missing', { status: 404 }); }
  });
  if (!smokePath) {
    overlay = createOverlayManager({ api, root, baseUrl: 'coach://app' });
  }
  win = new BrowserWindow({
    title: '海斗教练', width: 1260, height: 880, minWidth: 580, minHeight: 500,
    backgroundColor: '#f6f8fb', icon: path.join(root, 'icon.png'), show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false },
  });
  win.once('ready-to-show', () => {
    if (!smokePath && win && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });
  win.on('closed', () => {
    win = null;
    if (!quitting) {
      quitting = true;
      overlay?.destroy();
      api?.close();
      app.quit();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (url !== 'coach://app/') event.preventDefault(); });
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  const errors = [];
  win.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  win.webContents.on('render-process-gone', (_event, details) => { if (!quitting) fatal(new Error(`界面进程退出：${details.reason}`)); });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '应用', submenu: [
      { label: '窗口置顶', type: 'checkbox', click: item => win.setAlwaysOnTop(item.checked) },
      { label: '重新加载界面', role: 'reload' }, { type: 'separator' }, { label: '退出', role: 'quit' },
    ] },
    { label: '视图', submenu: [{ role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'resetZoom', label: '恢复缩放' }] },
    { label: '帮助', submenu: [
      { label: '关于海斗教练', click: () => dialog.showMessageBox(win, { type: 'info', title: '海斗教练', message: '海斗教练 · 独立版 1.4.4', detail: '内置 173 英雄轻量离线表单（点击秒出 + 后台联网校准 + 断网保底）、左侧导航直达选英雄布局、特殊机制海克斯独立适配装备池（法转物/物转法/迷人蝴蝶等不改原六神装排序）。\n支持英雄定位速览、4队友补位诊断、OCR 自愈重启、质变池评估与局内卡顶悬浮窗。\n非 Riot Games 官方应用。' }) },
    ] },
  ]));
  await win.loadURL('coach://app/');
  if (!smokePath && win && !win.isDestroyed()) {
    win.show();
    win.focus();
  }
  else if (smokePath) {
    const result = await win.webContents.executeJavaScript(`(async () => {
      const get = async op => { const r=await fetch('/api/aram-mayhem?op='+op); return {status:r.status, data:await r.json()}; };
      const champions=await get('champions');
      const live=await get('live');
      const r=await fetch('/api/aram-mayhem?op=recommend&champion=157&stage=2&offered=1058,3078&live=0');
      const recommendation=await r.json();
      const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
      for(let i=0;i<100 && !document.querySelector('.amc-champ-row');i++) await wait(100);
      document.querySelector('.amc-champ-main')?.click();
      await wait(120);
      const tab=label=>[...document.querySelectorAll('.amc-tab')].find(x=>x.textContent===label)?.click();
      tab('出装');
      for(let i=0;i<50 && !document.querySelector('.amc-build-table');i++) await wait(100);
      const buildRows=document.querySelectorAll('.amc-build-table tbody tr').length;
      tab('海克斯');
      for(let i=0;i<30 && !document.querySelector('.amc-ocr-button');i++) await wait(100);
      const ocrButton=Boolean(document.querySelector('.amc-ocr-button'));
      const text=document.body.innerText;
      const style=getComputedStyle(document.querySelector('.amc-root'));
      return {
        ok:champions.status===200 && champions.data.rows?.length>100 && recommendation.ok && buildRows>0 && ocrButton && text.includes('海斗教练'),
        title:document.title, origin:location.origin, championCount:champions.data.rows?.length,
        livePhase:live.data.phase, offered:recommendation.augmentRecommendation?.recommended?.map(x=>x.id),
        recommendationOk:recommendation.ok, buildRows, ocrButton,
        scroll:style.overflowY, theme:style.color, width:innerWidth, height:innerHeight
      };
    })()`);
    // Capture the real running standalone application, not a mock renderer.
    const image = await win.webContents.capturePage();
    await writeFile(smokePath.replace(/\.json$/, '.png'), image.toPNG());
    await writeFile(smokePath, JSON.stringify({ ...result, errors }, null, 2));
    app.exit(result.ok && !errors.length ? 0 : 1);
  }
}
