'use strict';

const $ = s => document.querySelector(s);
const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;

let groups = [];
let selected = localStorage.getItem('sonos.group');
let favorites = null;
let queue = null;          // { group, items, total }
let alarms = null;
let scenes = null;
let hotkeyBad = [];
let eqRoom = null;
let sseOk = false;
let prog = { pos: 0, dur: 0, at: 0, playing: false };
let sleepInfo = { sec: 0, at: 0 };
const dragging = new Set(); // sliders die de gebruiker vasthoudt
const pending = new Map();  // optimistische waarden: key -> { value, until }

// ------------------------------------------------------------------ API
async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  // de kamer "Deze pc" bestaat alleen in de app zelf
  if (/^(group|player)\/pc-local\//.test(path)) return pcApi(path.split('/').slice(2).join('/'), body);
  const r = await fetch('/api/' + path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { code: j.code });
  return j;
}

// Acties: de server stuurt na afloop zelf de nieuwe status via de live-verbinding.
async function act(path, body = {}) {
  try {
    await api(path, body);
  } catch (e) {
    toast(e.message);
  }
  if (!sseOk) setTimeout(poll, 350);
}

// Radio: is het nummer volgens de lengte al voorbij en meldt de zender nog geen nieuw nummer?
// Dan is er waarschijnlijk iemand aan het praten of reclame (rond het hele uur: nieuws).
let lastRawState = null;
const BREAK_GRACE = 8000;
function radioSongEnd(g) {
  const r = g.radio;
  if (g.source !== 'radio' || !r || !r.trackStart || !g.track || !g.track.artist) return 0;
  let len = r.songLength || 0;
  const sel = g.id === selected && lyrics && lyrics.found && lyricsKey === `${g.track.artist}|${g.track.title}`;
  if (!len && sel && lyrics.duration) len = lyrics.duration;
  if (!len && sel && lyrics.synced && lyrics.synced.length) len = lyrics.synced[lyrics.synced.length - 1].t + 20;
  if (!len) return 0;
  const own = stationLyricsLead(r.station); // zelf gesynchroniseerd voor deze zender
  const offset = own === null ? 0 : own - radioLyricsLead();
  return r.trackStart + (len - offset) * 1000;
}
function radioBreakLabel(now = new Date()) {
  const m = now.getMinutes();
  return m >= 58 || m <= 6 ? 'Nieuws' : 'Reclame of gesproken woord';
}
function markRadioBreaks(list) {
  return list.map(g => {
    const end = radioSongEnd(g);
    if (!end || Date.now() < end + BREAK_GRACE) return g;
    const r = g.radio;
    return {
      ...g, radioBreak: true, songEnded: { artist: g.track.artist, title: g.track.title },
      track: { ...g.track, title: radioBreakLabel(), artist: '', album: '', art: r.stationArt || null, duration: 0, position: 0 },
      radio: { ...r, cover: false, trackStart: null, history: [{ artist: g.track.artist, title: g.track.title, art: g.track.art }, ...(r.history || [])] },
    };
  });
}
setInterval(() => {
  if (!lastRawState) return;
  const sig = markRadioBreaks(lastRawState.groups).map(g => (g.radioBreak ? g.track.title : '')).join('|');
  const cur = groups.filter(g => !g.virtual).map(g => (g.radioBreak ? g.track.title : '')).join('|');
  if (sig !== cur) applyState(lastRawState);
}, 2000);
function applyState(s) {
  lastRawState = s;
  groups = withPc(markRadioBreaks(s.groups));
  setStatus(null);
  render();
  updateSmtc();
}

// Terugval als de live-verbinding wegvalt
async function poll() {
  try {
    applyState(await api('state'));
  } catch (e) {
    setStatus('Geen verbinding: ' + e.message);
  }
}
setInterval(() => { if (!sseOk && !document.hidden) poll(); }, 2000);

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', e => { sseOk = true; applyState(JSON.parse(e.data)); });
  es.addEventListener('failure', e => setStatus('Sonos niet bereikbaar: ' + JSON.parse(e.data).error));
  es.addEventListener('queue', e => { const d = JSON.parse(e.data); if (!d.group || d.group === selected) loadQueue(); });
  es.addEventListener('alarms', () => loadAlarms());
  es.addEventListener('favorites', () => loadFavorites());
  es.addEventListener('spotify', () => loadSpotifyStatus());
  es.addEventListener('scenes', () => loadScenes());
  es.addEventListener('browse', () => { if ($('#browse-dlg').open) browseOpen(browseStack[browseStack.length - 1], true); });
  es.onopen = () => { sseOk = true; };
  es.onerror = () => { sseOk = false; };
}

async function loadFavorites() {
  try {
    favorites = await api('favorites');
  } catch (e) {
    favorites = [];
    toast('Favorieten laden mislukt: ' + e.message);
  }
  renderFavorites();
}

async function loadQueue() {
  const id = selected;
  if (!id) return;
  try {
    const q = await api(`group/${enc(id)}/queue`);
    if (id !== selected) return;
    queue = { group: id, ...q };
  } catch (e) {
    queue = { group: id, items: [], total: 0, error: e.message };
  }
  renderQueue();
}

async function loadAlarms() {
  try {
    alarms = await api('alarms');
  } catch (e) {
    alarms = { error: e.message };
  }
  renderAlarms();
}

async function loadScenes() {
  try {
    scenes = await api('scenes');
    if (window.sonosApp) hotkeyBad = await window.sonosApp.getHotkeyStatus();
  } catch (e) {
    scenes = { error: e.message };
  }
  renderScenes();
}

async function loadEq() {
  const g = currentGroup();
  if (!g || g.virtual) return;
  if (!g.members.some(m => m.uuid === eqRoom)) eqRoom = g.members[0].uuid;
  const room = eqRoom;
  try {
    const eq = await api(`player/${enc(room)}/eq`);
    if (room === eqRoom) renderEq(eq);
  } catch (e) {
    $('#eq').innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}

// ------------------------------------------------------------------ Helpers
const fmt = s => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const isPlaying = g => g && (g.state === 'PLAYING' || g.state === 'TRANSITIONING');

function override(key, value, ms = 2500) { pending.set(key, { value, until: Date.now() + ms }); }
function current(key, value) {
  const p = pending.get(key);
  if (p && p.until > Date.now()) return p.value;
  pending.delete(key);
  return value;
}

function select(id) {
  if (!id) return;
  const changed = id !== selected;
  selected = id;
  localStorage.setItem('sonos.group', id);
  if (id !== 'pc-local') api('selected', { id }).catch(() => { });
  document.body.classList.toggle('pc-selected', id === 'pc-local');
  if (changed) {
    membersSig = '';
    queue = null;
    renderQueue();
    loadQueue();
    loadEq();
  }
}

function currentGroup() {
  let g = groups.find(x => x.id === selected);
  if (!g && selected) g = groups.find(x => x.members.some(m => m.uuid === selected)); // speaker zit nu in andere groep
  if (!g) g = groups.find(isPlaying) || groups[0];
  if (g && g.id !== selected) select(g.id);
  return g;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  // in een open venster tonen, anders valt de melding erachter
  const dlgs = [...document.querySelectorAll('dialog[open]')];
  const host = dlgs.length ? dlgs[dlgs.length - 1] : document.body;
  if (t.parentElement !== host) host.appendChild(t);
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}
function setStatus(msg) {
  const s = $('#status');
  s.hidden = !msg;
  s.textContent = msg || '';
}

function fillOf(el, v) {
  const min = +el.min || 0, max = +el.max || 100;
  return ((v - min) / (max - min || 1)) * 100 + '%';
}
function setSlider(el, value, key) {
  if (dragging.has(el)) return;
  const v = key ? current(key, value) : value;
  if (+el.value !== v) el.value = v;
  el.style.setProperty('--fill', fillOf(el, v));
}

// ------------------------------------------------------------------ Render
function sourceIcon(g) {
  if (g.virtual) return ICON.pc;
  return g.source === 'radio' ? ICON.radio : g.source === 'tv' ? ICON.tv : g.source === 'pc' ? ICON.pc : ICON.note;
}

function renderRooms() {
  $('#rooms').innerHTML = groups.map(g => {
    const playing = isPlaying(g);
    const sub = g.error ? 'Niet bereikbaar'
      : g.empty ? 'Niets in de wachtrij'
      : [g.track.title, g.track.artist].filter(Boolean).join(' · ');
    return `<div class="room ${g.id === selected ? 'active' : ''}" data-group="${esc(g.id)}" role="button" tabindex="0">
      <div class="room-art">${g.track && g.track.art ? `<img src="${esc(g.track.art)}" alt="" loading="lazy">` : sourceIcon(g)}</div>
      <div class="room-text">
        <div class="room-name">${playing ? '<span class="eq-anim"><i></i><i></i><i></i></span>' : ''}${esc(g.name)}</div>
        <div class="room-sub">${esc(sub)}</div>
      </div>
      <button class="icon-btn small" data-quick="${esc(g.id)}" aria-label="${playing ? 'Pauzeren' : 'Afspelen'}">${playing ? (g.source === 'radio' || g.source === 'tv' || g.source === 'pc' ? ICON.stop : ICON.pause) : ICON.play}</button>
    </div>`;
  }).join('');
}

let membersSig = '';
function renderPlayer(g) {
  $('#empty').hidden = true;
  $('#player').hidden = false;
  $('#group-name').innerHTML = `${sourceIcon(g)}<span>${esc(g.name)}</span>`;

  if (g.error) {
    $('#title').textContent = 'Niet bereikbaar';
    $('#artist').textContent = g.error;
    $('#artist').classList.add('no-label');
    $('#album').textContent = '';
  } else {
    $('#title').textContent = g.empty ? 'Niets aan het afspelen' : (g.track.title || 'Onbekend');
    $('#artist').classList.remove('no-label');
    $('#artist').textContent = g.track.artist || '';
    $('#album').textContent = g.track.album || '';
  }
  document.title = g.track && g.track.title ? `${g.track.title} — Sonos` : 'Sonos Control';

  const art = $('#art');
  const r = g.source === 'radio' && g.radio;
  const src = (r && radioLayout === 'c' && r.stationArt) || (g.track && g.track.art);
  if (src) {
    if (art.getAttribute('src') !== src) art.src = src;
    art.hidden = false;
  } else {
    art.removeAttribute('src');
    art.hidden = true;
  }
  $('#art-ph').innerHTML = sourceIcon(g);

  const playing = current('play:' + g.id, isPlaying(g));
  const pp = $('#playpause');
  pp.innerHTML = playing ? (g.source === 'radio' || g.source === 'tv' || g.source === 'pc' ? ICON.stop : ICON.pause) : ICON.play;
  pp.setAttribute('aria-label', playing ? 'Pauzeren' : 'Afspelen');

  const isQueue = g.source === 'music' && !g.empty;
  $('#prev').disabled = !isQueue;
  $('#next').disabled = !isQueue;
  $('#shuffle').disabled = !isQueue;
  $('#repeat').disabled = !isQueue;
  const shuffle = current('shuffle:' + g.id, g.shuffle);
  const repeat = current('repeat:' + g.id, g.repeat);
  $('#shuffle').classList.toggle('on', !!shuffle);
  $('#repeat').classList.toggle('on', repeat !== 'none');
  $('#repeat').innerHTML = repeat === 'one' ? ICON.repeatOne : ICON.repeat;

  // slaaptimer
  sleepInfo = { sec: current('sleep:' + g.id, g.sleep || 0), at: Date.now() };

  // voortgang
  const dur = g.track ? g.track.duration : 0;
  $('#progress-wrap').classList.toggle('live', !dur);
  prog = { pos: g.track ? g.track.position : 0, dur, at: Date.now(), playing: isPlaying(g) };
  tick();

  // groepsvolume
  setSlider($('#volume'), g.volume ?? 0, 'gvol:' + g.id);
  $('#volume-val').textContent = current('gvol:' + g.id, g.volume ?? 0);
  const muted = current('gmute:' + g.id, g.mute);
  $('#mute').innerHTML = muted ? ICON.muted : ICON.vol;
  $('#mute').classList.toggle('on', !!muted);

  renderNowActions(g);
  renderRadio(g);
  renderPlayerBg(g);
  loadStats(g);
  renderMembers(g);
  renderGrouping(g);
  renderQueueHighlight(g);
  renderEqRooms(g);
}

function renderMembers(g) {
  const card = $('#members-card');
  const wrap = $('#members');
  card.hidden = g.members.length < 2;
  const sig = g.id + '|' + g.members.map(m => m.uuid).join(',');
  if (sig !== membersSig) {
    membersSig = sig;
    wrap.innerHTML = g.members.map(m => `
      <div class="member" data-player="${esc(m.uuid)}">
        <span class="member-name">${esc(m.name)}</span>
        <div class="volume">
          <button class="icon-btn small" data-pmute="${esc(m.uuid)}" aria-label="Dempen ${esc(m.name)}"></button>
          <input type="range" min="0" max="100" data-pvol="${esc(m.uuid)}" aria-label="Volume ${esc(m.name)}">
          <span class="vol-val"></span>
        </div>
      </div>`).join('');
    wrap.querySelectorAll('[data-pvol]').forEach(el => bindSlider(el, v => {
      override('pvol:' + el.dataset.pvol, v);
      act(`player/${enc(el.dataset.pvol)}/volume`, { volume: v });
    }));
  }
  for (const m of g.members) {
    const row = wrap.querySelector(`[data-player="${CSS.escape(m.uuid)}"]`);
    if (!row) continue;
    setSlider(row.querySelector('input'), m.volume, 'pvol:' + m.uuid);
    row.querySelector('.vol-val').textContent = current('pvol:' + m.uuid, m.volume);
    const mu = current('pmute:' + m.uuid, m.mute);
    const btn = row.querySelector('[data-pmute]');
    btn.innerHTML = mu ? ICON.muted : ICON.vol;
    btn.classList.toggle('on', !!mu);
    btn.dataset.muted = mu ? '1' : '';
  }
}

function renderGrouping(g) {
  const all = groups.filter(x => !x.virtual).flatMap(x => x.members.map(m => ({ ...m, groupId: x.id })))
    .sort((a, b) => a.name.localeCompare(b.name));
  $('#grouping-card').hidden = all.length < 2;
  if (all.length < 2) return;
  $('#grouping').innerHTML = all.map(p => {
    const inGroup = p.groupId === g.id;
    const isCoord = p.uuid === g.coordinator;
    return `<button class="chip ${inGroup ? 'on' : ''}" data-member="${esc(p.uuid)}" data-in="${inGroup ? 1 : ''}" ${isCoord && g.members.length > 1 ? 'title="Hoofdspeaker van deze groep"' : ''}>
      <span class="check">${inGroup ? '✓' : '+'}</span>${esc(p.name)}</button>`;
  }).join('');
}

function renderFavorites() {
  renderQuick();
  const el = $('#favorites');
  if (favorites === null) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  if (!favorites.length) { el.innerHTML = '<p class="muted">Geen Sonos-favorieten gevonden. Voeg ze toe in de Sonos-app.</p>'; return; }
  el.innerHTML = favorites.map(f => `
    <div class="fav" data-fav="${esc(f.id)}" role="button" tabindex="0" title="Afspelen: ${esc(f.title)}">
      <div class="fav-art">${f.art ? `<img src="${esc(f.art)}" alt="" loading="lazy">` : ICON.note}</div>
      <div class="fav-title">${esc(f.title)}</div>
      <div class="fav-desc">${esc(f.description)}</div>
      <button class="fav-more" data-fav-more="${esc(f.id)}" aria-label="Meer opties voor ${esc(f.title)}" aria-haspopup="menu">${ICON.more}</button>
    </div>`).join('');
}

// --- wachtrij
function renderQueue() {
  const el = $('#queue');
  if (!queue || queue.group !== selected) { el.innerHTML = '<p class="muted">Laden…</p>'; $('#queue-count').textContent = ''; return; }
  if (queue.error) { el.innerHTML = `<p class="muted">${esc(queue.error)}</p>`; return; }
  $('#queue-count').textContent = queue.total ? `${queue.total} ${queue.total === 1 ? 'nummer' : 'nummers'}` : '';
  $('#queue-clear').hidden = !queue.total;
  $('#queue-save').hidden = !queue.total;
  if (!queue.items.length) {
    el.innerHTML = '<p class="muted">De wachtrij is leeg. Start een playlist of album via je favorieten.</p>';
    return;
  }
  el.innerHTML = queue.items.map(t => `
    <div class="q-row" data-n="${t.n}" role="button" tabindex="0" title="Afspelen of slepen om te verplaatsen" draggable="true">
      <span class="q-n">${t.n}</span>
      <div class="q-art">${t.art ? `<img src="${esc(t.art)}" alt="" loading="lazy">` : ICON.note}</div>
      <div class="q-text"><div class="q-title">${esc(t.title)}</div><div class="q-sub">${esc([t.artist, t.album].filter(Boolean).join(' · '))}</div></div>
      <button class="icon-btn small q-del" data-del="${t.n}" title="Uit wachtrij verwijderen" aria-label="Verwijderen">${ICON.trash}</button>
    </div>`).join('') + (queue.total > queue.items.length ? `<p class="muted">… en nog ${queue.total - queue.items.length} nummers</p>` : '');
  renderQueueHighlight(currentGroup());
}

function renderQueueHighlight(g) {
  const n = g && g.queueActive ? g.track.number : -1;
  document.querySelectorAll('.q-row').forEach(r => {
    const on = +r.dataset.n === n;
    r.classList.toggle('current', on);
    r.querySelector('.q-n').innerHTML = on && isPlaying(g) ? '<span class="eq-anim"><i></i><i></i><i></i></span>' : r.dataset.n;
  });
}

// --- klank
function renderEqRooms(g) {
  const sel = $('#eq-room');
  sel.hidden = g.members.length < 2;
  const sig = g.members.map(m => m.uuid).join(',');
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.innerHTML = g.members.map(m => `<option value="${esc(m.uuid)}">${esc(m.name)}</option>`).join('');
  }
  if (eqRoom && g.members.some(m => m.uuid === eqRoom)) sel.value = eqRoom;
}

function renderEq(eq) {
  const toggle = (key, label, hint, on) => `
    <label class="switch-row compact"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span>
      <input type="checkbox" class="switch" data-eq="${key}" ${on ? 'checked' : ''}></label>`;
  $('#eq').innerHTML = `
    <div class="eq-row"><span>Lage tonen</span><input type="range" min="-10" max="10" step="1" data-eq="bass" aria-label="Lage tonen"><span class="vol-val"></span></div>
    <div class="eq-row"><span>Hoge tonen</span><input type="range" min="-10" max="10" step="1" data-eq="treble" aria-label="Hoge tonen"><span class="vol-val"></span></div>
    ${toggle('loudness', 'Loudness', 'Meer laag en hoog bij zacht volume', eq.loudness)}
    ${eq.nightMode !== null ? toggle('nightMode', 'Nachtmodus', 'Harde geluiden zachter', eq.nightMode) : ''}
    ${eq.speech !== null ? toggle('speech', 'Spraakverbetering', 'Dialogen beter verstaanbaar', eq.speech) : ''}
    <button class="link-btn eq-reset" type="button">Lage en hoge tonen op 0 zetten</button>`;
  for (const k of ['bass', 'treble']) {
    const el = $(`#eq input[data-eq="${k}"]`);
    el.value = eq[k];
    el.style.setProperty('--fill', fillOf(el, eq[k]));
    el.nextElementSibling.textContent = fmtEq(eq[k]);
    bindSlider(el, v => act(`player/${enc(eqRoom)}/eq`, { [k]: v }), fmtEq);
  }
}
const fmtEq = v => (v > 0 ? '+' : '') + v;

// --- wekkers
function renderAlarms() {
  const el = $('#alarms');
  if (alarms === null) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  if (alarms.error) { el.innerHTML = `<p class="muted">${esc(alarms.error)}</p>`; return; }
  if (!alarms.length) { el.innerHTML = '<p class="muted">Nog geen wekkers. Maak er een met "nieuwe wekker".</p>'; return; }
  el.innerHTML = alarms.map(a => `
    <div class="alarm ${a.enabled ? '' : 'off'}" data-alarm-edit="${esc(a.id)}" title="Wekker bewerken">
      <div class="alarm-time">${esc(a.time)}</div>
      <div class="alarm-text">
        <div>${esc(a.days)} · ${esc(a.room)}</div>
        <div class="muted">${esc(a.source)} · volume ${a.volume}</div>
      </div>
      <button class="icon-btn small" data-alarm-edit="${esc(a.id)}" aria-label="Wekker ${esc(a.time)} bewerken">${ICON.edit}</button>
      <input type="checkbox" class="switch" data-alarm="${esc(a.id)}" ${a.enabled ? 'checked' : ''} aria-label="Wekker ${esc(a.time)} aan/uit">
    </div>`).join('');
}

function render() {
  if (!groups.length) {
    $('#rooms').innerHTML = '';
    $('#player').hidden = true;
    $('#empty').hidden = false;
    $('#empty').textContent = 'Geen Sonos-speakers gevonden. Controleer of deze pc op hetzelfde netwerk zit.';
    return;
  }
  const g = currentGroup();
  renderRooms();
  renderPlayer(g);
  renderAllRooms();
  maybeLoadRecent();
  const roomSig = allRooms().map(m => m.uuid + m.name).join();
  if (Array.isArray(scenes) && roomSig !== render.roomSig) { render.roomSig = roomSig; renderScenes(); }
}

function tick() {
  const el = $('#progress');
  const pos = Math.min(prog.dur || Infinity, prog.pos + (prog.playing ? (Date.now() - prog.at) / 1000 : 0));
  $('#pos').textContent = fmt(pos);
  $('#dur').textContent = prog.dur ? fmt(prog.dur) : 'Live';
  el.max = prog.dur || 1;
  el.disabled = !prog.dur;
  if (!dragging.has(el)) {
    el.value = prog.dur ? pos : 0;
    el.style.setProperty('--fill', (prog.dur ? (pos / prog.dur) * 100 : 0) + '%');
  }
  // slaaptimer aftellen
  const left = Math.max(0, sleepInfo.sec - (Date.now() - sleepInfo.at) / 1000);
  const badge = $('#sleep-badge');
  badge.hidden = !left;
  badge.textContent = left >= 3600 ? `${Math.floor(left / 3600)}u${String(Math.ceil((left % 3600) / 60)).padStart(2, '0')}` : `${Math.ceil(left / 60)}m`;
  $('#sleep').classList.toggle('on', !!left);
  $('#sleep').title = left ? `Slaaptimer: stopt over ${fmt(left)}` : 'Slaaptimer';
  $('#sleep-off').hidden = !left;
  lyricsTick();
}
setInterval(tick, 500);

// ------------------------------------------------------------------ Slider-gedrag
// Tijdens slepen live versturen, maar maximaal ~6x per seconde.
function bindSlider(el, onValue, label = v => v) {
  let timer = null, last = null;
  const flush = () => { timer = null; if (last !== null) { onValue(last); last = null; } };
  const start = () => dragging.add(el);
  const end = () => setTimeout(() => dragging.delete(el), 300);
  el.addEventListener('pointerdown', start);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('input', () => {
    el.style.setProperty('--fill', fillOf(el, +el.value));
    last = +el.value;
    if (el.nextElementSibling && el.nextElementSibling.classList.contains('vol-val')) el.nextElementSibling.textContent = label(+el.value);
    if (!timer) timer = setTimeout(flush, 160);
  });
  el.addEventListener('change', () => { clearTimeout(timer); timer = null; last = +el.value; flush(); end(); });
}

// ------------------------------------------------------------------ Events
function togglePlay(g) {
  const playing = isPlaying(g);
  override('play:' + g.id, !playing, 2000);
  if (g.id === selected) renderPlayer(g);
  act(`group/${enc(g.id)}/${playing ? 'pause' : 'play'}`);
}

$('#rooms').addEventListener('click', e => {
  const quick = e.target.closest('[data-quick]');
  if (quick) {
    const g = groups.find(x => x.id === quick.dataset.quick);
    if (g) togglePlay(g);
    return;
  }
  const room = e.target.closest('[data-group]');
  if (room) { select(room.dataset.group); render(); }
});
$('#rooms').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-group]')) { e.preventDefault(); e.target.click(); }
});

$('#playpause').addEventListener('click', () => { const g = currentGroup(); if (g) togglePlay(g); });
$('#next').addEventListener('click', () => act(`group/${enc(selected)}/next`));
$('#prev').addEventListener('click', () => act(`group/${enc(selected)}/previous`));
$('#shuffle').addEventListener('click', () => {
  const g = currentGroup();
  const v = !current('shuffle:' + g.id, g.shuffle);
  override('shuffle:' + g.id, v);
  renderPlayer(g);
  act(`group/${enc(g.id)}/playmode`, { shuffle: v });
});
$('#repeat').addEventListener('click', () => {
  const g = currentGroup();
  const order = ['none', 'all', 'one'];
  const v = order[(order.indexOf(current('repeat:' + g.id, g.repeat)) + 1) % 3];
  override('repeat:' + g.id, v);
  renderPlayer(g);
  act(`group/${enc(g.id)}/playmode`, { repeat: v });
});
$('#mute').addEventListener('click', () => {
  const g = currentGroup();
  const v = !current('gmute:' + g.id, g.mute);
  override('gmute:' + g.id, v);
  renderPlayer(g);
  act(`group/${enc(g.id)}/mute`, { mute: v });
});

// slaaptimer
$('#sleep').addEventListener('click', e => {
  e.stopPropagation();
  $('#sleep-menu').hidden = !$('#sleep-menu').hidden;
});
$('#sleep-menu').addEventListener('click', e => {
  const b = e.target.closest('[data-min]');
  if (!b) return;
  const min = +b.dataset.min;
  $('#sleep-menu').hidden = true;
  override('sleep:' + selected, min * 60, 3000);
  sleepInfo = { sec: min * 60, at: Date.now() };
  tick();
  act(`group/${enc(selected)}/sleep`, { minutes: min });
  toast(min ? `Muziek stopt over ${b.textContent}` : 'Slaaptimer uitgezet');
});
document.addEventListener('click', e => { if (!e.target.closest('.sleep-wrap')) $('#sleep-menu').hidden = true; });

bindSlider($('#volume'), v => {
  override('gvol:' + selected, v);
  act(`group/${enc(selected)}/volume`, { volume: v });
});
bindSlider($('#progress'), v => act(`group/${enc(selected)}/seek`, { position: v }));

$('#members').addEventListener('click', e => {
  const b = e.target.closest('[data-pmute]');
  if (!b) return;
  const v = !b.dataset.muted;
  override('pmute:' + b.dataset.pmute, v);
  act(`player/${enc(b.dataset.pmute)}/mute`, { mute: v });
  b.dataset.muted = v ? '1' : '';
  b.innerHTML = v ? ICON.muted : ICON.vol;
  b.classList.toggle('on', v);
});

$('#grouping').addEventListener('click', e => {
  const b = e.target.closest('[data-member]');
  if (!b) return;
  const g = currentGroup();
  const uuid = b.dataset.member;
  b.disabled = true;
  if (b.dataset.in) {
    if (g.members.length < 2) { b.disabled = false; return toast('Een groep moet minstens één kamer hebben.'); }
    act(`player/${enc(uuid)}/leave`);
  } else {
    act(`player/${enc(uuid)}/join`, { coordinator: g.coordinator });
  }
});

function playFavorite(id, mode = 'replace') {
  if (mode === 'replace') noteFavUse(id);
  const b = $(`#favorites [data-fav="${CSS.escape(id)}"]`);
  if (b) b.classList.add('loading');
  api(`group/${enc(selected)}/favorite`, { id, mode })
    .then(() => { if (mode === 'next') toast('Wordt hierna afgespeeld'); if (mode === 'add') toast('Achteraan de wachtrij gezet'); })
    .catch(err => toast(err.message))
    .finally(() => { if (b) b.classList.remove('loading'); loadQueue(); if (!sseOk) poll(); });
}
$('#favorites').addEventListener('click', e => {
  const more = e.target.closest('[data-fav-more]');
  if (more) {
    e.stopPropagation();
    const f = (favorites || []).find(x => x.id === more.dataset.favMore);
    if (!f) return;
    openMenu(more, [
      { label: 'Nu afspelen', run: () => playFavorite(f.id) },
      { label: quickPins.includes(f.id) ? 'Losmaken uit snelknoppen' : 'Vastzetten in snelknoppen', run: () => toggleQuickPin(f.id) },
      ...(f.queueable ? [
        { label: 'Als volgende afspelen', run: () => playFavorite(f.id, 'next') },
        { label: 'Achteraan de wachtrij', run: () => playFavorite(f.id, 'add') },
      ] : []),
      '-',
      { label: 'Verwijderen uit favorieten', danger: true, run: async () => {
        if (!confirm(`"${f.title}" verwijderen uit je Sonos-favorieten? Dit geldt voor alle Sonos-apps.`)) return;
        try { await api(`favorites/${enc(f.id)}/delete`, {}); toast('Favoriet verwijderd'); loadFavorites(); } catch (err) { toast(err.message); }
      } },
    ]);
    return;
  }
  const b = e.target.closest('[data-fav]');
  if (b) playFavorite(b.dataset.fav);
});
$('#favorites').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-fav]')) { e.preventDefault(); playFavorite(e.target.dataset.fav); }
});
$('#fav-refresh').addEventListener('click', () => { favorites = null; renderFavorites(); loadFavorites(); });

// wachtrij
$('#queue').addEventListener('click', async e => {
  const del = e.target.closest('[data-del]');
  if (del) {
    e.stopPropagation();
    del.closest('.q-row').classList.add('removing');
    await act(`group/${enc(selected)}/queue-remove`, { n: +del.dataset.del });
    loadQueue();
    return;
  }
  const row = e.target.closest('.q-row');
  if (row) act(`group/${enc(selected)}/queue-play`, { n: +row.dataset.n });
});
$('#queue').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.q-row')) { e.preventDefault(); e.target.click(); }
});
// slepen om te verplaatsen
let dragN = null;
$('#queue').addEventListener('dragstart', e => {
  const row = e.target.closest('.q-row');
  if (!row) return;
  dragN = +row.dataset.n;
  row.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragN));
});
const clearDrop = () => document.querySelectorAll('.drop-before, .drop-after').forEach(r => r.classList.remove('drop-before', 'drop-after'));
$('#queue').addEventListener('dragover', e => {
  const row = e.target.closest('.q-row');
  if (!row || dragN === null) return;
  e.preventDefault();
  clearDrop();
  const r = row.getBoundingClientRect();
  row.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
});
$('#queue').addEventListener('dragleave', e => { if (!e.currentTarget.contains(e.relatedTarget)) clearDrop(); });
$('#queue').addEventListener('dragend', () => {
  clearDrop();
  document.querySelectorAll('.q-row.dragging').forEach(r => r.classList.remove('dragging'));
  dragN = null;
});
$('#queue').addEventListener('drop', async e => {
  const row = e.target.closest('.q-row');
  if (!row || dragN === null) return;
  e.preventDefault();
  const n = +row.dataset.n;
  const after = row.classList.contains('drop-after');
  clearDrop();
  const from = dragN;
  dragN = null;
  // doelpositie na het verplaatsen
  let to = after ? n + 1 : n;
  if (to > from) to -= 1;
  if (to === from) return;
  // meteen in de lijst tonen, daarna de echte stand ophalen
  const items = queue.items.slice();
  const i = items.findIndex(t => t.n === from), j = items.findIndex(t => t.n === to);
  if (i >= 0 && j >= 0) {
    const [it] = items.splice(i, 1);
    items.splice(j, 0, it);
    queue.items = items.map((t, k) => ({ ...t, n: queue.items[0].n + k }));
    renderQueue();
  }
  await act(`group/${enc(selected)}/queue-move`, { from, to });
  loadQueue();
});
$('#queue-save').addEventListener('click', async () => {
  const title = await ask('Wachtrij opslaan als Sonos-playlist', '', 'Naam van de playlist');
  if (!title) return;
  try {
    await api(`group/${enc(selected)}/queue-save`, { title });
    toast(`Opgeslagen als playlist "${title}"`);
  } catch (err) { toast(err.message); }
});
$('#queue-clear').addEventListener('click', async () => {
  if (!confirm('De hele wachtrij wissen?')) return;
  await act(`group/${enc(selected)}/queue-clear`);
  loadQueue();
});

// klank
$('#eq-room').addEventListener('change', e => { eqRoom = e.target.value; loadEq(); });
$('#eq').addEventListener('change', e => {
  const t = e.target;
  if (t.matches('input[type=checkbox][data-eq]')) act(`player/${enc(eqRoom)}/eq`, { [t.dataset.eq]: t.checked });
});
$('#eq').addEventListener('click', async e => {
  if (!e.target.closest('.eq-reset')) return;
  await act(`player/${enc(eqRoom)}/eq`, { bass: 0, treble: 0 });
  loadEq();
});

// wekkers
$('#alarms').addEventListener('click', e => {
  if (e.target.closest('input')) return;
  const row = e.target.closest('[data-alarm-edit]');
  if (row) openAlarm(alarms.find(a => a.id === row.dataset.alarmEdit));
});
$('#alarm-new').addEventListener('click', () => openAlarm(null));
$('#alarms').addEventListener('change', async e => {
  const t = e.target;
  if (!t.matches('[data-alarm]')) return;
  t.closest('.alarm').classList.toggle('off', !t.checked);
  try {
    await api(`alarms/${enc(t.dataset.alarm)}`, { enabled: t.checked });
  } catch (err) {
    toast(err.message);
    t.checked = !t.checked;
    t.closest('.alarm').classList.toggle('off', !t.checked);
  }
});

// systeeminformatie
async function loadSysinfo() {
  const body = $('#sysinfo-body');
  body.innerHTML = '<p class="muted">Gegevens ophalen bij de speakers…</p>';
  try {
    const list = await api('sysinfo');
    if (!list.length) { body.innerHTML = '<p class="muted">Geen speakers gevonden.</p>'; return; }
    const row = (k, v) => (v === null || v === undefined || v === '' ? '' : `<dt>${k}</dt><dd>${esc(v)}</dd>`);
    body.innerHTML = list.map(i => `
      <section class="sys">
        <h3>${esc(i.room)} <span class="muted">${esc(i.model || '')}</span></h3>
        ${i.error ? `<p class="muted">${esc(i.error)}</p>` : `
        <dl>
          ${row('Sonos-versie', [i.version, i.generation].filter(Boolean).join(' · '))}
          ${row('Software', [i.software, i.softwareDate && `(${i.softwareDate})`].filter(Boolean).join(' '))}
          ${row('Hardware', i.hardware)}
          ${row('Verbinding', [i.connection, i.wifiBand, i.wifiChannel && `kanaal ${i.wifiChannel}`].filter(Boolean).join(' · '))}
          ${row('Ruisvloer', i.noiseFloor !== null ? `${i.noiseFloor} dBm` : null)}
          ${row('SonosNet', i.sonosNet)}
          ${row('IP-adres', i.ip)}
          ${row('MAC-adres', i.mac)}
          ${row('Serienummer', i.serial)}
          ${row('Dataverkeer', i.received && `${i.received} ontvangen · ${i.sent} verzonden`)}
        </dl>
        <a href="${esc(i.supportUrl)}" target="_blank" rel="noopener" class="link-btn">Volledige diagnosepagina openen</a>`}
      </section>`).join('');
  } catch (e) {
    body.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
$('#info-btn').innerHTML = ICON.info;
$('#info-btn').addEventListener('click', () => { $('#sysinfo').showModal(); loadSysinfo(); });
$('#sysinfo-refresh').addEventListener('click', loadSysinfo);

$('#rescan').innerHTML = ICON.refresh;
$('#rescan').addEventListener('click', async () => {
  const b = $('#rescan');
  b.classList.add('spin');
  try {
    const r = await api('rescan', {});
    toast(`${r.speakers} speaker(s) gevonden`);
    favorites = null;
    loadFavorites();
    loadAlarms();
  } catch (err) { toast(err.message); }
  b.classList.remove('spin');
  poll();
});

// Sneltoetsen: spatie = play/pauze, pijltjes = volume
document.addEventListener('keydown', e => {
  if (e.target.matches('input, textarea, button, select, [role=button]') && (e.key === ' ' || e.key === 'Enter')) return;
  if (document.querySelector('dialog[open]')) return;
  const g = currentGroup();
  if (!g) return;
  if (e.key === ' ') { e.preventDefault(); togglePlay(g); }
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.target.matches('input, select')) {
    e.preventDefault();
    const v = Math.max(0, Math.min(100, current('gvol:' + g.id, g.volume) + (e.key === 'ArrowUp' ? 2 : -2)));
    override('gvol:' + g.id, v);
    renderPlayer(g);
    act(`group/${enc(g.id)}/volume`, { volume: v });
  }
});

// Iconen voor statische knoppen
$('#prev').innerHTML = ICON.prev;
$('#next').innerHTML = ICON.next;
$('#shuffle').innerHTML = ICON.shuffle;
$('#sleep').innerHTML = ICON.moon;
$('#browse-btn').innerHTML = ICON.folder + 'Bladeren';
$('#lyrics-btn').innerHTML = ICON.lyrics + 'Songtekst';
$('#video-btn').innerHTML = ICON.video + 'Videoclip';
$('#lf-close').innerHTML = ICON.close;
$('#lf-mode').innerHTML = ICON.lyrics;
$('#radio-btn').innerHTML = ICON.radio + 'Radio zoeken';
$('#pc-btn').innerHTML = ICON.pc + 'Pc-geluid';
$('#browse-back').innerHTML = ICON.back;

// ------------------------------------------------------------------ Songtekst, videoclip en artiestinfo
// Songteksten komen van LRCLIB (via de server). Met tijden per regel loopt de tekst mee
// met het nummer; bij radio of zonder tijden staat de gewone tekst er.
// Weergaven: onder de speler (kaart), op de hoes, of volledig scherm; plus optioneel
// de huidige regel in de mini-speler.
let lyricsOn = localStorage.getItem('sonos.lyrics') === '1';
let lyricsMode = localStorage.getItem('sonos.lyricsMode') || 'card';
let lyricsMini = localStorage.getItem('sonos.lyricsMini') === '1';
let lyricsKey = null;
let lyrics = null;        // { found, synced, plain, ... } of { loading } of { error }
let lyricsLine = -1;
let lyricsUserScroll = 0;
const trackInfo = g => (g && !g.empty && !g.error && ['music', 'radio'].includes(g.source) && g.track.title && g.track.artist ? g.track : null);
const lyricsEl = () => (lyricsMode === 'art' ? $('#art-lyrics') : lyricsMode === 'full' ? $('#full-lyrics') : $('#lyrics'));

// ------------------------------------------------------------------ Radio-weergave
// Vier weergaven (instelling "Weergave bij radio"): a = hoes met zenderstempel, b = zender bovenaan met
// eerder gedraaid, c = zender centraal, d = gestapelde kaarten.
let radioLayout = localStorage.getItem('sonos.radioLayout') || 'a';
let radioFlip = false;
let radioFlipTimer = null;
let radioHistSig = '';
const RADIO_LAYOUTS = ['a', 'b', 'c', 'd'];

function setImg(el, src) {
  if (!src) { el.removeAttribute('src'); return; }
  if (el.getAttribute('src') !== src) el.src = src;
}

function renderRadio(g) {
  const now = document.querySelector('.now');
  const r = !g.error && g.source === 'radio' && g.radio ? g.radio : null;
  for (const l of RADIO_LAYOUTS) now.classList.toggle('radio-' + l, !!r && radioLayout === l);
  now.classList.toggle('radio', !!r);
  now.classList.toggle('has-cover', !!(r && r.cover));
  const L = r ? radioLayout : '';
  const cover = !!(r && r.cover);

  // stempel op de hoes (a), alleen als er een echte hoes is
  const badge = $('#station-badge');
  badge.hidden = !(L === 'a' && cover && r.stationArt);
  if (!badge.hidden) setImg(badge.querySelector('img'), r.stationArt);

  // regel met de zender boven de titel (a, b en d)
  const row = $('#station-row');
  row.hidden = !r;
  if (!row.hidden) {
    // zonder nummerinfo staat de zender al als titel
    const onlyStation = norm(g.track.title) === norm(r.station);
    $('#station-name').textContent = onlyStation ? 'Live' : L === 'b' ? `${r.station} · live` : `Live · ${r.station}`;
    setImg($('#station-logo'), r.stationArt);
    $('#station-logo').hidden = L !== 'b' || !r.stationArt;
  }

  // c: groot zenderlogo, hoesje klein naast de titel
  const thumb = $('#song-thumb');
  thumb.hidden = !(L === 'c' && cover);
  if (!thumb.hidden) setImg(thumb, g.track.art);
  const bg = $('#radio-bg');
  bg.hidden = L !== 'c';
  if (L === 'c') bg.style.backgroundImage = r.stationArt ? `url("${r.stationArt.replace(/"/g, '%22')}")` : '';

  // d: zender en hoes als twee kaarten die om de beurt voor komen
  const st = $('#art-station');
  st.hidden = !(L === 'd' && cover && r.stationArt);
  if (!st.hidden) setImg(st, r.stationArt);
  now.classList.toggle('flip', L === 'd' && radioFlip);
  if (L === 'd' && cover && !radioFlipTimer) radioFlipTimer = setInterval(() => { radioFlip = !radioFlip; document.querySelector('.now').classList.toggle('flip', radioFlip); }, 10000);
  if ((L !== 'd' || !cover) && radioFlipTimer) { clearInterval(radioFlipTimer); radioFlipTimer = null; radioFlip = false; }

  // b: eerder gedraaid
  const hist = $('#radio-history');
  const items = L === 'b' ? (r.history || []) : [];
  hist.hidden = !items.length;
  const sig = JSON.stringify(items);
  if (sig !== radioHistSig) {
    radioHistSig = sig;
    hist.innerHTML = items.length ? `<div class="rh-title">Eerder gedraaid op ${esc(r.station)}</div><div class="rh-list">${items.map(x => `
      <button class="rh-item" type="button" data-artist="${esc(x.artist)}" data-title="${esc(x.title)}" title="Opties">
        <span class="rh-art">${x.art ? `<img src="${esc(x.art)}" alt="" loading="lazy">` : ICON.radio || ''}</span>
        <span class="rh-text"><span class="rh-t">${esc(x.title)}</span><span class="rh-a">${esc(x.artist)}</span></span>
        <span class="rh-time">${new Date(x.at).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}</span>
      </button>`).join('')}</div>` : '';
  }
}
$('#radio-history').addEventListener('click', e => {
  const b = e.target.closest('.rh-item');
  if (b && b.dataset.artist) songMenu(b, { artist: b.dataset.artist, title: b.dataset.title || '' });
});
for (const id of ['#art-station', '#art']) {
  $(id).addEventListener('click', () => {
    if (!document.querySelector('.now.radio-d.has-cover')) return;
    radioFlip = !radioFlip;
    document.querySelector('.now').classList.toggle('flip', radioFlip);
  });
}
function setRadioLayout(v) {
  if (!RADIO_LAYOUTS.includes(v)) return;
  radioLayout = v;
  localStorage.setItem('sonos.radioLayout', v);
  const g = currentGroup();
  if (g) renderPlayer(g);
}

// ------------------------------------------------------------------ Achtergrond van de speler
// "cover": levende hoes, gemaakt van de kleuren van de albumhoes. "clip": een stukje van 10 s uit de officiële
// videoclip speelt zonder geluid in een lus; zonder clip valt het terug op de levende hoes. "off": niets.
let playerBg = localStorage.getItem('sonos.playerBg') || 'cover';
let bgArt = null;
let bgClipKey = null;   // artiest|titel waarvoor de clip is gezocht
let bgClipId = null;    // gevonden YouTube-id
let bgClipWin = null;   // contentWindow van de clip
let bgClipPlaying = null;
const BG_LOOP = 10;

function setPlayerBg(v) {
  if (!['cover', 'clip', 'off'].includes(v)) return;
  playerBg = v;
  localStorage.setItem('sonos.playerBg', v);
  const g = currentGroup();
  if (g) renderPlayerBg(g);
}
function bgCmd(func, args = []) {
  if (bgClipWin) bgClipWin.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
}
function renderPlayerBg(g) {
  const box = $('#player-bg');
  const t = !g.error && !g.empty ? trackInfo(g) : null;
  const radioC = g.source === 'radio' && g.radio && radioLayout === 'c';
  const art = !g.error && g.track && g.track.art;
  const mode = playerBg === 'off' || radioC || !art ? 'off' : playerBg;
  const playing = isPlaying(g);
  box.classList.toggle('paused', !playing);

  // levende hoes
  if (art !== bgArt) {
    bgArt = art;
    box.querySelector('.pb-cover').style.setProperty('--bg-art', art ? `url("${String(art).replace(/"/g, '%22')}")` : 'none');
  }

  // clip-loop: zoeken bij een nieuw nummer, niet als de videoclip zelf al open staat
  const wantClip = mode === 'clip' && !videoOn && t;
  const key = wantClip ? `${t.artist}|${t.title}` : null;
  if (key !== bgClipKey) {
    bgClipKey = key;
    bgClipId = null;
    bgClipWin = null;
    bgClipPlaying = null;
    box.querySelector('.pb-clip').innerHTML = '';
    if (key) {
      api(`video?${new URLSearchParams({ artist: t.artist, title: t.title })}`).then(r => {
        if (bgClipKey !== key || !r.found) return;
        bgClipId = r.id;
        startBgClip(key);
      }).catch(() => { });
    }
  }
  const showClip = !!(wantClip && bgClipId);
  box.dataset.mode = mode === 'off' ? 'off' : showClip ? 'clip' : 'cover';
  if (showClip && playing !== bgClipPlaying) { bgClipPlaying = playing; bgCmd(playing ? 'playVideo' : 'pauseVideo'); }
}
function startBgClip(key) {
  const holder = $('#player-bg .pb-clip');
  // ergens in het nummer beginnen waar meestal iets gebeurt (na de intro)
  const start = 45;
  const q = new URLSearchParams({ autoplay: '1', mute: '1', controls: '0', start: String(start), playsinline: '1', rel: '0', modestbranding: '1', disablekb: '1', cc_load_policy: '0', iv_load_policy: '3', enablejsapi: '1', origin: location.origin });
  holder.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(bgClipId)}?${q}" title="" tabindex="-1" allow="autoplay; encrypted-media"></iframe>`;
  const f = holder.querySelector('iframe');
  f.addEventListener('load', () => {
    if (bgClipKey !== key) return;
    bgClipWin = f.contentWindow;
    bgClipStart = start;
    const hello = () => bgClipWin && bgClipWin.postMessage(JSON.stringify({ event: 'listening', id: 2, channel: 'widget' }), '*');
    hello();
    setTimeout(hello, 1000);
    bgClipPlaying = null;
    setTimeout(() => { const g = currentGroup(); if (g) renderPlayerBg(g); }, 1200);
  });
  renderPlayerBg(currentGroup());
}
let bgClipStart = 45;
// lus: terug naar het begin van het stukje na 10 seconden (of als de clip korter is dan het startpunt)
window.addEventListener('message', e => {
  if (!bgClipWin || e.source !== bgClipWin) return;
  let d; try { d = JSON.parse(e.data); } catch { return; }
  const info = d && d.info;
  if (!info) return;
  if (typeof info.duration === 'number' && info.duration > 0 && info.duration < bgClipStart + BG_LOOP) {
    bgClipStart = Math.max(0, Math.floor(info.duration / 3));
    bgCmd('seekTo', [bgClipStart, true]);
  }
  if (typeof info.currentTime === 'number' && info.currentTime >= bgClipStart + BG_LOOP) bgCmd('seekTo', [bgClipStart, true]);
  if (info.playerState === 0) { bgCmd('seekTo', [bgClipStart, true]); bgCmd('playVideo'); }
});

// ------------------------------------------------------------------ Feiten over het nummer
// Jaar, BPM en hitnoteringen (Nederlandse Top 40, Single Top 100, Ultratop 50, NPO Radio 2 Top 2000).
let songFacts = localStorage.getItem('sonos.songFacts') !== '0';
let statsKey = null;
let stats = null;
let statsOpen = false;
const nlDate = d => { try { return new Date(d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' }); } catch { return d; } };
const wk = n => `${n} ${n === 1 ? 'week' : 'weken'}`;

function loadStats(g) {
  const t = songFacts ? trackInfo(g) : null;
  const key = t ? `${t.artist}|${t.title}` : null;
  if (key === statsKey) return;
  statsKey = key;
  stats = null;
  renderStats(g);
  if (!key) return;
  api(`stats?${new URLSearchParams({ artist: t.artist, title: t.title })}`).then(r => {
    if (statsKey !== key) return;
    stats = r;
    renderStats(currentGroup());
  }).catch(() => { });
}
function renderStats(g) {
  const facts = $('#song-facts');
  const s = stats && stats.found ? stats : null;
  const c = (s && s.charts) || {};
  const chips = [];
  if (s && s.year) chips.push(`<span class="fact">${s.year}</span>`);
  if (c.top40) chips.push(`<span class="fact"><b>Top 40</b> #${c.top40.peak}${c.top40.weeks ? ` · ${c.top40.weeks} wk` : ''}</span>`);
  else if (c.top100) chips.push(`<span class="fact"><b>Top 100</b> #${c.top100.peak}${c.top100.weeks ? ` · ${c.top100.weeks} wk` : ''}</span>`);
  if (c.top2000) chips.push(`<span class="fact"><b>Top 2000</b> #${c.top2000.last} (${c.top2000.lastYear})</span>`);
  facts.hidden = !songFacts || !chips.length;
  facts.innerHTML = chips.length ? chips.join('') + `<button class="fact more" type="button">${ICON.chart} meer</button>` : '';
  facts.title = 'Meer over dit nummer';
  $('#stats-card').hidden = !(statsOpen && songFacts);
  if (!statsOpen) return;
  const t = trackInfo(g);
  $('#stats-sub').textContent = t ? `${t.title} — ${t.artist}` : '';
  const body = $('#stats-body');
  if (!t) { body.innerHTML = '<p class="muted">Geen nummer.</p>'; return; }
  if (!stats) { body.innerHTML = '<p class="muted">Feiten opzoeken…</p>'; return; }
  if (!s) { body.innerHTML = '<p class="muted">Geen gegevens gevonden over dit nummer.</p>'; return; }
  const tile = (label, value, sub = '') => `<div class="st-tile"><div class="st-label">${label}</div><div class="st-value">${value}</div>${sub ? `<div class="st-sub">${sub}</div>` : ''}</div>`;
  const chart = (name, x) => x ? tile(name, `#${x.peak}`, [x.weeks ? wk(x.weeks) : '', x.weeksAtPeak > 1 ? `${x.weeksAtPeak} weken op #${x.peak}` : '', x.entered ? `binnen op ${nlDate(x.entered)}` : ''].filter(Boolean).join('<br>')) : '';
  const tiles = [
    s.year ? tile('Uitgebracht', s.year) : '',
    s.bpm ? tile('Tempo', `${s.bpm}`, 'BPM') : '',
    chart('Nederlandse Top 40', c.top40) || tile('Nederlandse Top 40', '–', 'geen notering bekend'),
    chart('Single Top 100', c.top100),
    chart('Vlaamse Ultratop 50', c.ultratop),
    c.top2000 ? tile('NPO Radio 2 Top 2000', `#${c.top2000.last}`, `in ${c.top2000.lastYear}<br>hoogste: #${c.top2000.best} (${c.top2000.bestYear})<br>${c.top2000.years}× genoteerd`) : '',
  ].filter(Boolean).join('');
  body.innerHTML = `<div class="st-grid">${tiles}</div>${c.top2000 ? top2000Chart(c.top2000) : ''}
    <p class="lyrics-credit">Bronnen: ${s.wiki ? `<a href="${esc(s.wiki)}" target="_blank" rel="noopener">Wikipedia</a>` : 'Wikipedia'}, Wikidata, MusicBrainz en Deezer. Noteringen zoals ze op Wikipedia staan; niet elk nummer staat erin.</p>`;
}
// Top 2000 door de jaren heen: hoger in de lijst = hoger in de grafiek
function top2000Chart(t) {
  const L = t.list, W = 640, H = 120, P = 22;
  const vals = L.filter(x => x.pos).map(x => x.pos);
  const lo = Math.max(...vals), hi = Math.min(...vals);
  const x = i => P + (i * (W - 2 * P)) / Math.max(1, L.length - 1);
  const y = p => (lo === hi ? H / 2 : P / 2 + ((p - hi) * (H - P * 1.5)) / (lo - hi));
  let path = '', pen = false;
  L.forEach((e, i) => { if (e.pos) { path += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(e.pos).toFixed(1)}`; pen = true; } else pen = false; });
  const dots = L.map((e, i) => e.pos ? `<circle cx="${x(i).toFixed(1)}" cy="${y(e.pos).toFixed(1)}" r="3"><title>${e.year}: #${e.pos}</title></circle>` : '').join('');
  const labels = L.map((e, i) => (i % 3 === 0 || i === L.length - 1) ? `<text x="${x(i).toFixed(1)}" y="${H + 12}" text-anchor="middle">'${String(e.year).slice(2)}</text>` : '').join('');
  return `<div class="st-chart"><div class="st-label">Top 2000 per jaar <span class="muted">(hoogste #${hi}, laagste #${lo})</span></div>
    <svg viewBox="0 0 ${W} ${H + 16}" role="img" aria-label="Top 2000-noteringen per jaar"><path d="${path}"/>${dots}${labels}</svg></div>`;
}
$('#song-facts').addEventListener('click', () => { statsOpen = true; renderStats(currentGroup()); $('#stats-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
$('#stats-close').addEventListener('click', () => { statsOpen = false; renderStats(currentGroup()); });
function setSongFacts(on) {
  songFacts = on;
  localStorage.setItem('sonos.songFacts', on ? '1' : '0');
  statsKey = null;
  if (!on) statsOpen = false;
  const g = currentGroup();
  if (g) loadStats(g);
}
document.querySelectorAll('[data-local-bool]').forEach(el => {
  el.checked = localStorage.getItem('sonos.' + el.dataset.localBool) !== '0';
  el.addEventListener('change', () => {
    if (el.dataset.localBool === 'songFacts') setSongFacts(el.checked);
    if (el.dataset.localBool === 'pcRoom') setPcRoom(el.checked);
  });
});

// ------------------------------------------------------------------ Startscherm indelen
// Elke kaart kan in- en uitgeklapt worden; in de indeelmodus kun je kaarten verplaatsen en aan/uit zetten.
// Opgeslagen in localStorage 'sonos.home' = { order: [...], hidden: [...], collapsed: [...] }.
const HOME_DEFAULT = ['quick-card', 'video-card', 'stats-card', 'lyrics-card', 'members-card', 'grouping-card', 'queue-card', 'allrooms-card', 'recent-card', 'favs-card', 'spotify-card', 'listen-card', 'scenes-card', 'eq-card', 'alarms-card'];
// deze verschijnen alleen als je ze zelf opent; ze kunnen wel verplaatst, maar niet uitgezet worden
const HOME_ON_DEMAND = { 'video-card': 'verschijnt als je Videoclip aanzet', 'stats-card': 'verschijnt als je op de feiten onder de titel klikt', 'lyrics-card': 'verschijnt als je de songtekst onder de speler zet' };
let home = (() => { try { return JSON.parse(localStorage.getItem('sonos.home')) || {}; } catch { return {}; } })();
home = { order: Array.isArray(home.order) ? home.order : [], hidden: Array.isArray(home.hidden) ? home.hidden : [], collapsed: Array.isArray(home.collapsed) ? home.collapsed : [] };
const saveHome = () => localStorage.setItem('sonos.home', JSON.stringify(home));
const homeCards = () => [...$('#panels').children].filter(c => c.classList.contains('card') && c.id);
const cardTitle = c => (c.querySelector('h2') ? [...c.querySelector('h2').childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim() : c.id);

function applyHome() {
  const panels = $('#panels');
  const order = [...home.order.filter(id => HOME_DEFAULT.includes(id)), ...HOME_DEFAULT.filter(id => !home.order.includes(id))];
  for (const id of order) { const c = document.getElementById(id); if (c) panels.appendChild(c); }
  for (const c of homeCards()) {
    c.classList.toggle('user-hidden', home.hidden.includes(c.id) && !HOME_ON_DEMAND[c.id]);
    c.classList.toggle('collapsed', home.collapsed.includes(c.id));
    const b = c.querySelector('.collapse-btn');
    if (b) { b.setAttribute('aria-expanded', String(!home.collapsed.includes(c.id))); b.title = home.collapsed.includes(c.id) ? 'Uitklappen' : 'Inklappen'; }
    const eye = c.querySelector('.ct-eye');
    if (eye) { const off = home.hidden.includes(c.id); eye.innerHTML = off ? ICON.eyeOff : ICON.eye; eye.title = off ? 'Kaart aanzetten' : 'Kaart uitzetten'; eye.setAttribute('aria-pressed', String(!off)); }
  }
}
function setupHome() {
  for (const c of homeCards()) {
    const h2 = c.querySelector('h2');
    if (!h2 || h2.querySelector('.collapse-btn')) continue;
    // inklapknop vóór de titel; klikken op de titel zelf klapt ook in/uit
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'collapse-btn'; b.innerHTML = ICON.chevron;
    b.setAttribute('aria-label', `${cardTitle(c)} in- of uitklappen`);
    h2.prepend(b);
    h2.addEventListener('click', e => {
      if (document.body.classList.contains('layout-edit')) return;
      if (e.target.closest('.h-actions, select, input, a, button:not(.collapse-btn)')) return;
      toggleCollapse(c.id);
    });
    // gereedschap voor de indeelmodus
    const tools = document.createElement('div');
    tools.className = 'card-tools';
    tools.innerHTML = `<span class="ct-grip" title="Slepen om te verplaatsen">${ICON.grip}</span>
      <button type="button" class="ct-up" title="Omhoog" aria-label="${cardTitle(c)} omhoog">${ICON.chevron}</button>
      <button type="button" class="ct-down" title="Omlaag" aria-label="${cardTitle(c)} omlaag">${ICON.chevron}</button>
      ${HOME_ON_DEMAND[c.id] ? `<span class="ct-note">${HOME_ON_DEMAND[c.id]}</span>` : `<button type="button" class="ct-eye" aria-label="${cardTitle(c)} aan of uit"></button>`}`;
    c.prepend(tools);
    tools.querySelector('.ct-up').addEventListener('click', () => moveCard(c.id, -1));
    tools.querySelector('.ct-down').addEventListener('click', () => moveCard(c.id, 1));
    const eye = tools.querySelector('.ct-eye');
    if (eye) eye.addEventListener('click', () => {
      home.hidden = home.hidden.includes(c.id) ? home.hidden.filter(x => x !== c.id) : [...home.hidden, c.id];
      saveHome(); applyHome();
    });
    // slepen
    c.addEventListener('dragstart', e => { if (!document.body.classList.contains('layout-edit')) return e.preventDefault(); c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.id); });
    c.addEventListener('dragend', () => { c.classList.remove('dragging'); homeCards().forEach(x => x.classList.remove('drop-before', 'drop-after')); });
    c.addEventListener('dragover', e => {
      if (!document.body.classList.contains('layout-edit')) return;
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const after = c.classList.contains('wide') ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2 || e.clientY > r.bottom - 10;
      homeCards().forEach(x => x.classList.remove('drop-before', 'drop-after'));
      c.classList.add(after ? 'drop-after' : 'drop-before');
    });
    c.addEventListener('drop', e => {
      e.preventDefault();
      const from = e.dataTransfer.getData('text/plain');
      const after = c.classList.contains('drop-after');
      if (!from || from === c.id) return;
      const ids = homeCards().map(x => x.id).filter(x => x !== from);
      ids.splice(ids.indexOf(c.id) + (after ? 1 : 0), 0, from);
      home.order = ids; saveHome(); applyHome();
    });
  }
  applyHome();
  $('#layout-btn').innerHTML = `${ICON.layout} Startscherm indelen`;
}
function toggleCollapse(id) {
  home.collapsed = home.collapsed.includes(id) ? home.collapsed.filter(x => x !== id) : [...home.collapsed, id];
  saveHome(); applyHome();
}
function moveCard(id, d) {
  const ids = homeCards().map(x => x.id);
  const i = ids.indexOf(id), j = i + d;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  home.order = ids; saveHome(); applyHome();
  document.getElementById(id).querySelector(d < 0 ? '.ct-up' : '.ct-down').focus();
}
function setLayoutEdit(on) {
  document.body.classList.toggle('layout-edit', on);
  $('#layout-bar').hidden = !on;
  homeCards().forEach(c => { c.draggable = on; });
  if (on) $('#layout-bar').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
setupHome();
$('#layout-btn').addEventListener('click', () => setLayoutEdit(true));
$('#layout-done').addEventListener('click', () => setLayoutEdit(false));
$('#layout-reset').addEventListener('click', () => { home = { order: [], hidden: [], collapsed: [] }; saveHome(); applyHome(); });
$('#layout-open').addEventListener('click', () => { $('#settings').close(); setLayoutEdit(true); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('layout-edit') && !document.querySelector('dialog[open]')) setLayoutEdit(false); });

// ------------------------------------------------------------------ Snelknoppen
// Vastgezette favorieten eerst, daarna wat je op dit apparaat het vaakst start (tot 6 tegels).
let quickPins = (() => { try { return JSON.parse(localStorage.getItem('sonos.quickPins')) || []; } catch { return []; } })();
let favUse = (() => { try { return JSON.parse(localStorage.getItem('sonos.favUse')) || {}; } catch { return {}; } })();
function noteFavUse(id) {
  favUse[id] = (favUse[id] || 0) + 1;
  localStorage.setItem('sonos.favUse', JSON.stringify(favUse));
  renderQuick();
}
function toggleQuickPin(id) {
  quickPins = quickPins.includes(id) ? quickPins.filter(x => x !== id) : [...quickPins, id];
  localStorage.setItem('sonos.quickPins', JSON.stringify(quickPins));
  renderQuick();
  toast(quickPins.includes(id) ? 'Vastgezet in de snelknoppen' : 'Losgemaakt uit de snelknoppen');
}
function renderQuick() {
  const card = $('#quick-card');
  if (!Array.isArray(favorites) || !favorites.length) { card.hidden = true; return; }
  const byId = new Map(favorites.map(f => [f.id, f]));
  const pinned = quickPins.map(id => byId.get(id)).filter(Boolean);
  const used = favorites.filter(f => !quickPins.includes(f.id) && favUse[f.id]).sort((a, b) => favUse[b.id] - favUse[a.id]);
  const rest = favorites.filter(f => !quickPins.includes(f.id) && !favUse[f.id]);
  const list = [...pinned, ...used, ...rest].slice(0, Math.max(6, pinned.length));
  const g = groups.find(x => x.id === selected);
  const now = g && g.radio ? norm(g.radio.station) : null;
  card.hidden = false;
  $('#quick').innerHTML = list.map(f => `<button class="qk ${now && norm(f.title) === now ? 'on' : ''}" type="button" data-qk="${esc(f.id)}" title="Afspelen: ${esc(f.title)}">
      <span class="qk-art">${f.art ? `<img src="${esc(f.art)}" alt="" loading="lazy">` : ICON.note}</span>
      <span class="qk-title">${esc(f.title)}</span>${quickPins.includes(f.id) ? `<span class="qk-pin" title="Vastgezet">${ICON.pin}</span>` : ''}</button>`).join('');
}
$('#quick').addEventListener('click', e => {
  const b = e.target.closest('[data-qk]');
  if (!b) return;
  b.classList.add('loading');
  playFavorite(b.dataset.qk);
  setTimeout(() => b.classList.remove('loading'), 1500);
});

// ------------------------------------------------------------------ Alle kamers
let allRoomsSig = '';
function renderAllRooms() {
  const el = $('#allrooms');
  const sig = groups.map(g => g.id + ':' + g.name).join('|');
  $('#allrooms-count').textContent = `${groups.length} ${groups.length === 1 ? 'kamer' : 'kamers'}`;
  if (sig !== allRoomsSig) {
    allRoomsSig = sig;
    el.innerHTML = groups.map(g => `<div class="ar" data-ar="${esc(g.id)}">
        <button class="ar-main" type="button" data-ar-open="${esc(g.id)}" title="Naar deze kamer">
          <span class="ar-art"></span>
          <span class="ar-text"><span class="ar-name"></span><span class="ar-sub"></span></span>
        </button>
        <button class="icon-btn small ar-play" type="button" data-ar-play="${esc(g.id)}"></button>
        <span class="ar-vol">${ICON.vol}<input type="range" min="0" max="100" class="slider" aria-label="Volume ${esc(g.name)}" data-ar-vol="${esc(g.id)}"></span>
      </div>`).join('');
    el.querySelectorAll('[data-ar-vol]').forEach(s => bindSlider(s, v => {
      override('gvol:' + s.dataset.arVol, v);
      act(`group/${enc(s.dataset.arVol)}/volume`, { volume: v });
    }));
  }
  for (const g of groups) {
    const row = el.querySelector(`[data-ar="${CSS.escape(g.id)}"]`);
    if (!row) continue;
    const playing = isPlaying(g);
    row.classList.toggle('active', g.id === selected);
    row.classList.toggle('playing', playing);
    const art = g.track && g.track.art;
    const artEl = row.querySelector('.ar-art');
    if (artEl.dataset.src !== (art || '')) { artEl.dataset.src = art || ''; artEl.innerHTML = art ? `<img src="${esc(art)}" alt="" loading="lazy">` : sourceIcon(g); }
    row.querySelector('.ar-name').innerHTML = `${playing ? '<span class="eq-anim"><i></i><i></i><i></i></span>' : ''}${esc(g.name)}`;
    row.querySelector('.ar-sub').textContent = g.error ? 'Niet bereikbaar' : g.empty ? 'Niets in de wachtrij'
      : [g.radio ? g.radio.station : '', g.track.title, g.track.artist].filter(Boolean).join(' · ');
    const pb = row.querySelector('.ar-play');
    pb.innerHTML = playing ? (g.source === 'radio' || g.source === 'tv' || g.source === 'pc' ? ICON.stop : ICON.pause) : ICON.play;
    pb.setAttribute('aria-label', `${playing ? 'Pauzeren' : 'Afspelen'}: ${g.name}`);
    pb.disabled = !!g.error || !!g.empty;
    setSlider(row.querySelector('[data-ar-vol]'), g.volume, 'gvol:' + g.id);
  }
}
$('#allrooms').addEventListener('click', e => {
  const p = e.target.closest('[data-ar-play]');
  if (p) { const g = groups.find(x => x.id === p.dataset.arPlay); if (g) togglePlay(g); return; }
  const o = e.target.closest('[data-ar-open]');
  if (o) { select(o.dataset.arOpen); render(); $('#main').scrollTo({ top: 0, behavior: 'smooth' }); }
});

// ------------------------------------------------------------------ Recent gespeeld
let recent = null;
let recentSig = '';
let recentTimer = null;
function maybeLoadRecent() {
  const sig = groups.filter(isPlaying).map(g => g.id + (g.radio ? g.radio.station : '') + (g.track && g.track.title)).join('|');
  if (sig === recentSig && recent) return;
  recentSig = sig;
  clearTimeout(recentTimer);
  recentTimer = setTimeout(loadRecent, recent ? 2500 : 0);
}
async function loadRecent() {
  try { recent = await api('recent'); } catch { recent = recent || []; }
  renderRecent();
  loadListening(false);
}
const ago = t => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'nu';
  if (m < 60) return `${m} min geleden`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} uur geleden`;
  const d = Math.round(h / 24);
  return d === 1 ? 'gisteren' : `${d} dagen geleden`;
};
function renderRecent() {
  const el = $('#recent');
  if (!recent) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  if (!recent.length) { el.innerHTML = '<p class="muted">Nog niets. Wat je afspeelt, verschijnt hier (alleen op deze computer bewaard).</p>'; return; }
  el.innerHTML = recent.map(r => `<button class="rc" type="button" data-recent="${esc(r.id)}" title="${r.kind === 'radio' ? 'Zender afspelen' : 'Nu afspelen (komt na het huidige nummer in de wachtrij)'}">
      <span class="rc-art">${r.art ? `<img src="${esc(r.art)}" alt="" loading="lazy">` : (r.kind === 'radio' ? ICON.radio : ICON.note)}${r.kind === 'radio' ? `<span class="rc-badge">${ICON.radio}</span>` : ''}</span>
      <span class="rc-title">${esc(r.title)}</span>
      <span class="rc-sub">${esc(r.kind === 'radio' ? 'Radio' : r.artist)}</span>
      <span class="rc-when">${esc(ago(r.t))} · ${esc(r.room)}</span>
      ${r.kind === 'track' ? `<span class="rc-more" role="button" tabindex="0" data-recent-more="${esc(r.id)}" aria-label="Meer opties voor ${esc(r.title)}">${ICON.more}</span>` : ''}
    </button>`).join('');
}
$('#recent').addEventListener('click', e => {
  const m = e.target.closest('[data-recent-more]');
  if (m) {
    e.stopPropagation();
    const r = (recent || []).find(x => x.id === m.dataset.recentMore);
    if (r) songMenu(m, { artist: r.artist, title: r.title, album: r.album });
    return;
  }
  const b = e.target.closest('[data-recent]');
  if (!b || !selected) return;
  b.classList.add('loading');
  api(`group/${enc(selected)}/recent-play`, { id: b.dataset.recent })
    .catch(err => toast(err.message))
    .finally(() => { b.classList.remove('loading'); loadQueue(); if (!sseOk) poll(); });
});
$('#recent-refresh').addEventListener('click', () => { recent = null; renderRecent(); loadRecent(); });

// ------------------------------------------------------------------ Luisterstatistieken
let listenDays = +localStorage.getItem('sonos.listenDays') || 7;
let listenSrc = localStorage.getItem('sonos.listenSrc') || 'all';
const SRC_LABEL = { all: 'radio en zelf gekozen', own: 'zelf gekozen', radio: 'radio' };
function renderListenSrc() { document.querySelectorAll('#listen-src [data-src]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.src === listenSrc))); }
renderListenSrc();
$('#listen-src').addEventListener('click', e => {
  const b = e.target.closest('[data-src]');
  if (!b || b.dataset.src === listenSrc) return;
  listenSrc = b.dataset.src;
  localStorage.setItem('sonos.listenSrc', listenSrc);
  renderListenSrc();
  listening = null; renderListening(); loadListening(true);
});
let listening = null;
let listenAt = 0;
$('#listen-days').value = String(listenDays);
async function loadListening(force) {
  if (!force && Date.now() - listenAt < 30000) return;
  listenAt = Date.now();
  try { listening = await api(`listening?days=${listenDays}&src=${listenSrc}`); } catch { listening = null; }
  renderListening();
}
function renderListening() {
  const el = $('#listen');
  const L = listening;
  if (!L) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  $('#listen-sub').textContent = L.total ? `${L.total} ${L.total === 1 ? 'nummer' : 'nummers'}` : '';
  if (!L.total) { el.innerHTML = '<p class="muted">Nog geen gegevens voor deze periode. De app houdt bij wat er speelt zolang hij openstaat, alleen op deze computer.</p>'; return; }
  const bars = (list, label) => {
    const max = Math.max(...list.map(x => x.count));
    return list.map((x, i) => `<li><span class="ls-rank">${i + 1}</span><button type="button" class="ls-name" data-ls="${i}" title="Opties">${label(x)}</button>
      <span class="ls-bar"><i style="width:${Math.max(6, (x.count / max) * 100)}%"></i></span><span class="ls-n">${x.count}×</span></li>`).join('');
  };
  const peak = L.hours.indexOf(Math.max(...L.hours));
  const dmax = Math.max(1, ...L.perDay.map(d => d.count));
  const dayName = d => new Date(d + 'T12:00').toLocaleDateString('nl-NL', { weekday: 'short' });
  const days = `<div class="ls-days">${L.perDay.map(d => `<div class="ls-day" title="${esc(new Date(d.day + 'T12:00').toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' }))}: ${d.count}">
      <i style="height:${(d.count / dmax) * 100}%"></i><span>${esc(L.perDay.length > 7 ? new Date(d.day + 'T12:00').getDate() : dayName(d.day))}</span></div>`).join('')}</div>`;
  el.innerHTML = `<div class="ls-grid">
      <div class="ls-col" data-col="artists"><div class="st-label">Artiesten</div><ol class="ls-list">${bars(L.artists, x => esc(x.name))}</ol></div>
      <div class="ls-col" data-col="tracks"><div class="st-label">Nummers</div><ol class="ls-list">${bars(L.tracks, x => `${esc(x.title)} <small>${esc(x.artist)}</small>`)}</ol></div>
      <div class="ls-col"><div class="st-label">Per dag</div>${days}
        <p class="ls-facts">${L.radio && listenSrc === 'all' ? `${Math.round((L.radio / L.total) * 100)}% via de radio${L.stations[0] ? `, vooral ${esc(L.stations[0].name)}` : ''}<br>` : ''}
        Meestal rond ${peak}:00 uur${L.rooms.length > 1 ? `<br>Vaakst in ${esc(L.rooms[0].name)}` : ''}</p></div>
    </div>
    <p class="lyrics-credit">Bijgehouden door deze app zolang hij draait${L.since ? `, sinds ${esc(new Date(L.since).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long' }))}` : ''}. Alleen op deze computer bewaard, maximaal een jaar.</p>`;
}
$('#listen').addEventListener('click', e => {
  const b = e.target.closest('[data-ls]');
  if (!b || !listening) return;
  const col = b.closest('.ls-col').dataset.col;
  const x = (col === 'tracks' ? listening.tracks : listening.artists)[+b.dataset.ls];
  if (!x) return;
  if (col === 'tracks') songMenu(b, { artist: x.artist, title: x.title });
  else artistMenu(b, x.name);
});
$('#listen-days').addEventListener('change', e => { listenDays = +e.target.value; localStorage.setItem('sonos.listenDays', listenDays); listening = null; renderListening(); loadListening(true); });
$('#listen-clear').addEventListener('click', async () => {
  if (!confirm('Je luistergeschiedenis wissen? Recent gespeeld en de statistieken beginnen dan opnieuw.')) return;
  try { await api('listening/clear', {}); recent = []; renderRecent(); loadListening(true); toast('Luistergeschiedenis gewist'); } catch (err) { toast(err.message); }
});

// ------------------------------------------------------------------ Wrapped: terugblik in verhaal-vorm
const wr = { slides: [], i: 0, timer: null, data: null };
const WR_MS = 7000;
const periodLabel = d => (d <= 7 ? 'deze week' : d >= 365 ? 'het afgelopen jaar' : `de afgelopen ${d} dagen`);
function hourPersona(h) {
  if (h >= 5 && h < 9) return ['Vroege vogel', 'Jij zet de dag in met muziek.'];
  if (h >= 9 && h < 12) return ['Ochtendmens', 'De ochtend is jouw moment.'];
  if (h >= 12 && h < 17) return ['Middagluisteraar', 'Muziek houdt jouw middag gaande.'];
  if (h >= 17 && h < 20) return ['Etenstijd-DJ', 'Rond het eten gaat de muziek aan.'];
  if (h >= 20 && h < 24) return ['Avondmens', 'Jouw avonden hebben een soundtrack.'];
  return ['Nachtbraker', 'Als anderen slapen, luister jij nog.'];
}
function stationArtOf(name) {
  const f = (favorites || []).find(x => norm(x.title) === norm(name));
  return f && f.art;
}
function wrImg(src, cls = '') { return src ? `<img class="wr-img ${cls}" src="${esc(src)}" alt="">` : `<div class="wr-img wr-ph ${cls}">${ICON.note}</div>`; }
function buildWrapped(L) {
  const S = [];
  const src = L.src || 'all';
  const hrs = Math.round((L.total * 3.5) / 60);
  S.push({ bg: 'a', html: `<div class="wr-kicker">Sonos Control</div><h1 class="wr-big">Jouw<br>Wrapped</h1>
    <p class="wr-lead">${esc(periodLabel(L.days))} · ${esc(SRC_LABEL[src])}</p><p class="wr-small">Tik of gebruik de pijltjes om verder te gaan</p>` });
  S.push({ bg: 'b', html: `<div class="wr-kicker">${esc(periodLabel(L.days))} luisterde je naar</div>
    <div class="wr-num">${L.total.toLocaleString('nl-NL')}</div><p class="wr-lead">nummers</p>
    <p class="wr-sub">Dat is ongeveer <b>${hrs || '<1'} uur</b> muziek, van <b>${L.uniqueArtists}</b> verschillende artiesten.</p>` });
  if (L.first) S.push({ bg: 'c', html: `<div class="wr-kicker">Waar het begon</div>${wrImg(L.first.art, 'wr-mid')}
    <h2 class="wr-title">${esc(L.first.title)}</h2><p class="wr-lead">${esc(L.first.artist)}</p>
    <p class="wr-small">${esc(new Date(L.first.t).toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' }))}${L.first.station ? ` · op ${esc(L.first.station)}` : ''}</p>` });
  const ta = L.artists[0];
  if (ta) S.push({ bg: 'd', html: `<div class="wr-kicker">Jouw nummer 1-artiest</div>${wrImg(ta.art, 'wr-round')}
    <h2 class="wr-title wr-huge">${esc(ta.name)}</h2><p class="wr-sub"><b>${ta.count}×</b> gehoord${L.total ? `, ${Math.round((ta.count / L.total) * 100)}% van alles` : ''}</p>` });
  if (L.artists.length > 1) S.push({ bg: 'e', html: `<div class="wr-kicker">Jouw top-artiesten</div><ol class="wr-list">${L.artists.slice(0, 5).map((x, i) => `
    <li style="--d:${i * 120}ms"><span class="wr-rank">${i + 1}</span>${wrImg(x.art, 'wr-thumb wr-round')}<span class="wr-li"><b>${esc(x.name)}</b><small>${x.count}×</small></span></li>`).join('')}</ol>` });
  const tt = L.tracks[0];
  if (tt) S.push({ bg: 'f', html: `<div class="wr-kicker">Jouw nummer van ${L.days <= 7 ? 'de week' : L.days >= 365 ? 'het jaar' : 'de periode'}</div>${wrImg(tt.art, 'wr-mid')}
    <h2 class="wr-title">${esc(tt.title)}</h2><p class="wr-lead">${esc(tt.artist)}</p><p class="wr-sub"><b>${tt.count}×</b> gehoord</p>` });
  if (L.tracks.length > 1) S.push({ bg: 'g', html: `<div class="wr-kicker">Jouw top-nummers</div><ol class="wr-list">${L.tracks.slice(0, 5).map((x, i) => `
    <li style="--d:${i * 120}ms"><span class="wr-rank">${i + 1}</span>${wrImg(x.art, 'wr-thumb')}<span class="wr-li"><b>${esc(x.title)}</b><small>${esc(x.artist)} · ${x.count}×</small></span></li>`).join('')}</ol>` });
  if (src !== 'own' && L.stations.length) {
    const st = L.stations[0];
    S.push({ bg: 'h', html: `<div class="wr-kicker">Op de radio</div>${wrImg(stationArtOf(st.name), 'wr-mid wr-logo')}
      <h2 class="wr-title">${esc(st.name)}</h2><p class="wr-sub">was jouw zender, met <b>${st.count}</b> nummers.${src === 'all' && L.radio ? ` ${Math.round((L.radio / L.total) * 100)}% van wat je hoorde kwam van de radio.` : ''}</p>
      ${L.stations.length > 1 ? `<p class="wr-small">Daarna: ${L.stations.slice(1, 4).map(x => esc(x.name)).join(', ')}</p>` : ''}` });
  }
  const peak = L.hours.indexOf(Math.max(...L.hours));
  const [pName, pText] = hourPersona(peak);
  const hmax = Math.max(1, ...L.hours);
  S.push({ bg: 'i', html: `<div class="wr-kicker">Jouw luistertype</div><h2 class="wr-title wr-huge">${pName}</h2><p class="wr-sub">${pText} Je luistert het meest rond <b>${peak}:00 uur</b>.</p>
    <div class="wr-hours">${L.hours.map((h, i) => `<i class="${i === peak ? 'pk' : ''}" style="height:${Math.max(4, (h / hmax) * 100)}%;--d:${i * 25}ms"></i>`).join('')}</div><div class="wr-hl"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>` });
  const facts = [];
  if (L.busiestDay) facts.push(`Je drukste dag was <b>${esc(new Date(L.busiestDay.day + 'T12:00').toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' }))}</b> met ${L.busiestDay.count} nummers.`);
  if (L.streak > 1) facts.push(`Je luisterde <b>${L.streak} dagen</b> achter elkaar.`);
  if (L.rooms[0]) facts.push(`De muziek stond het vaakst aan in <b>${esc(L.rooms[0].name)}</b>.`);
  if (facts.length) S.push({ bg: 'j', html: `<div class="wr-kicker">Nog even dit</div><div class="wr-facts">${facts.map((f, i) => `<p style="--d:${i * 200}ms">${f}</p>`).join('')}</div>` });
  S.push({ bg: 'k', summary: true, html: `<div class="wr-card">
      <div class="wr-card-head">${wrImg(ta && ta.art || tt && tt.art, 'wr-card-img')}<div><div class="wr-kicker">Mijn Wrapped</div><b>${esc(periodLabel(L.days))}</b><small>${esc(SRC_LABEL[src])}</small></div></div>
      <div class="wr-card-cols"><div><div class="wr-kicker">Top-artiesten</div><ol>${L.artists.slice(0, 5).map(x => `<li>${esc(x.name)}</li>`).join('')}</ol></div>
        <div><div class="wr-kicker">Top-nummers</div><ol>${L.tracks.slice(0, 5).map(x => `<li>${esc(x.title)}</li>`).join('')}</ol></div></div>
      <div class="wr-card-cols wr-card-stats"><div><div class="wr-kicker">Nummers</div><b>${L.total.toLocaleString('nl-NL')}</b></div><div><div class="wr-kicker">Luistertype</div><b>${pName}</b></div></div>
    </div><p class="wr-small">Bijgehouden door Sonos Control, alleen op deze computer.</p>` });
  return S;
}
function wrShow(i) {
  wr.i = Math.max(0, Math.min(wr.slides.length - 1, i));
  const s = wr.slides[wr.i];
  const stage = $('#wr-stage');
  stage.className = `wr-stage wr-bg-${s.bg}`;
  $('#wrapped').classList.toggle('wr-light', ['d', 'h', 'j'].includes(s.bg));
  stage.innerHTML = `<div class="wr-slide">${s.html}</div>`;
  $('#wr-bars').innerHTML = wr.slides.map((_, k) => `<span class="${k < wr.i ? 'done' : k === wr.i ? 'on' : ''}"><i style="animation-duration:${WR_MS}ms"></i></span>`).join('');
  clearTimeout(wr.timer);
  if (wr.i < wr.slides.length - 1) wr.timer = setTimeout(() => wrShow(wr.i + 1), WR_MS);
}
async function openWrapped() {
  const btn = $('#wrapped-btn');
  btn.disabled = true;
  try {
    const L = await api(`listening?days=${listenDays}&src=${listenSrc}&n=5`);
    if (!L.total) { toast(`Nog niets om op terug te kijken voor ${periodLabel(listenDays)} (${SRC_LABEL[listenSrc]})`); return; }
    if (!favorites) await loadFavorites().catch(() => { });
    // foto's van de top-artiesten (anders de hoes van hun nummer)
    try {
      const imgs = await Promise.race([api(`artist-images?names=${enc(L.artists.slice(0, 5).map(a => a.name).join('|'))}`), new Promise(r => setTimeout(() => r({}), 4000))]);
      for (const a of L.artists) if (imgs[a.name]) a.art = imgs[a.name];
    } catch { }
    wr.slides = buildWrapped(L);
    $('#wrapped').showModal();
    wrShow(0);
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
}
$('#wrapped-btn').addEventListener('click', openWrapped);
$('#wr-next').addEventListener('click', () => (wr.i >= wr.slides.length - 1 ? $('#wrapped').close() : wrShow(wr.i + 1)));
$('#wr-prev').addEventListener('click', () => wrShow(wr.i - 1));
$('#wr-close').addEventListener('click', () => $('#wrapped').close());
$('#wrapped').addEventListener('close', () => clearTimeout(wr.timer));
$('#wrapped').addEventListener('keydown', e => {
  if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); $('#wr-next').click(); }
  if (e.key === 'ArrowLeft') { e.preventDefault(); wrShow(wr.i - 1); }
});

// ------------------------------------------------------------------ Deze pc
// Een extra kamer die alleen in de app bestaat: radio speelt de app zelf af (audio-element),
// Spotify via de Spotify-app op deze pc. Sonos zelf kent deze kamer niet.
const PC_ID = 'pc-local';
let pcOn = localStorage.getItem('sonos.pcRoom') !== '0';
const pc = { mode: null, stream: null, now: {}, sp: null, volume: +(localStorage.getItem('sonos.pcVolume') || 60), mute: false, sleepUntil: 0 };
const pcAudio = new Audio();
pcAudio.preload = 'none';
let pcNowTimer = null, pcSpTimer = null, pcSleepTimer = null;
function withPc(list) {
  const real = list.filter(g => !g.virtual);
  if (!pcOn) return real;
  const g = pcGroup();
  pcNoteListen(g);
  return [...real, g];
}
// wat op deze pc speelt, telt mee in "Jouw luistergedrag" (de server houdt dubbele meldingen tegen)
let pcListenKey = '';
function pcNoteListen(g) {
  if (g.state !== 'PLAYING') return;
  const radio = g.source === 'radio';
  const b = radio
    ? { kind: 'radio', station: g.radio.station, artist: g.track.artist, title: g.track.title, art: g.track.art }
    : { kind: 'track', artist: g.track.artist, title: g.track.title, art: g.track.art };
  if (!radio && !b.title) return;
  const key = [b.kind, b.station, b.artist, b.title].join('|');
  if (key === pcListenKey) return;
  pcListenKey = key;
  fetchJson('pc/listen', b).catch(() => { pcListenKey = ''; });
}
function pcGroup() {
  const s = pc.mode === 'spotify' && pc.sp && pc.sp.active && pc.sp.here ? pc.sp : null;
  const streaming = pc.mode === 'stream' && pc.stream;
  const playing = streaming ? !pcAudio.paused : !!(s && s.playing);
  const vol = s ? s.volume : pc.volume;
  let track = { title: '', artist: '', album: '', art: null, duration: 0, position: 0, number: 0 };
  if (streaming) {
    // geen titelinfo in de stream? Dan van een Sonos-kamer die dezelfde zender speelt
    let n = pc.now;
    if (!n.title) {
      const twin = groups.find(g => !g.virtual && g.radio && norm(g.radio.station) === norm(pc.stream.title) && g.track.artist);
      if (twin) n = { title: twin.track.title, artist: twin.track.artist, album: twin.track.album, art: twin.track.art };
    }
    track = { ...track, title: n.title || pc.stream.title, artist: n.artist || '', album: n.album || '', art: n.art || pc.stream.art };
  }
  else if (s && s.track) track = { ...track, title: s.track.title, artist: s.track.artist, album: s.track.album, art: s.track.art, duration: s.track.duration, position: s.position };
  return {
    id: PC_ID, name: 'Deze pc', virtual: true, coordinator: PC_ID,
    state: playing ? 'PLAYING' : (pc.mode ? 'PAUSED_PLAYBACK' : 'STOPPED'),
    source: streaming ? 'radio' : 'music', track,
    radio: streaming ? { station: pc.stream.title, stationArt: pc.stream.art, cover: !!pc.now.art, trackStart: null, history: [] } : null,
    empty: !pc.mode, queueActive: false, sleep: pc.sleepUntil ? Math.max(0, Math.round((pc.sleepUntil - Date.now()) / 1000)) : 0,
    shuffle: !!(s && s.shuffle), repeat: s ? ({ track: 'one', context: 'all' }[s.repeat] || 'none') : 'none',
    volume: vol, mute: pc.mute,
    members: [{ uuid: PC_ID, name: 'Deze pc', volume: vol, mute: pc.mute }],
  };
}
function pcRefresh() {
  groups = withPc(groups);
  if (groups.length) render();
}
function setPcRoom(on) {
  pcOn = on;
  localStorage.setItem('sonos.pcRoom', on ? '1' : '0');
  if (!on) { pcStop(); if (selected === PC_ID) select((groups.find(g => !g.virtual) || {}).id); }
  pcRefresh();
}
function pcStop() {
  pcAudio.pause();
  pcAudio.removeAttribute('src');
  clearInterval(pcNowTimer);
  if (pc.mode === 'spotify' && pc.sp && pc.sp.here && pc.sp.playing) api('spotify/player', { action: 'pause' }).catch(() => { });
  pc.mode = null; pc.stream = null; pc.now = {};
}
function pcApplyVolume() { pcAudio.volume = pc.mute ? 0 : Math.max(0, Math.min(1, pc.volume / 100)); }
pcApplyVolume();
for (const ev of ['playing', 'pause', 'waiting']) pcAudio.addEventListener(ev, pcRefresh);
pcAudio.addEventListener('error', () => {
  if (pc.mode !== 'stream' || !pcAudio.getAttribute('src')) return;
  toast(`${pc.stream ? pc.stream.title : 'Deze zender'} kan niet op deze pc spelen`);
  pcStop(); pcRefresh();
});
async function pcStartStream(r) {
  if (pc.mode === 'spotify' && pc.sp && pc.sp.here && pc.sp.playing) api('spotify/player', { action: 'pause' }).catch(() => { });
  clearInterval(pcSpTimer);
  pc.mode = 'stream'; pc.stream = r; pc.now = {};
  pcAudio.src = r.url;
  pcApplyVolume();
  try { await pcAudio.play(); } catch (e) { if (e.name !== 'AbortError') throw new Error(`${r.title} kan niet op deze pc spelen`); }
  pcPollNow();
  clearInterval(pcNowTimer);
  pcNowTimer = setInterval(pcPollNow, 15000);
  pcRefresh();
}
async function pcPollNow() {
  if (pc.mode !== 'stream' || !pc.stream) return;
  const url = pc.stream.url;
  try {
    const n = await api(`pc/now?${new URLSearchParams({ url, station: pc.stream.title })}`);
    if (pc.stream && pc.stream.url === url) { pc.now = n || {}; pcRefresh(); }
  } catch { }
}
async function pcPollSpotify() {
  try { pc.sp = await api('spotify/player'); } catch { pc.sp = null; }
  pcRefresh();
}
function pcStartSpotifyPoll() {
  clearInterval(pcSpTimer);
  pcPollSpotify();
  pcSpTimer = setInterval(() => { if (pc.mode === 'spotify') pcPollSpotify(); else clearInterval(pcSpTimer); }, 3000);
}
// Spotify-app nog niet open? Starten en het even opnieuw proberen.
async function pcWithSpotifyApp(run) {
  try { return await run(); } catch (e) {
    if (e.code !== 'no-device') throw e;
    if (!(window.sonosApp && window.sonosApp.startSpotify && spotifyApp)) throw e;
    toast('Spotify wordt op de achtergrond gestart…');
    await window.sonosApp.startSpotify();
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setTimeout(r, 2500));
      try { return await run(); } catch (e2) { if (e2.code !== 'no-device') throw e2; }
    }
    throw e;
  }
}
async function pcPlaySpotify(body) {
  if (!(sp.status && sp.status.connected)) throw new Error('Koppel eerst Spotify in de instellingen');
  if (!sp.status.pc) throw new Error('Koppel Spotify opnieuw in de instellingen: er is extra toestemming nodig om op deze pc af te spelen');
  const r = await pcWithSpotifyApp(() => fetchJson('spotify/pc-play', body));
  if (body.mode === 'next' || body.mode === 'add') return { count: r.queued || 1 };
  pcAudio.pause(); pcAudio.removeAttribute('src'); clearInterval(pcNowTimer);
  pc.mode = 'spotify'; pc.stream = null; pc.now = {};
  pcStartSpotifyPoll();
  return { count: (body.tracks && body.tracks.length) || 1 };
}
// rechtstreeks naar de server (zonder de pc-omleiding in api())
async function fetchJson(path, body) {
  const r = await fetch('/api/' + path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { code: j.code });
  return j;
}
async function pcPlayResolved(r) {
  if (r.kind === 'spotify') return pcPlaySpotify({ kind: r.spotify.kind, id: r.spotify.id, title: r.title });
  pc.origin = r.origin;
  return pcStartStream(r);
}
const pcOnly = () => { throw new Error('Dit kan alleen op een Sonos-speaker'); };
async function pcApi(action, body = {}) {
  const spot = pc.mode === 'spotify';
  switch (action) {
    case 'queue': return { items: [], total: 0, error: 'Deze pc heeft geen wachtrij.' };
    case 'eq': throw new Error('Klank instellen kan alleen bij Sonos-speakers');
    case 'play':
      if (spot) { await fetchJson('spotify/player', { action: 'play' }); return pcPollSpotify(); }
      if (pc.stream) { pcAudio.src = pc.stream.url; await pcAudio.play(); return pcRefresh(); }
      return;
    case 'pause':
      if (spot) { await fetchJson('spotify/player', { action: 'pause' }); return pcPollSpotify(); }
      // radio: echt stoppen, anders loopt de stream achter als je later weer start
      pcAudio.pause(); pcAudio.removeAttribute('src'); pcAudio.load(); return pcRefresh();
    case 'next': case 'previous':
      if (!spot) return;
      await fetchJson('spotify/player', { action }); setTimeout(pcPollSpotify, 500); return;
    case 'seek': if (spot) { await fetchJson('spotify/player', { action: 'seek', value: body.position }); setTimeout(pcPollSpotify, 400); } return;
    case 'volume':
      if (spot) { await fetchJson('spotify/player', { action: 'volume', value: body.volume }); return; }
      pc.volume = body.volume; localStorage.setItem('sonos.pcVolume', pc.volume); pcApplyVolume(); return pcRefresh();
    case 'mute':
      pc.mute = !!body.mute; pcApplyVolume();
      if (spot) await fetchJson('spotify/player', { action: 'volume', value: pc.mute ? 0 : (pc.sp && pc.sp.volume) || 50 });
      return pcRefresh();
    case 'playmode':
      if (!spot) return;
      if ('shuffle' in body) await fetchJson('spotify/player', { action: 'shuffle', value: body.shuffle });
      if ('repeat' in body) await fetchJson('spotify/player', { action: 'repeat', value: { one: 'track', all: 'context' }[body.repeat] || 'off' });
      return pcPollSpotify();
    case 'sleep':
      clearTimeout(pcSleepTimer);
      pc.sleepUntil = body.minutes ? Date.now() + body.minutes * 60000 : 0;
      if (body.minutes) pcSleepTimer = setTimeout(() => { pc.sleepUntil = 0; pcApi('pause'); }, body.minutes * 60000);
      return pcRefresh();
    case 'favorite':
      if (body.mode && body.mode !== 'replace') pcOnly();
      return pcPlayResolved(await fetchJson(`pc/resolve?fav=${enc(body.id)}`));
    case 'recent-play': return pcPlayResolved(await fetchJson(`pc/resolve?recent=${enc(body.id)}`));
    case 'radio-play': return pcPlayResolved(await fetchJson(`pc/resolve?${new URLSearchParams({ tunein: body.id, title: body.title || '', art: body.art || '' })}`));
    case 'spotify-play': return pcPlaySpotify(body);
    default: return pcOnly();
  }
}
// Verder op deze pc / naar Sonos
async function moveToPc(g) {
  const b = $('#move-btn');
  b.disabled = true;
  try {
    const r = await pcWithSpotifyApp(() => fetchJson('pc/from-sonos', { group: g.id }));
    if (r.kind === 'stream') await pcStartStream(r);
    else { pcAudio.pause(); pcAudio.removeAttribute('src'); pc.mode = 'spotify'; pc.stream = null; pcStartSpotifyPoll(); }
    if (r.kind === 'stream') pc.origin = r.origin;
    await api(`group/${enc(g.id)}/pause`, {}).catch(() => { });
    select(PC_ID);
    pcRefresh();
    toast(`Speelt verder op deze pc${r.kind === 'spotify' ? ' (via Spotify)' : ''}`);
  } catch (e) { toast(e.message); }
  b.disabled = false;
}
function moveToSonos(anchor) {
  const rooms = groups.filter(x => !x.virtual && !x.error);
  if (!rooms.length) return toast('Geen Sonos-speakers gevonden');
  const go = async g => {
    try {
      if (pc.mode === 'spotify') await fetchJson('pc/to-sonos', { group: g.id, spotify: true });
      else if (pc.mode === 'stream' && pc.origin) { await fetchJson('pc/to-sonos', { group: g.id, origin: pc.origin }); pcStop(); }
      else return toast('Er speelt niets op deze pc');
      if (pc.mode === 'spotify') { pc.mode = null; clearInterval(pcSpTimer); }
      select(g.id);
      pcRefresh();
      toast(`Speelt verder in ${g.name}`);
    } catch (e) { toast(e.message); }
  };
  if (rooms.length === 1) return go(rooms[0]);
  openMenu(anchor, rooms.map(g => ({ label: g.name, run: () => go(g) })));
}
function renderMoveBtn(g) {
  const b = $('#move-btn');
  const canFrom = pcOn && g && !g.virtual && !g.error && !g.empty && ['radio', 'music'].includes(g.source);
  const canTo = g && g.virtual && pc.mode && (pc.mode === 'spotify' || pc.origin);
  b.hidden = !(canFrom || canTo);
  if (b.hidden) return;
  b.innerHTML = canTo ? `${ICON.next} Naar Sonos` : `${ICON.pc} Verder op deze pc`;
  b.title = canTo ? 'Laat dit verder spelen op een Sonos-speaker' : 'Stop hier en speel verder op deze pc (radio en Spotify)';
}
$('#move-btn').addEventListener('click', e => {
  e.stopPropagation();
  const g = currentGroup();
  if (!g) return;
  if (g.virtual) moveToSonos($('#move-btn')); else moveToPc(g);
});
// uitgang kiezen (luidsprekers, koptelefoon …) voor radio op deze pc
async function fillPcOutputs() {
  const sel = $('#pc-out');
  if (!navigator.mediaDevices || !pcAudio.setSinkId) return;
  try {
    const outs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.label);
    $('#pc-out-row').hidden = !pcOn || !outs.length;
    const cur = localStorage.getItem('sonos.pcOut') || '';
    sel.innerHTML = '<option value="">Standaard</option>' + outs.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label)}</option>`).join('');
    sel.value = outs.some(d => d.deviceId === cur) ? cur : '';
    if (sel.value) pcAudio.setSinkId(sel.value).catch(() => { });
  } catch { }
}
$('#pc-out').addEventListener('change', e => {
  localStorage.setItem('sonos.pcOut', e.target.value);
  pcAudio.setSinkId(e.target.value).catch(err => toast('Kan die uitgang niet gebruiken: ' + err.message));
});
fillPcOutputs();
if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', fillPcOutputs);
document.body.classList.toggle('pc-selected', selected === PC_ID);

// Instellingen die alleen in deze app/browser gelden (ook in de webversie)
document.querySelectorAll('[data-local]').forEach(el => {
  el.value = localStorage.getItem('sonos.' + el.dataset.local) || el.querySelector('option').value;
  el.addEventListener('change', () => {
    if (el.dataset.local === 'radioLayout') setRadioLayout(el.value);
    if (el.dataset.local === 'playerBg') setPlayerBg(el.value);
    if (el.dataset.local === 'radioLyricsLead') localStorage.setItem('sonos.radioLyricsLead', el.value);
  });
});
if (!window.sonosApp) {
  document.querySelectorAll('#settings .app-only').forEach(el => { el.hidden = true; });
  const sb = $('#settings-btn');
  sb.innerHTML = ICON.gear;
  sb.hidden = false;
  sb.addEventListener('click', () => $('#settings').showModal());
}

function renderNowActions(g) {
  renderMoveBtn(g);
  updateVideoSync(g);
  const t = trackInfo(g);
  const lb = $('#lyrics-btn');
  lb.classList.toggle('on', lyricsOn);
  lb.setAttribute('aria-pressed', lyricsOn);
  lb.title = lyricsOn ? 'Weergave van de songtekst kiezen of uitzetten' : 'Songtekst tonen';
  const vb = $('#video-btn');
  vb.hidden = !t;
  vb.classList.toggle('on', videoOn);
  vb.setAttribute('aria-pressed', videoOn);
  // artiest aanklikbaar voor meer informatie
  const ar = $('#artist');
  const clickable = !!(t && t.artist);
  ar.classList.toggle('artist-link', clickable);
  if (clickable) { ar.setAttribute('role', 'button'); ar.tabIndex = 0; ar.title = `Meer over ${t.artist}`; }
  else { ar.removeAttribute('role'); ar.removeAttribute('tabindex'); ar.title = ''; }
  // album aanklikbaar voor albuminfo
  const al = $('#album');
  const albumName = g && !g.error && g.track && g.track.album && !(g.radio && g.track.album === g.radio.station) ? g.track.album : '';
  const alClick = !!(t && t.artist && albumName);
  al.classList.toggle('artist-link', alClick);
  if (alClick) { al.setAttribute('role', 'button'); al.tabIndex = 0; al.title = `Over het album ${albumName}`; }
  else { al.removeAttribute('role'); al.removeAttribute('tabindex'); al.title = ''; }
  applyLyricsVisibility();
  if (lyricsOn) loadLyrics(g);
  if (videoOn) loadVideo(g);
  syncVideoPlayback(g);
  if (lyricsOn && lyricsMode === 'full') renderFullHeader(g);
}

function applyLyricsVisibility() {
  $('#lyrics-card').hidden = !(lyricsOn && lyricsMode === 'card');
  $('#art-lyrics').hidden = !(lyricsOn && lyricsMode === 'art');
  $('#lyrics-full').hidden = !(lyricsOn && lyricsMode === 'full');
  document.body.classList.toggle('no-scroll', lyricsOn && lyricsMode === 'full');
}

// Hoe ver het nummer is. Bij radio weet Sonos dat niet; als de app het nummer heeft zien beginnen, schatten we
// het vanaf dat moment. Klik op de regel die je hoort om de schatting bij te stellen.
// Die bijstelling hoort bij de zender en blijft bewaard tot de volgende klik.
const LEAD_KEY = 'sonos.radioLyricsStations';
function stationLeads() { try { return JSON.parse(localStorage.getItem(LEAD_KEY)) || {}; } catch { return {}; } }
function stationLyricsLead(station) { const v = stationLeads()[norm(station)]; return Number.isFinite(v) ? v : null; }
function saveStationLyricsLead(station, lead) {
  localStorage.setItem(LEAD_KEY, JSON.stringify({ ...stationLeads(), [norm(station)]: Math.round(lead * 100) / 100 }));
}
// radio komt via Sonos een fractie later binnen dan de zender het nummer meldt: tekst iets eerder tonen
const radioLyricsLead = () => { const v = parseFloat(localStorage.getItem('sonos.radioLyricsLead')); return Number.isFinite(v) ? v : 0.8; };
function lyricsTiming(g) {
  if (g && g.track && g.track.duration) return { mode: 'sonos' };
  if (g && g.source === 'radio' && g.radio && g.radio.trackStart) return { mode: 'radio', start: g.radio.trackStart, station: g.radio.station };
  if (g && g.source === 'radio') return { mode: 'none', reason: 'radio' };
  return { mode: 'none', reason: 'live' };
}
function lyricsPos() {
  const tm = lyricsTiming(currentGroup());
  if (tm.mode === 'radio') return (Date.now() - tm.start) / 1000 + (stationLyricsLead(tm.station) ?? radioLyricsLead());
  return prog.pos + (prog.playing ? (Date.now() - prog.at) / 1000 : 0);
}
// Melding verschijnt één keer per nummer en verdwijnt na 6 seconden (of bij klikken);
// in de kop van de kaart blijft "geschat" / "scrolt niet mee" staan.
let lyricsNoteSeen = null;
function lyricsNote(text) {
  if (lyricsNoteSeen === lyricsKey) return '';
  return `<div class="lyrics-note" role="status">${ICON.info || ''}<span>${text}</span></div>`;
}
function armLyricsNote(el) {
  const n = el.querySelector('.lyrics-note');
  if (!n) return;
  lyricsNoteSeen = lyricsKey;
  // op de hoes valt de bovenkant weg in de vervaging: daar de melding los over de hoes leggen
  if (el.id === 'art-lyrics') { n.classList.add('on-art'); el.parentElement.appendChild(n); }
  const hide = () => { n.classList.add('gone'); setTimeout(() => n.remove(), 400); };
  n.addEventListener('click', e => { e.stopPropagation(); hide(); });
  setTimeout(hide, 6000);
}

async function loadLyrics(g) {
  const t = trackInfo(g);
  const key = t ? `${t.artist}|${t.title}` : '';
  if (key === lyricsKey) return;
  lyricsKey = key;
  lyricsLine = -1;
  if (!t) { lyrics = { none: true }; renderLyrics(); return; }
  lyrics = { loading: true };
  renderLyrics();
  try {
    const r = await api(`lyrics?${new URLSearchParams({ artist: t.artist, title: t.title, album: t.album || '', duration: t.duration || '' })}`);
    if (key !== lyricsKey) return;
    lyrics = r;
  } catch (e) {
    if (key !== lyricsKey) return;
    lyrics = { error: e.message };
  }
  renderLyrics();
}

function renderLyrics() {
  for (const el of [$('#lyrics'), $('#art-lyrics'), $('#full-lyrics')]) if (el !== lyricsEl()) el.innerHTML = '';
  const el = lyricsEl();
  const base = el.id === 'art-lyrics' ? 'lyrics art-lyrics' : el.id === 'full-lyrics' ? 'lyrics full-lyrics' : 'lyrics';
  const g = currentGroup();
  const t = trackInfo(g);
  const tm = lyricsTiming(g);
  $('#lyrics-sub').textContent = t ? `${t.title} — ${t.artist}` : '';
  lyricsTimingSig = tm.mode;
  el.className = base;
  lyricsLine = -1;
  const msg = m => { el.innerHTML = `<p class="muted">${m}</p>`; };
  if (!lyrics || lyrics.none) return msg('Geen nummer met titel en artiest om een songtekst bij te zoeken.');
  if (lyrics.loading) return msg('Songtekst zoeken…');
  if (lyrics.error) return msg(`Songtekst ophalen mislukt: ${esc(lyrics.error)}`);
  if (!lyrics.found) return msg('Geen songtekst gevonden voor dit nummer.');
  if (lyrics.instrumental) return msg('Instrumentaal nummer.');
  const hasTimes = !!(lyrics.synced && lyrics.synced.length);
  if (hasTimes && tm.mode !== 'none') {
    el.classList.add('synced');
    const note = tm.mode === 'radio' ? lyricsNote('Radio: het meescrollen is geschat vanaf het begin van het nummer. Loopt het niet gelijk? Klik op de regel die je nu hoort; de app onthoudt dat voor deze zender.') : '';
    el.innerHTML = note + lyrics.synced.map((l, i) => (l.text ? `<div class="ln" data-i="${i}" data-t="${l.t}">${esc(l.text)}</div>` : `<div class="ln gap" data-i="${i}"></div>`)).join('');
    el.scrollTo({ top: 0, behavior: 'instant' });
    armLyricsNote(el);
    lyricsTick();
  } else {
    el.classList.add('plain');
    const why = !hasTimes
      ? 'Scrolt niet automatisch mee: voor dit nummer zijn geen tijden per regel bekend.'
      : tm.reason === 'radio'
        ? 'Scrolt niet automatisch mee: bij radio weet Sonos niet hoe ver het nummer is, en de app zag dit nummer niet beginnen. Vanaf het volgende nummer scrolt het wel mee.'
        : 'Scrolt niet automatisch mee: Sonos geeft voor deze bron geen positie in het nummer door.';
    el.innerHTML = lyricsNote(why) + String(lyrics.plain || (hasTimes ? lyrics.synced.map(l => l.text).join('\n') : '')).split('\n').map(l => (l.trim() ? `<div class="ln">${esc(l)}</div>` : '<div class="ln gap"></div>')).join('');
    el.scrollTo({ top: 0, behavior: 'instant' });
    armLyricsNote(el);
  }
  $('#lyrics-sub').textContent += el.classList.contains('plain') ? ' · scrolt niet mee' : tm.mode === 'radio' ? ' · geschat' : '';
}

let lyricsTimingSig = '';
function lyricsTick() {
  if (!lyricsOn || !lyrics || !lyrics.synced) return;
  // radio: zodra het begin van het nummer bekend wordt, alsnog meescrollen (en andersom)
  const sig = lyricsTiming(currentGroup()).mode;
  if (sig !== lyricsTimingSig && lyrics.found) { renderLyrics(); return; }
  const pos = lyricsPos();
  const el = lyricsEl();
  if (!el.classList.contains('synced')) return;
  const L = lyrics.synced;
  let i = -1;
  for (let k = 0; k < L.length && L[k].t <= pos + 0.25; k++) i = k;
  if (i !== lyricsLine) {
    lyricsLine = i;
    el.querySelectorAll('.ln').forEach(n => {
      const k = +n.dataset.i;
      n.classList.toggle('ln-now', k === i);
      n.classList.toggle('ln-past', k < i);
    });
    lyricsScrolledAt = 0; // nieuwe regel: direct centreren
    lyricsScrollFrom = -1;
  }
  centerLyric(el);
}
// Houdt de huidige regel in het midden. Wordt elke tik aangeroepen, zodat de tekst ook bijtrekt na zelf scrollen,
// na wisselen van weergave of als het venster van grootte verandert. Rekent met de echte positie op het scherm
// (offsetTop klopte niet in de kaart onder de speler).
let lyricsScrolledAt = 0;
function centerLyric(el) {
  const cur = el.querySelector('.ln.ln-now');
  if (!cur || !el.clientHeight) return;
  if (Date.now() - lyricsUserScroll < 4000) return; // gebruiker scrolt zelf
  if (Date.now() - lyricsScrolledAt < 900) return;  // vorige scroll-animatie loopt nog
  const box = el.getBoundingClientRect(), r = cur.getBoundingClientRect();
  const delta = (r.top + r.height / 2) - (box.top + el.clientHeight / 2);
  if (Math.abs(delta) < 24) return;
  const target = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + delta));
  if (Math.abs(target - el.scrollTop) < 2) return; // begin of eind van de tekst: verder kan niet
  // Vloeiend scrollen staat stil als het venster niet echt in beeld is (achter een ander venster);
  // kwam de vorige poging niet van zijn plek, dan direct springen.
  const stuck = lyricsScrollFrom === el.scrollTop && lyricsScrolledAt;
  const smooth = !stuck && document.visibilityState === 'visible';
  lyricsScrollFrom = el.scrollTop;
  lyricsScrolledAt = Date.now();
  el.scrollTo({ top: target, behavior: smooth ? 'smooth' : 'instant' });
}
let lyricsScrollFrom = -1;

function setLyrics(on, mode) {
  lyricsOn = on;
  if (mode) { lyricsMode = mode; localStorage.setItem('sonos.lyricsMode', mode); }
  localStorage.setItem('sonos.lyrics', on ? '1' : '0');
  lyricsKey = null;
  renderNowActions(currentGroup());
  if (on && lyricsMode === 'card') $('#lyrics-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  if (on && lyricsMode === 'full') $('#lf-close').focus();
}
function setLyricsMini(on) {
  lyricsMini = on;
  localStorage.setItem('sonos.lyricsMini', on ? '1' : '0'); // de mini-speler luistert mee via 'storage'
}
function lyricsMenu(anchor) {
  const opt = (mode, label) => ({ label, cls: lyricsOn && lyricsMode === mode ? 'checked' : 'unchecked', run: () => setLyrics(true, mode) });
  openMenu(anchor, [
    opt('card', 'Onder de speler'),
    opt('art', 'Op de albumhoes'),
    opt('full', 'Volledig scherm'),
    '-',
    { label: 'Huidige regel in de mini-speler', cls: lyricsMini ? 'checked' : 'unchecked', run: () => setLyricsMini(!lyricsMini) },
    ...(lyricsOn ? ['-', { label: 'Songtekst uitzetten', run: () => setLyrics(false) }] : []),
  ]);
}
$('#lyrics-btn').addEventListener('click', e => {
  if (!lyricsOn) return setLyrics(true);
  e.stopPropagation();
  lyricsMenu(e.currentTarget);
});
$('#lyrics-btn').addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); lyricsMenu(e.currentTarget); });
$('#lyrics-mode').addEventListener('click', e => { e.stopPropagation(); lyricsMenu(e.currentTarget); });
$('#lf-mode').addEventListener('click', e => { e.stopPropagation(); lyricsMenu(e.currentTarget); });
$('#lyrics-close').addEventListener('click', () => setLyrics(false));
$('#lf-close').addEventListener('click', () => setLyrics(true, 'card'));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && lyricsOn && lyricsMode === 'full' && $('#ctx-menu').hidden && !document.querySelector('dialog[open]')) setLyrics(true, 'card');
});
$('#lf-play').addEventListener('click', () => { const g = currentGroup(); if (g) togglePlay(g); });
for (const id of ['#lyrics', '#art-lyrics', '#full-lyrics']) {
  const el = $(id);
  el.addEventListener('wheel', () => { lyricsUserScroll = Date.now(); }, { passive: true });
  el.addEventListener('touchmove', () => { lyricsUserScroll = Date.now(); }, { passive: true });
  // op een regel klikken = naar dat moment in het nummer springen
  el.addEventListener('click', e => {
    const ln = e.target.closest('.ln[data-t]');
    if (!ln || !el.classList.contains('synced')) return;
    const t = Math.max(0, Math.floor(+ln.dataset.t));
    lyricsUserScroll = 0;
    const tm = lyricsTiming(currentGroup());
    if (tm.mode === 'radio') {
      // radio kan niet verspringen: de schatting bijstellen zodat deze regel nu de huidige is
      saveStationLyricsLead(tm.station, +ln.dataset.t + 0.3 - (Date.now() - tm.start) / 1000);
      toast(`Songtekst gelijkgezet en onthouden voor ${tm.station}`);
      lyricsLine = -2;
      lyricsTick();
      return;
    }
    prog = { ...prog, pos: t, at: Date.now() };
    act(`group/${enc(selected)}/seek`, { position: t });
    seekVideo(t + videoOffset());
  });
}
function renderFullHeader(g) {
  const t = (g && g.track) || {};
  $('#lf-title').textContent = g && !g.empty ? t.title || '' : 'Niets aan het afspelen';
  $('#lf-artist').textContent = t.artist || '';
  $('#lf-artist').hidden = !t.artist;
  const img = $('#lf-art');
  if (t.art) { if (img.getAttribute('src') !== t.art) img.src = t.art; img.hidden = false; } else { img.hidden = true; }
  $('#lf-bg').style.backgroundImage = t.art ? `url("${String(t.art).replace(/"/g, '%22')}")` : 'none';
  const playing = isPlaying(g);
  $('#lf-play').innerHTML = playing ? (g.source === 'radio' || g.source === 'tv' || g.source === 'pc' ? ICON.stop : ICON.pause) : ICON.play;
}

// ---- videoclip in de app (officiële YouTube-embed, standaard zonder geluid: Sonos speelt de muziek)
let videoOn = false;
let videoKey = null;
let video = null;          // { found, id } | { loading } | { error }
let videoState = null;     // laatst doorgegeven afspeelstatus
const ytCmd = (func, args = []) => {
  const f = $('#video-body iframe');
  if (f && f.contentWindow) f.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
};
// Gelijkzetten kan alleen als Sonos de positie in het nummer weet; bij radio is dat niet zo.
function updateVideoSync(g) {
  const ok = !!(g && g.track && g.track.duration);
  for (const id of ['#video-sync', '#video-earlier', '#video-later']) {
    const b = $(id);
    b.disabled = !ok;
    if (!ok) b.title = 'Niet mogelijk bij radio: Sonos weet niet hoe ver het nummer is';
  }
  if (ok) {
    const off = videoOffset();
    $('#video-sync').title = 'Video naar de positie van Sonos zetten' + (off ? ` (verschoven ${off > 0 ? '+' : ''}${off} s)` : '');
    $('#video-earlier').title = 'Video 2 seconden terugzetten';
    $('#video-later').title = 'Video 2 seconden vooruitzetten';
  }
}
// Clips hebben vaak een intro: de verschuiving die je met −2 s / +2 s instelt, onthouden we per nummer.
const videoOffsets = JSON.parse(localStorage.getItem('sonos.videoOffsets') || '{}');
const videoOffset = () => (videoKey && videoOffsets[videoKey]) || 0;
const sonosPos = () => prog.pos + (prog.playing ? (Date.now() - prog.at) / 1000 : 0);
function nudgeVideo(d) {
  if (!videoKey) return;
  videoOffsets[videoKey] = videoOffset() + d;
  if (!videoOffsets[videoKey]) delete videoOffsets[videoKey];
  const keys = Object.keys(videoOffsets);
  if (keys.length > 300) delete videoOffsets[keys[0]];
  localStorage.setItem('sonos.videoOffsets', JSON.stringify(videoOffsets));
  seekVideo(sonosPos() + videoOffset());
  updateVideoSync(currentGroup());
}
function seekVideo(sec) { if (videoOn && video && video.found) ytCmd('seekTo', [Math.max(0, sec), true]); }
function syncVideoPlayback(g) {
  if (!videoOn || !video || !video.found || !g) return;
  const playing = isPlaying(g);
  if (playing === videoState) return;
  videoState = playing;
  ytCmd(playing ? 'playVideo' : 'pauseVideo');
}
const ytSearchUrl = t => 'https://www.youtube.com/results?search_query=' + enc(`${t.artist} ${t.title} official video`);
async function loadVideo(g) {
  const t = trackInfo(g);
  const key = t ? `${t.artist}|${t.title}` : '';
  if (key === videoKey) return;
  videoKey = key;
  videoState = null;
  $('#video-sub').textContent = t ? `${t.title} — ${t.artist}` : '';
  if (!t) { video = null; $('#video-body').innerHTML = '<p class="muted">Geen nummer om een clip bij te zoeken.</p>'; return; }
  video = { loading: true };
  $('#video-body').innerHTML = '<p class="muted">Videoclip zoeken…</p>';
  try {
    const r = await api(`video?${new URLSearchParams({ artist: t.artist, title: t.title })}`);
    if (key !== videoKey) return;
    video = r;
  } catch (e) {
    if (key !== videoKey) return;
    video = { error: e.message };
  }
  renderVideo(g);
}
function renderVideo(g) {
  const t = trackInfo(g) || {};
  const body = $('#video-body');
  $('#video-nudge').hidden = !(video && video.found);
  updateVideoSync(g);
  $('#video-sound').parentElement.hidden = !(video && video.found);
  if (video && video.found) {
    const start = g && g.track && g.track.duration ? Math.max(0, Math.floor(sonosPos() + videoOffset())) : 0;
    const q = new URLSearchParams({ autoplay: '1', mute: $('#video-sound').checked ? '0' : '1', start: String(start), playsinline: '1', rel: '0', modestbranding: '1', enablejsapi: '1', origin: location.origin });
    body.innerHTML = `<div class="video-frame"><iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.id)}?${q}" title="Videoclip ${esc(t.title || '')}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>
      <p class="video-note">De clip speelt zonder geluid mee met Sonos. Videoclips hebben vaak een eigen intro, dus helemaal gelijk loopt het niet altijd; gebruik dan "gelijkzetten".</p>`;
    const f = body.querySelector('iframe');
    // eerst aanmelden bij de speler, anders negeert YouTube de bediening
    f.addEventListener('load', () => {
      const hello = () => f.contentWindow && f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), '*');
      hello();
      setTimeout(hello, 1000);
      videoState = null;
      setTimeout(() => syncVideoPlayback(currentGroup()), 1500);
    });
    return;
  }
  const err = video && video.error ? `<p class="muted">Clip zoeken mislukt: ${esc(video.error)}</p>` : '<p class="muted">Geen officiële clip gevonden voor dit nummer.</p>';
  body.innerHTML = `<div class="video-empty">${err}
    <button type="button" class="btn-secondary" id="video-search">${ICON.search} Zoeken op YouTube</button>
    <details class="more"><summary>Automatisch meer clips vinden</summary>
      <p>Clips worden nu gezocht in Wikidata (gratis, maar niet elk nummer staat erin). Met een eigen, gratis YouTube-sleutel vindt de app bijna altijd een clip. Maak er een via de <a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noopener">Google Cloud Console</a> (YouTube Data API v3) en plak hem hier.</p>
      <div class="key-row"><input id="yt-key" class="input" placeholder="YouTube API-sleutel" autocomplete="off"><button type="button" class="btn-secondary" id="yt-key-save">Opslaan</button></div>
    </details></div>`;
}
function openYouTube(url) {
  if (window.sonosApp && window.sonosApp.openVideoWindow) window.sonosApp.openVideoWindow(url);
  else window.open(url, '_blank', 'noopener');
}
$('#video-body').addEventListener('click', async e => {
  if (e.target.closest('#video-search')) { const t = trackInfo(currentGroup()); if (t) openYouTube(ytSearchUrl(t)); }
  if (e.target.closest('#yt-key-save')) {
    try {
      const r = await api('prefs', { youtubeKey: $('#yt-key').value });
      toast(r.youtube ? 'YouTube-sleutel opgeslagen' : 'YouTube-sleutel verwijderd');
      videoKey = null;
      loadVideo(currentGroup());
    } catch (err) { toast(err.message); }
  }
});
function setVideo(on) {
  videoOn = on;
  videoKey = null;
  $('#video-card').hidden = !on;
  if (!on) $('#video-body').innerHTML = '';
  renderNowActions(currentGroup());
  renderPlayerBg(currentGroup()); // de clip-loop wijkt zolang de videoclip open staat
  if (on) $('#video-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
$('#video-btn').addEventListener('click', () => setVideo(!videoOn));
$('#video-close').addEventListener('click', () => setVideo(false));
$('#video-earlier').addEventListener('click', () => nudgeVideo(-2));
$('#video-later').addEventListener('click', () => nudgeVideo(2));
$('#video-sync').addEventListener('click', () => {
  const g = currentGroup();
  if (g && g.track && g.track.duration) seekVideo(sonosPos() + videoOffset());
  videoState = null;
  syncVideoPlayback(g);
});
$('#video-sound').addEventListener('change', e => ytCmd(e.target.checked ? 'unMute' : 'mute'));
$('#video-yt').addEventListener('click', () => {
  const t = trackInfo(currentGroup());
  if (!t) return;
  openYouTube(video && video.found ? `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}` : ytSearchUrl(t));
});

// ---- artiestinfo
const artistHistory = [];
const fmtNum = n => (n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' mln' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));
const MONTHS = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
async function openArtist(name, push = true) {
  if (!name) return;
  const d = $('#artist-dlg');
  if (push) artistHistory.push(name);
  $('#artist-back').hidden = artistHistory.length < 2;
  $('#artist-body').innerHTML = `<div class="ar-loading muted">Informatie over ${esc(name)} ophalen…</div>`;
  if (!d.open) d.showModal();
  try {
    const a = await api(`artist?name=${enc(name)}`);
    if (artistHistory[artistHistory.length - 1] !== name) return;
    renderArtist(a);
  } catch (e) {
    $('#artist-body').innerHTML = `<p class="muted">Informatie ophalen mislukt: ${esc(e.message)}</p>`;
  }
}
function renderArtist(a) {
  const yr = s => (s ? String(s).slice(0, 4) : '');
  const type = { Group: 'Band', Person: 'Artiest', Orchestra: 'Orkest', Choir: 'Koor', Character: 'Personage' }[a.type] || '';
  let country = a.country;
  try { if (a.countryCode) country = new Intl.DisplayNames(['nl'], { type: 'region' }).of(a.countryCode); } catch { /* Engelse naam */ }
  const facts = [type, country, a.begin ? (a.type === 'Person' ? `geboren ${yr(a.begin)}` : `sinds ${yr(a.begin)}`) + (a.end ? (a.type === 'Person' ? ` · overleden ${yr(a.end === true ? '' : a.end)}` : ` · gestopt ${yr(a.end === true ? '' : a.end)}`) : '') : '']
    .filter(Boolean).join(' · ');
  const stats = [a.fans ? `${fmtNum(a.fans)} fans op Deezer` : '', a.albums ? `${a.albums} albums` : ''].filter(Boolean).join(' · ');
  const gig = a.concerts || { events: [] };
  let concerts;
  if (gig.events && gig.events.length) {
    concerts = `<div class="ar-events">${gig.events.map(ev => {
      const dt = ev.date ? new Date(ev.date) : null;
      return `<div class="ev"><div class="ev-date">${dt ? `<b>${dt.getDate()}</b><span>${MONTHS[dt.getMonth()]} ${dt.getFullYear() !== new Date().getFullYear() ? dt.getFullYear() : ''}</span>` : ''}</div>
        <div class="ev-where"><div>${esc([ev.city, ev.country].filter(Boolean).join(', '))}</div><div class="muted">${esc(ev.venue || ev.name)}</div></div>
        ${ev.url ? `<a class="btn-secondary small" href="${esc(ev.url)}" target="_blank" rel="noopener">${ICON.ticket} Tickets</a>` : ''}</div>`;
    }).join('')}</div>`;
  } else if (gig.configured) {
    concerts = `<p class="muted">${gig.error ? 'Concerten ophalen mislukt: ' + esc(gig.error) : 'Geen aangekondigde concerten gevonden bij Ticketmaster.'}</p>`;
  } else {
    concerts = `<p class="muted">Bekijk of ${esc(a.name)} op tour is:</p>`;
  }
  const searchLinks = `<div class="ar-links" style="margin-top:8px">
    <a class="btn-secondary small" href="${esc(a.search.songkick)}" target="_blank" rel="noopener">Songkick</a>
    <a class="btn-secondary small" href="${esc(a.search.bandsintown)}" target="_blank" rel="noopener">Bandsintown</a>
    <a class="btn-secondary small" href="${esc(a.search.ticketmaster)}" target="_blank" rel="noopener">Ticketmaster</a></div>`;
  const keyBox = gig.configured ? '' : `<details class="more" style="margin-top:10px"><summary>Concerten direct in de app tonen</summary>
    <p>Met een gratis Ticketmaster-sleutel zie je hier de aankomende concerten met datum, zaal en tickets. Maak er een op <a href="https://developer.ticketmaster.com/" target="_blank" rel="noopener">developer.ticketmaster.com</a> (de "Consumer Key") en plak hem hier.</p>
    <div class="key-row"><input id="tm-key" class="input" placeholder="Ticketmaster Consumer Key" autocomplete="off"><button type="button" class="btn-secondary" id="tm-key-save">Opslaan</button></div></details>`;
  $('#artist-body').innerHTML = `
    <div class="ar-head">
      ${a.image ? `<img class="ar-img" src="${esc(a.image)}" alt="">` : `<div class="ar-img">${ICON.user}</div>`}
      <div><h2 class="ar-name">${esc(a.name)}</h2>
        <div class="ar-facts">${esc(facts)}</div>
        ${stats ? `<div class="ar-facts">${esc(stats)}</div>` : ''}
        ${a.genres.length ? `<div class="ar-tags">${a.genres.map(x => `<span class="ar-tag">${esc(x)}</span>`).join('')}</div>` : ''}</div>
    </div>
    ${a.bio ? `<div class="ar-sec"><h3>Over</h3><p class="ar-bio">${esc(a.bio.text)}</p>
      <div class="ar-src">Bron: <a href="${esc(a.bio.url)}" target="_blank" rel="noopener">Wikipedia${a.bio.lang === 'en' ? ' (Engels)' : ''}</a> · lees verder</div></div>` : ''}
    <div class="ar-sec"><h3>Concerten en tour</h3>${concerts}${searchLinks}${keyBox}</div>
    ${a.members.length ? `<div class="ar-sec"><h3>Leden</h3><div class="ar-members">${a.members.sort((x, y) => x.past - y.past).map(m => `<span class="${m.past ? 'past' : ''}" title="${m.past ? 'Voormalig lid' : 'Lid'}${m.from ? ' · ' + yr(m.from) + '–' + yr(m.to) : ''}">${esc(m.name)}</span>`).join('')}</div></div>` : ''}
    ${a.top.length ? `<div class="ar-sec"><h3>Populaire nummers</h3><div class="ar-top">${a.top.map((t, i) => `<div class="li clickable" role="button" tabindex="0" data-top="${i}" title="Opties"><div class="li-art">${t.art ? `<img src="${esc(t.art)}" alt="" loading="lazy">` : ICON.note}</div><div class="li-text"><div class="li-title">${esc(t.title)}</div><div class="li-sub">${esc(t.album || '')}</div></div></div>`).join('')}</div></div>` : ''}
    ${a.related.length ? `<div class="ar-sec"><h3>Vergelijkbare artiesten</h3><div class="ar-related">${a.related.map(r => `<button type="button" data-artist="${esc(r.name)}">${r.picture ? `<img src="${esc(r.picture)}" alt="" loading="lazy">` : ''}${esc(r.name)}</button>`).join('')}</div></div>` : ''}
    ${a.links.length ? `<div class="ar-sec"><h3>Links</h3><div class="ar-links">${a.links.map(l => `<a class="btn-secondary small" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('')}</div></div>` : ''}
    <p class="ar-credit">Gegevens: <a href="https://musicbrainz.org${a.mbid ? '/artist/' + esc(a.mbid) : ''}" target="_blank" rel="noopener">MusicBrainz</a>, Wikipedia, Deezer${gig.configured ? ', Ticketmaster' : ''}.</p>`;
  $('#artist-dlg').scrollTop = 0;
  artistShown = a;
  albumShown = null;
  // Spotify-knoppen onder de kop
  $('#artist-body .ar-head > div').insertAdjacentHTML('beforeend', `<div class="ar-sp">
      ${spReady() ? `<button type="button" class="btn-primary small" data-sp-artist-play>${ICON.play} Afspelen op ${playWhere()}</button>` : ''}
      <button type="button" class="btn-secondary small sp-btn" data-spotify-artist>${ICON.spotify} ${spotifyApp ? 'Openen in Spotify' : 'Spotify (web)'}</button></div>`);
  // populaire nummers: aanklikken = afspelen (met Spotify-koppeling), ⋯ = opties
  $('#artist-body').querySelectorAll('.ar-top [data-top]').forEach(row => {
    const t = a.top[+row.dataset.top];
    row.title = spReady() ? `Afspelen: ${t.title}` : 'Opties';
    row.querySelector('.li-art').insertAdjacentHTML('beforeend', `<span class="sp-play">${spReady() ? ICON.play : ICON.more}</span>`);
    row.insertAdjacentHTML('beforeend', `<button type="button" class="icon-btn small sp-more" data-top-more="${row.dataset.top}" aria-label="Meer opties voor ${esc(t.title)}">${ICON.more}</button>`);
  });
}
let artistShown = null;
$('#artist-body').addEventListener('click', async e => {
  if (albumShown && !artistShown) {
    const am = e.target.closest('[data-atrack-more]');
    if (am) { e.stopPropagation(); const t = albumShown.tracks[+am.dataset.atrackMore]; if (t) songMenu(am, { artist: t.artist || albumShown.artist, title: t.title }); return; }
    const at = e.target.closest('[data-atrack]');
    if (at) {
      const t = albumShown.tracks[+at.dataset.atrack];
      if (!t) return;
      if (!spReady()) return songMenu(at, { artist: t.artist || albumShown.artist, title: t.title });
      at.classList.add('loading');
      // het album vanaf dit nummer, zodat het daarna gewoon doorloopt
      const body = albumShown.spotifyId ? { kind: 'album', id: albumShown.spotifyId, title: albumShown.title, startTitle: t.title } : { kind: 'find', artist: t.artist || albumShown.artist, title: t.title };
      spPlay(body, albumShown.spotifyId ? 'replace' : 'now', `${t.title} afspelen`).finally(() => at.classList.remove('loading'));
      return;
    }
    if (e.target.closest('[data-sp-album-play]')) return spPlay({ kind: 'album', id: albumShown.spotifyId, title: albumShown.title }, 'replace', `${albumShown.title} afspelen`);
    if (e.target.closest('[data-spotify-album]')) return openInSpotify('album', `${albumShown.title} ${albumShown.artist}`, albumShown.spotifyId);
  }
  const more = e.target.closest('[data-top-more]');
  if (more && artistShown) { e.stopPropagation(); const t = artistShown.top[+more.dataset.topMore]; if (t) songMenu(more, { artist: artistShown.name, title: t.title, album: t.album }); return; }
  const top = e.target.closest('[data-top]');
  if (top && artistShown) {
    const t = artistShown.top[+top.dataset.top];
    if (!t) return;
    if (!spReady()) return songMenu(top, { artist: artistShown.name, title: t.title, album: t.album });
    top.classList.add('loading');
    spPlay({ kind: 'find', artist: artistShown.name, title: t.title }, 'now', `${t.title} afspelen`).finally(() => top.classList.remove('loading'));
    return;
  }
  if (e.target.closest('[data-sp-artist-play]') && artistShown) return spPlay({ kind: 'artist', title: artistShown.name }, 'replace', `Nummers van ${artistShown.name} afspelen`);
  if (e.target.closest('[data-spotify-artist]') && artistShown) return openInSpotify('artist', artistShown.name, artistShown.spotifyId);
  // Spotify-link uit MusicBrainz: in de Spotify-app openen als die er is
  const spLink = e.target.closest('a[href*="open.spotify.com/"]');
  if (spLink && spotifyApp) {
    const m = /open\.spotify\.com\/(artist|track|album)\/([A-Za-z0-9]+)/.exec(spLink.href);
    if (m) { e.preventDefault(); return openInSpotify(m[1], '', m[2]); }
  }
  const alsoOn = e.target.closest('[data-album-open]');
  if (alsoOn && albumShown) return openAlbum(albumShown.artist, alsoOn.dataset.albumOpen);
  const rel = e.target.closest('[data-artist]');
  if (rel) return openArtist(rel.dataset.artist);
  if (e.target.closest('#tm-key-save')) {
    try {
      const r = await api('prefs', { ticketmasterKey: $('#tm-key').value });
      toast(r.ticketmaster ? 'Ticketmaster-sleutel opgeslagen' : 'Sleutel verwijderd');
      openArtist(artistHistory[artistHistory.length - 1], false);
    } catch (err) { toast(err.message); }
  }
});
$('#artist-back').addEventListener('click', () => {
  artistHistory.pop();
  const e = artistHistory[artistHistory.length - 1];
  if (typeof e === 'string') openArtist(e, false); else if (e) openAlbum(e.artist, e.album, false);
});
$('#artist-dlg').addEventListener('close', () => { artistHistory.length = 0; });
const artistOfCurrent = () => { const t = trackInfo(currentGroup()); return t && t.artist; };
$('#artist').addEventListener('click', () => { if ($('#artist').classList.contains('artist-link')) openArtist(artistOfCurrent()); });
const openCurrentAlbum = () => { const g = currentGroup(); const t = trackInfo(g); if (t && g.track.album) openAlbum(t.artist, g.track.album); };
$('#album').addEventListener('click', () => { if ($('#album').classList.contains('artist-link')) openCurrentAlbum(); });
$('#album').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && $('#album').classList.contains('artist-link')) { e.preventDefault(); openCurrentAlbum(); } });
$('#artist').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && $('#artist').classList.contains('artist-link')) { e.preventDefault(); openArtist(artistOfCurrent()); } });
$('#lf-artist').addEventListener('click', () => openArtist(artistOfCurrent()));

// ------------------------------------------------------------------ Nummers en artiesten: menu met Spotify
// Zonder koppeling: openen in de Spotify-app (of de webspeler) via zoeken. Met een Spotify-koppeling
// komen er afspeelopties bij (spotifyActions, verderop).
let spotifyApp = null; // null = onbekend; in de Windows-app nagevraagd
if (window.sonosApp && window.sonosApp.hasSpotify) window.sonosApp.hasSpotify().then(v => { spotifyApp = v; }).catch(() => { });
function openInSpotify(kind, q, id) {
  // id (van de koppeling) gaat direct naar het nummer/de artiest, anders zoeken
  const uri = id ? `spotify:${kind}:${id}` : `spotify:search:${encodeURIComponent(q)}`;
  const web = id ? `https://open.spotify.com/${kind}/${id}` : `https://open.spotify.com/search/${encodeURIComponent(q)}`;
  if (spotifyApp && window.sonosApp.openSpotify) return window.sonosApp.openSpotify(uri);
  window.open(web, '_blank', 'noopener');
}
const firstArtistName = a => (a || '').split(/\s+(?:ft\.?|feat\.?|featuring|x|vs\.?|&|met)\s+|,/i)[0].trim();
function songMenu(anchor, s) {
  const artist = firstArtistName(s.artist);
  openMenu(anchor, [
    ...spotifyActions('track', s),
    { label: spotifyApp ? 'Openen in Spotify' : 'Openen in Spotify (web)', run: () => openInSpotify('track', `${s.title} ${artist}`.trim(), s.spotifyId) },
    ...(artist || s.album ? ['-'] : []),
    ...(s.album && artist ? [{ label: `Album: ${s.album}`, run: () => openAlbum(artist, s.album) }] : []),
    ...(artist ? [{ label: `Over ${artist}`, run: () => openArtist(artist) }] : []),
  ]);
}

// ------------------------------------------------------------------ Albuminfo (in hetzelfde venster als de artiestinfo)
let albumShown = null;
async function openAlbum(artist, album, push = true) {
  if (!album) return;
  const d = $('#artist-dlg');
  const entry = { artist, album };
  if (push) artistHistory.push(entry);
  $('#artist-back').hidden = artistHistory.length < 2;
  $('#artist-body').innerHTML = `<div class="ar-loading muted">Informatie over ${esc(album)} ophalen…</div>`;
  if (!d.open) d.showModal();
  try {
    const a = await api(`album?${new URLSearchParams({ artist: artist || '', album })}`);
    if (artistHistory[artistHistory.length - 1] !== entry && push) return;
    renderAlbum(a, artist);
  } catch (e) {
    $('#artist-body').innerHTML = `<p class="muted">Informatie ophalen mislukt: ${esc(e.message)}</p>`;
  }
}
function renderAlbum(a, askedArtist) {
  albumShown = a;
  artistShown = null;
  const body = $('#artist-body');
  const spBtn = `<button type="button" class="btn-secondary small sp-btn" data-spotify-album>${ICON.spotify} ${spotifyApp ? 'Openen in Spotify' : 'Spotify (web)'}</button>`;
  if (!a.found) {
    body.innerHTML = `<div class="ar-head"><div class="ar-img al-img">${ICON.note}</div><div><h2 class="ar-name">${esc(a.title)}</h2>
      ${a.artist ? `<button type="button" class="artist-link al-artist" data-artist="${esc(a.artist)}">${esc(a.artist)}</button>` : ''}
      <p class="muted" style="margin-top:8px">Geen gegevens gevonden over dit album.</p><div class="ar-sp">${spBtn}</div></div></div>`;
    return;
  }
  const mins = Math.round(a.duration / 60);
  const typ = { album: 'Album', single: 'Single', ep: 'EP', compile: 'Verzamelalbum' }[a.type] || 'Album';
  const facts = [typ, a.released ? a.released.slice(0, 4) : '', a.tracks.length ? `${a.tracks.length} nummers` : '', mins ? `${mins} min` : ''].filter(Boolean).join(' · ');
  const cur = trackInfo(currentGroup());
  const baseT = x => norm(String(x || '').replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, ''));
  const nowT = cur ? baseT(cur.title) : '';
  // precies dezelfde titel gaat voor (anders lichten bijv. ook akoestische versies op)
  const exactNow = cur && a.tracks.some(t => norm(t.title) === norm(cur.title));
  const isNow = t => (exactNow ? norm(t.title) === norm(cur.title) : nowT && baseT(t.title) === nowT);
  const fmtD = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  body.innerHTML = `
    <div class="ar-head">
      ${a.art ? `<img class="ar-img al-img" src="${esc(a.art)}" alt="">` : `<div class="ar-img al-img">${ICON.note}</div>`}
      <div><h2 class="ar-name">${esc(a.title)}</h2>
        <button type="button" class="artist-link al-artist" data-artist="${esc(a.artist)}" title="Meer over ${esc(a.artist)}">${esc(a.artist)}</button>
        <div class="ar-facts">${esc(facts)}</div>
        ${a.label ? `<div class="ar-facts">${esc(a.label)}${a.released ? ' · ' + esc(nlDate(a.released)) : ''}</div>` : ''}
        ${a.genres.length ? `<div class="ar-tags">${a.genres.map(x => `<span class="ar-tag">${esc(x)}</span>`).join('')}</div>` : ''}
        <div class="ar-sp">${spReady() && a.spotifyId ? `<button type="button" class="btn-primary small" data-sp-album-play>${ICON.play} Album afspelen op ${playWhere()}</button>` : ''}${spBtn}</div>
      </div>
    </div>
    <div class="ar-sec"><h3>Nummers</h3><div class="al-tracks">${a.tracks.map((t, i) => `
      <div class="li clickable al-track ${isNow(t) ? 'now' : ''}" role="button" tabindex="0" data-atrack="${i}" title="${spReady() ? `Afspelen: ${esc(t.title)}` : 'Opties'}">
        <span class="al-nr">${i + 1}</span>
        <div class="li-text"><div class="li-title">${esc(t.title)}</div>${t.artist && norm(t.artist) !== norm(a.artist) ? `<div class="li-sub">${esc(t.artist)}</div>` : ''}</div>
        <span class="al-dur">${t.duration ? fmtD(t.duration) : ''}</span>
        <button type="button" class="icon-btn small sp-more" data-atrack-more="${i}" aria-label="Meer opties voor ${esc(t.title)}">${ICON.more}</button>
      </div>`).join('')}</div></div>
    ${a.alsoOn && a.alsoOn.length ? `<div class="ar-sec"><h3>Staat ook op</h3><div class="al-also">${a.alsoOn.map(x => `
      <button type="button" class="al-also-item" data-album-open="${esc(x.title)}" title="Over het album ${esc(x.title)}">
        ${x.art ? `<img src="${esc(x.art)}" alt="" loading="lazy">` : `<span class="al-also-ph">${ICON.note}</span>`}
        <span><b>${esc(x.title)}</b>${x.year ? `<small>${x.year}</small>` : ''}</span></button>`).join('')}</div></div>` : ''}
    <p class="ar-credit">Gegevens: ${a.deezer ? `<a href="${esc(a.deezer)}" target="_blank" rel="noopener">Deezer</a>` : 'Deezer'}${a.spotifyId ? ', Spotify' : ''}.</p>`;
  $('#artist-dlg').scrollTop = 0;
}
function artistMenu(anchor, name, spotifyId) {
  openMenu(anchor, [
    ...spotifyActions('artist', { artist: name, spotifyId }),
    { label: spotifyApp ? 'Openen in Spotify' : 'Openen in Spotify (web)', run: () => openInSpotify('artist', name, spotifyId) },
    '-',
    { label: `Over ${name}`, run: () => openArtist(name) },
  ]);
}
// afspeelopties zodra Spotify gekoppeld is (en Sonos het Spotify-account kent)
const spReady = () => !!(sp.status && sp.status.connected && (selected === 'pc-local' ? sp.status.pc : sp.status.sonos));
const playWhere = () => (selected === 'pc-local' ? 'deze pc' : 'Sonos');
function spPlay(body, mode, done) {
  if (!selected) return;
  return api(`group/${enc(selected)}/spotify-play`, { ...body, mode })
    .then(r => { toast(done || (mode === 'next' ? 'Wordt hierna afgespeeld' : mode === 'add' ? 'Achteraan de wachtrij gezet' : r.count > 1 ? `${r.count} nummers afspelen` : 'Afspelen')); })
    .catch(err => toast(err.message))
    .finally(() => { loadQueue(); if (!sseOk) poll(); });
}
function spotifyActions(kind, s) {
  if (!spReady()) return [];
  if (kind === 'track') {
    const body = s.spotifyId ? { kind: 'track', id: s.spotifyId, title: s.title } : { kind: 'find', artist: s.artist, title: s.title };
    return [
      { label: `Afspelen op ${playWhere()}`, run: () => spPlay(body, 'now') },
      { label: 'Als volgende afspelen', run: () => spPlay(body, 'next') },
      { label: 'Achteraan de wachtrij', run: () => spPlay(body, 'add') },
      '-',
    ];
  }
  if (kind === 'artist') return [{ label: 'Nummers van deze artiest afspelen', run: () => spPlay({ kind: 'artist', id: s.spotifyId, title: s.artist }, 'replace') }, '-'];
  return [];
}

// ------------------------------------------------------------------ Spotify-kaart en instellingen
const sp = { status: null, tab: localStorage.getItem('sonos.spTab') || 'playlists', lists: {}, loading: null };
const SP_TABS = [['playlists', 'Playlists'], ['liked', 'Liked Songs'], ['albums', 'Albums'], ['artists', 'Artiesten'], ['top-tracks', 'Jouw top']];
async function loadSpotifyStatus() {
  try { sp.status = await api('spotify/status'); } catch { sp.status = { configured: false, connected: false }; }
  sp.lists = {};
  renderSpotifySettings();
  renderSpotify();
}
function renderSpotifySettings() {
  const s = sp.status || {};
  $('#sp-connect').hidden = !s.configured || s.connected;
  $('#sp-disconnect').hidden = !s.connected;
  $('#sp-set-status').textContent = s.connected ? `Gekoppeld${s.user ? ' als ' + s.user : ''}${s.sonos ? '' : ' · Sonos kent je Spotify-account nog niet (zet één Spotify-nummer in je Sonos-favorieten)'}`
    : s.configured ? 'Client ID ingevuld. Klik op Koppelen en log in bij Spotify.' : 'Je playlists, Liked Songs en artiesten in de app, en elk nummer afspelen op Sonos';
  // vast adres: Spotify accepteert bij deze inlogmethode elke poort op 127.0.0.1 met hetzelfde pad
  $('#sp-redirect').value = 'http://127.0.0.1:8421/api/spotify/callback';
}
function renderSpotify() {
  const el = $('#spotify');
  const s = sp.status;
  $('.sp-logo').innerHTML = ICON.spotify;
  $('#sp-user').textContent = s && s.connected && s.user ? s.user : '';
  $('#sp-tabs').innerHTML = s && s.connected ? SP_TABS.map(([k, l]) => `<button type="button" class="sp-tab ${sp.tab === k ? 'on' : ''}" data-sp-tab="${k}">${l}</button>`).join('') : '';
  if (!s) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  if (!s.connected) {
    el.innerHTML = `<p class="muted">Koppel je Spotify-account om je playlists, Liked Songs en artiesten hier te zien en elk nummer direct op Sonos af te spelen.</p>
      <div class="ar-links" style="margin-top:10px"><button type="button" class="btn-secondary small" id="sp-open-settings">${s.configured ? 'Koppelen' : 'Instellen'}</button></div>`;
    return;
  }
  const list = sp.lists[sp.tab];
  if (!s.sonos) el.innerHTML = '<p class="lyrics-note">Sonos kent je Spotify-account nog niet. Zet in de Sonos-app één Spotify-nummer of -playlist in je favorieten; daarna kun je hier afspelen.</p>';
  else el.innerHTML = '';
  if (!list) { el.insertAdjacentHTML('beforeend', '<p class="muted">Laden…</p>'); loadSpotifyList(sp.tab); return; }
  if (list.error) { el.insertAdjacentHTML('beforeend', `<p class="muted">${esc(list.error)}</p>`); return; }
  if (!list.length) { el.insertAdjacentHTML('beforeend', '<p class="muted">Hier staat nog niets.</p>'); return; }
  const tracks = list[0].kind === 'track';
  const playAll = tracks && spReady() ? `<div class="sp-bar"><button type="button" class="btn-primary small" data-sp-all>${ICON.play} Alles afspelen</button><span class="muted">${list.length} nummers</span></div>` : '';
  el.insertAdjacentHTML('beforeend', playAll + (tracks
    ? `<div class="sp-tracks">${list.map((t, i) => `<div class="li clickable sp-track" role="button" tabindex="0" data-sp="${i}" title="${s.sonos ? `Afspelen: ${esc(t.title)} (daarna de rest van de lijst)` : 'Opties'}"><div class="li-art">${t.art ? `<img src="${esc(t.art)}" alt="" loading="lazy">` : ICON.note}<span class="sp-play">${ICON.play}</span></div><div class="li-text"><div class="li-title">${esc(t.title)}</div><div class="li-sub">${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</div></div>
        <button class="icon-btn small sp-more" type="button" data-sp-more="${i}" aria-label="Meer opties voor ${esc(t.title)}">${ICON.more}</button></div>`).join('')}</div>`
    : `<div class="favs sp-grid">${list.map((x, i) => `<div class="fav ${x.kind === 'artist' ? 'round' : ''}" role="button" tabindex="0" data-sp="${i}" title="${x.kind === 'artist' ? 'Opties' : 'Afspelen: ' + esc(x.title)}">
        <div class="fav-art">${x.art ? `<img src="${esc(x.art)}" alt="" loading="lazy">` : ICON.note}</div>
        <div class="fav-title">${esc(x.title)}</div><div class="fav-desc">${esc(x.sub || '')}</div>
        <button class="fav-more" type="button" data-sp-more="${i}" aria-label="Meer opties voor ${esc(x.title)}">${ICON.more}</button></div>`).join('')}</div>`));
}
async function loadSpotifyList(tab) {
  if (sp.loading === tab) return;
  sp.loading = tab;
  try { sp.lists[tab] = await api(`spotify/library?type=${tab}`); } catch (e) { sp.lists[tab] = { error: e.message }; }
  sp.loading = null;
  if (sp.tab === tab) renderSpotify();
}
function spItemMenu(anchor, x) {
  if (x.kind === 'track') return songMenu(anchor, { artist: x.artist, title: x.title, album: x.album, spotifyId: x.id });
  if (x.kind === 'album' && !spReady()) return openAlbum(x.sub, x.title);
  if (x.kind === 'artist') return artistMenu(anchor, x.title, x.id);
  const ready = spReady();
  openMenu(anchor, [
    ...(ready ? [
      { label: 'Nu afspelen', run: () => spPlay(x, 'replace', `${x.title} afspelen`) },
      { label: 'Als volgende afspelen', run: () => spPlay(x, 'next') },
      { label: 'Achteraan de wachtrij', run: () => spPlay(x, 'add') }, '-'] : []),
    { label: spotifyApp ? 'Openen in Spotify' : 'Openen in Spotify (web)', run: () => openInSpotify(x.kind, x.title, x.id) },
    ...(x.kind === 'album' ? [{ label: 'Albuminfo', run: () => openAlbum(x.sub, x.title) }] : []),
  ]);
}
$('#sp-tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-sp-tab]');
  if (!b) return;
  sp.tab = b.dataset.spTab;
  localStorage.setItem('sonos.spTab', sp.tab);
  renderSpotify();
});
$('#spotify').addEventListener('click', e => {
  if (e.target.closest('#sp-open-settings')) { $('#settings-btn').click(); $('#sp-setup').open = !(sp.status && sp.status.configured); $('#sp-settings').scrollIntoView({ block: 'center' }); return; }
  const list = sp.lists[sp.tab];
  if (!Array.isArray(list)) return;
  if (e.target.closest('[data-sp-all]')) return spPlay(sp.tab === 'liked' ? { kind: 'liked' } : { kind: 'tracks', tracks: list.map(t => ({ id: t.id, title: t.title })) }, 'replace');
  const more = e.target.closest('[data-sp-more]');
  if (more) { e.stopPropagation(); return spItemMenu(more, list[+more.dataset.spMore]); }
  const b = e.target.closest('[data-sp]');
  if (!b) return;
  const x = list[+b.dataset.sp];
  if ((x.kind === 'playlist' || x.kind === 'album') && spReady()) { b.classList.add('loading'); spPlay(x, 'replace', `${x.title} afspelen`).finally(() => b.classList.remove('loading')); return; }
  // een nummer: meteen afspelen, net als in Spotify gevolgd door de rest van de lijst
  if (x.kind === 'track' && spReady()) {
    const rest = list.slice(+b.dataset.sp).map(t => ({ id: t.id, title: t.title }));
    b.classList.add('loading');
    spPlay({ kind: 'tracks', tracks: rest }, 'replace', `${x.title} afspelen`).finally(() => b.classList.remove('loading'));
    return;
  }
  spItemMenu(b, x);
});
$('#spotify').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-sp]')) { e.preventDefault(); e.target.click(); } });
$('#sp-client-save').addEventListener('click', async () => {
  try {
    const r = await api('prefs', { spotifyClientId: $('#sp-client').value });
    toast(r.spotify ? 'Client ID opgeslagen. Klik op Koppelen.' : 'Client ID verwijderd');
    await loadSpotifyStatus();
  } catch (err) { toast(err.message); }
});
$('#sp-copy').addEventListener('click', () => { navigator.clipboard.writeText($('#sp-redirect').value).then(() => toast('Gekopieerd')).catch(() => $('#sp-redirect').select()); });
$('#sp-connect').addEventListener('click', () => {
  // inloggen gebeurt in je eigen browser; daarna meldt de server dat het gelukt is
  window.open(`http://127.0.0.1:${location.port || 8421}/api/spotify/login`, '_blank', 'noopener');
  toast('Log in bij Spotify in je browser en kom daarna terug');
});
$('#sp-disconnect').addEventListener('click', async () => {
  if (!confirm('Spotify ontkoppelen? Je kunt later opnieuw koppelen.')) return;
  try { await api('spotify/logout', {}); loadSpotifyStatus(); } catch (err) { toast(err.message); }
});
api('prefs').then(p => { $('#sp-client').value = p.spotifyClientId || ''; }).catch(() => { });
loadSpotifyStatus();

// ------------------------------------------------------------------ Contextmenu en invoervenster
function openMenu(anchor, items) {
  const m = $('#ctx-menu');
  // in een geopend venster (dialog) moet het menu ín dat venster staan, anders valt het erachter
  const host = anchor.closest('dialog[open]') || document.body;
  if (m.parentElement !== host) host.appendChild(m);
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr>'
    : `<button role="menuitem" data-i="${i}" class="${it.danger ? 'danger' : ''} ${it.cls || ''}">${esc(it.label)}</button>`)).join('');
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
  m.style.top = (r.bottom + h + 8 > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  anchor.setAttribute('aria-expanded', 'true');
  m.onclick = e => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    closeMenu();
    items[+b.dataset.i].run();
  };
  m._anchor = anchor;
  const first = m.querySelector('button');
  if (first) first.focus();
}
function closeMenu() {
  const m = $('#ctx-menu');
  if (m.hidden) return;
  m.hidden = true;
  if (m._anchor) m._anchor.removeAttribute('aria-expanded');
}
// de klik die het menu opent, mag het niet meteen weer sluiten
document.addEventListener('click', e => { const m = $('#ctx-menu'); if (!e.target.closest('#ctx-menu') && !(m._anchor && m._anchor.contains(e.target))) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
window.addEventListener('resize', closeMenu);
document.addEventListener('scroll', closeMenu, true);

// Vervanger voor prompt() (werkt niet in de Windows-app)
function ask(title, value = '', placeholder = '') {
  const d = $('#prompt-dlg');
  $('#prompt-title').textContent = title;
  const input = $('#prompt-input');
  input.value = value;
  input.placeholder = placeholder;
  d.returnValue = '';
  d.showModal();
  input.select();
  return new Promise(resolve => {
    d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? input.value.trim() : null), { once: true });
  });
}

const listItem = (it, actions) => `
  <div class="li ${it.container ? 'nav' : ''}" data-id="${esc(it.id)}">
    <div class="li-art">${it.art ? `<img src="${esc(it.art)}" alt="" loading="lazy">` : (it.icon || (it.container ? ICON.folder : ICON.note))}</div>
    <div class="li-text"><div class="li-title">${esc(it.title)}</div><div class="li-sub">${esc(it.sub || '')}</div></div>
    <div class="li-actions">${actions}</div>
  </div>`;
const actBtn = (act, icon, label, cls = '') => `<button type="button" class="icon-btn small ${cls}" data-act="${act}" title="${label}" aria-label="${label}">${icon}</button>`;

// ------------------------------------------------------------------ Bladeren (Sonos-playlists en muziekbibliotheek)
let browseStack = [];
let browseData = null;
async function browseOpen(entry, refresh = false) {
  const body = $('#browse-body');
  if (!refresh) body.innerHTML = '<p class="muted">Laden…</p>';
  $('#browse-title').textContent = entry.title;
  $('#browse-back').hidden = browseStack.length < 2;
  try {
    const r = await api(`browse?id=${enc(entry.id)}`);
    if (browseStack[browseStack.length - 1] !== entry) return;
    browseData = r;
    renderBrowse();
  } catch (e) {
    body.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
function renderBrowse() {
  const r = browseData;
  const body = $('#browse-body');
  if (!r.items.length) {
    const top = browseStack[browseStack.length - 1];
    body.innerHTML = `<p class="muted">${top.id === 'SQ:' ? 'Nog geen Sonos-playlists. Bewaar je wachtrij als playlist via "opslaan als playlist".'
      : top.id.startsWith('A:') ? 'Niets gevonden. De muziekbibliotheek toont muziek van gedeelde mappen of een NAS die je in de Sonos-app hebt toegevoegd.'
      : 'Leeg.'}</p>`;
    return;
  }
  body.innerHTML = r.items.map(it => listItem(it,
    (it.playable ? actBtn('play', ICON.play, 'Afspelen') + actBtn('menu', ICON.more, 'Meer opties') : '')
    + (it.container ? `<span class="li-chev">${ICON.chevron}</span>` : ''))).join('')
    + (r.total > r.start + r.items.length ? `<div class="li-more"><button type="button" class="link-btn" data-act="more">Meer laden (${r.total - r.start - r.items.length} over)</button></div>` : '');
}
$('#browse-btn').addEventListener('click', () => {
  browseStack = [{ id: 'root', title: 'Bladeren' }];
  $('#browse-dlg').showModal();
  browseOpen(browseStack[0]);
});
$('#browse-back').addEventListener('click', () => {
  if (browseStack.length > 1) browseStack.pop();
  browseOpen(browseStack[browseStack.length - 1]);
});
function playBrowsed(id, mode = 'replace') {
  return api(`group/${enc(selected)}/browse-play`, { id, mode })
    .then(() => { toast(mode === 'next' ? 'Wordt hierna afgespeeld' : mode === 'add' ? 'Achteraan de wachtrij gezet' : 'Wordt afgespeeld'); loadQueue(); })
    .catch(err => toast(err.message));
}
$('#browse-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (b && b.dataset.act === 'more') {
    b.disabled = true;
    const top = browseStack[browseStack.length - 1];
    try {
      const r = await api(`browse?id=${enc(top.id)}&start=${browseData.start + browseData.items.length}`);
      browseData = { ...r, start: browseData.start, items: browseData.items.concat(r.items) };
      renderBrowse();
    } catch (err) { toast(err.message); b.disabled = false; }
    return;
  }
  const row = e.target.closest('.li');
  if (!row) return;
  const it = browseData.items.find(x => x.id === row.dataset.id);
  if (!it) return;
  if (b && b.dataset.act === 'play') return playBrowsed(it.id);
  if (b && b.dataset.act === 'menu') {
    e.stopPropagation();
    return openMenu(b, [
      { label: 'Nu afspelen', run: () => playBrowsed(it.id) },
      { label: 'Als volgende afspelen', run: () => playBrowsed(it.id, 'next') },
      { label: 'Achteraan de wachtrij', run: () => playBrowsed(it.id, 'add') },
      ...(it.deletable ? ['-', { label: 'Playlist verwijderen', danger: true, run: async () => {
        if (!confirm(`Playlist "${it.title}" verwijderen? Dit kan niet ongedaan worden gemaakt.`)) return;
        try { await api(`playlists/${enc(it.id)}/delete`, {}); toast('Playlist verwijderd'); } catch (err) { toast(err.message); }
        browseOpen(browseStack[browseStack.length - 1], true);
      } }] : []),
    ]);
  }
  if (it.container) {
    browseStack.push({ id: it.id, title: it.title });
    browseOpen(browseStack[browseStack.length - 1]);
  }
});

// ------------------------------------------------------------------ Radio zoeken (TuneIn)
let radioResults = [];
$('#radio-btn').addEventListener('click', () => {
  $('#radio-dlg').showModal();
  $('#radio-q').focus();
  $('#radio-q').select();
});
$('#radio-form').addEventListener('submit', async e => {
  if (e.submitter && e.submitter.value !== 'search') return;
  e.preventDefault();
  const q = $('#radio-q').value.trim();
  if (!q) return;
  const body = $('#radio-body');
  body.innerHTML = '<p class="muted">Zoeken…</p>';
  try {
    radioResults = await api(`radio/search?q=${enc(q)}`);
    body.innerHTML = radioResults.length
      ? radioResults.map(st => listItem({ ...st, icon: ICON.radio, sub: [st.sub, st.bitrate && `${st.bitrate} kbit/s`].filter(Boolean).join(' · ') },
        actBtn('play', ICON.play, 'Afspelen') + actBtn('fav', ICON.star, 'Opslaan als Sonos-favoriet'))).join('')
      : '<p class="muted">Geen zenders gevonden.</p>';
  } catch (err) {
    body.innerHTML = `<p class="muted">${esc(err.message)}</p>`;
  }
});
$('#radio-body').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  const row = e.target.closest('.li');
  if (!b || !row) return;
  const st = radioResults.find(x => x.id === row.dataset.id);
  if (!st) return;
  b.disabled = true;
  try {
    if (b.dataset.act === 'play') {
      await api(`group/${enc(selected)}/radio-play`, { id: st.id, title: st.title, art: st.art });
      toast(`${st.title} wordt afgespeeld`);
    } else {
      await api('radio/favorite', { id: st.id, title: st.title, art: st.art });
      toast(`${st.title} opgeslagen in je Sonos-favorieten`);
    }
  } catch (err) { toast(err.message); }
  b.disabled = false;
});

// ------------------------------------------------------------------ Wekker-editor
const DAYS = [['1', 'ma'], ['2', 'di'], ['3', 'wo'], ['4', 'do'], ['5', 'vr'], ['6', 'za'], ['0', 'zo']];
const daysFromRecurrence = r => (r === 'DAILY' ? '0123456' : r === 'WEEKDAYS' ? '12345' : r === 'WEEKENDS' ? '06' : r && r.startsWith('ON_') ? r.slice(3) : '');
function recurrenceFromDays(d) {
  const set = [...new Set(d)].sort().join('');
  if (!set) return 'ONCE';
  if (set === '0123456') return 'DAILY';
  if (set === '12345') return 'WEEKDAYS';
  if (set === '06') return 'WEEKENDS';
  return 'ON_' + set;
}
let alarmEditing = null;
function allRooms() {
  return groups.filter(g => !g.virtual).flatMap(g => g.members).sort((a, b) => a.name.localeCompare(b.name));
}
async function openAlarm(a) {
  alarmEditing = a ? a.id : null;
  $('#alarm-dlg-title').textContent = a ? 'Wekker bewerken' : 'Nieuwe wekker';
  $('#alarm-delete').hidden = !a;
  if (favorites === null) await loadFavorites();
  const g = currentGroup();
  $('#al-time').value = a ? a.time : '07:00';
  $('#al-room').innerHTML = allRooms().map(m => `<option value="${esc(m.uuid)}">${esc(m.name)}</option>`).join('');
  $('#al-room').value = a ? a.roomId : (g ? g.coordinator : '');
  $('#al-source').innerHTML = '<option value="buzzer">Sonos-wekkergeluid</option>'
    + (favorites || []).map(f => `<option value="${esc(f.id)}">${esc(f.title)}</option>`).join('')
    + (a && a.sourceId === 'keep' ? `<option value="keep">${esc(a.source)} (huidig)</option>` : '');
  $('#al-source').value = a ? a.sourceId : 'buzzer';
  const days = daysFromRecurrence(a ? a.recurrence : 'WEEKDAYS');
  $('#al-days').innerHTML = DAYS.map(([d, l]) => `<button type="button" data-day="${d}" class="${days.includes(d) ? 'on' : ''}" aria-pressed="${days.includes(d)}">${l}</button>`).join('');
  const vol = $('#al-volume');
  vol.value = a ? a.volume : 20;
  vol.style.setProperty('--fill', fillOf(vol, +vol.value));
  $('#al-vol-val').textContent = vol.value;
  const dur = a ? a.duration : '01:00:00';
  if (![...$('#al-duration').options].some(o => o.value === dur)) $('#al-duration').insertAdjacentHTML('beforeend', `<option value="${esc(dur)}">${esc(dur)}</option>`);
  $('#al-duration').value = dur;
  $('#alarm-dlg').showModal();
}
$('#al-days').addEventListener('click', e => {
  const b = e.target.closest('[data-day]');
  if (!b) return;
  b.classList.toggle('on');
  b.setAttribute('aria-pressed', b.classList.contains('on'));
});
$('#al-volume').addEventListener('input', e => {
  e.target.style.setProperty('--fill', fillOf(e.target, +e.target.value));
  $('#al-vol-val').textContent = e.target.value;
});
$('#alarm-form').addEventListener('submit', async e => {
  if (!e.submitter || e.submitter.value !== 'save') return;
  e.preventDefault();
  const days = [...document.querySelectorAll('#al-days .on')].map(b => b.dataset.day).join('');
  const body = {
    time: $('#al-time').value,
    recurrence: recurrenceFromDays(days),
    roomId: $('#al-room').value,
    sourceId: $('#al-source').value,
    volume: +$('#al-volume').value,
    duration: $('#al-duration').value,
    enabled: true,
  };
  if (alarmEditing) delete body.enabled; // aan/uit blijft zoals het was
  try {
    await api(alarmEditing ? `alarms/${enc(alarmEditing)}` : 'alarms', body);
    $('#alarm-dlg').close();
    toast(alarmEditing ? 'Wekker opgeslagen' : `Wekker gezet om ${body.time}`);
    loadAlarms();
  } catch (err) { toast(err.message); }
});
$('#alarm-delete').addEventListener('click', async () => {
  if (!alarmEditing || !confirm('Deze wekker verwijderen?')) return;
  try {
    await api(`alarms/${enc(alarmEditing)}/delete`, {});
    $('#alarm-dlg').close();
    toast('Wekker verwijderd');
    loadAlarms();
  } catch (err) { toast(err.message); }
});

// ------------------------------------------------------------------ Scènes
const fmtKey = k => (k || '').replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl').replace(/\+/g, ' + ');
function renderScenes() {
  const el = $('#scenes');
  if (scenes === null) { el.innerHTML = '<p class="muted">Laden…</p>'; return; }
  if (scenes.error) { el.innerHTML = `<p class="muted">${esc(scenes.error)}</p>`; return; }
  if (!scenes.length) {
    el.innerHTML = '<p class="muted">Met een scène start je in één klik bijvoorbeeld "Ochtend": de kamers samen, het juiste volume en je favoriete zender. Of zet alles uit.</p>';
    return;
  }
  const roomName = u => (allRooms().find(m => m.uuid === u) || {}).name;
  el.innerHTML = scenes.map(sc => {
    const sub = sc.action === 'pause-all' ? 'Alles pauzeren'
      : [sc.rooms.map(roomName).filter(Boolean).join(' + ') || 'Kamers niet gevonden', sc.favoriteTitle, sc.volume !== null ? `volume ${sc.volume}` : ''].filter(Boolean).join(' · ');
    const bad = hotkeyBad.includes(sc.hotkey);
    return `<div class="scene" data-scene="${esc(sc.id)}">
      <div class="scene-text"><div class="scene-name">${esc(sc.name)}${sc.hotkey && window.sonosApp ? `<span class="kbd ${bad ? 'bad' : ''}" title="${bad ? 'Deze sneltoets is al in gebruik door een ander programma' : 'Sneltoets'}">${esc(fmtKey(sc.hotkey))}</span>` : ''}</div>
        <div class="scene-sub">${esc(sub)}</div></div>
      <button class="icon-btn small" data-scene-edit="${esc(sc.id)}" aria-label="Scène ${esc(sc.name)} bewerken" title="Bewerken">${ICON.edit}</button>
      <button class="btn-primary small" data-scene-run="${esc(sc.id)}">${ICON.play} Start</button>
    </div>`;
  }).join('');
}
$('#scenes').addEventListener('click', async e => {
  const run = e.target.closest('[data-scene-run]');
  if (run) {
    run.disabled = true;
    try {
      await api(`scenes/${enc(run.dataset.sceneRun)}/run`, {});
      const sc = scenes.find(x => x.id === run.dataset.sceneRun);
      if (sc && sc.action === 'play' && sc.rooms[0]) { select(sc.rooms[0]); poll(); }
    } catch (err) { toast(err.message); }
    run.disabled = false;
    return;
  }
  const edit = e.target.closest('[data-scene-edit]');
  if (edit) openScene(scenes.find(x => x.id === edit.dataset.sceneEdit));
});
$('#scene-new').addEventListener('click', () => openScene(null));

let sceneEditing = null;
let sceneRooms = [];
let sceneHotkey = '';
function renderSceneRooms() {
  $('#sc-rooms').innerHTML = allRooms().map(m => {
    const i = sceneRooms.indexOf(m.uuid);
    return `<button type="button" class="chip ${i >= 0 ? 'on' : ''}" data-room="${esc(m.uuid)}"><span class="order">${i >= 0 ? i + 1 : '+'}</span>${esc(m.name)}</button>`;
  }).join('');
}
function syncSceneForm() {
  const play = document.querySelector('[name=sc-action]:checked').value === 'play';
  document.querySelectorAll('.sc-play').forEach(el => { el.hidden = !play; el.style.display = play ? '' : 'none'; });
  $('#sc-volume').disabled = !$('#sc-setvol').checked;
  $('#sc-vol-val').textContent = $('#sc-volume').value;
  $('#sc-volume').style.setProperty('--fill', fillOf($('#sc-volume'), +$('#sc-volume').value));
  $('#sc-hotkey').value = fmtKey(sceneHotkey);
}
async function openScene(sc) {
  sceneEditing = sc ? sc.id : null;
  $('#scene-dlg-title').textContent = sc ? 'Scène bewerken' : 'Nieuwe scène';
  $('#scene-delete').hidden = !sc;
  if (favorites === null) await loadFavorites();
  $('#sc-name').value = sc ? sc.name : '';
  document.querySelector(`[name=sc-action][value="${sc ? sc.action : 'play'}"]`).checked = true;
  const g = currentGroup();
  sceneRooms = sc ? sc.rooms.slice() : (g ? g.members.map(m => m.uuid) : []);
  if (g && !sc) sceneRooms.sort((a, b) => (a === g.coordinator ? -1 : b === g.coordinator ? 1 : 0));
  renderSceneRooms();
  $('#sc-fav').innerHTML = '<option value="">Niets nieuws starten, alleen afspelen</option>'
    + (favorites || []).map(f => `<option value="${esc(f.id)}">${esc(f.title)}</option>`).join('');
  $('#sc-fav').value = sc && sc.favoriteId && (favorites || []).some(f => f.id === sc.favoriteId) ? sc.favoriteId : '';
  $('#sc-setvol').checked = !!(sc && sc.volume !== null);
  $('#sc-volume').value = sc && sc.volume !== null ? sc.volume : (g ? g.volume : 20);
  sceneHotkey = sc ? sc.hotkey || '' : '';
  $('#sc-hotkey-row').hidden = !window.sonosApp;
  $('#sc-hotkey-row').style.display = window.sonosApp ? '' : 'none';
  $('#sc-hotkey-msg').textContent = window.sonosApp ? 'Werkt overal in Windows, ook als de app in het systeemvak staat.' : '';
  syncSceneForm();
  $('#scene-dlg').showModal();
}
$('#sc-rooms').addEventListener('click', e => {
  const b = e.target.closest('[data-room]');
  if (!b) return;
  const u = b.dataset.room;
  sceneRooms = sceneRooms.includes(u) ? sceneRooms.filter(x => x !== u) : sceneRooms.concat(u);
  renderSceneRooms();
});
$('#scene-form').addEventListener('change', syncSceneForm);
$('#sc-volume').addEventListener('input', syncSceneForm);

// sneltoets opnemen
const KEYNAME = { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', '+': 'Plus' };
$('#sc-hotkey').addEventListener('focus', e => { e.target.classList.add('recording'); e.target.placeholder = 'Druk nu een combinatie, bijv. Ctrl + Alt + 1'; });
$('#sc-hotkey').addEventListener('blur', e => { e.target.classList.remove('recording'); e.target.placeholder = 'Klik en druk een toetscombinatie'; });
$('#sc-hotkey').addEventListener('keydown', async e => {
  if (e.key === 'Tab') return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') { e.target.blur(); return; }
  if (e.key === 'Backspace' || e.key === 'Delete') { sceneHotkey = ''; syncSceneForm(); return; }
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
  const isF = /^F\d{1,2}$/.test(e.key);
  if (!mods.length && !isF) { $('#sc-hotkey-msg').textContent = 'Gebruik Ctrl en/of Alt samen met een toets, of een F-toets.'; return; }
  let key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : /^Digit\d$/.test(e.code) ? e.code.slice(5) : /^Numpad\d$/.test(e.code) ? 'num' + e.code.slice(6) : KEYNAME[e.key] || (e.key.length === 1 ? e.key.toUpperCase() : e.key);
  const accel = [...mods, key].join('+');
  const ok = await window.sonosApp.checkHotkey(accel);
  if (!ok) { $('#sc-hotkey-msg').textContent = `${fmtKey(accel)} is al in gebruik door een ander programma. Kies een andere.`; return; }
  if (scenes.some(x => x.hotkey === accel && x.id !== sceneEditing)) { $('#sc-hotkey-msg').textContent = `${fmtKey(accel)} hoort al bij een andere scène.`; return; }
  sceneHotkey = accel;
  $('#sc-hotkey-msg').textContent = 'Sneltoets ingesteld.';
  syncSceneForm();
});
$('#sc-hotkey-clear').addEventListener('click', () => { sceneHotkey = ''; syncSceneForm(); });
$('#scene-form').addEventListener('submit', async e => {
  if (!e.submitter || e.submitter.value !== 'save') return;
  e.preventDefault();
  const action = document.querySelector('[name=sc-action]:checked').value;
  const favId = $('#sc-fav').value;
  const fav = (favorites || []).find(f => f.id === favId);
  const body = {
    name: $('#sc-name').value,
    action,
    rooms: action === 'play' ? sceneRooms : [],
    favoriteId: fav ? fav.id : null,
    favoriteTitle: fav ? fav.title : null,
    volume: action === 'play' && $('#sc-setvol').checked ? +$('#sc-volume').value : null,
    hotkey: window.sonosApp ? sceneHotkey : (scenes.find(x => x.id === sceneEditing) || {}).hotkey || '',
  };
  try {
    await api(sceneEditing ? `scenes/${enc(sceneEditing)}` : 'scenes', body);
    $('#scene-dlg').close();
    loadScenes();
  } catch (err) { toast(err.message); }
});
$('#scene-delete').addEventListener('click', async () => {
  if (!sceneEditing || !confirm('Deze scène verwijderen?')) return;
  try {
    await api(`scenes/${enc(sceneEditing)}/delete`, {});
    $('#scene-dlg').close();
    loadScenes();
  } catch (err) { toast(err.message); }
});

// ------------------------------------------------------------------ Windows-mediabediening (SMTC)
// Chromium meldt zich bij Windows aan zodra er een mediaspeler met media-sessie loopt.
// Een stil, herhalend geluidje houdt die sessie vast; de knoppen bedienen Sonos.
let appSettings = {};
let smtcAudio = null;
function silentWav() {
  const rate = 8000, n = rate; // 1 seconde stilte
  const b = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => [...t].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); b.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt ');
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, rate, true); b.setUint32(28, rate * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true);
  str(36, 'data'); b.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function smtcSetup() {
  smtcAudio = new Audio(silentWav());
  smtcAudio.loop = true;
  const ms = navigator.mediaSession;
  const g = () => groups.find(x => x.id === selected);
  ms.setActionHandler('play', () => { const x = g(); if (x && !isPlaying(x)) togglePlay(x); });
  ms.setActionHandler('pause', () => { const x = g(); if (x && isPlaying(x)) togglePlay(x); });
  ms.setActionHandler('stop', () => { const x = g(); if (x && isPlaying(x)) togglePlay(x); });
  ms.setActionHandler('nexttrack', () => act(`group/${enc(selected)}/next`));
  ms.setActionHandler('previoustrack', () => act(`group/${enc(selected)}/previous`));
}
let smtcSig = '';
function updateSmtc() {
  if (!window.sonosApp || !('mediaSession' in navigator)) return;
  const g = groups.find(x => x.id === selected);
  if (!appSettings.smtc || !g) {
    if (smtcAudio) { smtcAudio.pause(); navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; }
    smtcSig = '';
    return;
  }
  if (!smtcAudio) smtcSetup();
  const playing = isPlaying(g);
  const t = g.track || {};
  const sig = JSON.stringify([g.id, t.title, t.artist, t.album, t.art, playing]);
  if (sig === smtcSig) return;
  smtcSig = sig;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: g.empty ? 'Niets aan het afspelen' : t.title || g.name,
    artist: [t.artist, g.name].filter(Boolean).join(' — '),
    album: t.album || '',
    artwork: t.art ? [{ src: t.art, sizes: '300x300' }] : [{ src: '/icon.svg', sizes: '512x512', type: 'image/svg+xml' }],
  });
  navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  // het stille geluid loopt alleen mee als Sonos speelt, zodat de pc gewoon in slaap kan vallen
  if (playing && smtcAudio.paused) smtcAudio.play().catch(() => { });
  if (!playing && !smtcAudio.paused) smtcAudio.pause();
}

// ------------------------------------------------------------------ Windows-app
if (window.sonosApp) {
  const app = window.sonosApp;
  const btn = $('#settings-btn');
  btn.innerHTML = ICON.gear;
  btn.hidden = false;

  const fill = s => {
    document.querySelectorAll('[data-setting]').forEach(el => { el.checked = !!s[el.dataset.setting]; });
  };
  btn.addEventListener('click', async () => {
    fill(await app.getSettings());
    $('#version').textContent = 'versie ' + (await app.getVersion());
    $('#settings').showModal();
  });
  $('#settings').addEventListener('change', async e => {
    const el = e.target;
    if (!el.matches('[data-setting]')) return;
    const r = await app.setSetting(el.dataset.setting, el.checked);
    fill(r.settings);
    if (r.message) toast(r.message);
  });

  const showUpdate = u => {
    $('#update-status').textContent = u.text || '';
    if (u.state === 'downloaded') {
      $('#update-text').textContent = `Versie ${u.version} is gedownload.`;
      $('#update-bar').hidden = false;
    }
  };
  app.onUpdateStatus(showUpdate);
  app.getUpdateStatus().then(showUpdate);
  $('#check-updates').addEventListener('click', () => {
    $('#update-status').textContent = 'Controleren…';
    app.checkForUpdates();
  });
  $('#update-install').addEventListener('click', () => app.installUpdate());

  // pc-geluid naar Sonos
  const pcBtn = $('#pc-btn');
  pcBtn.hidden = false;
  pcBtn.title = 'Het geluid van deze pc afspelen op de gekozen Sonos-kamer (ongeveer 2 seconden vertraging, niet geschikt voor video)';
  const showPc = st => { pcBtn.classList.toggle('on', !!(st && st.active)); };
  app.onPcAudioStatus(st => { showPc(st); if (st.error) toast('Pc-geluid: ' + st.error); });
  app.getPcAudioStatus().then(showPc);
  pcBtn.addEventListener('click', async () => {
    const g = currentGroup();
    if (!g) return;
    if (g.source === 'pc' && isPlaying(g)) { act(`group/${enc(g.id)}/pause`); return; }
    pcBtn.disabled = true;
    toast(`Pc-geluid starten op ${g.name}…`);
    const r = await app.startPcAudio(g.id);
    pcBtn.disabled = false;
    if (r && r.error) toast('Pc-geluid: ' + r.error);
    else toast(`Pc-geluid speelt op ${g.name} (ongeveer 2 seconden vertraging)`);
  });

  // Windows-mediabediening
  app.getSettings().then(s => { appSettings = s; updateSmtc(); });
  app.onSettings(s => { appSettings = s; updateSmtc(); });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { });
}

// ------------------------------------------------------------------ Start
renderFavorites();
renderAlarms();
renderScenes();
loadScenes();
connect();
poll().then(() => { if (selected) { api('selected', { id: selected }).catch(() => { }); loadQueue(); loadEq(); } });
loadFavorites();
loadAlarms();
