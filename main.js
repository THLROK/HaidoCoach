import { app, BrowserWindow, protocol, Menu, dialog } from 'electron';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoachApi } from './src/backend.js';
import { createOverlayManager } from './src/overlay-manager.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const APP_VERSION = pkg.version || '1.5.2';
let isElevatedAdmin = process.platform !== 'win32';
if (process.platform === 'win32') {
  execFile('fltmc', [], { windowsHide: true, timeout: 3000 }, (err) => {
    isElevatedAdmin = !err;
  });
}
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
    if (url.pathname === '/api/aram-mayhem') {
      const op = url.searchParams.get('op');
      if (op === 'window-state') {
        return Response.json({
          ok: true,
          alwaysOnTop: Boolean(win && !win.isDestroyed() && win.isAlwaysOnTop()),
          zoomLevel: win && !win.isDestroyed() ? win.webContents.getZoomLevel() : 0,
          appVersion: APP_VERSION,
          isAdmin: isElevatedAdmin,
          wco: true,
        });
      }
      if (op === 'window-action' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const action = String(body?.action || '');
        if (!win || win.isDestroyed()) return Response.json({ ok: false, error: '主窗口未就绪' }, { status: 400 });
        if (action === 'sync-theme') {
          const dark = Boolean(body?.dark);
          try {
            win.setTitleBarOverlay?.({
              color: '#00000000',
              symbolColor: dark ? '#cbd5e1' : '#475569',
              height: 46,
            });
            win.setBackgroundColor?.(dark ? '#0d1320' : '#f5f6fa');
          } catch { /* ignore on platforms without WCO */ }
          return Response.json({ ok: true, dark });
        }
        if (action === 'toggle-pin') {
          const next = !win.isAlwaysOnTop();
          win.setAlwaysOnTop(next);
          return Response.json({ ok: true, alwaysOnTop: next });
        }
        if (action === 'reload') {
          setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.reload(); }, 30);
          return Response.json({ ok: true });
        }
        if (action === 'zoom') {
          const dir = String(body?.direction || 'reset');
          const cur = win.webContents.getZoomLevel();
          const next = dir === 'in' ? Math.min(3, cur + 0.5) : dir === 'out' ? Math.max(-2, cur - 0.5) : 0;
          win.webContents.setZoomLevel(next);
          return Response.json({ ok: true, zoomLevel: next });
        }
        if (action === 'relaunch-admin') {
          if (process.platform !== 'win32') return Response.json({ ok: false, error: '当前系统无需管理员重启' });
          if (isElevatedAdmin) return Response.json({ ok: true, alreadyAdmin: true });
          const exePath = process.execPath.replace(/'/g, "''");
          const ok = await new Promise((resolve) => {
            execFile('powershell.exe', [
              '-NoProfile', '-NonInteractive', '-Command',
              `Start-Process -FilePath '${exePath}' -Verb RunAs`,
            ], { windowsHide: true, timeout: 30000 }, (err) => resolve(!err));
          });
          if (!ok) return Response.json({ ok: false, error: '已取消管理员授权，将继续以普通模式运行' });
          setTimeout(() => app.quit(), 120);
          return Response.json({ ok: true, relaunching: true });
        }
        return Response.json({ ok: false, error: `未知窗口指令: ${action}` }, { status: 400 });
      }
      return api.handle(request);
    }
    const files = {
      '/': ['ui/index.html', 'text/html; charset=utf-8'],
      '/app.js': ['ui/app.js', 'text/javascript; charset=utf-8'],
      '/theme.css': ['ui/theme.css', 'text/css; charset=utf-8'],
      '/overlay.html': ['ui/overlay.html', 'text/html; charset=utf-8'],
      '/overlay.js': ['ui/overlay.js', 'text/javascript; charset=utf-8'],
    };
    const file = files[url.pathname];
    if (!file || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found', { status: 404 });
    try { return new Response(request.method === 'HEAD' ? null : await readFile(path.join(root, file[0])), { headers: { 'content-type': file[1] } }); }
    catch { return new Response('Application resource missing', { status: 404 }); }
  });
  if (!smokePath) {
    overlay = createOverlayManager({ api, root, baseUrl: 'coach://app' });
  }
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    title: '海斗教练', width: 1260, height: 880, minWidth: 580, minHeight: 500,
    backgroundColor: '#0d1320', icon: path.join(root, 'icon.png'), show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#64748b', height: 46 },
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false },
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control || input.meta;
    if ((ctrl && input.key.toLowerCase() === 'r') || input.key === 'F5') {
      event.preventDefault();
      win.webContents.reload();
    } else if (ctrl && (input.key === '=' || input.key === '+')) {
      event.preventDefault();
      win.webContents.setZoomLevel(Math.min(3, win.webContents.getZoomLevel() + 0.5));
    } else if (ctrl && input.key === '-') {
      event.preventDefault();
      win.webContents.setZoomLevel(Math.max(-2, win.webContents.getZoomLevel() - 0.5));
    } else if (ctrl && input.key === '0') {
      event.preventDefault();
      win.webContents.setZoomLevel(0);
    }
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
      const winState=await get('window-state');
      const r=await fetch('/api/aram-mayhem?op=recommend&champion=157&stage=2&offered=1058,3078&live=0');
      const recommendation=await r.json();
      const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
      for(let i=0;i<100 && !document.querySelector('.amc-champ-row');i++) await wait(100);
      const firstRow=document.querySelector('.amc-champ-row');
      const firstId=firstRow?.getAttribute('data-champion-id');
      firstRow?.querySelector('button[aria-label="加入模拟队友"]')?.click();
      await wait(260);
      const teamRow=firstId ? document.querySelector(\`.amc-champ-row[data-champion-id="\${firstId}"]\`) : null;
      const teammateRetained=Boolean(teamRow && teamRow.classList.contains('is-teammate'));
      const teammateBorder=teamRow ? getComputedStyle(teamRow).borderTopColor : '';
      const teammateGreenBorder=/rgb\\((?:5,\\s*150,\\s*105|52,\\s*211,\\s*153)\\)/.test(teammateBorder);
      teamRow?.querySelector('button[aria-label="移除模拟队友"]')?.click();
      await wait(60);
      document.querySelector('.amc-champ-main')?.click();
      await wait(120);
      const tab=label=>[...document.querySelectorAll('.amc-tab')].find(x=>x.textContent.trim()===label)?.click();
      tab('出装');
      for(let i=0;i<50 && !document.querySelector('.amc-build-table');i++) await wait(100);
      const buildRows=document.querySelectorAll('.amc-build-table tbody tr').length;
      tab('海克斯');
      for(let i=0;i<30 && !document.querySelector('.amc-ocr-button');i++) await wait(100);
      const ocrButton=Boolean(document.querySelector('.amc-ocr-button'));
      const topbar=Boolean(document.querySelector('[data-testid="app-topbar"]'));
      const text=document.body.innerText;
      const style=getComputedStyle(document.querySelector('.amc-root'));
      return {
        ok:champions.status===200 && champions.data.rows?.length>100 && recommendation.ok && buildRows>0 && ocrButton && topbar && winState.data?.ok && teammateRetained && teammateGreenBorder && text.includes('海斗教练'),
        title:document.title, origin:location.origin, championCount:champions.data.rows?.length,
        appVersion:winState.data?.appVersion, topbar,
        teammateRetained, teammateGreenBorder, teammateBorder,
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
