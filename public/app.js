'use strict';

const $ = s => document.querySelector(s);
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
  const r = await fetch('/api/' + path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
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

function applyState(s) {
  groups = s.groups;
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
  if (!g) return;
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
  api('selected', { id }).catch(() => { });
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
    $('#album').textContent = '';
  } else {
    $('#title').textContent = g.empty ? 'Niets aan het afspelen' : (g.track.title || 'Onbekend');
    $('#artist').textContent = g.track.artist || '';
    $('#album').textContent = g.track.album || '';
  }
  document.title = g.track && g.track.title ? `${g.track.title} — Sonos` : 'Sonos Control';

  const art = $('#art');
  const src = g.track && g.track.art;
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
  const all = groups.flatMap(x => x.members.map(m => ({ ...m, groupId: x.id })))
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
  lyricsTick(pos);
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
$('#radio-btn').innerHTML = ICON.radio + 'Radio zoeken';
$('#pc-btn').innerHTML = ICON.pc + 'Pc-geluid';
$('#browse-back').innerHTML = ICON.back;

// ------------------------------------------------------------------ Songtekst en videoclip
// Songteksten komen van LRCLIB (via de server). Met tijden per regel loopt de tekst mee
// met het nummer; bij radio of zonder tijden staat de gewone tekst er.
let lyricsOn = localStorage.getItem('sonos.lyrics') === '1';
let lyricsKey = null;
let lyrics = null;        // { found, synced, plain, ... } of { loading } of { error }
let lyricsLine = -1;
let lyricsUserScroll = 0;
const trackInfo = g => (g && !g.empty && !g.error && ['music', 'radio'].includes(g.source) && g.track.title && g.track.artist ? g.track : null);

function renderNowActions(g) {
  const t = trackInfo(g);
  const lb = $('#lyrics-btn');
  lb.classList.toggle('on', lyricsOn);
  lb.setAttribute('aria-pressed', lyricsOn);
  const v = $('#video-btn');
  v.hidden = !t;
  if (t) {
    v.href = 'https://www.youtube.com/results?search_query=' + enc(`${t.artist} ${t.title} official video`);
    v.title = `Videoclip van "${t.title}" zoeken op YouTube`;
  }
  if (lyricsOn) loadLyrics(g);
}

async function loadLyrics(g) {
  $('#lyrics-card').hidden = !lyricsOn;
  if (!lyricsOn) return;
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
  const el = $('#lyrics');
  const g = currentGroup();
  const t = trackInfo(g);
  const live = !g || !g.track || !g.track.duration; // radio: geen positie, dus niet meelopen
  $('#lyrics-sub').textContent = t ? `${t.title} — ${t.artist}` : '';
  el.className = 'lyrics';
  if (!lyrics || lyrics.none) { el.innerHTML = '<p class="muted">Geen nummer met titel en artiest om een songtekst bij te zoeken.</p>'; return; }
  if (lyrics.loading) { el.innerHTML = '<p class="muted">Songtekst zoeken…</p>'; return; }
  if (lyrics.error) { el.innerHTML = `<p class="muted">Songtekst ophalen mislukt: ${esc(lyrics.error)}</p>`; return; }
  if (!lyrics.found) { el.innerHTML = '<p class="muted">Geen songtekst gevonden voor dit nummer.</p>'; return; }
  if (lyrics.instrumental) { el.innerHTML = '<p class="muted">Instrumentaal nummer.</p>'; return; }
  if (lyrics.synced && lyrics.synced.length && !live) {
    el.classList.add('synced');
    el.innerHTML = lyrics.synced.map((l, i) => (l.text ? `<div class="ln" data-i="${i}" data-t="${l.t}">${esc(l.text)}</div>` : `<div class="ln gap" data-i="${i}"></div>`)).join('');
    el.scrollTop = 0;
    lyricsTick(prog.pos);
  } else {
    el.classList.add('plain');
    el.innerHTML = String(lyrics.plain || '').split('\n').map(l => (l.trim() ? `<div class="ln">${esc(l)}</div>` : '<div class="ln gap"></div>')).join('');
  }
}

function lyricsTick(pos) {
  if (!lyricsOn || !lyrics || !lyrics.synced) return;
  const el = $('#lyrics');
  if (!el.classList.contains('synced')) return;
  const L = lyrics.synced;
  let i = -1;
  for (let k = 0; k < L.length && L[k].t <= pos + 0.25; k++) i = k;
  if (i === lyricsLine) return;
  lyricsLine = i;
  el.querySelectorAll('.ln').forEach(n => {
    const k = +n.dataset.i;
    n.classList.toggle('now', k === i);
    n.classList.toggle('past', k < i);
  });
  const cur = el.querySelector('.ln.now');
  // meescrollen, behalve als de gebruiker net zelf heeft gescrold
  if (cur && Date.now() - lyricsUserScroll > 4000) el.scrollTop = cur.offsetTop - el.offsetTop - el.clientHeight / 2 + cur.offsetHeight / 2;
}

function setLyrics(on) {
  lyricsOn = on;
  localStorage.setItem('sonos.lyrics', on ? '1' : '0');
  lyricsKey = null;
  const g = currentGroup();
  renderNowActions(g);
  $('#lyrics-card').hidden = !on;
  if (on) $('#lyrics-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
$('#lyrics-btn').addEventListener('click', () => setLyrics(!lyricsOn));
$('#lyrics-close').addEventListener('click', () => setLyrics(false));
$('#lyrics').addEventListener('wheel', () => { lyricsUserScroll = Date.now(); }, { passive: true });
$('#lyrics').addEventListener('touchmove', () => { lyricsUserScroll = Date.now(); }, { passive: true });
// op een regel klikken = naar dat moment in het nummer springen
$('#lyrics').addEventListener('click', e => {
  const ln = e.target.closest('.ln[data-t]');
  if (!ln || !$('#lyrics').classList.contains('synced')) return;
  const t = Math.max(0, Math.floor(+ln.dataset.t));
  lyricsUserScroll = 0;
  prog = { ...prog, pos: t, at: Date.now() };
  act(`group/${enc(selected)}/seek`, { position: t });
});

// ------------------------------------------------------------------ Contextmenu en invoervenster
function openMenu(anchor, items) {
  const m = $('#ctx-menu');
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr>'
    : `<button role="menuitem" data-i="${i}" class="${it.danger ? 'danger' : ''}">${esc(it.label)}</button>`)).join('');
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
document.addEventListener('click', e => { if (!e.target.closest('#ctx-menu')) closeMenu(); });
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
  return groups.flatMap(g => g.members).sort((a, b) => a.name.localeCompare(b.name));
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
