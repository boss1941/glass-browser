'use strict';
const { app, BrowserWindow, WebContentsView, ipcMain, nativeTheme, session, Menu, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

// ───────────────────────── constants ─────────────────────────
const BAR_H = 52;                  // toolbar row (traffic lights, address field etc.)
const TABS_H = 36;                 // Safari-style tab bar, only shown when 2+ tabs are open
const chromeH = () => BAR_H + (tabs.length > 1 ? TABS_H : 0);   // the web view starts exactly here
const MATERIAL = 'acrylic';        // 'acrylic' = frosted glass, 'mica' = lighter/smoother while dragging
const START_FILE = path.join(__dirname, 'ui', 'start.html');
const FS_FLAG = path.join(app.getPath('userData'), 'no-vulkan');

// ───────────────────────── Vulkan rendering ─────────────────────────
// Chromium on Windows reaches Vulkan through the ANGLE backend.
// If the GPU process crashes twice, we drop a flag file and relaunch without Vulkan.
const wantVulkan = !fs.existsSync(FS_FLAG) && !process.argv.includes('--no-vulkan') && !process.env.GLASS_NO_VULKAN;
if (wantVulkan) {
  app.commandLine.appendSwitch('use-angle', 'vulkan');
  app.commandLine.appendSwitch('enable-features', 'Vulkan,DefaultANGLEVulkan,VulkanFromANGLE');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

let gpuCrashes = 0;
app.on('child-process-gone', (_e, d) => {
  if (d.type !== 'GPU' || !wantVulkan) return;
  if (++gpuCrashes >= 2) {
    try { fs.mkdirSync(path.dirname(FS_FLAG), { recursive: true }); fs.writeFileSync(FS_FLAG, '1'); } catch {}
    app.relaunch(); app.exit(0);
  }
});

// Look like a normal Chrome to websites (YouTube etc. behave better without "Electron/…" in the UA)
app.userAgentFallback = app.userAgentFallback
  .replace(/\s*Electron\/\S+/, '').replace(/\s*glass-browser\/\S+/i, '').replace(/\s*Glass Browser\/\S+/i, '');

if (!app.requestSingleInstanceLock()) { app.quit(); }

// ───────────────────────── state ─────────────────────────
let win = null;
let tabs = [];
let activeId = null;
let seq = 0;
const closed = [];   // recently closed tab URLs (Ctrl+Shift+T)
let htmlFullscreen = false;
let adblockOn = true;
let blockedCount = 0;
let blocker = null;

const winBuild = process.platform === 'win32' ? parseInt(os.release().split('.')[2] || '0', 10) : 0;
const hasMaterial = winBuild >= 22621;

const active = () => tabs.find(t => t.id === activeId);

// ───────────────────────── URL helpers ─────────────────────────
function toURL(input) {
  input = String(input || '').trim();
  if (!input) return null;
  if (/^javascript:/i.test(input)) return null;
  if (/^(https?|file|chrome|about|data|view-source):/i.test(input)) return input;
  if (/^localhost(:\d+)?([/?#]|$)/i.test(input) || /^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#]|$)/.test(input)) return 'http://' + input;
  if (!/\s/.test(input) && /^[^\s/]+\.[a-z]{2,}([/?#:].*)?$/i.test(input)) return 'https://' + input;
  return 'https://www.google.com/search?q=' + encodeURIComponent(input);
}
const isStart = u => !!u && u.startsWith('file:') && u.endsWith('/ui/start.html');

// ───────────────────────── tabs ─────────────────────────
function tabState(t) {
  const wc = t.view.webContents, nh = wc.navigationHistory;
  const url = wc.getURL();
  return {
    id: t.id,
    title: isStart(url) || !url ? 'Start Page' : (t.title || url),
    url: isStart(url) ? '' : url,
    favicon: isStart(url) ? '' : t.favicon,
    loading: t.loading,
    canBack: nh.canGoBack(), canForward: nh.canGoForward(),
    active: t.id === activeId,
  };
}
function pushState() {
  if (!win || win.isDestroyed()) return;
  layout();
  win.webContents.send('state', { tabs: tabs.map(tabState), adblock: adblockOn, blocked: blockedCount, chromeH: chromeH() });
}
function pushWin() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('win-state', { focused: win.isFocused(), fullscreen: win.isFullScreen() });
}
function layout() {
  const t = active();
  if (!t || !win) return;
  const [w, h] = win.getContentSize();
  const top = htmlFullscreen ? 0 : chromeH();
  t.view.setBounds({ x: 0, y: top, width: w, height: Math.max(0, h - top) });
}
function activate(id) {
  const next = tabs.find(t => t.id === id);
  if (!next) return;
  const prev = active();
  if (prev && prev !== next) win.contentView.removeChildView(prev.view);
  activeId = id;
  win.contentView.addChildView(next.view);
  layout();
  next.view.webContents.focus();
  pushState();
}
function createTab(url, opts = {}) {
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, spellcheck: true } });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff');
  const wc = view.webContents;
  const tab = { id: ++seq, view, title: '', favicon: '', loading: false };
  tabs.splice(opts.afterId ? tabs.findIndex(t => t.id === opts.afterId) + 1 : tabs.length, 0, tab);

  const upd = () => pushState();
  wc.on('page-title-updated', (_e, title) => { tab.title = title; upd(); });
  wc.on('page-favicon-updated', (_e, icons) => { tab.favicon = icons[0] || ''; upd(); });
  wc.on('did-start-loading', () => { tab.loading = true; upd(); });
  wc.on('did-stop-loading', () => { tab.loading = false; upd(); });
  wc.on('did-navigate', () => { tab.favicon = ''; upd(); });
  wc.on('did-navigate-in-page', upd);
  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (!isMain || code === -3) return;
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorPage(desc, u)));
  });
  wc.on('render-process-gone', () => { wc.reload(); });
  wc.setWindowOpenHandler(({ url: u }) => { if (/^https?:/i.test(u)) createTab(u, { afterId: tab.id }); return { action: 'deny' }; });
  wc.on('before-input-event', (e, input) => handleShortcut(e, input));
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; tab.wasFs = win.isFullScreen(); win.setFullScreen(true); layout(); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; if (!tab.wasFs) win.setFullScreen(false); layout(); });
  wc.on('context-menu', (_e, p) => showContextMenu(tab, p));

  wc.loadURL(url || pathToFileUrl(START_FILE));
  if (opts.activate !== false) activate(tab.id); else pushState();
  return tab;
}
function pathToFileUrl(p) { return require('url').pathToFileURL(p).href; }
function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [t] = tabs.splice(i, 1);
  const u = t.view.webContents.getURL(); if (u && !isStart(u)) closed.push(u);
  if (tabs.length === 0) { win.close(); return; }
  if (id === activeId) { win.contentView.removeChildView(t.view); activeId = null; activate(tabs[Math.min(i, tabs.length - 1)].id); }
  t.view.webContents.close();
  pushState();
}
function errorPage(desc, url) {
  const dark = nativeTheme.shouldUseDarkColors;
  return `<meta charset=utf-8><body style="margin:0;height:100vh;display:grid;place-items:center;font:15px system-ui;background:${dark ? '#1c1c1e' : '#f5f5f7'};color:${dark ? '#f5f5f7' : '#1d1d1f'}">
  <div style="text-align:center;max-width:460px;padding:24px"><h2 style="font-weight:600">Can’t open the page</h2>
  <p style="opacity:.7;word-break:break-all">${String(url).replace(/[<&]/g, '')}</p><p style="opacity:.55">${String(desc).replace(/[<&]/g, '')}</p></div>`;
}

// ───────────────────────── shortcuts / menus ─────────────────────────
function handleShortcut(e, input) {
  if (input.type !== 'keyDown') return;
  const t = active(); const wc = t && t.view.webContents;
  const ctrl = input.control || input.meta, k = input.key.toLowerCase();
  const go = fn => { e.preventDefault(); fn(); };
  if (ctrl && !input.shift && k === 't') go(() => createTab(null));
  else if (ctrl && input.shift && k === 't') go(() => { const u = closed.pop(); if (u) createTab(u); });
  else if (ctrl && /^[1-9]$/.test(k)) go(() => { const i = k === '9' ? tabs.length - 1 : +k - 1; if (tabs[i]) activate(tabs[i].id); });
  else if (ctrl && !input.shift && k === 'w') go(() => closeTab(activeId));
  else if (ctrl && !input.shift && k === 'l') go(() => { win.webContents.focus(); win.webContents.send('focus-address'); });
  else if ((ctrl && k === 'r') || k === 'f5') go(() => wc && (input.shift ? wc.reloadIgnoringCache() : wc.reload()));
  else if (input.alt && k === 'arrowleft') go(() => wc && wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack());
  else if (input.alt && k === 'arrowright') go(() => wc && wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward());
  else if (ctrl && k === 'tab') go(() => { const i = tabs.findIndex(x => x.id === activeId); activate(tabs[(i + (input.shift ? tabs.length - 1 : 1)) % tabs.length].id); });
  else if (ctrl && (k === '=' || k === '+')) go(() => wc && wc.setZoomLevel(wc.getZoomLevel() + 0.5));
  else if (ctrl && k === '-') go(() => wc && wc.setZoomLevel(wc.getZoomLevel() - 0.5));
  else if (ctrl && k === '0') go(() => wc && wc.setZoomLevel(0));
  else if (k === 'f11') go(() => win.setFullScreen(!win.isFullScreen()));
  else if (k === 'f12' || (ctrl && input.shift && k === 'i')) go(() => wc && wc.toggleDevTools());
}
function showContextMenu(tab, p) {
  const wc = tab.view.webContents, items = [];
  if (p.linkURL) items.push({ label: 'Open Link in New Tab', click: () => createTab(p.linkURL, { afterId: tab.id, activate: false }) },
    { label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
  if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' });
  else if (p.selectionText) items.push({ role: 'copy' }, { type: 'separator' });
  items.push(
    { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
    { label: 'Reload', click: () => wc.reload() }, { type: 'separator' },
    { label: 'Inspect Element', click: () => wc.inspectElement(p.x, p.y) });
  Menu.buildFromTemplate(items).popup({ window: win });
}

// ───────────────────────── ad blocking ─────────────────────────
// Network-level blocking only (no page-injected scripts / cosmetic filters) so video sites keep working.
const NEVER_BLOCK = /(^|\.)(googlevideo\.com|youtube\.com|youtube-nocookie\.com|ytimg\.com|ggpht\.com|gstatic\.com|googleusercontent\.com)$/i;
async function setupAdblock() {
  try {
    const { ElectronBlocker, adsAndTrackingLists } = require('@ghostery/adblocker-electron');
    const fetch = require('cross-fetch');
    const cache = path.join(app.getPath('userData'), 'adblock-engine.bin');
    blocker = await ElectronBlocker.fromLists(fetch, adsAndTrackingLists,
      { loadCosmeticFilters: false, loadNetworkFilters: true },
      { path: cache, read: fs.promises.readFile, write: fs.promises.writeFile });
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
      if (!adblockOn || !blocker) return cb({});
      let host = ''; try { host = new URL(details.url).hostname; } catch {}
      let top = ''; try { top = new URL(details.frame && details.frame.top ? details.frame.top.url : details.referrer).hostname; } catch {}
      if (NEVER_BLOCK.test(host) || NEVER_BLOCK.test(top)) return cb({});
      blocker.onBeforeRequest(details, r => { if (r && (r.cancel || r.redirectURL)) { blockedCount++; } cb(r || {}); });
    });
  } catch (err) { console.error('Adblock failed to start:', err.message); }
}
setInterval(() => pushState(), 2500); // keeps the shield counter fresh

// ───────────────────────── window ─────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 860, minHeight: 480, show: false,
    title: 'Glass Browser',
    titleBarStyle: 'hidden',
    ...(hasMaterial ? { backgroundMaterial: MATERIAL, backgroundColor: '#00000000' }
                    : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#202023' : '#eceef4' }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.webContents.on('before-input-event', (e, i) => handleShortcut(e, i));
  win.once('ready-to-show', () => { win.show(); createTab(null); });
  ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'].forEach(ev => win.on(ev, layout));
  win.on('closed', () => { win = null; });
  ['focus', 'blur', 'enter-full-screen', 'leave-full-screen'].forEach(ev => win.on(ev, pushWin));
}

ipcMain.on('init', e => { e.returnValue = { barH: BAR_H, tabsH: TABS_H, chromeH: chromeH(), material: hasMaterial }; });
ipcMain.on('ready', () => { pushState(); pushWin(); });
ipcMain.on('win:close', () => win && win.close());
ipcMain.on('win:min', () => win && win.minimize());
ipcMain.on('win:zoom', (_e, alt) => {            // green button: full screen (Option/Alt-click: zoom = maximize), like macOS
  if (!win) return;
  if (alt) { win.isMaximized() ? win.unmaximize() : win.maximize(); }
  else win.setFullScreen(!win.isFullScreen());
});
ipcMain.on('tab:new', () => createTab(null));
ipcMain.on('tab:reorder', (_e, id, idx) => {
  const i = tabs.findIndex(t => t.id === id); if (i < 0) return;
  const [t] = tabs.splice(i, 1); tabs.splice(Math.max(0, Math.min(idx, tabs.length)), 0, t); pushState();
});
ipcMain.on('tab:menu', (_e, id) => {
  const i = tabs.findIndex(t => t.id === id); if (i < 0) return;
  Menu.buildFromTemplate([
    { label: 'New Tab', click: () => createTab(null) },
    { label: 'Duplicate Tab', click: () => createTab(tabs[i].view.webContents.getURL(), { afterId: id }) },
    { label: 'Reload Tab', click: () => tabs[i].view.webContents.reload() },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(id) },
    { label: 'Close Other Tabs', enabled: tabs.length > 1, click: () => { tabs.filter(t => t.id !== id).forEach(t => closeTab(t.id)); activate(id); } },
    { label: 'Close Tabs to the Right', enabled: i < tabs.length - 1, click: () => tabs.slice(i + 1).forEach(t => closeTab(t.id)) },
  ]).popup({ window: win });
});
ipcMain.on('tab:close', (_e, id) => closeTab(id));
ipcMain.on('tab:activate', (_e, id) => activate(id));
ipcMain.on('nav:go', (_e, text) => {
  const u = toURL(text), t = active(); if (!u || !t) return;
  t.view.webContents.loadURL(u); t.view.webContents.focus();
});
ipcMain.on('nav:back', () => { const t = active(); if (t && t.view.webContents.navigationHistory.canGoBack()) t.view.webContents.navigationHistory.goBack(); });
ipcMain.on('nav:forward', () => { const t = active(); if (t && t.view.webContents.navigationHistory.canGoForward()) t.view.webContents.navigationHistory.goForward(); });
ipcMain.on('nav:reload', () => { const t = active(); if (!t) return; t.loading ? t.view.webContents.stop() : t.view.webContents.reload(); });
ipcMain.on('adblock:toggle', () => { adblockOn = !adblockOn; pushState(); const t = active(); if (t) t.view.webContents.reload(); });

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) =>
    cb(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'media'].includes(perm)));
  createWindow();
  setupAdblock();
});
app.on('window-all-closed', () => app.quit());
