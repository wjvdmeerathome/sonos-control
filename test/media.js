'use strict';
// Test van songtekst, videoclip en artiestinfo in de echte app (speelt niets af).
// Gebruik: npx electron test/media.js [--out=map]
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const out = path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || path.join(__dirname, 'out'));
fs.mkdirSync(out, { recursive: true });
require('../electron/main.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[media]', ...a);

app.whenReady().then(async () => {
  let ok = true;
  const check = (c, m) => { log(c ? 'OK  ' : 'FOUT', m); if (!c) ok = false; };
  const js = (w, code) => w.webContents.executeJavaScript(code);
  try {
    await wait(7000);
    const main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/'));
    const prev = await js(main, `JSON.stringify(['sonos.lyrics','sonos.lyricsMode','sonos.lyricsMini'].map(k => localStorage.getItem(k)))`);
    const t = await js(main, 'JSON.stringify(trackInfo(currentGroup()))');
    log('nummer', t);
    // songtekst in alle weergaven
    for (const mode of ['card', 'art', 'full']) {
      await js(main, `setLyrics(true, '${mode}')`);
      await wait(2500);
      const r = await js(main, `(() => { const el = lyricsEl(); return { cls: el.className, lines: el.querySelectorAll('.ln').length }; })()`);
      check(r.lines > 0, `songtekst als "${mode}": ${r.lines} regels (${r.cls})`);
      fs.writeFileSync(path.join(out, `lyrics-${mode}.png`), (await main.capturePage()).toPNG());
    }
    await js(main, `setLyrics(true, 'card')`);
    // videoclip in de app (bekende clip, om de embed zelf te testen)
    await js(main, `window._yt = []; window.addEventListener('message', e => { if (String(e.origin).includes('youtube')) { try { const d = JSON.parse(e.data); if (d.info && 'playerState' in d.info) _yt.push(d.info.playerState); } catch {} } }); setVideo(true)`);
    await wait(3000);
    await js(main, `video = { found: true, id: 'gGdGFtwCNBE' }; videoKey = 'test'; renderVideo(currentGroup())`);
    await wait(8000);
    const st = await js(main, 'window._yt');
    check(st.length > 0, `ingebouwde YouTube-speler reageert (statussen ${JSON.stringify(st)})`);
    fs.writeFileSync(path.join(out, 'video.png'), (await main.capturePage()).toPNG());
    await js(main, 'setVideo(false)');
    // YouTube-venster
    await js(main, `window.sonosApp.openVideoWindow('https://www.youtube.com/results?search_query=test')`);
    await wait(4000);
    const vw = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('youtube.com'));
    check(!!vw && vw.webContents.isAudioMuted(), 'YouTube-venster opent zonder geluid');
    if (vw) vw.close();
    // artiestinfo
    await js(main, `document.querySelector('#artist').click()`);
    await wait(12000);
    const ar = await js(main, `document.querySelector('#artist-body .ar-name')?.textContent || document.querySelector('#artist-body').innerText.slice(0,80)`);
    check(!!ar && !/mislukt/.test(ar), 'artiestinfo: ' + ar);
    fs.writeFileSync(path.join(out, 'artist.png'), (await main.capturePage()).toPNG());
    await js(main, `document.querySelector('#artist-dlg').close()`);
    // regel in de mini-speler
    await js(main, `setLyricsMini(true); window.sonosApp.setSetting('miniEnabled', true)`);
    main.minimize();
    await wait(5000);
    const mini = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('mini.html'));
    const sub = mini && await js(mini, `({ lyric: document.querySelector('#sub').classList.contains('lyric'), len: document.querySelector('#sub').textContent.length })`);
    check(sub && sub.lyric && sub.len > 0, 'mini-speler toont de huidige songtekstregel');
    if (mini) fs.writeFileSync(path.join(out, 'mini-lyrics.png'), (await mini.capturePage()).toPNG());
    main.restore();
    await wait(800);
    // oorspronkelijke voorkeuren terug
    await js(main, `(${prev}).forEach((v, i) => { const k = ['sonos.lyrics','sonos.lyricsMode','sonos.lyricsMini'][i]; if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); })`);
  } catch (e) { log('FOUT', e.stack); ok = false; }
  log(ok ? 'GESLAAGD' : 'MISLUKT', '— schermafbeeldingen in', out);
  app.exit(ok ? 0 : 1);
});
