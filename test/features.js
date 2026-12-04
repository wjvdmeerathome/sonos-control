'use strict';
// Test van de 1.2-functies in de echte app: scène-sneltoetsen, meldingen, Windows-mediabediening
// en pc-geluid naar Sonos. Demp de speaker tijdens de test en zet daarna alles terug.
// Gebruik: npx electron test/features.js [--out=map]

const electron = require('electron');
const { app, BrowserWindow, globalShortcut } = electron;
const { execFile } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || path.join(__dirname, 'out'));
fs.mkdirSync(out, { recursive: true });

// Meldingen onderscheppen zodat de test kan zien dat ze verstuurd worden
const shown = [];
const realShow = electron.Notification.prototype.show;
electron.Notification.prototype.show = function () { shown.push({ title: this.title, body: this.body }); return realShow.call(this); };

require('../electron/main.js');
const sonos = require('../server');

const wait = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[features]', ...a);
const ps = script => new Promise(resolve => {
  execFile('powershell.exe', ['-NoProfile', '-Command', script], { timeout: 30000 }, (err, stdout, stderr) => resolve((stdout || '') + (stderr || '')));
});
// Welke slaap-blokkades staan er systeembreed (zonder beheerdersrechten)? 1 = systeem, 2 = beeldscherm
const EXEC_PS = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public class Pw { [DllImport("powrprof.dll")] public static extern uint CallNtPowerInformation(int l, IntPtr i, uint il, out uint o, uint ol); }
"@
$o = 0; [Pw]::CallNtPowerInformation(16, [IntPtr]::Zero, 0, [ref]$o, 4) | Out-Null; $o`;
const execState = async () => +(await ps(EXEC_PS)).trim();
const SMTC_PS = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
Function Await($op, $t) { $m = $asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
foreach ($s in $mgr.GetSessions()) {
  $p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  "SESSION $($s.SourceAppUserModelId) | $($p.Title) | $($p.Artist) | $($s.GetPlaybackInfo().PlaybackStatus)"
}`;

function fetchBytes(url, ms) {
  return new Promise(resolve => {
    let n = 0;
    const req = http.get(url, res => {
      res.on('data', c => { n += c.length; });
    });
    req.on('error', () => resolve(-1));
    setTimeout(() => { req.destroy(); resolve(n); }, ms);
  });
}

app.whenReady().then(async () => {
  let ok = true;
  const check = (cond, msg) => { log(cond ? 'OK  ' : 'FOUT', msg); if (!cond) ok = false; };
  const js = (w, code) => w.webContents.executeJavaScript(code);
  let g0 = null;
  let before = null;
  let main = null;
  try {
    await wait(7000);
    main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/'));
    before = await js(main, 'window.sonosApp.getSettings()');
    g0 = sonos.pickGroup();
    log('groep', g0.name, g0.state, g0.track.title, 'mute', g0.mute, 'volume', g0.volume);
    await sonos.groupAction(g0.id, 'mute', { mute: true });

    // ---- scène met sneltoets
    const base = main.webContents.getURL().replace(/\/$/, '');
    const post = (p, b) => js(main, `fetch('${base}/api/${p}', {method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(b))}}).then(r=>r.json())`);
    const free = await js(main, 'window.sonosApp.checkHotkey("Ctrl+Alt+Shift+F9")');
    check(free === true, 'sneltoets Ctrl+Alt+Shift+F9 is vrij');
    const sc = await post('scenes', { name: 'Testscène', action: 'pause-all', hotkey: 'Ctrl+Alt+Shift+F9' });
    await wait(800);
    check(globalShortcut.isRegistered('Ctrl+Alt+Shift+F9'), 'sneltoets van de scène is geregistreerd');
    check((await js(main, 'document.querySelector("#scenes").innerText')).includes('Testscène'), 'scène staat in de app');
    fs.writeFileSync(path.join(out, 'scenes.png'), (await main.capturePage()).toPNG());
    await post(`scenes/${sc.id}/delete`, {});
    await wait(800);
    check(!globalShortcut.isRegistered('Ctrl+Alt+Shift+F9'), 'sneltoets weer vrijgegeven na verwijderen');

    // ---- melding bij nieuw nummer (nagebootste statuswissel, venster op de achtergrond)
    await js(main, 'window.sonosApp.setSetting("notifications", true)');
    main.hide();
    const fake = title => ({ groups: [{ ...g0, state: 'PLAYING', empty: false, source: 'music', track: { ...g0.track, title, artist: 'Testartiest', art: null } }] });
    sonos.bus.emit('state', fake('Testnummer A'));
    sonos.bus.emit('state', fake('Testnummer B'));
    await wait(500);
    check(shown.some(n => n.title === 'Testnummer B'), 'melding verstuurd bij nieuw nummer: ' + JSON.stringify(shown.map(n => n.title)));
    await js(main, `window.sonosApp.setSetting("notifications", ${!!before.notifications})`);
    main.show();
    await sonos.pushState();

    // ---- pc-geluid naar Sonos (speaker gedempt)
    const r = await js(main, `window.sonosApp.startPcAudio(${JSON.stringify(g0.id)})`);
    check(r && r.ok, 'pc-geluid gestart: ' + JSON.stringify(r));
    await wait(6000);
    await sonos.pushState();
    const gp = sonos.pickGroup();
    check(gp.source === 'pc' && gp.state === 'PLAYING', `speaker speelt pc-geluid (${gp.source}, ${gp.state}, "${gp.track.title}")`);
    const port = 8431;
    const bytes = await fetchBytes(`http://127.0.0.1:${port}/pc-audio.mp3`, 2000);
    check(bytes > 20000, `mp3-stream levert data (${bytes} bytes in 2 s)`);

    // pc-geluid stoppen; daarna Windows-mediabediening testen met gewone (gedempte) radio
    await sonos.groupAction(gp.id, 'pause', {}).catch(() => null);
    await sonos.groupAction(g0.id, 'favorite', { id: 'FV:2/3' });
    await wait(5000);
    await sonos.pushState();
    log('nu', sonos.pickGroup().state, sonos.pickGroup().track.title);
    const esOff = await execState();

    // ---- Windows-mediabediening terwijl Sonos speelt
    await js(main, 'window.sonosApp.setSetting("smtc", true)');
    await wait(2500);
    check(await js(main, '!!smtcAudio && !smtcAudio.paused'), 'stil geluid loopt mee terwijl Sonos speelt');
    const sessions = await ps(SMTC_PS);
    log(sessions.trim() || '(geen sessies)');
    check(/SESSION nl\.wjvdmeer\.sonos-control/.test(sessions), 'Windows ziet een mediasessie van Sonos Control');
    const esOn = await execState();
    log(`slaapblokkades zonder: ${esOff}, met mediabediening: ${esOn}`);
    check((esOn & ~esOff & 3) === 0, 'mediabediening houdt de pc niet wakker');
    fs.writeFileSync(path.join(out, 'pc-audio.png'), (await main.capturePage()).toPNG());

    // pauzeren: stil geluid moet stoppen
    await sonos.groupAction(gp.id, 'pause', {}).catch(() => sonos.groupAction(gp.id, 'pause', {}));
    await wait(3000);
    await sonos.pushState();
    await wait(1500);
    check(await js(main, '!smtcAudio || smtcAudio.paused'), 'stil geluid stopt als Sonos stopt');
    await js(main, `window.sonosApp.setSetting("smtc", ${!!before.smtc})`);
  } catch (e) {
    log('FOUT', e.stack);
    ok = false;
  }
  // ---- alles terugzetten: Radio 538 gestopt, niet gedempt, oorspronkelijk volume
  try {
    if (before && main) for (const k of ['notifications', 'smtc']) await js(main, `window.sonosApp.setSetting("${k}", ${!!before[k]})`);
    if (g0) {
      await sonos.groupAction(g0.id, 'favorite', { id: 'FV:2/3' });
      await wait(2500);
      await sonos.groupAction(g0.id, 'pause', {}).catch(() => null);
      await sonos.groupAction(g0.id, 'volume', { volume: g0.volume });
      await sonos.groupAction(g0.id, 'mute', { mute: g0.mute });
      await wait(1500);
      await sonos.pushState();
      const g = sonos.pickGroup();
      log('eindstand', g.name, g.state, g.track.title, 'mute', g.mute, 'volume', g.volume);
    }
  } catch (e) { log('terugzetten mislukt', e.message); ok = false; }
  log(ok ? 'GESLAAGD' : 'MISLUKT', '— schermafbeeldingen in', out);
  app.exit(ok ? 0 : 1);
});
