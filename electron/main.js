'use strict';
// Sonos Control — Windows-app. Start de lokale Sonos-server in hetzelfde proces,
// toont de webinterface in een eigen venster, een mini-speler bij minimaliseren,
// een icoon in het systeemvak, mediatoetsen en automatische updates.

const { app, BrowserWindow, ipcMain, screen, shell, Tray, Menu, nativeImage, globalShortcut, Notification, net, session, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const sonos = require('../server');

const ICON = path.join(__dirname, '..', 'build', 'icon.png');
const PRELOAD = path.join(__dirname, 'preload.js');
const MINI = { width: 380, height: 104, margin: 16 };
const START_HIDDEN = process.argv.includes('--hidden');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
// De ontwikkelversie (electron.exe) krijgt een eigen ID; anders koppelt Windows het
// Electron-icoon aan de geïnstalleerde app in de taakbalk.
app.setAppUserModelId(app.isPackaged ? 'nl.wjvdmeer.sonos-control' : 'nl.wjvdmeer.sonos-control.dev');

let base = null;
let mainWin = null;
let miniWin = null;
let tray = null;
let quitting = false;

// ---------------------------------------------------------------- instellingen en vensterpositie
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
const DEFAULTS = { miniEnabled: true, mediaKeys: true, volumeKeys: false, autoStart: false, closeToTray: true, notifications: false, smtc: false, spotifyHidden: true, spotifyClose: true };
let winState = {};
function loadState() {
  try { winState = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { winState = {}; }
  winState.settings = { ...DEFAULTS, ...(winState.settings || {}) };
  if (winState.miniDisabled) { winState.settings.miniEnabled = false; delete winState.miniDisabled; } // oude versie
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(stateFile(), JSON.stringify(winState, null, 2)); } catch { /* niet erg */ }
  }, 300);
}
const settings = () => winState.settings;
function onScreen(b) {
  return b && screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x >= a.x - 50 && b.y >= a.y - 10 && b.x + Math.min(b.width, 200) <= a.x + a.width + 50 && b.y + 40 <= a.y + a.height;
  });
}

// ---------------------------------------------------------------- hoofdvenster
function createMain(show = true) {
  const bounds = onScreen(winState.main) ? winState.main : { width: 1180, height: 820 };
  mainWin = new BrowserWindow({
    ...bounds,
    minWidth: 420,
    minHeight: 520,
    title: 'Sonos Control',
    icon: ICON,
    backgroundColor: '#0f1012',
    autoHideMenuBar: true,
    show: false,
    webPreferences: { preload: PRELOAD },
  });
  mainWin.removeMenu();
  if (winState.maximized) mainWin.maximize();
  mainWin.loadURL(base + '/');
  if (show) mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.on('show', () => updateThumbar(true)); // Windows vergeet de knoppen als het venster verborgen was

  mainWin.on('minimize', showMini);
  mainWin.on('restore', hideMini);
  mainWin.on('show', hideMini);
  mainWin.on('focus', hideMini);

  const remember = () => {
    if (mainWin.isMinimized()) return;
    winState.maximized = mainWin.isMaximized();
    if (!winState.maximized) winState.main = mainWin.getBounds();
    saveState();
  };
  mainWin.on('resize', remember);
  mainWin.on('move', remember);

  mainWin.on('close', e => {
    if (quitting || !settings().closeToTray) return;
    e.preventDefault();
    mainWin.hide();
    if (!winState.trayHintShown && tray) {
      winState.trayHintShown = true;
      saveState();
      tray.displayBalloon({
        iconType: 'info',
        title: 'Sonos Control draait verder',
        content: 'Je vindt de app bij de klok. Afsluiten kan via het icoon (rechtermuisknop).',
      });
    }
  });
  mainWin.on('closed', () => { mainWin = null; if (!quitting) app.quit(); });

  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function showMainWindow() {
  if (!mainWin) return createMain(true);
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

// ---------------------------------------------------------------- mini-speler
function miniPosition() {
  const saved = winState.mini && { ...winState.mini, ...MINI };
  if (onScreen(saved)) return { x: saved.x, y: saved.y };
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - MINI.width - MINI.margin, y: a.y + a.height - MINI.height - MINI.margin };
}

function createMini() {
  miniWin = new BrowserWindow({
    width: MINI.width,
    height: MINI.height,
    ...miniPosition(),
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    title: 'Sonos mini-speler',
    icon: ICON,
    backgroundColor: '#17181b',
    webPreferences: { preload: PRELOAD },
  });
  miniWin.setAlwaysOnTop(true, 'floating');
  miniWin.loadURL(base + '/mini.html');
  miniWin.on('moved', () => {
    const [x, y] = miniWin.getPosition();
    winState.mini = { x, y };
    saveState();
  });
  miniWin.on('closed', () => { miniWin = null; });
}

function showMini(force = false) {
  if (!settings().miniEnabled && force !== true) return;
  if (!miniWin) {
    createMini();
    miniWin.once('ready-to-show', () => miniWin && miniWin.showInactive());
  } else {
    miniWin.showInactive();
  }
}
function hideMini() {
  if (miniWin && miniWin.isVisible()) miniWin.hide();
}

// ---------------------------------------------------------------- Sonos-bediening vanuit het hoofdproces
const isPlaying = g => g && (g.state === 'PLAYING' || g.state === 'TRANSITIONING');
const queueSource = g => g && g.source === 'music' && !g.empty;

async function control(action, body = {}) {
  const g = sonos.pickGroup();
  if (!g) return;
  try {
    await sonos.groupAction(g.id, action, body);
  } catch (e) {
    console.log('Bediening mislukt:', e.message);
  }
  setTimeout(() => sonos.pushState(), 250);
}
const togglePlay = () => { const g = sonos.pickGroup(); if (g) control(isPlaying(g) ? 'pause' : 'play'); };

// Volumetoetsen: bij snel achter elkaar drukken verder tellen vanaf de laatst gezette waarde
let volTarget = null;
function nudgeVolume(delta) {
  const g = sonos.pickGroup();
  if (!g) return;
  const baseVol = volTarget && Date.now() - volTarget.at < 2000 && volTarget.id === g.id ? volTarget.v : g.volume;
  const v = Math.max(0, Math.min(100, baseVol + delta));
  volTarget = { id: g.id, v, at: Date.now() };
  control('volume', { volume: v });
}

// ---------------------------------------------------------------- mediatoetsen
let hotkeyFailed = [];
function applyShortcuts() {
  globalShortcut.unregisterAll();
  const failed = [];
  const reg = (key, fn) => {
    try { if (globalShortcut.register(key, fn)) return true; } catch { /* ongeldige combinatie */ }
    failed.push(key);
    return false;
  };
  // Met Windows-mediabediening aan regelt Windows de mediatoetsen zelf
  if (settings().mediaKeys && !settings().smtc) {
    reg('MediaPlayPause', togglePlay);
    reg('MediaNextTrack', () => control('next'));
    reg('MediaPreviousTrack', () => control('previous'));
    reg('MediaStop', () => control('pause'));
  }
  if (settings().volumeKeys) {
    reg('VolumeUp', () => nudgeVolume(2));
    reg('VolumeDown', () => nudgeVolume(-2));
    reg('VolumeMute', () => { const g = sonos.pickGroup(); if (g) control('mute', { mute: !g.mute }); });
  }
  const own = new Set(failed);
  hotkeyFailed = [];
  for (const sc of scenes) {
    if (sc.hotkey && !reg(sc.hotkey, () => startScene(sc.id))) hotkeyFailed.push(sc.hotkey);
  }
  return [...own];
}

// ---------------------------------------------------------------- scènes
let scenes = [];
function refreshScenes() {
  scenes = sonos.loadScenes();
  applyShortcuts();
  updateTray(true);
}
function startScene(id) {
  sonos.runScene(id)
    .then(() => sonos.pushState())
    .catch(e => {
      const sc = scenes.find(x => x.id === id);
      notify({ title: `Scène ${sc ? '"' + sc.name + '" ' : ''}mislukt`, body: e.message });
    });
}

// ---------------------------------------------------------------- meldingen
function notify({ title, body, icon }) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: icon || ICON, silent: true });
  n.on('click', showMainWindow);
  n.show();
}
let lastTrackKey = null;
async function trackNotification(s) {
  const g = sonos.pickGroup(s);
  if (!g || g.empty || !isPlaying(g) || g.source === 'pc') return;
  const t = g.track || {};
  if (!t.title) return;
  const key = [g.id, t.title, t.artist].join('|');
  const first = lastTrackKey === null;
  if (key === lastTrackKey) return;
  lastTrackKey = key;
  if (first || !settings().notifications) return;
  if (mainWin && mainWin.isVisible() && mainWin.isFocused()) return;
  if (miniWin && miniWin.isVisible()) return; // de mini-speler laat het al zien
  let icon = null;
  if (t.art) {
    try {
      const r = await net.fetch(t.art, { signal: AbortSignal.timeout(3000) });
      if (r.ok) icon = nativeImage.createFromBuffer(Buffer.from(await r.arrayBuffer())).resize({ width: 96, height: 96, quality: 'best' });
      if (icon && icon.isEmpty()) icon = null;
    } catch { /* zonder hoes */ }
  }
  if (key !== lastTrackKey) return; // intussen al weer een ander nummer
  notify({ title: t.title, body: [t.artist, g.name].filter(Boolean).join(' — '), icon });
}

// ---------------------------------------------------------------- pc-geluid naar Sonos
// Een verborgen venster vangt het geluid van Windows op (loopback), codeert het als mp3
// en stuurt het hierheen; de speaker haalt het als radiostream op via de meldingspoort.
let captureWin = null;
let captureReady = null;
const pcClients = new Set();
let pcIdleSince = 0;
let pcStatus = { active: false, error: null };
function setPcStatus(st) {
  pcStatus = st;
  for (const w of [mainWin, miniWin]) if (w && !w.isDestroyed()) w.webContents.send('pc-audio-status', st);
}
function pcStreamHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-cache, no-store',
    'icy-name': 'Pc-geluid',
    Connection: 'close',
  });
  if (req.method === 'HEAD') return res.end();
  pcClients.add(res);
  pcIdleSince = 0;
  const drop = () => { pcClients.delete(res); if (!pcClients.size) pcIdleSince = Date.now(); };
  req.on('close', drop);
  res.on('error', drop);
}
ipcMain.on('pc-audio-data', (e, chunk) => {
  if (!captureWin || e.sender !== captureWin.webContents) return;
  const buf = Buffer.from(chunk);
  for (const res of pcClients) {
    // een speaker die niet bijhoudt laten we niet onbeperkt bufferen
    if (res.writableLength > 1 << 20) { res.destroy(); pcClients.delete(res); continue; }
    res.write(buf);
  }
});
function startCapture() {
  if (captureReady) return captureReady;
  captureReady = new Promise((resolve, reject) => {
    captureWin = new BrowserWindow({
      show: false,
      width: 200, height: 100,
      skipTaskbar: true,
      webPreferences: { preload: path.join(__dirname, 'capture-preload.js'), backgroundThrottling: false },
    });
    const onReady = (e, err) => {
      if (!captureWin || e.sender !== captureWin.webContents) return;
      ipcMain.off('pc-audio-ready', onReady);
      if (err) { stopCapture(); reject(new Error(err)); } else resolve();
    };
    ipcMain.on('pc-audio-ready', onReady);
    captureWin.on('closed', () => { captureWin = null; captureReady = null; ipcMain.off('pc-audio-ready', onReady); reject(new Error('Opvangen gestopt')); });
    captureWin.loadFile(path.join(__dirname, 'capture.html'));
  });
  captureReady.catch(() => { /* afgehandeld door de aanroeper */ });
  return captureReady;
}
function stopCapture() {
  for (const res of pcClients) res.end();
  pcClients.clear();
  if (captureWin && !captureWin.isDestroyed()) captureWin.destroy();
  captureWin = null;
  captureReady = null;
  if (pcStatus.active) setPcStatus({ active: false, error: null });
}
async function startPcAudio(groupId) {
  const g = (groupId && (sonos.getState() || { groups: [] }).groups.find(x => x.id === groupId)) || sonos.pickGroup();
  if (!g) return { error: 'Geen speaker gevonden' };
  try {
    await startCapture();
    pcIdleSince = Date.now();
    await sonos.groupAction(g.id, 'pc-audio', {});
    setPcStatus({ active: true, error: null, group: g.id, since: Date.now() });
    setTimeout(() => sonos.pushState(), 300);
    return { ok: true };
  } catch (e) {
    stopCapture();
    setPcStatus({ active: false, error: e.message });
    return { error: e.message };
  }
}
// Opvangen stoppen als geen speaker de stream meer ophaalt
setInterval(() => {
  if (captureWin && !pcClients.size && pcIdleSince && Date.now() - pcIdleSince > 20000) stopCapture();
}, 5000).unref();

// ---------------------------------------------------------------- starten met Windows
function applyAutoStart() {
  if (!app.isPackaged) return 'Starten met Windows werkt alleen in de geïnstalleerde app.';
  app.setLoginItemSettings({ openAtLogin: !!settings().autoStart, args: ['--hidden'] });
  return null;
}

// ---------------------------------------------------------------- systeemvak
let traySig = '';
function trayImage() {
  return nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' });
}

function updateTray(force = false) {
  if (!tray) return;
  const g = sonos.pickGroup();
  const playing = isPlaying(g);
  const t = g && g.track ? g.track : {};
  const now = g ? (g.empty ? 'Niets aan het afspelen' : [t.title, t.artist].filter(Boolean).join(' — ')) : 'Geen speakers gevonden';
  const s = settings();
  const sig = JSON.stringify([g && g.id, g && g.name, now, playing, queueSource(g), s, updateStatus.state, scenes]);
  if (!force && sig === traySig) return;
  traySig = sig;

  tray.setToolTip(`Sonos Control\n${g ? g.name + ': ' : ''}${now}`.slice(0, 127));
  const live = g && (g.source === 'radio' || g.source === 'tv' || g.source === 'pc');
  const toggle = (label, key, apply) => ({
    label, type: 'checkbox', checked: !!s[key],
    click: item => { setSetting(key, item.checked); if (apply) apply(); },
  });
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: (g ? `${g.name}: ${now}` : now).slice(0, 60), enabled: false },
    { type: 'separator' },
    { label: playing ? (live ? 'Stoppen' : 'Pauzeren') : 'Afspelen', enabled: !!g, click: togglePlay },
    { label: 'Volgende', enabled: queueSource(g), click: () => control('next') },
    { label: 'Vorige', enabled: queueSource(g), click: () => control('previous') },
    { type: 'separator' },
    ...(scenes.length ? [{
      label: 'Scènes',
      submenu: scenes.map(sc => ({ label: sc.name, accelerator: sc.hotkey || undefined, registerAccelerator: false, click: () => startScene(sc.id) })),
    }, { type: 'separator' }] : []),
    { label: 'Sonos Control openen', click: showMainWindow },
    { label: 'Mini-speler tonen', click: () => { if (mainWin && mainWin.isVisible() && !mainWin.isMinimized()) mainWin.minimize(); showMini(true); } },
    { type: 'separator' },
    toggle('Mini-speler bij minimaliseren', 'miniEnabled'),
    toggle('Mediatoetsen bedienen Sonos', 'mediaKeys'),
    toggle('Volumetoetsen bedienen Sonos', 'volumeKeys'),
    toggle('Starten met Windows', 'autoStart'),
    toggle('Sluiten naar systeemvak', 'closeToTray'),
    toggle('Melding bij nieuw nummer', 'notifications'),
    { type: 'separator' },
    ...(updateStatus.state === 'downloaded'
      ? [{ label: `Update naar ${updateStatus.version} installeren`, click: installUpdate }]
      : [{ label: 'Controleren op updates', click: checkForUpdates }]),
    { label: 'Afsluiten', click: () => app.quit() },
  ]));
}

function createTray() {
  tray = new Tray(trayImage());
  tray.on('click', () => {
    if (mainWin && mainWin.isVisible() && !mainWin.isMinimized() && mainWin.isFocused()) mainWin.hide();
    else showMainWindow();
  });
  updateTray(true);
}

// ---------------------------------------------------------------- knoppen onder het taakbalkvoorbeeld
const THUMB = {};
function thumbIcon(name) {
  if (!THUMB[name]) {
    const dir = path.join(__dirname, '..', 'build', 'thumbar');
    const img = nativeImage.createFromPath(path.join(dir, name + '.png'));
    img.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(path.join(dir, name + '@2x.png')) });
    THUMB[name] = img;
  }
  return THUMB[name];
}
let thumbSig = '';
function updateThumbar(force = false) {
  if (!mainWin || mainWin.isDestroyed() || !mainWin.isVisible()) return;
  const g = sonos.pickGroup();
  const playing = isPlaying(g);
  const live = g && (g.source === 'radio' || g.source === 'tv' || g.source === 'pc');
  const q = queueSource(g);
  const sig = JSON.stringify([!!g, playing, live, q]);
  if (!force && sig === thumbSig) return;
  thumbSig = sig;
  const off = cond => (cond ? [] : ['disabled']);
  mainWin.setThumbarButtons([
    { tooltip: 'Vorige', icon: thumbIcon('prev'), flags: off(q), click: () => control('previous') },
    { tooltip: playing ? (live ? 'Stoppen' : 'Pauzeren') : 'Afspelen', icon: thumbIcon(playing ? (live ? 'stop' : 'pause') : 'play'), flags: off(!!g), click: togglePlay },
    { tooltip: 'Volgende', icon: thumbIcon('next'), flags: off(q), click: () => control('next') },
  ]);
}

// ---------------------------------------------------------------- instellingen wijzigen
function setSetting(key, value) {
  if (!(key in DEFAULTS)) return { settings: settings() };
  settings()[key] = !!value;
  let message = null;
  if (key === 'smtc') applyShortcuts();
  if (key === 'mediaKeys' || key === 'volumeKeys') {
    const failed = applyShortcuts();
    if (failed.length) {
      settings()[key] = false;
      applyShortcuts();
      message = 'Deze toetsen zijn al in gebruik door een ander programma.';
    } else if (key === 'volumeKeys' && value) {
      message = 'De volumetoetsen regelen nu Sonos in plaats van je pc.';
    }
  }
  if (key === 'autoStart') {
    message = applyAutoStart();
    if (message) settings().autoStart = false;
  }
  if (key === 'miniEnabled' && !value) hideMini();
  saveState();
  updateTray(true);
  for (const w of [mainWin, miniWin]) if (w && !w.isDestroyed()) w.webContents.send('settings', settings());
  return { settings: settings(), message };
}

// ---------------------------------------------------------------- automatische updates
let updateStatus = { state: 'idle', text: '' };
let autoUpdater = null;
function setUpdate(s) {
  updateStatus = s;
  if (mainWin) mainWin.webContents.send('update-status', s);
  if (s.state === 'downloaded' && tray) {
    tray.displayBalloon({ iconType: 'info', title: 'Update klaar', content: `Versie ${s.version} wordt geïnstalleerd zodra je de app afsluit.` });
  }
  updateTray(true);
}
function initUpdater() {
  if (!app.isPackaged) return;
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.logger = null;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpdate({ state: 'checking', text: 'Controleren op updates…' }));
  autoUpdater.on('update-not-available', () => setUpdate({ state: 'none', text: 'Je hebt de nieuwste versie.' }));
  autoUpdater.on('update-available', i => setUpdate({ state: 'downloading', version: i.version, text: `Versie ${i.version} wordt gedownload…` }));
  autoUpdater.on('download-progress', p => setUpdate({ ...updateStatus, text: `Versie ${updateStatus.version || ''} wordt gedownload… ${Math.round(p.percent)}%` }));
  autoUpdater.on('update-downloaded', i => setUpdate({ state: 'downloaded', version: i.version, text: `Versie ${i.version} staat klaar om te installeren.` }));
  autoUpdater.on('error', e => setUpdate({ state: 'error', text: 'Controleren op updates mislukt: ' + String(e && e.message || e).split('\n')[0].slice(0, 120) }));
  setTimeout(checkForUpdates, 10000);
  setInterval(checkForUpdates, 6 * 3600 * 1000).unref();
}
function checkForUpdates() {
  if (!autoUpdater) return setUpdate({ state: 'dev', text: 'Updates werken alleen in de geïnstalleerde app.' });
  if (updateStatus.state === 'downloading' || updateStatus.state === 'downloaded') return setUpdate(updateStatus);
  autoUpdater.checkForUpdates().catch(() => { /* afgehandeld via 'error' */ });
}
function installUpdate() {
  if (!autoUpdater || updateStatus.state !== 'downloaded') return;
  quitting = true;
  sonos.shutdown().finally(() => autoUpdater.quitAndInstall(true, true));
}

// ---------------------------------------------------------------- IPC
// ---------------------------------------------------------------- Spotify op de achtergrond (voor "Deze pc")
// Spotify-muziek kan alleen Spotify's eigen speler afspelen. Die starten we geminimaliseerd en verbergen
// we, zodat je alles in Sonos Control doet. Alleen als wij hem zelf starten; een open Spotify laten we met rust.
const { execFile, spawn } = require('child_process');
let spotifyStartedByUs = false;
function spotifyRunning() {
  return new Promise(res => execFile('tasklist', ['/FI', 'IMAGENAME eq Spotify.exe', '/NH'], { windowsHide: true }, (e, out) => res(!e && /spotify\.exe/i.test(out || ''))));
}
const HIDE_PS = n => `Add-Type -Namespace SC -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);';
$end = (Get-Date).AddSeconds(${n}); $seen = $null
while ((Get-Date) -lt $end) {
  foreach ($p in Get-Process Spotify -ErrorAction SilentlyContinue) {
    if ($p.MainWindowHandle -ne 0) { [SC.W]::ShowWindow($p.MainWindowHandle, 0) | Out-Null; if (-not $seen) { $seen = Get-Date } }
  }
  if ($seen -and ((Get-Date) - $seen).TotalSeconds -gt 6) { break }
  Start-Sleep -Milliseconds 250
}`;
function hideSpotify(seconds = 25) {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', HIDE_PS(seconds)], { windowsHide: true }, () => { });
}
async function startSpotify() {
  if (await spotifyRunning()) return { started: false };
  const candidates = [
    path.join(process.env.APPDATA || '', 'Spotify', 'Spotify.exe'), // versie van spotify.com
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'Spotify.exe'), // Microsoft Store (app-alias)
  ];
  const exe = candidates.find(f => { try { return fs.existsSync(f); } catch { return false; } });
  if (!exe) { shell.openExternal('spotify:'); }
  else spawn(exe, ['--minimized'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  spotifyStartedByUs = true;
  if (settings().spotifyHidden) hideSpotify();
  return { started: true };
}
ipcMain.handle('start-spotify', () => startSpotify());
ipcMain.on('show-spotify', () => shell.openExternal('spotify:'));

ipcMain.on('show-main', showMainWindow);
ipcMain.handle('has-spotify', () => { try { return !!app.getApplicationNameForProtocol('spotify://'); } catch { return false; } });
ipcMain.on('open-spotify', (e, uri) => { if (uri === 'spotify:' || /^spotify:[a-z]+:[^\s]+$/i.test(uri)) shell.openExternal(uri); });
ipcMain.on('hide-mini', hideMini);
ipcMain.handle('get-settings', () => settings());
ipcMain.handle('set-setting', (e, key, value) => setSetting(key, value));
ipcMain.handle('get-version', () => app.getVersion());
ipcMain.handle('get-update-status', () => updateStatus);
ipcMain.on('check-updates', checkForUpdates);
ipcMain.on('install-update', installUpdate);
ipcMain.handle('hotkey-status', () => hotkeyFailed);
ipcMain.handle('check-hotkey', (e, accel) => {
  // vrij als wij hem al gebruiken voor een scène, of als hij te registreren is
  if (scenes.some(sc => sc.hotkey === accel) && !hotkeyFailed.includes(accel)) return true;
  try {
    if (globalShortcut.isRegistered(accel)) return false;
    if (!globalShortcut.register(accel, () => {})) return false;
    globalShortcut.unregister(accel);
    return true;
  } catch { return false; }
});
ipcMain.handle('run-scene', (e, id) => startScene(id));

// YouTube in een eigen venster: alleen YouTube-adressen, geluid standaard uit
let videoWin = null;
ipcMain.on('open-video-window', (e, url) => {
  if (typeof url !== 'string' || !/^https:\/\/(www\.)?youtube\.com\//.test(url)) return;
  if (!videoWin || videoWin.isDestroyed()) {
    const b = onScreen(winState.video) ? winState.video : { width: 1000, height: 640 };
    videoWin = new BrowserWindow({ ...b, title: 'Videoclip — Sonos Control', icon: ICON, backgroundColor: '#0f0f0f', autoHideMenuBar: true });
    videoWin.removeMenu();
    videoWin.webContents.setAudioMuted(true);
    videoWin.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:\/\//.test(u)) shell.openExternal(u); return { action: 'deny' }; });
    const keep = () => { if (!videoWin.isMinimized() && !videoWin.isMaximized()) { winState.video = videoWin.getBounds(); saveState(); } };
    videoWin.on('resize', keep);
    videoWin.on('move', keep);
    videoWin.on('page-title-updated', ev => ev.preventDefault());
    videoWin.on('closed', () => { videoWin = null; });
  }
  videoWin.loadURL(url);
  videoWin.show();
  videoWin.focus();
});
ipcMain.handle('pc-audio-start', (e, groupId) => startPcAudio(groupId));
ipcMain.handle('pc-audio-status', () => pcStatus);

// ---------------------------------------------------------------- start en afsluiten
app.on('second-instance', showMainWindow);
app.on('window-all-closed', () => { /* blijft draaien in het systeemvak */ });

let cleanedUp = false;
app.on('before-quit', e => {
  quitting = true;
  if (cleanedUp) return;
  stopCapture();
  // Speakers netjes laten weten dat we geen meldingen meer willen
  e.preventDefault();
  cleanedUp = true;
  globalShortcut.unregisterAll();
  // Spotify die we zelf (onzichtbaar) hebben gestart, ook weer afsluiten
  if (spotifyStartedByUs && settings().spotifyClose) execFile('taskkill', ['/IM', 'Spotify.exe', '/F'], { windowsHide: true }, () => { });
  Promise.race([sonos.shutdown(), new Promise(r => setTimeout(r, 1500))]).finally(() => app.quit());
});

app.whenReady().then(async () => {
  loadState();
  const port = await sonos.start({
    port: 8421,
    host: '127.0.0.1',
    fallbackPort: 0,
    configFile: path.join(app.getPath('userData'), 'config.json'),
  });
  base = `http://127.0.0.1:${port}`;
  sonos.setPcStream(pcStreamHandler);
  sonos.bus.on('state', s => {
    updateTray(); updateThumbar(); trackNotification(s);
    // pc-geluid loopt niet meer op een speaker: na de idle-tijd stopt het opvangen vanzelf
    if (pcStatus.active && Date.now() - pcStatus.since > 15000 && !(s.groups || []).some(g => g.source === 'pc')) setPcStatus({ active: false, error: null });
  });
  sonos.bus.on('scenes', refreshScenes);
  // YouTube speelt ingebouwde clips niet af als de verwijzer een IP-adres is (127.0.0.1)
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['*://*.youtube-nocookie.com/*', '*://*.youtube.com/*'] }, (d, cb) => {
    const h = d.requestHeaders;
    if (h.Referer) h.Referer = h.Referer.replace('//127.0.0.1:', '//localhost:');
    cb({ requestHeaders: h });
  });
  session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
    // alleen het eigen opvangvenster krijgt het geluid van Windows
    if (!captureWin || req.frame !== captureWin.webContents.mainFrame) return cb({});
    desktopCapturer.getSources({ types: ['screen'] })
      .then(src => cb({ video: src[0], audio: 'loopback' }))
      .catch(() => cb({}));
  });
  sonos.bus.on('selected', () => { updateTray(); updateThumbar(); });
  scenes = sonos.loadScenes();
  createTray();
  createMain(!START_HIDDEN);
  const failed = applyShortcuts();
  if (failed.length) console.log('Sneltoetsen niet beschikbaar:', failed.join(', '));
  if (app.isPackaged && settings().autoStart) applyAutoStart();
  initUpdater();
  sonos.pushState();
});
