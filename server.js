'use strict';
// Sonos Control — lokale server die Sonos-speakers vindt (SSDP / subnet-scan)
// en via UPnP/SOAP op poort 1400 aanstuurt. Geen externe dependencies.

const http = require('http');
const https = require('https');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const PORT = +process.env.PORT || 8420;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const CONFIG_FILE = path.join(__dirname, 'config.json');

let config = {};
let dataDir = __dirname; // waar scenes.json staat
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { /* optioneel */ }

// ---------------------------------------------------------------- XML helpers
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(s) {
  if (s == null) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return String.fromCodePoint(n);
    }
    return ENT[e.toLowerCase()];
  });
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Inhoud van het eerste element met deze naam (namespace-prefix optioneel)
function tag(xml, name) {
  if (!xml) return null;
  const re = new RegExp('<(?:[\\w-]+:)?' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?' + name + '>');
  const m = xml.match(re);
  return m ? m[1] : null;
}
function attrs(s) {
  const o = {};
  for (const m of s.matchAll(/([\w:.-]+)="([^"]*)"/g)) o[m[1]] = decode(m[2]);
  return o;
}
const toSec = t => {
  if (!t || !/^\d+:\d+:\d+/.test(t)) return 0;
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};
const toHms = sec => {
  sec = Math.max(0, Math.round(sec));
  return `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- HTTP / SOAP
function httpGet(url, timeout = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; if (data.length > 200000) req.destroy(); });
      res.on('end', () => (res.statusCode === 200 ? resolve(data) : reject(new Error('HTTP ' + res.statusCode))));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const SERVICES = {
  AVTransport: ['/MediaRenderer/AVTransport/Control', 'urn:schemas-upnp-org:service:AVTransport:1'],
  RenderingControl: ['/MediaRenderer/RenderingControl/Control', 'urn:schemas-upnp-org:service:RenderingControl:1'],
  GroupRenderingControl: ['/MediaRenderer/GroupRenderingControl/Control', 'urn:schemas-upnp-org:service:GroupRenderingControl:1'],
  ContentDirectory: ['/MediaServer/ContentDirectory/Control', 'urn:schemas-upnp-org:service:ContentDirectory:1'],
  ZoneGroupTopology: ['/ZoneGroupTopology/Control', 'urn:schemas-upnp-org:service:ZoneGroupTopology:1'],
  AlarmClock: ['/AlarmClock/Control', 'urn:schemas-upnp-org:service:AlarmClock:1'],
};

const UPNP_ERRORS = {
  701: 'Niet beschikbaar voor deze bron',
  711: 'Niet beschikbaar voor deze bron',
  712: 'Afspeelmodus niet ondersteund door deze bron',
  714: 'Ongeldig mediaformaat',
  800: 'Speaker is onderdeel van een groep',
};

function soap(ip, svc, action, args = {}, timeout = 4000) {
  const [p, urn] = SERVICES[svc];
  const inner = Object.entries(args).map(([k, v]) => `<${k}>${esc(v)}</${k}>`).join('');
  const body = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${urn}">${inner}</u:${action}></s:Body></s:Envelope>`;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: ip, port: 1400, path: p, method: 'POST', timeout,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${urn}#${action}"`,
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode === 200) return resolve(data);
        const code = tag(data, 'errorCode');
        const e = new Error(UPNP_ERRORS[code] || `${action} mislukt (HTTP ${res.statusCode}${code ? ', UPnP ' + code : ''})`);
        e.upnp = code;
        reject(e);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${action}: speaker ${ip} reageert niet`)));
    req.on('error', reject);
    req.end(body);
  });
}

// ---------------------------------------------------------------- Discovery
function localIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.')) out.push(a);
    }
  }
  return out;
}

const SSDP_MSG = Buffer.from(
  'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n' +
  'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n');

async function ssdp(timeout = 2000) {
  const found = new Set();
  await Promise.all(localIPv4().map(ifc => new Promise(resolve => {
    const sock = dgram.createSocket('udp4');
    let closed = false;
    const done = () => { if (!closed) { closed = true; try { sock.close(); } catch { } } resolve(); };
    sock.on('error', done);
    sock.on('message', (m, r) => { if (/Sonos|ZonePlayer/i.test(m.toString())) found.add(r.address); });
    sock.bind(0, ifc.address, () => {
      sock.send(SSDP_MSG, 1900, '239.255.255.250');
      setTimeout(() => { if (!closed) sock.send(SSDP_MSG, 1900, '239.255.255.250'); }, 400);
      setTimeout(done, timeout);
    });
  })));
  return [...found];
}

// Terugval als multicast geblokkeerd is: /24 van elke netwerkkaart afscannen.
async function scanSubnets() {
  const ips = new Set();
  for (const ifc of localIPv4()) {
    const base = ifc.address.split('.').slice(0, 3).join('.');
    for (let i = 1; i < 255; i++) ips.add(`${base}.${i}`);
  }
  const queue = [...ips];
  const found = [];
  await Promise.all(Array.from({ length: 64 }, async () => {
    while (queue.length) {
      const ip = queue.shift();
      try {
        const xml = await httpGet(`http://${ip}:1400/xml/device_description.xml`, 800);
        if (/Sonos/i.test(xml)) found.push(ip);
      } catch { /* geen Sonos */ }
    }
  }));
  return found;
}

let seedIPs = [];
async function discover() {
  let ips = Array.isArray(config.speakers) ? [...config.speakers] : [];
  let how = 'config.json';
  if (!ips.length) { ips = await ssdp(); how = 'SSDP'; }
  if (!ips.length) { ips = await scanSubnets(); how = 'netwerkscan'; }
  seedIPs = ips;
  console.log(ips.length ? `Sonos gevonden via ${how}: ${ips.join(', ')}` : 'Geen Sonos-speakers gevonden.');
}

// ---------------------------------------------------------------- Topology
let topo = { groups: [], players: {}, at: 0 };
let topoPromise = null;

function refreshTopology(force = false) {
  if (!force && topo.groups.length && Date.now() - topo.at < 15000) return Promise.resolve(topo);
  if (!topoPromise) topoPromise = loadTopology().finally(() => { topoPromise = null; });
  return topoPromise;
}

async function loadTopology() {
  if (!seedIPs.length) await discover();
  const candidates = [...new Set([...Object.values(topo.players).map(p => p.ip), ...seedIPs])];
  let xml, lastErr;
  for (const ip of candidates) {
    try { xml = await soap(ip, 'ZoneGroupTopology', 'GetZoneGroupState', {}, 3000); break; } catch (e) { lastErr = e; }
  }
  if (!xml) {
    seedIPs = [];
    topo = { groups: [], players: {}, at: 0 };
    throw new Error(lastErr ? 'Sonos niet bereikbaar: ' + lastErr.message : 'Geen Sonos-speakers gevonden op het netwerk');
  }
  const state = decode(tag(xml, 'ZoneGroupState')) || '';
  const groups = [];
  const players = {};
  for (const g of state.matchAll(/<ZoneGroup\s([^>]*)>([\s\S]*?)<\/ZoneGroup>/g)) {
    const ga = attrs(g[1]);
    const members = [];
    for (const m of g[2].matchAll(/<ZoneGroupMember\s([^>]*?)\/?>/g)) {
      const a = attrs(m[1]);
      if (a.Invisible === '1' || a.IsZoneBridge === '1') continue;
      const ip = ((a.Location || '').match(/\/\/([^:/]+)/) || [])[1];
      if (!ip) continue;
      const p = { uuid: a.UUID, name: a.ZoneName, ip, isCoordinator: a.UUID === ga.Coordinator };
      members.push(p);
      players[p.uuid] = p;
    }
    if (!members.length) continue;
    members.sort((a, b) => (b.isCoordinator - a.isCoordinator) || a.name.localeCompare(b.name));
    const coordinator = players[ga.Coordinator] || members[0];
    groups.push({ id: coordinator.uuid, coordinator, members });
  }
  groups.sort((a, b) => a.coordinator.name.localeCompare(b.coordinator.name));
  topo = { groups, players, at: Date.now() };
  syncSubscriptions().catch(e => console.log('Abonneren mislukt:', e.message));
  return topo;
}

async function getGroup(id) {
  let t = await refreshTopology();
  let g = t.groups.find(x => x.id === id);
  if (!g) { t = await refreshTopology(true); g = t.groups.find(x => x.id === id); }
  if (!g) throw Object.assign(new Error('Groep niet gevonden'), { status: 404 });
  return g;
}
async function getPlayer(uuid) {
  let t = await refreshTopology();
  if (!t.players[uuid]) t = await refreshTopology(true);
  const p = t.players[uuid];
  if (!p) throw Object.assign(new Error('Speaker niet gevonden'), { status: 404 });
  return p;
}

// ---------------------------------------------------------------- State
const STREAM_RE = /^(x-sonosapi-stream|x-sonosapi-radio|x-rincon-mp3radio|x-sonosapi-hls|aac:|hls-radio|pndrradio)/i;
const PLAYMODES = {
  NORMAL: [false, 'none'], REPEAT_ALL: [false, 'all'], REPEAT_ONE: [false, 'one'],
  SHUFFLE_NOREPEAT: [true, 'none'], SHUFFLE: [true, 'all'], SHUFFLE_REPEAT_ONE: [true, 'one'],
};
const absArt = (art, ip) => (art && art.startsWith('/') ? `http://${ip}:1400${art}` : art || null);

async function memberState(m) {
  try {
    const [v, mu] = await Promise.all([
      soap(m.ip, 'RenderingControl', 'GetVolume', { InstanceID: 0, Channel: 'Master' }, 2500),
      soap(m.ip, 'RenderingControl', 'GetMute', { InstanceID: 0, Channel: 'Master' }, 2500),
    ]);
    return { uuid: m.uuid, name: m.name, volume: +tag(v, 'CurrentVolume'), mute: tag(mu, 'CurrentMute') === '1' };
  } catch (e) {
    return { uuid: m.uuid, name: m.name, volume: 0, mute: false, error: e.message };
  }
}

async function groupState(g) {
  const ip = g.coordinator.ip;
  const base = { id: g.id, name: g.members.map(m => m.name).join(' + '), coordinator: g.coordinator.uuid };
  try {
    const [ti, pi, mi, ts, gv, gm, sl, members] = await Promise.all([
      soap(ip, 'AVTransport', 'GetTransportInfo', { InstanceID: 0 }, 2500),
      soap(ip, 'AVTransport', 'GetPositionInfo', { InstanceID: 0 }, 2500),
      soap(ip, 'AVTransport', 'GetMediaInfo', { InstanceID: 0 }, 2500),
      soap(ip, 'AVTransport', 'GetTransportSettings', { InstanceID: 0 }, 2500).catch(() => null),
      soap(ip, 'GroupRenderingControl', 'GetGroupVolume', { InstanceID: 0 }, 2500).catch(() => null),
      soap(ip, 'GroupRenderingControl', 'GetGroupMute', { InstanceID: 0 }, 2500).catch(() => null),
      soap(ip, 'AVTransport', 'GetRemainingSleepTimerDuration', { InstanceID: 0 }, 2500).catch(() => null),
      Promise.all(g.members.map(memberState)),
    ]);

    const uri = decode(tag(pi, 'TrackURI')) || '';
    const mediaUri = decode(tag(mi, 'CurrentURI')) || '';
    const meta = decode(tag(pi, 'TrackMetaData'));
    const mediaMeta = decode(tag(mi, 'CurrentURIMetaData'));
    const val = (xml, name) => decode(tag(xml, name)) || '';

    let title = val(meta, 'title');
    let artist = val(meta, 'creator');
    let album = val(meta, 'album');
    let art = absArt(val(meta, 'albumArtURI'), ip);
    let source = 'music';
    let radioExtra = null;
    const station = val(mediaMeta, 'title');
    const isStream = STREAM_RE.test(mediaUri) || STREAM_RE.test(uri);

    if (/\/pc-audio\.mp3/.test(mediaUri)) {
      source = 'pc'; title = 'Pc-geluid'; artist = 'Geluid van deze computer'; album = '';
    } else if (isStream) {
      source = 'radio';
      const sc = val(meta, 'streamContent');
      if (sc && !/^(ZPSTR_|TYPE=)/.test(sc)) {
        const i = sc.indexOf(' - ');
        if (i > 0) { artist = sc.slice(0, i); title = sc.slice(i + 3); } else { title = sc; artist = ''; }
      } else if (station) {
        // Zonder 'nu speelt'-info bevat dc:title vaak de technische streamnaam
        title = station; artist = '';
      }
      if (station && station !== title) album = station;
      if (!art) art = absArt(val(mediaMeta, 'albumArtURI'), ip);
      radioExtra = { name: station || title, art: absArt(val(mediaMeta, 'albumArtURI'), ip) || art };
    } else if (/^x-rincon-stream:/.test(mediaUri)) {
      source = 'linein'; title = title || 'Line-in'; artist = artist || '';
    } else if (/^x-sonos-htastream:/.test(mediaUri)) {
      source = 'tv'; title = 'TV'; artist = '';
    }

    let radioInfo = null;
    if (radioExtra) {
      // hoes van het nummer erbij zoeken; het zenderlogo blijft apart beschikbaar
      const song = artist && title ? songCover(artist, title) : null;
      if (song) {
        if (norm(song.title) === norm(title)) title = song.title;
        if (norm(song.artist) === norm(artist)) artist = song.artist;
        art = song.art;
        album = song.album || '';
      } else {
        album = '';
      }
      noteRadioTrack(g.id, radioExtra.name, artist, title, song);
      const hist = radioHistory.get(g.id) || [];
      const nowItem = hist[0] && norm(hist[0].title) === norm(title) ? hist[0] : null;
      radioInfo = { station: radioExtra.name, stationArt: radioExtra.art, cover: !!song, trackStart: nowItem ? nowItem.start : null, songLength: song && song.duration || 0, history: hist.slice(1).map(({ start, ...x }) => x) };
    }

    if (tag(ti, 'CurrentTransportState') === 'PLAYING') {
      if (radioExtra) noteListen(g, { kind: 'radio', key: 'r:' + mediaUri, station: radioExtra.name, stationArt: radioExtra.art, artist, title: title === radioExtra.name ? '' : title, art, uri: mediaUri, meta: mediaMeta });
      else if (source === 'music' && title && uri) noteListen(g, { kind: 'track', key: 't:' + uri, artist, title, album, art, uri, meta });
    }

    const pm = PLAYMODES[tag(ts, 'PlayMode')] || [false, 'none'];
    const volume = gv ? +tag(gv, 'CurrentVolume') : Math.round(members.reduce((s, m) => s + m.volume, 0) / members.length);
    return {
      ...base,
      state: tag(ti, 'CurrentTransportState') || 'STOPPED',
      source,
      track: {
        title, artist, album, art,
        duration: toSec(tag(pi, 'TrackDuration')),
        position: toSec(tag(pi, 'RelTime')),
        number: +tag(pi, 'Track') || 0,
      },
      radio: radioInfo,
      empty: !mediaUri && !uri,
      queueActive: mediaUri.startsWith('x-rincon-queue:'),
      sleep: sl ? toSec(tag(sl, 'RemainingSleepTimerDuration')) : 0,
      shuffle: pm[0], repeat: pm[1],
      volume, mute: gm ? tag(gm, 'CurrentMute') === '1' : members.every(m => m.mute),
      members,
    };
  } catch (e) {
    topo.at = 0; // volgende keer topologie opnieuw laden
    return { ...base, error: e.message, members: g.members.map(m => ({ uuid: m.uuid, name: m.name, volume: 0, mute: false })) };
  }
}

// ---------------------------------------------------------------- Radio: hoes en geschiedenis
// Radiozenders geven alleen "artiest - titel" door. De hoes en het album zoeken we op bij Deezer (geen sleutel nodig).
const coverCache = new Map(); // sleutel -> { at, value } (value null = niet gevonden; undefined = bezig)
function songCover(artist, title) {
  const key = norm(artist) + '|' + norm(title);
  const hit = coverCache.get(key);
  if (hit && (hit.value !== undefined || Date.now() - hit.at < 30000)) return hit.value || null;
  coverCache.set(key, { at: Date.now(), value: undefined });
  findSongCover(artist, title)
    .then(v => { coverCache.set(key, { at: Date.now(), value: v }); if (v) scheduleStatePush(50); })
    .catch(() => coverCache.set(key, { at: Date.now(), value: null }));
  if (coverCache.size > 500) coverCache.delete(coverCache.keys().next().value);
  return null;
}
async function findSongCover(artist, title) {
  const first = artist.split(/\s+(?:ft\.?|feat\.?|featuring|x|vs\.?|&|and|met)\s+|,|\//i)[0].trim();
  const t = title.replace(/\s*[([].*?[)\]]\s*/g, ' ').trim();
  const q = `artist:"${first}" track:"${t}"`;
  const r = await getJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10`, 8000, 'Deezer');
  const nt = norm(t), na = norm(first);
  const hits = (r.data || []).filter(x => {
    const xt = norm(x.title), xa = norm(x.artist && x.artist.name);
    return (xt === nt || xt.startsWith(nt + ' ')) && (xa.includes(na) || na.includes(xa));
  });
  if (!hits.length) return null;
  // liefst een echt album, anders de single
  const best = hits.find(x => x.album && norm(x.album.title) !== norm(x.title)) || hits[0];
  return {
    title: best.title_short || best.title,
    artist: best.artist.name,
    album: best.album && norm(best.album.title) !== norm(best.title) ? best.album.title : '',
    art: best.album && (best.album.cover_xl || best.album.cover_big),
    thumb: best.album && best.album.cover_medium,
    duration: best.duration || 0,
  };
}
const radioHistory = new Map(); // groep -> laatste nummers, nieuwste eerst
const radioSawGap = new Map(); // groep -> zender zonder nummerinfo gezien (reclame/nieuws), dus het volgende begin is bekend
function noteRadioTrack(groupId, station, artist, title, song) {
  if (!title || title === station) { radioSawGap.set(groupId, true); return; }
  const list = radioHistory.get(groupId) || [];
  const top = list[0];
  if (top && top.station === station && norm(top.title) === norm(title) && norm(top.artist) === norm(artist)) {
    if (song && !top.art) top.art = song.thumb || song.art;
    return;
  }
  // begintijd alleen als we de wissel zelf hebben gezien (anders zaten we al midden in het nummer)
  const sawChange = !!(top && top.station === station) || !!radioSawGap.get(groupId);
  radioSawGap.delete(groupId);
  list.unshift({ station, artist, title, art: song ? song.thumb || song.art : null, at: Date.now(), start: sawChange ? Date.now() : null });
  radioHistory.set(groupId, list.filter(x => x.station === station).slice(0, 11));
}

// ---------------------------------------------------------------- Luistergeschiedenis
// Alleen op deze computer bewaard (listening.json naast de instellingen), voor "Recent gespeeld"
// en de luisterstatistieken. Een nummer telt zodra het speelt; bij radio ook de nummers die langskomen.
const listenFile = () => path.join(dataDir, 'listening.json');
let listen = null;
let listenTimer = null;
const listenLast = new Map(); // groep -> sleutel van wat er speelt
const LISTEN_DAYS = 365;
function loadListen() {
  if (listen) return listen;
  try { listen = JSON.parse(fs.readFileSync(listenFile(), 'utf8')); } catch { listen = null; }
  if (!listen || !Array.isArray(listen.plays) || !Array.isArray(listen.recent)) listen = { plays: [], recent: [] };
  return listen;
}
function saveListenSoon() {
  clearTimeout(listenTimer);
  listenTimer = setTimeout(() => {
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(listenFile(), JSON.stringify(listen)); } catch { }
  }, 3000);
  listenTimer.unref && listenTimer.unref();
}
function noteListen(g, x) {
  const L = loadListen();
  const now = Date.now();
  const room = g.members.map(m => m.name).join(' + ');
  // wat er speelt: een nummer, of bij radio het nummer op de zender
  const playKey = `${x.key}|${norm(x.artist || '')}|${norm(x.title || '')}`;
  if (listenLast.get(g.id) === playKey) return;
  listenLast.set(g.id, playKey);
  if (x.title) {
    L.plays.push({ t: now, room, kind: x.kind, artist: x.artist || '', title: x.title, station: x.station || '', art: x.art || null });
    const cut = now - LISTEN_DAYS * 864e5;
    if (L.plays.length > 100000 || L.plays[0].t < cut) L.plays = L.plays.filter(p => p.t >= cut).slice(-100000);
  }
  // recent: de zender als geheel, of het losse nummer
  const item = x.kind === 'radio'
    ? { id: '', key: x.key, kind: 'radio', title: x.station, artist: '', art: x.stationArt || null, uri: x.uri, meta: x.meta, t: now, room }
    : { id: '', key: x.key, kind: 'track', title: x.title, artist: x.artist || '', album: x.album || '', art: x.art || null, uri: x.uri, meta: x.meta, t: now, room };
  item.id = require('crypto').createHash('sha1').update(item.key).digest('hex').slice(0, 12);
  if (!x.noRecent) L.recent = [item, ...L.recent.filter(r => r.key !== item.key)].slice(0, 40);
  saveListenSoon();
}
// Afspelen op "Deze pc" (radio in de app, Spotify via de Spotify-app) telt mee in de statistieken,
// maar komt niet in "Recent gespeeld": die lijst is om iets opnieuw op een Sonos-speaker te starten.
const PC_LISTEN_GROUP = { id: 'pc-local', members: [{ name: 'Deze pc' }] };
function notePcListen(b) {
  const kind = b.kind === 'radio' ? 'radio' : 'track';
  const str = (v, n = 300) => typeof v === 'string' ? v.slice(0, n) : '';
  const station = str(b.station), artist = str(b.artist), title = str(b.title);
  const art = /^https?:\/\//.test(b.art || '') ? str(b.art, 1000) : null;
  if (kind === 'radio' && !station) return;
  if (kind === 'track' && !title) return;
  noteListen(PC_LISTEN_GROUP, { kind, key: kind === 'radio' ? 'pc-r:' + norm(station) : 'pc-t:', station, artist, title: kind === 'radio' && norm(title) === norm(station) ? '' : title, art, noRecent: true });
}
function recentList() {
  return loadListen().recent.slice(0, 24).map(({ uri, meta, key, ...r }) => r);
}
// src: 'all', 'own' (zelf gekozen: Spotify, wachtrij, playlists) of 'radio'
function listeningStats(days, src = 'all', n = 5) {
  const d = Math.max(1, Math.min(LISTEN_DAYS, +days || 7));
  const now = Date.now();
  const from = now - d * 864e5;
  const plays = loadListen().plays.filter(p => p.t >= from && (src === 'radio' ? p.kind === 'radio' : src === 'own' ? p.kind !== 'radio' : true));
  const top = (keyOf, label, n = 5) => {
    const m = new Map();
    for (const p of plays) {
      const k = keyOf(p);
      if (!k) continue;
      const e = m.get(k) || { ...label(p), count: 0 };
      e.count++;
      if (!e.art && p.art) e.art = p.art;
      m.set(k, e);
    }
    return [...m.values()].sort((a, b) => b.count - a.count).slice(0, n);
  };
  const firstArtist = a => (a || '').split(/\s+(?:ft\.?|feat\.?|featuring|x|vs\.?|&|met)\s+|,/i)[0].trim();
  const perDay = [];
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  for (let i = Math.min(d, 14) - 1; i >= 0; i--) {
    const s = day0.getTime() - i * 864e5;
    perDay.push({ day: new Date(s).toISOString().slice(0, 10), count: plays.filter(p => p.t >= s && p.t < s + 864e5).length });
  }
  const hours = Array(24).fill(0);
  for (const p of plays) hours[new Date(p.t).getHours()]++;
  // extra's voor de terugblik (Wrapped)
  const weekdays = Array(7).fill(0);
  const dayCount = new Map();
  for (const p of plays) {
    const dt = new Date(p.t);
    weekdays[dt.getDay()]++;
    const k = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    dayCount.set(k, (dayCount.get(k) || 0) + 1);
  }
  const busiest = [...dayCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const sortedDays = [...dayCount.keys()].sort();
  let streak = 0, run = 0, prev = null;
  for (const k of sortedDays) {
    const t = new Date(k + 'T12:00').getTime();
    run = prev && Math.round((t - prev) / 864e5) === 1 ? run + 1 : 1;
    streak = Math.max(streak, run);
    prev = t;
  }
  const first = plays[0];
  return {
    days: d, src,
    uniqueArtists: new Set(plays.map(p => norm(firstArtist(p.artist))).filter(Boolean)).size,
    uniqueTracks: new Set(plays.map(p => norm(p.artist) + '|' + norm(p.title))).size,
    activeDays: dayCount.size, streak, weekdays,
    busiestDay: busiest ? { day: busiest[0], count: busiest[1] } : null,
    first: first ? { title: first.title, artist: first.artist, art: first.art, t: first.t, station: first.station } : null,
    total: plays.length,
    since: loadListen().plays.length ? loadListen().plays[0].t : null,
    radio: plays.filter(p => p.kind === 'radio').length,
    artists: top(p => norm(firstArtist(p.artist)), p => ({ name: firstArtist(p.artist) }), n),
    tracks: top(p => norm(p.artist) + '|' + norm(p.title), p => ({ title: p.title, artist: p.artist }), n),
    stations: top(p => p.kind === 'radio' && p.station, p => ({ name: p.station }), Math.min(n, 5)),
    rooms: top(p => p.room, p => ({ name: p.room }), 5),
    perDay, hours,
  };
}
function clearListening() {
  listen = { plays: [], recent: [] };
  listenLast.clear();
  try { fs.unlinkSync(listenFile()); } catch { }
  return { ok: true };
}
async function playRecent(g, id) {
  const r = loadListen().recent.find(x => x.id === id);
  if (!r) throw Object.assign(new Error('Niet meer gevonden in de geschiedenis'), { status: 404 });
  if (r.kind === 'radio') return playUri(g, r.uri, r.meta);
  // een los nummer: direct na het huidige nummer in de wachtrij zetten en daarheen springen
  const ip = g.coordinator.ip;
  const I = { InstanceID: 0 };
  const [mi, pi] = await Promise.all([soap(ip, 'AVTransport', 'GetMediaInfo', I), soap(ip, 'AVTransport', 'GetPositionInfo', I)]);
  if (!(decode(tag(mi, 'CurrentURI')) || '').startsWith('x-rincon-queue:')) return playUri(g, r.uri, r.meta);
  const at = (+tag(pi, 'Track') || 0) + 1;
  const res = await soap(ip, 'AVTransport', 'AddURIToQueue', { ...I, EnqueuedURI: r.uri, EnqueuedURIMetaData: r.meta, DesiredFirstTrackNumberEnqueued: at, EnqueueAsNext: 1 }, SLOW);
  const nr = +tag(res, 'FirstTrackNumberEnqueued') || at;
  await soap(ip, 'AVTransport', 'Seek', { ...I, Unit: 'TRACK_NR', Target: nr });
  return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
}

// ---------------------------------------------------------------- Favorites
let favCache = [];
async function loadFavorites() {
  const t = await refreshTopology();
  const ip = t.groups[0] && t.groups[0].coordinator.ip;
  if (!ip) return [];
  const r = await soap(ip, 'ContentDirectory', 'Browse', {
    ObjectID: 'FV:2', BrowseFlag: 'BrowseDirectChildren', Filter: '*',
    StartingIndex: 0, RequestedCount: 200, SortCriteria: '',
  });
  const didl = decode(tag(r, 'Result')) || '';
  favCache = [];
  for (const it of didl.matchAll(/<item\s([^>]*)>([\s\S]*?)<\/item>/g)) {
    const a = attrs(it[1]);
    const body = it[2];
    favCache.push({
      id: a.id,
      title: decode(tag(body, 'title')) || '',
      description: decode(tag(body, 'description')) || '',
      art: absArt(decode(tag(body, 'albumArtURI')), ip),
      uri: decode(tag(body, 'res')) || '',
      meta: decode(tag(body, 'resMD')) || '',
    });
    const f = favCache[favCache.length - 1];
    f.queueable = isQueueable(f.uri, f.meta);
  }
  return favCache;
}

const SLOW = 30000;
// Streams (radio) spelen direct; nummers, albums en playlists gaan via de wachtrij.
function isQueueable(uri, meta = '') {
  if (STREAM_RE.test(uri) || /audioBroadcast/.test(meta)) return false;
  return /^(x-rincon-cpcontainer|x-rincon-playlist|file:|x-sonos-spotify|x-sonos-http|x-sonosprog-http|x-file-cifs|http)/i.test(uri);
}

// mode: 'replace' (wachtrij vervangen en afspelen), 'next' (na het huidige nummer), 'add' (achteraan)
async function playUri(g, uri, meta, mode = 'replace') {
  const ip = g.coordinator.ip;
  const I = { InstanceID: 0 };
  if (!isQueueable(uri, meta)) {
    if (mode !== 'replace') throw Object.assign(new Error('Radio kan niet aan de wachtrij worden toegevoegd'), { status: 400 });
    await soap(ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: uri, CurrentURIMetaData: meta }, SLOW);
    return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
  }
  if (mode === 'replace') {
    await soap(ip, 'AVTransport', 'RemoveAllTracksFromQueue', I);
    await soap(ip, 'AVTransport', 'AddURIToQueue', {
      ...I, EnqueuedURI: uri, EnqueuedURIMetaData: meta, DesiredFirstTrackNumberEnqueued: 0, EnqueueAsNext: 0,
    }, SLOW); // playlists ophalen bij een streamingdienst kan even duren
    await soap(ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: `x-rincon-queue:${g.coordinator.uuid}#0`, CurrentURIMetaData: '' });
    return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
  }
  let at = 0;
  if (mode === 'next') {
    const [mi, pi] = await Promise.all([
      soap(ip, 'AVTransport', 'GetMediaInfo', I),
      soap(ip, 'AVTransport', 'GetPositionInfo', I),
    ]);
    if ((decode(tag(mi, 'CurrentURI')) || '').startsWith('x-rincon-queue:')) at = (+tag(pi, 'Track') || 0) + 1;
  }
  return soap(ip, 'AVTransport', 'AddURIToQueue', {
    ...I, EnqueuedURI: uri, EnqueuedURIMetaData: meta, DesiredFirstTrackNumberEnqueued: at, EnqueueAsNext: mode === 'next' ? 1 : 0,
  }, SLOW);
}

async function playFavorite(g, favId, mode) {
  if (!favCache.length) await loadFavorites();
  const f = favCache.find(x => x.id === favId);
  if (!f) throw Object.assign(new Error('Favoriet niet gevonden'), { status: 404 });
  return playUri(g, f.uri, f.meta, mode);
}

// ---------------------------------------------------------------- Actions
const clamp = v => Math.max(0, Math.min(100, Math.round(+v || 0)));
const MODE_OF = (sh, rep) => Object.keys(PLAYMODES).find(k => PLAYMODES[k][0] === sh && PLAYMODES[k][1] === rep);

async function groupAction(id, action, body) {
  const g = await getGroup(id);
  const ip = g.coordinator.ip;
  const I = { InstanceID: 0 };
  switch (action) {
    case 'play': return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 });
    case 'pause':
      return soap(ip, 'AVTransport', 'Pause', I).catch(e => {
        if (e.upnp === '701') return soap(ip, 'AVTransport', 'Stop', I); // radio kan soms alleen stoppen
        throw e;
      });
    case 'next': return soap(ip, 'AVTransport', 'Next', I);
    case 'previous': return soap(ip, 'AVTransport', 'Previous', I);
    case 'seek': return soap(ip, 'AVTransport', 'Seek', { ...I, Unit: 'REL_TIME', Target: toHms(body.position) });
    case 'volume':
      await soap(ip, 'GroupRenderingControl', 'SnapshotGroupVolume', I).catch(() => { });
      return soap(ip, 'GroupRenderingControl', 'SetGroupVolume', { ...I, DesiredVolume: clamp(body.volume) });
    case 'mute': return soap(ip, 'GroupRenderingControl', 'SetGroupMute', { ...I, DesiredMute: body.mute ? 1 : 0 });
    case 'playmode': {
      const ts = await soap(ip, 'AVTransport', 'GetTransportSettings', I);
      const [sh, rep] = PLAYMODES[tag(ts, 'PlayMode')] || [false, 'none'];
      const mode = MODE_OF(body.shuffle ?? sh, body.repeat ?? rep);
      return soap(ip, 'AVTransport', 'SetPlayMode', { ...I, NewPlayMode: mode });
    }
    case 'favorite': return playFavorite(g, body.id, body.mode);
    case 'recent-play': return playRecent(g, body.id);
    case 'spotify-play': return spotifyPlay(g, body);
    case 'browse-play': return playBrowsed(g, body.id, body.mode);
    case 'radio-play': return playRadio(g, body);
    case 'pc-audio': return playPcAudio(g);
    case 'sleep':
      return soap(ip, 'AVTransport', 'ConfigureSleepTimer', {
        ...I, NewSleepTimerDuration: +body.minutes > 0 ? toHms(+body.minutes * 60) : '',
      });
    case 'queue-play': {
      const mi = await soap(ip, 'AVTransport', 'GetMediaInfo', I);
      if (!(decode(tag(mi, 'CurrentURI')) || '').startsWith('x-rincon-queue:')) {
        await soap(ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: `x-rincon-queue:${g.coordinator.uuid}#0`, CurrentURIMetaData: '' });
      }
      await soap(ip, 'AVTransport', 'Seek', { ...I, Unit: 'TRACK_NR', Target: String(Math.max(1, Math.floor(+body.n) || 1)) });
      return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 });
    }
    case 'queue-remove':
      return soap(ip, 'AVTransport', 'RemoveTrackFromQueue', { ...I, ObjectID: `Q:0/${Math.floor(+body.n) || 0}`, UpdateID: 0 });
    case 'queue-clear': return soap(ip, 'AVTransport', 'RemoveAllTracksFromQueue', I);
    case 'queue-move': {
      // van positie 'from' naar positie 'to' (beide 1-based, 'to' = plek na het verplaatsen)
      const from = Math.floor(+body.from), to = Math.floor(+body.to);
      if (!(from >= 1 && to >= 1) || from === to) return null;
      return soap(ip, 'AVTransport', 'ReorderTracksInQueue', {
        ...I, StartingIndex: from, NumberOfTracks: 1, InsertBefore: to > from ? to + 1 : to, UpdateID: 0,
      });
    }
    case 'queue-save': {
      const title = String(body.title || '').trim().slice(0, 100);
      if (!title) throw Object.assign(new Error('Geef de playlist een naam'), { status: 400 });
      return soap(ip, 'AVTransport', 'SaveQueue', { ...I, Title: title, ObjectID: '' }, 10000);
    }
    default: throw Object.assign(new Error('Onbekende actie'), { status: 400 });
  }
}

async function playerAction(uuid, action, body) {
  const p = await getPlayer(uuid);
  const I = { InstanceID: 0 };
  switch (action) {
    case 'volume': return soap(p.ip, 'RenderingControl', 'SetVolume', { ...I, Channel: 'Master', DesiredVolume: clamp(body.volume) });
    case 'mute': return soap(p.ip, 'RenderingControl', 'SetMute', { ...I, Channel: 'Master', DesiredMute: body.mute ? 1 : 0 });
    case 'join': {
      const target = await getPlayer(body.coordinator);
      await soap(p.ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: `x-rincon:${target.uuid}`, CurrentURIMetaData: '' });
      return refreshTopology(true);
    }
    case 'leave':
      await soap(p.ip, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', I);
      return refreshTopology(true);
    case 'eq': {
      const eq = v => Math.max(-10, Math.min(10, Math.round(+v || 0)));
      if ('bass' in body) await soap(p.ip, 'RenderingControl', 'SetBass', { ...I, DesiredBass: eq(body.bass) });
      if ('treble' in body) await soap(p.ip, 'RenderingControl', 'SetTreble', { ...I, DesiredTreble: eq(body.treble) });
      if ('loudness' in body) await soap(p.ip, 'RenderingControl', 'SetLoudness', { ...I, Channel: 'Master', DesiredLoudness: body.loudness ? 1 : 0 });
      if ('nightMode' in body) await soap(p.ip, 'RenderingControl', 'SetEQ', { ...I, EQType: 'NightMode', DesiredValue: body.nightMode ? 1 : 0 });
      if ('speech' in body) await soap(p.ip, 'RenderingControl', 'SetEQ', { ...I, EQType: 'DialogLevel', DesiredValue: body.speech ? 1 : 0 });
      return null;
    }
    default: throw Object.assign(new Error('Onbekende actie'), { status: 400 });
  }
}

// ---------------------------------------------------------------- Wachtrij
async function getQueue(id) {
  const g = await getGroup(id);
  const ip = g.coordinator.ip;
  const r = await soap(ip, 'ContentDirectory', 'Browse', {
    ObjectID: 'Q:0', BrowseFlag: 'BrowseDirectChildren', Filter: '*',
    StartingIndex: 0, RequestedCount: 500, SortCriteria: '',
  }, 10000);
  const didl = decode(tag(r, 'Result')) || '';
  const items = [];
  for (const it of didl.matchAll(/<item\s([^>]*)>([\s\S]*?)<\/item>/g)) {
    const m = (attrs(it[1]).id || '').match(/Q:0\/(\d+)/);
    const b = it[2];
    items.push({
      n: m ? +m[1] : items.length + 1,
      title: decode(tag(b, 'title')) || '',
      artist: decode(tag(b, 'creator')) || '',
      album: decode(tag(b, 'album')) || '',
      art: absArt(decode(tag(b, 'albumArtURI')), ip),
    });
  }
  return { items, total: +tag(r, 'TotalMatches') || items.length };
}

// ---------------------------------------------------------------- Bladeren
// Sonos-playlists (SQ:) en de muziekbibliotheek (A:...). Items worden onthouden zodat
// afspelen/toevoegen alleen een id nodig heeft.
const browseCache = new Map();
const BROWSE_ROOT = [
  ['SQ:', 'Sonos-playlists'],
  ['A:ALBUMARTIST', 'Artiesten'],
  ['A:ALBUM', 'Albums'],
  ['A:GENRE', 'Genres'],
  ['A:TRACKS', 'Nummers'],
  ['A:PLAYLISTS', 'Geïmporteerde playlists'],
];

async function browseRaw(ip, id, start = 0, count = 100) {
  const r = await soap(ip, 'ContentDirectory', 'Browse', {
    ObjectID: id, BrowseFlag: 'BrowseDirectChildren', Filter: '*',
    StartingIndex: start, RequestedCount: count, SortCriteria: '',
  }, 10000);
  return { didl: decode(tag(r, 'Result')) || '', total: +tag(r, 'TotalMatches') || 0 };
}

async function browse(id, start = 0) {
  const t = await refreshTopology();
  const ip = t.groups[0] && t.groups[0].coordinator.ip;
  if (!ip) return { id, items: [], total: 0 };
  if (!id || id === 'root') {
    const items = await Promise.all(BROWSE_ROOT.map(async ([cid, title]) => {
      const { total } = await browseRaw(ip, cid, 0, 0).catch(() => ({ total: 0 }));
      return { id: cid, title, sub: `${total} ${total === 1 ? 'item' : 'items'}`, container: true, count: total };
    }));
    return { id: 'root', title: 'Bladeren', items, total: items.length };
  }
  const { didl, total } = await browseRaw(ip, id, Math.max(0, +start || 0), 100);
  const items = [];
  for (const m of didl.matchAll(/<(container|item)\s([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const a = attrs(m[2]);
    const b = m[3];
    const uri = decode(tag(b, 'res')) || '';
    const item = {
      id: a.id,
      title: decode(tag(b, 'title')) || '',
      sub: [decode(tag(b, 'creator')), decode(tag(b, 'album'))].filter(Boolean).join(' · '),
      art: absArt(decode(tag(b, 'albumArtURI')), ip),
      container: m[1] === 'container',
      playable: !!uri,
      deletable: /^SQ:\d+$/.test(a.id),
    };
    // DIDL-metadata voor AddURIToQueue: het element zelf, zonder <res>
    const metaEl = m[0].replace(/<res[^>]*>[\s\S]*?<\/res>/g, '');
    browseCache.set(a.id, {
      uri,
      meta: '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
        'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' + metaEl + '</DIDL-Lite>',
    });
    items.push(item);
  }
  if (browseCache.size > 5000) browseCache.clear();
  return { id, items, total, start: +start || 0 };
}

async function playBrowsed(g, id, mode) {
  const e = browseCache.get(id);
  if (!e || !e.uri) throw Object.assign(new Error('Dit item kan niet worden afgespeeld'), { status: 400 });
  return playUri(g, e.uri, e.meta, mode);
}

async function deletePlaylist(id) {
  if (!/^SQ:\d+$/.test(id)) throw Object.assign(new Error('Alleen Sonos-playlists kunnen worden verwijderd'), { status: 400 });
  const t = await refreshTopology();
  await soap(t.groups[0].coordinator.ip, 'ContentDirectory', 'DestroyObject', { ObjectID: id });
}

// ---------------------------------------------------------------- Radio zoeken (TuneIn)
// Zoekt via de openbare TuneIn-API en speelt de stream rechtstreeks af (x-rincon-mp3radio),
// zodat er geen TuneIn-account of -dienst in Sonos nodig is.
const USER_AGENT = 'SonosControl (https://github.com/wjvdmeerathome/sonos-control)';
function getJson(url, timeout = 8000, name = 'TuneIn', allow404 = false) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; if (d.length > 2e6) req.destroy(); });
      res.on('end', () => {
        if (allow404 && res.statusCode === 404) return resolve(null);
        if (res.statusCode >= 400) return reject(new Error(`${name} gaf een fout (${res.statusCode})`));
        try { resolve(JSON.parse(d)); } catch { reject(new Error(`Ongeldig antwoord van ${name}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${name} reageert niet`)));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- Songteksten (LRCLIB, gratis en zonder account)
const LRCLIB = 'https://lrclib.net/api';
const lyricsCache = new Map();
// Toevoegingen als "- Remastered 2011", "(feat. X)" of "[Live]" maken het zoeken lastig
function cleanTitle(t) {
  return String(t || '')
    .replace(/\s*[([][^)\]]*(feat\.?|ft\.|with |remaster|live|version|edit|mix|mono|stereo|deluxe|bonus)[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+.*(remaster|version|edit|mix|live|mono|stereo|single|radio|bonus).*$/i, '')
    .trim();
}
const cleanArtist = a => String(a || '').split(/\s*(?:,|&| feat\.? | ft\. | x | with )\s*/i)[0].trim();
const norm = x => String(x || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function parseLrc(lrc) {
  const lines = [];
  for (const row of String(lrc || '').split(/\r?\n/)) {
    const stamps = [...row.matchAll(/\[(\d+):(\d+(?:[.,]\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = row.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) lines.push({ t: +m[1] * 60 + parseFloat(m[2].replace(',', '.')), text });
  }
  return lines.sort((a, b) => a.t - b.t);
}

async function getLyrics({ artist, title, album, duration }) {
  const a = cleanArtist(artist), t = cleanTitle(title);
  if (!a || !t) return { found: false };
  const key = norm(a) + '|' + norm(t);
  if (lyricsCache.has(key)) return lyricsCache.get(key);
  const dur = Math.round(+duration || 0);
  const q = new URLSearchParams({ artist_name: a, track_name: t });
  let hit = null;
  if (album) q.set('album_name', album);
  if (dur) {
    q.set('duration', dur);
    hit = await getJson(`${LRCLIB}/get?${q}`, 8000, 'LRCLIB', true).catch(() => null);
  }
  if (!hit || (!hit.syncedLyrics && !hit.plainLyrics && !hit.instrumental)) {
    const list = await getJson(`${LRCLIB}/search?${new URLSearchParams({ artist_name: a, track_name: t })}`, 8000, 'LRCLIB');
    const ok = (list || []).filter(x => x && (x.syncedLyrics || x.plainLyrics || x.instrumental) && norm(x.artistName).includes(norm(a).split(' ')[0]));
    // het best passende: zelfde titel, lengte het dichtst bij, liefst met tijden per regel
    ok.sort((x, y) => {
      const sc = r => (norm(r.trackName) === norm(t) ? 0 : 50) + (dur && r.duration ? Math.abs(r.duration - dur) : 10) + (r.syncedLyrics ? 0 : 5);
      return sc(x) - sc(y);
    });
    hit = ok[0] || null;
    if (hit && dur && hit.duration && Math.abs(hit.duration - dur) > 20 && hit.syncedLyrics) hit = { ...hit, syncedLyrics: null }; // andere versie: tijden kloppen niet
  }
  const res = !hit ? { found: false }
    : {
      found: true,
      duration: hit.duration || 0,
      instrumental: !!hit.instrumental,
      artist: hit.artistName, title: hit.trackName,
      synced: hit.syncedLyrics ? parseLrc(hit.syncedLyrics) : null,
      plain: hit.plainLyrics || (hit.syncedLyrics ? parseLrc(hit.syncedLyrics).map(l => l.text).join('\n') : ''),
    };
  if (lyricsCache.size > 300) lyricsCache.clear();
  lyricsCache.set(key, res);
  return res;
}
const TUNEIN = 'https://opml.radiotime.com';
const radioCache = new Map();

async function searchRadio(q) {
  q = String(q || '').trim().slice(0, 100);
  if (!q) return [];
  const d = await getJson(`${TUNEIN}/Search.ashx?render=json&types=station&formats=mp3,aac&query=${encodeURIComponent(q)}`);
  const out = [];
  for (const b of d.body || []) {
    if (b.element !== 'outline' && b.type !== 'audio') continue;
    if (!/^s\d+$/.test(b.guide_id || '')) continue;
    const st = { id: b.guide_id, title: b.text || '', sub: b.subtext || '', art: (b.image || '').replace(/^http:/, 'https:') || null, bitrate: +b.bitrate || null, format: b.formats || '' };
    radioCache.set(st.id, st);
    out.push(st);
  }
  return out.slice(0, 40);
}

async function radioStream(id) {
  if (!/^s\d+$/.test(id || '')) throw Object.assign(new Error('Ongeldige zender'), { status: 400 });
  const d = await getJson(`${TUNEIN}/Tune.ashx?render=json&formats=mp3,aac&id=${id}`);
  const list = (d.body || []).filter(x => x.url && /^https?:\/\//.test(x.url) && !/\.(m3u8?|pls)(\?|$)/i.test(x.url));
  if (!list.length) throw Object.assign(new Error('Deze zender heeft geen stream die Sonos kan afspelen'), { status: 422 });
  list.sort((a, b) => (+b.reliability || 0) - (+a.reliability || 0) || (/^http:/.test(a.url) ? -1 : 1));
  return list[0].url;
}

function radioMeta(st, uri) {
  const inner = '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
    `<item id="R:0/0/0" parentID="R:0/0" restricted="true"><dc:title>${esc(st.title)}</dc:title>` +
    '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>' +
    (st.art ? `<upnp:albumArtURI>${esc(st.art)}</upnp:albumArtURI>` : '') +
    '<desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON65031_</desc></item></DIDL-Lite>';
  return inner;
}
const toRadioUri = url => 'x-rincon-mp3radio://' + url.replace(/^http:\/\//i, '');

async function radioStation(body) {
  const st = radioCache.get(body.id) || { id: body.id, title: String(body.title || 'Radio').slice(0, 120), art: body.art || null };
  const uri = toRadioUri(await radioStream(st.id));
  return { st, uri, meta: radioMeta(st, uri) };
}

async function playRadio(g, body) {
  const { uri, meta } = await radioStation(body);
  const I = { InstanceID: 0 };
  await soap(g.coordinator.ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: uri, CurrentURIMetaData: meta }, SLOW);
  return soap(g.coordinator.ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
}

// Geluid van de pc: de Electron-app levert een mp3-stream via setPcStream()
let pcStreamHandler = null;
function setPcStream(fn) { pcStreamHandler = fn; }
function pcStreamUri(speakerIp) {
  return `x-rincon-mp3radio://${callbackIp(speakerIp)}:${notifyPort}/pc-audio.mp3`;
}
async function playPcAudio(g) {
  if (!pcStreamHandler || !notifyServer) throw Object.assign(new Error('Pc-geluid is alleen beschikbaar in de Windows-app'), { status: 400 });
  const ip = g.coordinator.ip;
  const uri = pcStreamUri(ip);
  const I = { InstanceID: 0 };
  await soap(ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: uri, CurrentURIMetaData: radioMeta({ title: 'Pc-geluid' }, uri) }, SLOW);
  return soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
}

// Zender opslaan als Sonos-favoriet (zichtbaar in alle Sonos-apps)
async function saveRadioFavorite(body) {
  const { st, uri, meta } = await radioStation(body);
  const t = await refreshTopology();
  const ip = t.groups[0].coordinator.ip;
  const el = '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
    `<item id="" parentID="FV:2" restricted="false"><dc:title>${esc(st.title)}</dc:title>` +
    '<upnp:class>object.itemobject.item.sonos-favorite</upnp:class>' +
    `<res protocolInfo="x-rincon-mp3radio:*:*:*">${esc(uri)}</res>` +
    (st.art ? `<upnp:albumArtURI>${esc(st.art)}</upnp:albumArtURI>` : '') +
    '<r:type>instantPlay</r:type><r:description>Radio</r:description>' +
    `<r:resMD>${esc(meta)}</r:resMD></item></DIDL-Lite>`;
  await soap(ip, 'ContentDirectory', 'CreateObject', { ContainerID: 'FV:2', Elements: el });
  favCache = [];
}

async function deleteFavorite(id) {
  if (!/^FV:2\/\d+$/.test(id)) throw Object.assign(new Error('Ongeldige favoriet'), { status: 400 });
  const t = await refreshTopology();
  await soap(t.groups[0].coordinator.ip, 'ContentDirectory', 'DestroyObject', { ObjectID: id });
  favCache = [];
}

// ---------------------------------------------------------------- Artiestinfo en videoclips
// Bronnen zonder account: MusicBrainz (feiten, links), Wikidata/Wikipedia (biografie),
// Deezer (foto, populaire nummers, vergelijkbare artiesten). Concerten via Ticketmaster
// als de gebruiker zelf een (gratis) sleutel invult.
const prefsFile = () => path.join(dataDir, 'prefs.json');
function loadPrefs() { try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) || {}; } catch { return {}; } }
function savePrefs(body) {
  const p = loadPrefs();
  for (const k of ['ticketmasterKey', 'youtubeKey', 'spotifyClientId']) if (k in body) p[k] = String(body[k] || '').trim().slice(0, 100);
  if ('spotifyClientId' in body) { saveSpotifyTok(null); broadcast('spotify', '{}'); }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(prefsFile(), JSON.stringify(p, null, 2));
  artistCache.clear();
  videoCache.clear();
  return { ticketmaster: !!p.ticketmasterKey, youtube: !!p.youtubeKey, spotify: !!p.spotifyClientId };
}

// ---------------------------------------------------------------- Spotify
// Koppeling via de Spotify Web API met een eigen Client ID (PKCE, geen geheim nodig).
// Afspelen gaat niet via Spotify Connect maar via het Spotify-account dat al in Sonos zit:
// we geven de speaker een x-sonos-spotify-adres, net als de Sonos-app doet.
const spotifyFile = () => path.join(dataDir, 'spotify.json');
const SPOTIFY_SCOPES = 'playlist-read-private playlist-read-collaborative user-library-read user-follow-read user-top-read user-read-playback-state user-modify-playback-state';
const spotifyPending = new Map(); // state -> { verifier, redirect, at }
let spotifyTok = null;
function spotifyClientId() { return (loadPrefs().spotifyClientId || '').trim(); }
function loadSpotifyTok() {
  if (spotifyTok) return spotifyTok;
  try { spotifyTok = JSON.parse(fs.readFileSync(spotifyFile(), 'utf8')); } catch { spotifyTok = null; }
  return spotifyTok;
}
function saveSpotifyTok(t) {
  spotifyTok = t;
  try {
    if (t) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(spotifyFile(), JSON.stringify(t)); }
    else fs.unlinkSync(spotifyFile());
  } catch { }
}
const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function spotifyLoginUrl(port) {
  const id = spotifyClientId();
  if (!id) throw Object.assign(new Error('Vul eerst je Spotify Client ID in'), { status: 400 });
  const crypto = require('crypto');
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(16));
  const redirect = `http://127.0.0.1:${port}/api/spotify/callback`;
  for (const [k, v] of spotifyPending) if (Date.now() - v.at > 600000) spotifyPending.delete(k);
  spotifyPending.set(state, { verifier, redirect, at: Date.now() });
  const q = new URLSearchParams({
    client_id: id, response_type: 'code', redirect_uri: redirect, scope: SPOTIFY_SCOPES, state,
    code_challenge_method: 'S256', code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
  });
  return 'https://accounts.spotify.com/authorize?' + q;
}
async function spotifyToken(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: spotifyClientId(), ...params }), signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`Spotify: ${j.error_description || j.error || r.status}`), { status: 400 });
  return j;
}
async function spotifyCallback(q) {
  const p = spotifyPending.get(q.get('state'));
  if (!p) throw new Error('Deze inlogpoging is verlopen. Probeer het opnieuw vanuit de app.');
  spotifyPending.delete(q.get('state'));
  if (q.get('error')) throw new Error(q.get('error') === 'access_denied' ? 'Je hebt geen toestemming gegeven.' : 'Spotify: ' + q.get('error'));
  const j = await spotifyToken({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: p.redirect, code_verifier: p.verifier });
  saveSpotifyTok({ access: j.access_token, refresh: j.refresh_token, scope: j.scope || '', expires: Date.now() + (j.expires_in - 60) * 1000 });
  const me = await spotifyApi('/me').catch(() => null);
  if (me) saveSpotifyTok({ ...spotifyTok, user: me.display_name || me.id });
  broadcast('spotify', '{}');
}
async function spotifyAccess() {
  const t = loadSpotifyTok();
  if (!t || !spotifyClientId()) throw Object.assign(new Error('Spotify is niet gekoppeld'), { status: 401 });
  if (Date.now() < t.expires) return t.access;
  const j = await spotifyToken({ grant_type: 'refresh_token', refresh_token: t.refresh }).catch(e => {
    if (/invalid_grant|revoked/i.test(e.message)) { saveSpotifyTok(null); broadcast('spotify', '{}'); }
    throw e;
  });
  saveSpotifyTok({ ...t, access: j.access_token, refresh: j.refresh_token || t.refresh, expires: Date.now() + (j.expires_in - 60) * 1000 });
  return spotifyTok.access;
}
async function spotifyApi(p, tries = 2) {
  const r = await fetch('https://api.spotify.com/v1' + p, { headers: { Authorization: 'Bearer ' + await spotifyAccess() }, signal: AbortSignal.timeout(10000) });
  if (r.status === 429 && tries > 1) { await new Promise(res => setTimeout(res, Math.min(5, +r.headers.get('retry-after') || 1) * 1000)); return spotifyApi(p, tries - 1); }
  if (r.status === 401 && tries > 1) { spotifyTok.expires = 0; return spotifyApi(p, tries - 1); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 403) throw Object.assign(new Error('Spotify weigert toegang. Staat je account bij "User Management" van je Spotify-app, en heeft de eigenaar Premium?'), { status: 403 });
  if (!r.ok) throw Object.assign(new Error('Spotify: ' + ((j.error && j.error.message) || r.status)), { status: 502 });
  return j;
}
const spImg = imgs => (imgs && imgs.length ? (imgs.find(i => i.width && i.width <= 320) || imgs[0]).url : null);
const spTrack = t => t && t.id ? { kind: 'track', id: t.id, title: t.name, artist: (t.artists || []).map(a => a.name).join(', '), album: t.album ? t.album.name : '', art: t.album ? spImg(t.album.images) : null, duration: Math.round((t.duration_ms || 0) / 1000) } : null;
async function spotifyStatus() {
  const t = loadSpotifyTok();
  const acc = await sonosSpotifyAccount().catch(() => null);
  return { configured: !!spotifyClientId(), connected: !!(t && spotifyClientId()), user: t && t.user || '', sonos: !!acc, pc: !!(t && /user-modify-playback-state/.test(t.scope || '')) };
}
async function spotifyLibrary(type) {
  if (type === 'playlists') {
    const j = await spotifyApi('/me/playlists?limit=50');
    return j.items.filter(Boolean).map(p => ({ kind: 'playlist', id: p.id, title: p.name, sub: p.owner && p.owner.display_name ? `van ${p.owner.display_name}` : '', art: spImg(p.images) }));
  }
  if (type === 'liked') {
    const j = await spotifyApi('/me/tracks?limit=50');
    return j.items.map(x => spTrack(x.track)).filter(Boolean);
  }
  if (type === 'albums') {
    const j = await spotifyApi('/me/albums?limit=50');
    return j.items.map(x => x.album).filter(Boolean).map(a => ({ kind: 'album', id: a.id, title: a.name, sub: (a.artists || []).map(x => x.name).join(', '), art: spImg(a.images) }));
  }
  if (type === 'artists') {
    const j = await spotifyApi('/me/following?type=artist&limit=50');
    return j.artists.items.map(a => ({ kind: 'artist', id: a.id, title: a.name, sub: '', art: spImg(a.images) }));
  }
  if (type === 'top-tracks') {
    const j = await spotifyApi('/me/top/tracks?limit=50&time_range=short_term');
    return j.items.map(spTrack).filter(Boolean);
  }
  if (type === 'top-artists') {
    const j = await spotifyApi('/me/top/artists?limit=50&time_range=short_term');
    return j.items.map(a => ({ kind: 'artist', id: a.id, title: a.name, sub: '', art: spImg(a.images) }));
  }
  throw Object.assign(new Error('Onbekend overzicht'), { status: 400 });
}
// zoek het nummer bij artiest + titel (Spotify geeft hooguit 10 resultaten)
async function spotifyFindTrack(artist, title) {
  const first = String(artist || '').split(/\s+(?:ft\.?|feat\.?|featuring|x|vs\.?|&|met)\s+|,/i)[0].trim();
  const t = String(title || '').replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s+-\s+.*$/, '').trim();
  const run = async q => (await spotifyApi(`/search?type=track&limit=10&q=${encodeURIComponent(q)}`)).tracks.items;
  let items = await run(`track:${t} artist:${first}`);
  if (!items.length) items = await run(`${t} ${first}`);
  const nt = norm(t), na = norm(first);
  const hit = items.find(x => norm(x.name).startsWith(nt) && x.artists.some(a => norm(a.name).includes(na) || na.includes(norm(a.name))))
    || items.find(x => x.artists.some(a => norm(a.name) === na));
  return hit ? spTrack(hit) : null;
}
async function spotifyArtistTracks(name, id) {
  const q = id ? null : name;
  let artistId = id;
  if (!artistId) {
    const j = await spotifyApi(`/search?type=artist&limit=5&q=${encodeURIComponent(q)}`);
    const a = j.artists.items.find(x => norm(x.name) === norm(name)) || j.artists.items[0];
    if (!a) return { id: null, tracks: [] };
    artistId = a.id; name = a.name;
  } else if (!name) {
    name = (await spotifyApi('/artists/' + id)).name;
  }
  // "populairste nummers" is uit de API gehaald; zoeken op de artiest komt het dichtst in de buurt
  const j = await spotifyApi(`/search?type=track&limit=10&q=${encodeURIComponent('artist:"' + name + '"')}`);
  const tracks = j.tracks.items.filter(t => t.artists.some(a => a.id === artistId)).map(spTrack).filter(Boolean);
  return { id: artistId, name, tracks };
}
// Het Spotify-account in Sonos halen we uit een Spotify-favoriet of -nummer in de wachtrij
let spotifyAcc = null;
async function sonosSpotifyAccount() {
  if (spotifyAcc && Date.now() - spotifyAcc.at < 600000) return spotifyAcc;
  const from = (uri, meta) => {
    const m = /^(?:x-sonos-spotify:|x-rincon-cpcontainer:[0-9a-f]+spotify).*?[?&]sid=(\d+).*?[&]sn=(\d+)/i.exec(uri || '');
    const d = /<desc[^>]*>(SA_RINCON\d+_[^<]*)<\/desc>/.exec(meta || '');
    return m && d ? { sid: m[1], sn: m[2], desc: d[1], at: Date.now() } : null;
  };
  if (!favCache.length) await loadFavorites().catch(() => { });
  for (const f of favCache) { const a = from(f.uri, f.meta); if (a) return (spotifyAcc = a); }
  const t = await refreshTopology();
  for (const g of t.groups) {
    try {
      const r = await soap(g.coordinator.ip, 'ContentDirectory', 'Browse', { ObjectID: 'Q:0', BrowseFlag: 'BrowseDirectChildren', Filter: '*', StartingIndex: 0, RequestedCount: 100, SortCriteria: '' });
      const didl = decode(tag(r, 'Result')) || '';
      for (const it of didl.matchAll(/<item\s[^>]*>([\s\S]*?)<\/item>/g)) {
        const a = from(decode(tag(it[1], 'res')) || '', it[1]);
        if (a) return (spotifyAcc = a);
      }
    } catch { }
  }
  return null;
}
const xmlEsc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function sonosSpotifyItem(acc, kind, id, title) {
  const enc = encodeURIComponent(`spotify:${kind}:${id}`);
  const shapes = {
    track: { uri: `x-sonos-spotify:${enc}?sid=${acc.sid}&flags=8232&sn=${acc.sn}`, item: `10032028${enc}`, cls: 'object.item.audioItem.musicTrack' },
    playlist: { uri: `x-rincon-cpcontainer:1006206c${enc}?sid=${acc.sid}&flags=8300&sn=${acc.sn}`, item: `1006206c${enc}`, cls: 'object.container.playlistContainer' },
    album: { uri: `x-rincon-cpcontainer:1004206c${enc}?sid=${acc.sid}&flags=8300&sn=${acc.sn}`, item: `1004206c${enc}`, cls: 'object.container.album.musicAlbum' },
  };
  const s = shapes[kind];
  if (!s) throw Object.assign(new Error('Kan dit niet afspelen'), { status: 400 });
  const meta = `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="${s.item}" parentID="${s.item}" restricted="true"><dc:title>${xmlEsc(title)}</dc:title><upnp:class>${s.cls}</upnp:class><desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">${xmlEsc(acc.desc)}</desc></item></DIDL-Lite>`;
  return { uri: s.uri, meta };
}
// mode: 'now' (direct, wachtrij blijft), 'replace', 'next', 'add'
// album vanaf een bepaald nummer: de nummers van het album bij Spotify en de plek van dat nummer
async function spotifyAlbumFrom(id, startTitle) {
  const j = await spotifyApi(`/albums/${encodeURIComponent(id)}/tracks?limit=50`);
  const items = (j.items || []).filter(x => x && x.id);
  const t = norm(startTitle);
  let index = items.findIndex(x => norm(x.name) === t);
  if (index < 0) index = items.findIndex(x => songBase(x.name) === songBase(startTitle));
  return { items, index: Math.max(0, index) };
}
async function spotifyPlay(g, body) {
  const acc = await sonosSpotifyAccount();
  if (!acc) throw Object.assign(new Error('Sonos kent je Spotify-account nog niet. Zet één Spotify-nummer of -playlist in je Sonos-favorieten (in de Sonos-app) en probeer het opnieuw.'), { status: 400 });
  const mode = ['now', 'replace', 'next', 'add'].includes(body.mode) ? body.mode : 'replace';
  let items = [];
  if (body.kind === 'track' && body.id) items = [{ kind: 'track', id: body.id, title: body.title }];
  else if (body.kind === 'album' && body.id && body.startTitle) {
    const a = await spotifyAlbumFrom(body.id, body.startTitle);
    items = a.items.slice(a.index).map(t => ({ kind: 'track', id: t.id, title: t.name }));
  }
  else if ((body.kind === 'playlist' || body.kind === 'album') && body.id) items = [{ kind: body.kind, id: body.id, title: body.title }];
  else if (body.kind === 'tracks' && Array.isArray(body.tracks)) items = body.tracks.slice(0, 50).filter(t => t && t.id).map(t => ({ kind: 'track', id: String(t.id), title: t.title }));
  else if (body.kind === 'liked') items = (await spotifyLibrary('liked')).map(t => ({ kind: 'track', id: t.id, title: t.title }));
  else if (body.kind === 'artist') items = (await spotifyArtistTracks(body.title, body.id)).tracks.map(t => ({ kind: 'track', id: t.id, title: t.title }));
  else if (body.kind === 'find') {
    const t = await spotifyFindTrack(body.artist, body.title);
    if (!t) throw Object.assign(new Error('Niet gevonden op Spotify'), { status: 404 });
    items = [{ kind: 'track', id: t.id, title: t.title }];
  }
  if (!items.length) throw Object.assign(new Error('Niets om af te spelen'), { status: 400 });
  const ip = g.coordinator.ip;
  const I = { InstanceID: 0 };
  const first = sonosSpotifyItem(acc, items[0].kind, items[0].id, items[0].title);
  if (mode === 'replace') {
    await playUri(g, first.uri, first.meta, 'replace');
  } else if (mode === 'now') {
    const [mi, pi] = await Promise.all([soap(ip, 'AVTransport', 'GetMediaInfo', I), soap(ip, 'AVTransport', 'GetPositionInfo', I)]);
    if (!(decode(tag(mi, 'CurrentURI')) || '').startsWith('x-rincon-queue:')) await playUri(g, first.uri, first.meta, 'replace');
    else {
      const at = (+tag(pi, 'Track') || 0) + 1;
      const res = await soap(ip, 'AVTransport', 'AddURIToQueue', { ...I, EnqueuedURI: first.uri, EnqueuedURIMetaData: first.meta, DesiredFirstTrackNumberEnqueued: at, EnqueueAsNext: 1 }, SLOW);
      await soap(ip, 'AVTransport', 'Seek', { ...I, Unit: 'TRACK_NR', Target: +tag(res, 'FirstTrackNumberEnqueued') || at });
      await soap(ip, 'AVTransport', 'Play', { ...I, Speed: 1 }, SLOW);
    }
  } else {
    await playUri(g, first.uri, first.meta, mode);
  }
  // de rest erachter (bij 'next' in volgorde direct na het eerste nummer)
  let pos = 0;
  if (items.length > 1 && mode !== 'add') {
    const pi = await soap(ip, 'AVTransport', 'GetPositionInfo', I);
    pos = mode === 'next' || mode === 'now' ? (+tag(pi, 'Track') || 0) + (mode === 'next' ? 2 : 1) : 0;
  }
  for (const it of items.slice(1)) {
    const x = sonosSpotifyItem(acc, it.kind, it.id, it.title);
    await soap(ip, 'AVTransport', 'AddURIToQueue', { ...I, EnqueuedURI: x.uri, EnqueuedURIMetaData: x.meta, DesiredFirstTrackNumberEnqueued: pos ? pos++ : 0, EnqueueAsNext: 0 }, SLOW);
  }
  return { ok: true, count: items.length };
}

// ---------------------------------------------------------------- Deze pc
// De pc als extra "kamer" in de app: radio speelt de app zelf af, Spotify via de Spotify-app op deze pc
// (Spotify Connect). Hier: streamadressen opzoeken, 'nu op de radio' lezen en Spotify bedienen.
async function spotifyReq(method, p, body) {
  const r = await fetch('https://api.spotify.com/v1' + p, {
    method, headers: { Authorization: 'Bearer ' + await spotifyAccess(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000),
  });
  if (r.status === 204 || r.status === 202) return null;
  const j = await r.json().catch(() => ({}));
  if (r.status === 403) throw Object.assign(new Error(/premium/i.test(JSON.stringify(j)) ? 'Afspelen via Spotify vraagt Spotify Premium' : 'Spotify weigert dit. Koppel Spotify opnieuw in de instellingen (er is extra toestemming nodig om af te spelen).'), { status: 403 });
  if (r.status === 404) throw Object.assign(new Error('De Spotify-app op deze pc is niet actief. Open Spotify en probeer het opnieuw.'), { status: 409, code: 'no-device' });
  if (!r.ok) throw Object.assign(new Error('Spotify: ' + ((j.error && j.error.message) || r.status)), { status: 502 });
  return j;
}
async function spotifyPcDevice() {
  const j = await spotifyReq('GET', '/me/player/devices');
  const host = norm(require('os').hostname());
  const comps = (j && j.devices || []).filter(d => d.type === 'Computer' && !d.is_restricted);
  return comps.find(d => norm(d.name) === host) || comps.find(d => d.is_active) || comps[0] || null;
}
async function spotifyPcPlay(body, positionMs = 0) {
  const dev = await spotifyPcDevice();
  if (!dev) throw Object.assign(new Error('Open de Spotify-app op deze pc; die speelt de muziek af.'), { status: 409, code: 'no-device' });
  let uris = null, context = null, offset = null;
  if (body.kind === 'album' && body.id && body.startTitle) {
    context = `spotify:album:${body.id}`;
    offset = { position: (await spotifyAlbumFrom(body.id, body.startTitle)).index };
  } else if (body.kind === 'track' && body.id) uris = [`spotify:track:${body.id}`];
  else if ((body.kind === 'playlist' || body.kind === 'album') && body.id) context = `spotify:${body.kind}:${body.id}`;
  else if (body.kind === 'tracks' && Array.isArray(body.tracks)) uris = body.tracks.slice(0, 100).filter(t => t && t.id).map(t => `spotify:track:${t.id}`);
  else if (body.kind === 'liked') uris = (await spotifyLibrary('liked')).map(t => `spotify:track:${t.id}`);
  else if (body.kind === 'artist') uris = (await spotifyArtistTracks(body.title, body.id)).tracks.map(t => `spotify:track:${t.id}`);
  else if (body.kind === 'find') {
    const t = await spotifyFindTrack(body.artist, body.title);
    if (!t) throw Object.assign(new Error('Niet gevonden op Spotify'), { status: 404 });
    uris = [`spotify:track:${t.id}`];
  }
  if (!uris && !context) throw Object.assign(new Error('Niets om af te spelen'), { status: 400 });
  if ((body.mode === 'next' || body.mode === 'add') && uris) {
    for (const u of uris.slice(0, 20)) await spotifyReq('POST', `/me/player/queue?device_id=${dev.id}&uri=${encodeURIComponent(u)}`);
    return { ok: true, queued: uris.length };
  }
  await spotifyReq('PUT', `/me/player/play?device_id=${dev.id}`, { ...(uris ? { uris } : { context_uri: context }), ...(offset ? { offset } : {}), position_ms: Math.max(0, Math.round(positionMs)) });
  return { ok: true, device: dev.name };
}
async function spotifyPcState() {
  const j = await spotifyReq('GET', '/me/player?additional_types=track');
  if (!j || !j.device) return { active: false };
  const dev = await spotifyPcDevice().catch(() => null);
  return {
    active: true, here: !!(dev && dev.id === j.device.id), device: j.device.name, playing: !!j.is_playing,
    position: Math.round((j.progress_ms || 0) / 1000), volume: j.device.volume_percent, shuffle: !!j.shuffle_state, repeat: j.repeat_state,
    track: spTrack(j.item), context: j.context ? j.context.uri : null,
  };
}
async function spotifyPcAction(b) {
  const v = +b.value || 0;
  switch (b.action) {
    case 'play': return spotifyReq('PUT', '/me/player/play');
    case 'pause': return spotifyReq('PUT', '/me/player/pause');
    case 'next': return spotifyReq('POST', '/me/player/next');
    case 'previous': return spotifyReq('POST', '/me/player/previous');
    case 'volume': return spotifyReq('PUT', `/me/player/volume?volume_percent=${clamp(v)}`);
    case 'seek': return spotifyReq('PUT', `/me/player/seek?position_ms=${Math.max(0, Math.round(v * 1000))}`);
    case 'shuffle': return spotifyReq('PUT', `/me/player/shuffle?state=${b.value ? 'true' : 'false'}`);
    case 'repeat': return spotifyReq('PUT', `/me/player/repeat?state=${['track', 'context'].includes(b.value) ? b.value : 'off'}`);
    default: throw Object.assign(new Error('Onbekende actie'), { status: 400 });
  }
}
// Sonos-adres -> iets wat de pc kan afspelen
function spotifyOfUri(uri) {
  const m = /spotify(?:%3a|:)(track|playlist|album)(?:%3a|:)([A-Za-z0-9]+)/i.exec(uri || '');
  return m ? { kind: m[1].toLowerCase(), id: m[2] } : null;
}
function streamOfUri(uri) {
  let m = /^(?:x-rincon-mp3radio|aac):\/\/(.+)$/i.exec(uri || '');
  if (m) return /^https?:\/\//i.test(m[1]) ? m[1] : 'http://' + m[1];
  if (/^https?:\/\//i.test(uri || '')) return uri;
  m = /^x-sonosapi-stream:(s\d+)\?.*sid=254\b/i.exec(uri || '');
  if (m) return { tunein: m[1] };
  return null;
}
async function pcStreamFor(uri, title) {
  let s = streamOfUri(uri);
  if (s && s.tunein) s = await radioStream(s.tunein);
  if (s && !/\.m3u8(\?|$)/i.test(s)) return { url: s };
  // anders (bijv. zenders via een eigen radiodienst): dezelfde zender bij TuneIn zoeken op naam
  const list = await searchRadio(title);
  const hit = list.find(x => norm(x.title) === norm(title)) || list.find(x => norm(x.title).startsWith(norm(title))) || list[0];
  if (!hit) throw Object.assign(new Error(`Kon geen stream van ${title} vinden om op de pc af te spelen`), { status: 404 });
  return { url: await radioStream(hit.id), art: hit.art };
}
async function pcResolve(q) {
  let uri = '', title = '', art = null, origin = null;
  if (q.fav) {
    if (!favCache.length) await loadFavorites();
    const f = favCache.find(x => x.id === q.fav);
    if (!f) throw Object.assign(new Error('Favoriet niet gevonden'), { status: 404 });
    uri = f.uri; title = f.title; art = f.art; origin = { fav: f.id };
  } else if (q.recent) {
    const r = loadListen().recent.find(x => x.id === q.recent);
    if (!r) throw Object.assign(new Error('Niet meer gevonden in de geschiedenis'), { status: 404 });
    uri = r.uri; title = r.title; art = r.art; origin = { recent: r.id };
  } else if (q.tunein) {
    const st = radioCache.get(q.tunein) || { id: q.tunein, title: q.title || 'Radio', art: q.art || null };
    return { kind: 'stream', url: await radioStream(st.id), title: st.title, art: st.art, origin: { radio: { id: st.id, title: st.title, art: st.art } } };
  } else throw Object.assign(new Error('Niets om af te spelen'), { status: 400 });
  const sp = spotifyOfUri(uri);
  if (sp) return { kind: 'spotify', spotify: sp, title, art, origin };
  if (!STREAM_RE.test(uri) && !/^https?:/i.test(uri)) throw Object.assign(new Error('Dit kan alleen op een Sonos-speaker spelen'), { status: 400 });
  const s = await pcStreamFor(uri, title);
  return { kind: 'stream', url: s.url, title, art: art || s.art || null, origin };
}
// Wat er nu op een Sonos-kamer speelt, verder laten gaan op de pc
async function pcFromSonos(groupId) {
  const g = await getGroup(groupId);
  const ip = g.coordinator.ip;
  const I = { InstanceID: 0 };
  const [mi, pi] = await Promise.all([soap(ip, 'AVTransport', 'GetMediaInfo', I), soap(ip, 'AVTransport', 'GetPositionInfo', I)]);
  const mediaUri = decode(tag(mi, 'CurrentURI')) || '';
  const mediaMeta = decode(tag(mi, 'CurrentURIMetaData')) || '';
  const trackUri = decode(tag(pi, 'TrackURI')) || '';
  const sp = spotifyOfUri(trackUri);
  if (sp && sp.kind === 'track') {
    // dit nummer plus de Spotify-nummers die er in de wachtrij na komen
    const ids = [sp.id];
    if (mediaUri.startsWith('x-rincon-queue:')) {
      const nr = +tag(pi, 'Track') || 1;
      const r = await soap(ip, 'ContentDirectory', 'Browse', { ObjectID: 'Q:0', BrowseFlag: 'BrowseDirectChildren', Filter: '*', StartingIndex: nr, RequestedCount: 60, SortCriteria: '' }).catch(() => null);
      const didl = r ? decode(tag(r, 'Result')) || '' : '';
      for (const it of didl.matchAll(/<item\s[^>]*>([\s\S]*?)<\/item>/g)) {
        const x = spotifyOfUri(decode(tag(it[1], 'res')) || '');
        if (x && x.kind === 'track') ids.push(x.id);
      }
    }
    await spotifyPcPlay({ kind: 'tracks', tracks: ids.slice(0, 60).map(id => ({ id })) }, toSec(tag(pi, 'RelTime')) * 1000);
    return { kind: 'spotify' };
  }
  if (STREAM_RE.test(mediaUri)) {
    const station = decode(tag(mediaMeta, 'title')) || '';
    const s = await pcStreamFor(mediaUri, station);
    return { kind: 'stream', url: s.url, title: station || 'Radio', art: absArt(decode(tag(mediaMeta, 'albumArtURI')), ip) || s.art || null, origin: { uri: mediaUri, meta: mediaMeta } };
  }
  throw Object.assign(new Error('Alleen radio en Spotify kunnen mee naar de pc'), { status: 400 });
}
// En weer terug naar een Sonos-kamer
async function pcToSonos(b) {
  const g = await getGroup(b.group);
  if (b.spotify) {
    const st = await spotifyPcState();
    if (!st.active || !st.track) throw Object.assign(new Error('Er speelt niets in Spotify'), { status: 400 });
    await spotifyPlay(g, { kind: 'track', id: st.track.id, title: st.track.title, mode: 'replace' });
    if (st.position > 3) await soap(g.coordinator.ip, 'AVTransport', 'Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: toHms(st.position) }).catch(() => { });
    await spotifyReq('PUT', '/me/player/pause').catch(() => { });
    return { ok: true };
  }
  const o = b.origin || {};
  if (o.fav) return playFavorite(g, o.fav);
  if (o.recent) return playRecent(g, o.recent);
  if (o.radio) return playRadio(g, o.radio);
  if (o.uri) return playUri(g, o.uri, o.meta || '');
  throw Object.assign(new Error('Weet niet wat er moet spelen'), { status: 400 });
}
// 'Nu op de radio' uit de stream zelf (ICY-metadata)
const icyCache = new Map();
function icyNow(url, hops = 0) {
  const hit = icyCache.get(url);
  if (hit && Date.now() - hit.at < 12000) return Promise.resolve(hit.value);
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; icyCache.set(url, { at: Date.now(), value: v }); if (icyCache.size > 50) icyCache.delete(icyCache.keys().next().value); resolve(v); };
    let req;
    try {
      const mod = url.startsWith('https:') ? require('https') : require('http');
      req = mod.get(url, { headers: { 'Icy-MetaData': '1', 'User-Agent': 'SonosControl/1.0' }, timeout: 8000 }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 3) {
          res.destroy(); done = true;
          return icyNow(new URL(res.headers.location, url).toString(), hops + 1).then(resolve);
        }
        const metaint = +res.headers['icy-metaint'];
        if (!metaint) { res.destroy(); return finish(null); }
        let buf = Buffer.alloc(0);
        res.on('data', chunk => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length <= metaint) return;
          const len = buf[metaint] * 16;
          if (buf.length < metaint + 1 + len) return;
          const meta = buf.slice(metaint + 1, metaint + 1 + len).toString('utf8');
          res.destroy();
          const m = /StreamTitle='(.*?)';/.exec(meta);
          const raw = m ? m[1].trim() : '';
          const i = raw.indexOf(' - ');
          finish(raw ? (i > 0 ? { artist: raw.slice(0, i).trim(), title: raw.slice(i + 3).trim() } : { artist: '', title: raw }) : null);
        });
        res.on('error', () => finish(null));
      });
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
    } catch { finish(null); }
  });
}
async function pcNowPlaying(url, station) {
  const n = await icyNow(url);
  if (!n || !n.title || norm(n.title) === norm(station || '')) return { artist: '', title: '' };
  const song = n.artist ? songCover(n.artist, n.title) : null;
  return { artist: song && norm(song.artist) === norm(n.artist) ? song.artist : n.artist, title: song && norm(song.title) === norm(n.title) ? song.title : n.title, album: song ? song.album : '', art: song ? song.art : null };
}

// ---------------------------------------------------------------- Albuminfo
// Gegevens en nummers van Deezer; met een Spotify-koppeling ook het album op Spotify (om af te spelen).
const albumCache = new Map();
async function albumInfo(artist, album) {
  artist = String(artist || '').trim(); album = String(album || '').trim();
  if (!album) throw Object.assign(new Error('Geen album'), { status: 400 });
  const key = norm(artist) + '|' + norm(album);
  const hit = albumCache.get(key);
  let info = hit && Date.now() - hit.at < 864e5 ? hit.value : null;
  if (!info) {
    const first = artist.split(/\s+(?:ft\.?|feat\.?|featuring|x|vs\.?|&|and|met)\s+|,|\//i)[0].trim();
    const clean = album.replace(/\s*[([](?:deluxe|remaster|expanded|special|bonus|anniversary)[^)\]]*[)\]]\s*/gi, ' ').trim();
    // het geavanceerde album:-veld werkt niet betrouwbaar bij Deezer; gewoon zoeken op artiest + titel
    const find = async q => (await getJson(`https://api.deezer.com/search/album?q=${encodeURIComponent(q)}&limit=25`, 8000, 'Deezer')).data || [];
    let data = await find(`${first} ${album}`);
    if (clean !== album) data = data.concat(await find(`${first} ${clean}`));
    const na = norm(first), nt = norm(album), nc = norm(clean);
    const list = data.filter(x => !na || norm(x.artist && x.artist.name).includes(na) || na.includes(norm(x.artist && x.artist.name)));
    const best = list.find(x => norm(x.title) === nt) || list.find(x => norm(x.title) === nc) || list.find(x => norm(x.title).startsWith(nc)) || null;
    if (!best) info = { found: false, title: album, artist };
    else {
      const a = await getJson(`https://api.deezer.com/album/${best.id}`, 8000, 'Deezer');
      info = {
        found: true, title: a.title, artist: a.artist ? a.artist.name : artist, art: a.cover_xl || a.cover_big,
        released: a.release_date || '', label: a.label || '', type: a.record_type || '', duration: a.duration || 0,
        genres: ((a.genres && a.genres.data) || []).map(g => g.name),
        tracks: ((a.tracks && a.tracks.data) || []).map(t => ({ title: t.title || t.title_short, artist: t.artist ? t.artist.name : '', duration: t.duration })),
        deezer: a.link || '',
      };
      // bij een single: op welke echte albums staat dit nummer ook?
      if (['single', 'ep'].includes(info.type) && info.tracks.length && info.tracks.length <= 4) info.alsoOn = await deezerAlsoOn(info).catch(() => []);
    }
    albumCache.set(key, { at: Date.now(), value: info });
    if (albumCache.size > 200) albumCache.delete(albumCache.keys().next().value);
  }
  // Spotify-id (alleen met koppeling; niet gecachet omdat de koppeling kan wisselen)
  let spotifyId = null;
  if (loadSpotifyTok() && spotifyClientId() && info.found) {
    try {
      const first = info.artist.split(/\s*[,&]\s*/)[0];
      const j = await spotifyApi(`/search?type=album&limit=10&q=${encodeURIComponent(`album:${info.title} artist:${first}`)}`);
      const items = j.albums.items.filter(Boolean);
      const m = items.find(x => norm(x.name) === norm(info.title) && (x.total_tracks || 0) === info.tracks.length)
        || items.find(x => norm(x.name) === norm(info.title)) || items.find(x => norm(x.name).startsWith(norm(info.title)));
      if (m) spotifyId = m.id;
    } catch { }
  }
  let alsoOn = info.alsoOn || [];
  if (spotifyId !== null || (loadSpotifyTok() && spotifyClientId())) {
    if (info.found && ['single', 'ep'].includes(info.type) && info.tracks.length && info.tracks.length <= 4) {
      const extra = await spotifyAlsoOn(info).catch(() => []);
      for (const x of extra) if (!alsoOn.some(y => norm(y.title) === norm(x.title))) alsoOn = alsoOn.concat(x);
    }
  }
  alsoOn = alsoOn.sort((a, b) => (a.year || 9999) - (b.year || 9999)).slice(0, 5);
  return { ...info, alsoOn, spotifyId };
}
const songBase = x => norm(String(x || '').replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, ''));
async function deezerAlsoOn(info) {
  const first = info.artist.split(/\s*[,&]\s*/)[0];
  const t = info.tracks[0].title;
  const j = await getJson(`https://api.deezer.com/search?q=${encodeURIComponent(`${first} ${t}`)}&limit=25`, 8000, 'Deezer');
  const ids = [];
  for (const x of j.data || []) {
    if (!x.album || songBase(x.title) !== songBase(t) || !norm(x.artist && x.artist.name).includes(norm(first))) continue;
    if (norm(x.album.title) === norm(info.title) || ids.includes(x.album.id)) continue;
    ids.push(x.album.id);
  }
  const out = [];
  for (const id of ids.slice(0, 4)) {
    const a = await getJson(`https://api.deezer.com/album/${id}`, 8000, 'Deezer').catch(() => null);
    if (!a || a.record_type !== 'album' || !norm(a.artist && a.artist.name).includes(norm(first))) continue;
    out.push({ title: a.title, year: +(a.release_date || '').slice(0, 4) || null, art: a.cover_medium || a.cover_big || null });
  }
  return out;
}
async function spotifyAlsoOn(info) {
  const first = info.artist.split(/\s*[,&]\s*/)[0];
  const t = info.tracks[0].title;
  const j = await spotifyApi(`/search?type=track&limit=10&q=${encodeURIComponent(`track:${t} artist:${first}`)}`);
  const out = [];
  for (const x of (j.tracks && j.tracks.items || []).filter(Boolean)) {
    const al = x.album;
    if (!al || al.album_type !== 'album' || songBase(x.name) !== songBase(t)) continue;
    if (!(al.artists || []).some(ar => norm(ar.name).includes(norm(first)))) continue;
    if (norm(al.name) === norm(info.title) || out.some(y => norm(y.title) === norm(al.name))) continue;
    out.push({ title: al.name, year: +(al.release_date || '').slice(0, 4) || null, art: spImg(al.images), spotifyId: al.id });
  }
  return out;
}

// alleen een foto van de artiest (snel, voor lijstjes zoals de terugblik)
const artistImgCache = new Map();
async function artistImage(name) {
  const k = norm(name);
  if (artistImgCache.has(k)) return artistImgCache.get(k);
  const j = await getJson(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5`, 6000, 'Deezer');
  const hit = (j.data || []).find(x => norm(x.name) === k) || (j.data || [])[0];
  const img = hit && !/\/artist\/\//.test(hit.picture_medium || '') ? (hit.picture_big || hit.picture_medium) : null;
  artistImgCache.set(k, img);
  if (artistImgCache.size > 300) artistImgCache.delete(artistImgCache.keys().next().value);
  return img;
}

// MusicBrainz wil hooguit één verzoek per seconde
let mbChain = Promise.resolve();
let mbLast = 0;
function mb(pathAndQuery) {
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const waitMs = Math.max(0, mbLast + 1100 - Date.now());
      if (waitMs) await new Promise(r => setTimeout(r, waitMs));
      mbLast = Date.now();
      try {
        return await getJson(`https://musicbrainz.org/ws/2/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}fmt=json`, 10000, 'MusicBrainz');
      } catch (e) {
        if (!/\(503\)/.test(e.message) || attempt === 2) throw e;
      }
    }
  };
  const p = mbChain.then(run, run);
  mbChain = p.catch(() => null);
  return p;
}

const artistCache = new Map();
const LINK_TYPES = [
  [/official homepage/, 'Website'], [/instagram\.com/, 'Instagram'], [/facebook\.com/, 'Facebook'],
  [/(twitter|x)\.com/, 'X (Twitter)'], [/tiktok\.com/, 'TikTok'], [/youtube\.com/, 'YouTube'],
  [/open\.spotify\.com/, 'Spotify'], [/music\.apple\.com/, 'Apple Music'], [/deezer\.com/, 'Deezer'],
  [/soundcloud\.com/, 'SoundCloud'], [/bandcamp\.com/, 'Bandcamp'], [/discogs\.com/, 'Discogs'],
];

async function wikiSummary(qid) {
  const d = await getJson(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`, 8000, 'Wikidata');
  const ent = d.entities && Object.values(d.entities)[0];
  const sl = (ent && ent.sitelinks) || {};
  const get = async lang => {
    const s = sl[lang + 'wiki'];
    if (!s) return null;
    const w = await getJson(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(s.title.replace(/ /g, '_'))}`, 8000, 'Wikipedia', true).catch(() => null);
    if (!w || !w.extract) return null;
    return { text: w.extract, lang, url: (w.content_urls && w.content_urls.desktop && w.content_urls.desktop.page) || `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title)}`, image: w.originalimage ? w.originalimage.source : w.thumbnail ? w.thumbnail.source : null };
  };
  // Nederlands als dat artikel genoeg zegt, anders het (meestal uitgebreidere) Engelse
  const nl = await get('nl');
  if (nl && nl.text.length >= 250) return nl;
  const en = await get('en');
  return en && (!nl || en.text.length > nl.text.length) ? en : nl;
}

async function deezerArtist(name) {
  const s = await getJson(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5`, 8000, 'Deezer');
  const a = (s.data || []).find(x => norm(x.name) === norm(name)) || (s.data || [])[0];
  if (!a) return null;
  const [top, rel] = await Promise.all([
    getJson(`https://api.deezer.com/artist/${a.id}/top?limit=5`, 8000, 'Deezer').catch(() => ({})),
    getJson(`https://api.deezer.com/artist/${a.id}/related?limit=10`, 8000, 'Deezer').catch(() => ({})),
  ]);
  return {
    picture: a.picture_xl || a.picture_big || null,
    fans: a.nb_fan || 0,
    albums: a.nb_album || 0,
    top: (top.data || []).map(t => ({ title: t.title, album: t.album && t.album.title, art: t.album && t.album.cover_medium, duration: t.duration })),
    related: (rel.data || []).map(r => ({ name: r.name, picture: r.picture_medium })),
  };
}

async function concerts(name, mbid) {
  const key = loadPrefs().ticketmasterKey;
  if (!key) return { configured: false, events: [] };
  const q = new URLSearchParams({ apikey: key, keyword: name, classificationName: 'music', sort: 'date,asc', size: '30' });
  const d = await getJson(`https://app.ticketmaster.com/discovery/v2/events.json?${q}`, 10000, 'Ticketmaster');
  const evs = ((d._embedded && d._embedded.events) || []).filter(e => {
    const atts = (e._embedded && e._embedded.attractions) || [];
    // alleen optredens van deze artiest, niet van tribute-bands met dezelfde naam in de titel
    return atts.some(a => norm(a.name) === norm(name) || (mbid && (a.externalLinks && a.externalLinks.musicbrainz || []).some(m => m.id === mbid)));
  });
  return {
    configured: true,
    events: evs.slice(0, 15).map(e => {
      const v = (e._embedded && e._embedded.venues && e._embedded.venues[0]) || {};
      return { name: e.name, date: e.dates && e.dates.start && (e.dates.start.dateTime || e.dates.start.localDate), venue: v.name || '', city: v.city && v.city.name, country: v.country && v.country.name, url: e.url };
    }),
  };
}

async function artistInfo(rawName) {
  const name = cleanArtist(rawName);
  if (!name) throw Object.assign(new Error('Geen artiest opgegeven'), { status: 400 });
  const ck = norm(name);
  const hit = artistCache.get(ck);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.data;

  const search = await mb(`artist?query=${encodeURIComponent(`artist:"${name}"`)}&limit=5`).catch(() => null);
  const cand = ((search && search.artists) || []).filter(a => a.score >= 85);
  const best = cand.find(a => norm(a.name) === norm(name)) || cand[0] || null;

  const [detail, dz] = await Promise.all([
    best ? mb(`artist/${best.id}?inc=url-rels+genres+artist-rels`).catch(() => null) : null,
    deezerArtist(name).catch(() => null),
  ]);
  const rels = (detail && detail.relations) || [];
  const qid = (rels.find(r => r.type === 'wikidata') || {}).url;
  const [wiki, gigs] = await Promise.all([
    qid ? wikiSummary(qid.resource.split('/').pop()).catch(() => null) : null,
    concerts(best ? best.name : name, best && best.id).catch(e => ({ configured: true, error: e.message, events: [] })),
  ]);

  const links = [];
  for (const r of rels) {
    if (!r.url) continue;
    const u = r.url.resource;
    const t = LINK_TYPES.find(([re]) => re.test(r.type === 'official homepage' ? 'official homepage' : u));
    if (t && !links.some(l => l.label === t[1])) links.push({ label: t[1], url: u });
  }
  const members = rels.filter(r => r.type === 'member of band' && r.direction === 'backward' && r.artist)
    .map(r => ({ name: r.artist.name, past: !!r.ended, from: r.begin, to: r.end }));
  const span = (detail && detail['life-span']) || (best && best['life-span']) || {};
  const data = {
    // de schrijfwijze van het nummer aanhouden als het dezelfde artiest is (MusicBrainz schrijft bijv. "Di‐rect")
    name: best && norm(best.name) !== norm(name) ? best.name : name,
    type: best && best.type, // Person, Group, ...
    country: best && best.area ? best.area.name : null,
    countryCode: (best && best.country) || null,
    begin: span.begin || null, end: span.ended ? span.end || true : null,
    disambiguation: best && best.disambiguation,
    genres: ((detail && detail.genres) || []).sort((a, b) => b.count - a.count).slice(0, 6).map(g => g.name),
    image: (dz && dz.picture) || (wiki && wiki.image) || null,
    bio: wiki,
    fans: dz ? dz.fans : null,
    albums: dz ? dz.albums : null,
    top: dz ? dz.top : [],
    related: dz ? dz.related : [],
    members,
    links,
    concerts: gigs,
    search: {
      songkick: `https://www.songkick.com/search?type=artists&query=${encodeURIComponent(name)}`,
      bandsintown: `https://www.bandsintown.com/search?search_term=${encodeURIComponent(name)}`,
      ticketmaster: `https://www.ticketmaster.nl/search?q=${encodeURIComponent(name)}`,
    },
    mbid: best && best.id,
  };
  if (artistCache.size > 100) artistCache.clear();
  artistCache.set(ck, { at: Date.now(), data });
  return data;
}

// Videoclip: officiële YouTube-ID uit Wikidata (eigenschap P1651) bij titel + artiest
const videoCache = new Map();
async function findVideo({ artist, title }) {
  const a = cleanArtist(artist), t = cleanTitle(title);
  if (!a || !t) return { found: false };
  const key = norm(a) + '|' + norm(t);
  if (videoCache.has(key)) return videoCache.get(key);
  const lit = x => JSON.stringify(String(x));
  const titles = [...new Set([t, String(title || '').trim()])].filter(Boolean);
  const artists = [...new Set([a, String(artist || '').trim()])].filter(Boolean);
  // exacte labels zijn geïndexeerd en dus snel; hoofdletters moeten wel kloppen
  const query = `SELECT ?yt WHERE {
    VALUES ?l { ${titles.flatMap(x => [lit(x) + '@en', lit(x) + '@nl']).join(' ')} }
    VALUES ?pl { ${artists.map(x => lit(x) + '@en').join(' ')} }
    ?item rdfs:label ?l; wdt:P1651 ?yt; wdt:P175 ?p. ?p rdfs:label ?pl.
  } LIMIT 3`;
  let res = { found: false };
  const d = await getJson(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`, 10000, 'Wikidata').catch(() => null);
  const ids = ((d && d.results && d.results.bindings) || []).map(b => b.yt.value).filter(v => /^[\w-]{11}$/.test(v));
  if (ids.length) res = { found: true, id: ids[0], source: 'Wikidata' };
  const ytKey = loadPrefs().youtubeKey;
  if (!res.found && ytKey) {
    const q = new URLSearchParams({ part: 'snippet', type: 'video', maxResults: '1', videoEmbeddable: 'true', videoCategoryId: '10', q: `${a} ${t} official video`, key: ytKey });
    const y = await getJson(`https://www.googleapis.com/youtube/v3/search?${q}`, 8000, 'YouTube');
    const it = (y.items || [])[0];
    if (it && it.id && it.id.videoId) res = { found: true, id: it.id.videoId, source: 'YouTube' };
  }
  if (!d && !res.found) return { found: false, error: 'Wikidata reageert niet' }; // niet onthouden
  if (videoCache.size > 300) videoCache.clear();
  videoCache.set(key, res);
  return res;
}

// ---------------------------------------------------------------- Feiten over het nummer
// Jaar (Wikidata / MusicBrainz), BPM (Deezer) en hitnoteringen uit de tabellen op de Nederlandse Wikipedia:
// Nederlandse Top 40, Single Top 100, NPO Radio 2 Top 2000 en de Vlaamse Ultratop 50.
const statsCache = new Map();
const stripTags = h => decode(String(h).replace(/<sup[\s\S]*?<\/sup>/g, '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const NL_DATE = /(\d{2})-(\d{2})-(\d{4})/;

function wikiTables(html) {
  // per kopje (h2/h3/h4) de eerstvolgende tabel
  const out = [];
  const re = /<h[234][^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/h[234]>/g;
  const heads = [...html.matchAll(re)].map(m => ({ id: m[1], title: stripTags(m[2]), at: m.index + m[0].length }));
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].at : html.length;
    const t = html.indexOf('<table', h.at);
    if (t < 0 || t > end) return;
    out.push({ title: h.title, html: html.slice(t, html.indexOf('</table>', t) + 8) });
  });
  return out;
}
function tableRows(tableHtml) {
  return [...tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(r => [...r[1].matchAll(/<t([hd])[^>]*>([\s\S]*?)<\/t[hd]>/g)].map(c => ({ th: c[1] === 'h', text: stripTags(c[2]) })));
}
// weektabel: "Positie"-rijen met noteringen, "uit" tussen periodes
function weeklyChart(tableHtml) {
  const rows = tableRows(tableHtml);
  const pos = [];
  for (const r of rows) if (r[0] && /^positie/i.test(r[0].text)) for (const c of r.slice(1)) if (/^\d+$/.test(c.text)) pos.push(+c.text);
  if (!pos.length) return null;
  const head = stripTags((tableHtml.match(/<th[^>]*colspan[^>]*>([\s\S]*?)<\/th>/) || [])[1] || '');
  const d = head.match(NL_DATE);
  return { peak: Math.min(...pos), weeks: pos.length, weeksAtPeak: pos.filter(p => p === Math.min(...pos)).length, entered: d ? `${d[3]}-${d[2]}-${d[1]}` : null };
}
// Top 2000: kop met jaren ('99 .. '26), rij met posities
function top2000(tableHtml) {
  const rows = tableRows(tableHtml);
  const head = rows.find(r => r.some(c => /^'\d{2}$/.test(c.text)));
  const row = rows.find(r => r !== head && r.some(c => !c.th));
  if (!head || !row) return null;
  const years = head.filter(c => /^'\d{2}$/.test(c.text)).map(c => { const y = +c.text.slice(1); return y >= 99 ? 1900 + y : 2000 + y; });
  const cells = row.filter(c => !c.th).slice(-years.length);
  const list = years.map((y, i) => ({ year: y, pos: /^\d+$/.test((cells[i] || {}).text || '') ? +cells[i].text : null }));
  const hit = list.filter(x => x.pos);
  if (!hit.length) return null;
  const best = hit.reduce((a, b) => (b.pos < a.pos ? b : a));
  return { list, best: best.pos, bestYear: best.year, last: hit[hit.length - 1].pos, lastYear: hit[hit.length - 1].year, years: hit.length, edition: years[years.length - 1] };
}

async function wikidataSong(artist, title) {
  const lit = x => JSON.stringify(String(x));
  const tc = s => s.toLowerCase().replace(/(^|[\s(\-"'])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  const titles = [...new Set([title, cleanTitle(title), tc(cleanTitle(title))])].filter(Boolean);
  const artists = [...new Set([artist, cleanArtist(artist), tc(cleanArtist(artist))])].filter(Boolean);
  const query = `SELECT ?item ?date ?nl WHERE {
    VALUES ?l { ${titles.flatMap(x => [lit(x) + '@en', lit(x) + '@nl']).join(' ')} }
    VALUES ?pl { ${artists.flatMap(x => [lit(x) + '@en', lit(x) + '@nl']).join(' ')} }
    ?item rdfs:label ?l; wdt:P175 ?p. ?p rdfs:label ?pl.
    OPTIONAL { ?item wdt:P577 ?date. }
    OPTIONAL { ?nl schema:about ?item; schema:isPartOf <https://nl.wikipedia.org/>. }
  } LIMIT 10`;
  const d = await getJson(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(query)}`, 10000, 'Wikidata');
  const b = (d.results && d.results.bindings) || [];
  if (!b.length) return null;
  const years = b.map(x => x.date && +x.date.value.slice(0, 4)).filter(Boolean);
  const nl = b.find(x => x.nl);
  return { year: years.length ? Math.min(...years) : null, nl: nl ? decodeURIComponent(nl.nl.value.split('/wiki/')[1]) : null };
}
async function nlWikiSearch(artist, title) {
  // zonder Wikidata-treffer: zoeken op de Nederlandse Wikipedia en controleren dat het om deze artiest gaat
  const q = new URLSearchParams({ action: 'query', list: 'search', srsearch: `${cleanTitle(title)} ${cleanArtist(artist)}`, srnamespace: '0', srlimit: '5', format: 'json', formatversion: '2' });
  const r = await getJson(`https://nl.wikipedia.org/w/api.php?${q}`, 8000, 'Wikipedia');
  const nt = norm(cleanTitle(title)), na = norm(cleanArtist(artist));
  const hit = ((r.query && r.query.search) || []).find(x => norm(x.title).startsWith(nt) && (norm(x.title).includes(na) || norm(stripTags(x.snippet)).includes(na) || norm(x.title) === nt));
  return hit ? hit.title.replace(/ /g, '_') : null;
}
async function nlWikiPage(page) {
  const p = await getJson(`https://nl.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(page)}&prop=text|wikitext&format=json&formatversion=2&redirects=1`, 10000, 'Wikipedia');
  return p && p.parse ? { title: p.parse.title, html: p.parse.text, wikitext: p.parse.wikitext } : null;
}
// noteringen uit het infovak ("*1 (Nederlandse Top 40, ...)") en uit de lopende tekst
function infoboxCharts(wikitext) {
  const out = {};
  const m = String(wikitext || '').match(/\|\s*Hitlijsten\s*=([\s\S]*?)\n\|\s*\w/);
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const x = line.match(/^\*\s*(\d+)\s*(.*)$/);
    if (!x) continue;
    const txt = x[2].replace(/<ref[\s\S]*?(<\/ref>|\/>)/g, '').replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1');
    if (/Nederlandse Top 40/.test(txt) && !out.top40) out.top40 = { peak: +x[1] };
    if (/Single Top 100/.test(txt) && !out.top100) out.top100 = { peak: +x[1] };
    if (/Ultratop 50/.test(txt) && !out.ultratop) out.ultratop = { peak: +x[1] };
  }
  return out;
}
function proseCharts(text) {
  const out = {};
  const grab = (re, k) => {
    const sm = text.match(new RegExp(re.source + '[^.]{0,120}', 'i'));
    if (!sm) return;
    const pk = sm[0].match(/(?:nummer|plaats|positie|plek)\s*(\d{1,3})|(\d{1,3})(?:e|ste|de)\s*(?:plaats|plek|positie)/i);
    const wk = sm[0].match(/(\d{1,3})\s*weken/i);
    if (pk) out[k] = { peak: +(pk[1] || pk[2]), weeks: wk ? +wk[1] : undefined };
  };
  grab(/Nederlandse Top 40/, 'top40');
  grab(/Single Top 100/, 'top100');
  grab(/Ultratop 50/, 'ultratop');
  return out;
}
async function deezerTrack(artist, title) {
  const q = `artist:"${cleanArtist(artist).split(/\s+(?:ft\.?|feat\.?|&|x)\s+/i)[0]}" track:"${cleanTitle(title)}"`;
  const r = await getJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=5`, 8000, 'Deezer');
  const t = (r.data || []).find(x => norm(x.title_short || x.title) === norm(cleanTitle(title)));
  if (!t) return null;
  const full = await getJson(`https://api.deezer.com/track/${t.id}`, 8000, 'Deezer').catch(() => null);
  return full ? { bpm: full.bpm ? Math.round(full.bpm) : null, released: full.release_date || null } : null;
}
async function mbYear(artist, title) {
  const q = `recording:"${cleanTitle(title).replace(/"/g, '')}" AND artist:"${cleanArtist(artist).replace(/"/g, '')}"`;
  const r = await mb(`recording?query=${encodeURIComponent(q)}&limit=10`);
  const years = (r.recordings || []).filter(x => x.score >= 90 && x['first-release-date']).map(x => +x['first-release-date'].slice(0, 4)).filter(Boolean);
  return years.length ? Math.min(...years) : null;
}

async function songStats(rawArtist, rawTitle) {
  const artist = String(rawArtist || '').trim(), title = String(rawTitle || '').trim();
  if (!artist || !title) return { found: false };
  const key = norm(artist) + '|' + norm(title);
  const hit = statsCache.get(key);
  if (hit && Date.now() - hit.at < 24 * 3600e3) return hit.value;
  const [wd, dz] = await Promise.all([wikidataSong(artist, title).catch(() => null), deezerTrack(artist, title).catch(() => null)]);
  let page = wd && wd.nl;
  if (!page) page = await nlWikiSearch(artist, title).catch(() => null);
  const res = { found: false, year: (wd && wd.year) || null, bpm: dz && dz.bpm, charts: {}, wiki: null };
  const fromSearch = !(wd && wd.nl);
  let p = page ? await nlWikiPage(page).catch(() => null) : null;
  // doorverwijspagina: de regel met deze artiest volgen
  if (p && /\{\{\s*(dpintro|dp)\b/i.test(p.wikitext || '')) {
    const na = norm(cleanArtist(artist));
    const line = (p.wikitext || '').split('\n').find(l => norm(l).includes(na) && /\[\[/.test(l));
    const link = line && (line.match(/\[\[([^|\]]+)/) || [])[1];
    p = link ? await nlWikiPage(link).catch(() => null) : null;
  } else if (p && fromSearch && !norm(stripTags(p.html).slice(0, 30000)).includes(norm(cleanArtist(artist)))) {
    p = null; // gevonden pagina gaat over iets anders
  }
  if (p) {
    const html = p.html;
    if (html) {
      res.wiki = `https://nl.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`;
      for (const t of wikiTables(html)) {
        const n = t.title.toLowerCase();
        if (/top 2000/.test(n) && /radio 2/.test(n) && !res.charts.top2000) res.charts.top2000 = top2000(t.html) || undefined;
        else if (/nederlandse top 40/.test(n) && !res.charts.top40) res.charts.top40 = weeklyChart(t.html) || undefined;
        else if (/single top 100/.test(n) && !res.charts.top100) res.charts.top100 = weeklyChart(t.html) || undefined;
        else if (/ultratop 50/.test(n) && /vlaams/.test(n) && !res.charts.ultratop) res.charts.ultratop = weeklyChart(t.html) || undefined;
      }
      // aanvullen uit het infovak en de tekst als er geen tabellen zijn
      const text = stripTags(html.replace(/<table[\s\S]*?<\/table>/g, ' '));
      for (const extra of [infoboxCharts(p.wikitext), proseCharts(text)]) {
        for (const [k, v] of Object.entries(extra)) {
          if (!res.charts[k]) res.charts[k] = v;
          else if (!res.charts[k].weeks && v.weeks && res.charts[k].peak === v.peak) res.charts[k].weeks = v.weeks;
        }
      }
      if (!res.year) {
        const y = stripTags(html.slice(0, 20000)).match(/Uitgebracht\s*(?:\d{1,2}\s+\w+\s+)?(\d{4})/i);
        if (y) res.year = +y[1];
      }
    }
  }
  if (!res.year) res.year = await mbYear(artist, title).catch(() => null);
  if (!res.year && dz && dz.released) res.year = +dz.released.slice(0, 4);
  for (const k of Object.keys(res.charts)) if (!res.charts[k]) delete res.charts[k];
  res.found = !!(res.year || res.bpm || Object.keys(res.charts).length);
  if (statsCache.size > 300) statsCache.clear();
  statsCache.set(key, { at: Date.now(), value: res });
  return res;
}

// ---------------------------------------------------------------- Scènes
// Een scène zet kamers in één groep, stelt het volume in en start een favoriet,
// of pauzeert alles. Opgeslagen in scenes.json naast de instellingen.
const scenesFile = () => path.join(dataDir, 'scenes.json');
function loadScenes() {
  try { return JSON.parse(fs.readFileSync(scenesFile(), 'utf8')).filter(x => x && x.id); } catch { return []; }
}
function writeScenes(list) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(scenesFile(), JSON.stringify(list, null, 2));
  bus.emit('scenes', list);
  broadcast('scenes', '{}');
}
function saveScene(body) {
  const list = loadScenes();
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  const name = String(body.name || '').trim().slice(0, 40);
  if (!name) throw bad('Geef de scène een naam');
  const action = body.action === 'pause-all' ? 'pause-all' : 'play';
  const rooms = (Array.isArray(body.rooms) ? body.rooms : []).filter(u => typeof u === 'string').slice(0, 32);
  if (action === 'play' && !rooms.length) throw bad('Kies minstens één kamer');
  const scene = {
    id: body.id || 'sc' + Date.now().toString(36),
    name, action, rooms,
    favoriteId: body.favoriteId || null,
    favoriteTitle: body.favoriteTitle || null,
    volume: body.volume === null || body.volume === undefined || body.volume === '' ? null : clamp(body.volume),
    hotkey: typeof body.hotkey === 'string' ? body.hotkey.slice(0, 60) : '',
  };
  const i = list.findIndex(x => x.id === scene.id);
  if (i >= 0) list[i] = scene; else list.push(scene);
  writeScenes(list);
  return scene;
}
function deleteScene(id) {
  writeScenes(loadScenes().filter(x => x.id !== id));
}

async function runScene(id) {
  const sc = loadScenes().find(x => x.id === id);
  if (!sc) throw Object.assign(new Error('Scène niet gevonden'), { status: 404 });
  let t = await refreshTopology(true);
  const I = { InstanceID: 0 };
  if (sc.action === 'pause-all') {
    await Promise.all(t.groups.map(g => soap(g.coordinator.ip, 'AVTransport', 'Pause', I)
      .catch(e => (e.upnp === '701' ? soap(g.coordinator.ip, 'AVTransport', 'Stop', I) : null)).catch(() => null)));
    return;
  }
  const rooms = sc.rooms.filter(u => t.players[u]);
  if (!rooms.length) throw Object.assign(new Error('De kamers van deze scène zijn niet gevonden'), { status: 404 });
  const coord = t.players[rooms[0]];
  const groupOf = u => t.groups.find(g => g.members.some(m => m.uuid === u));
  // hoofdspeaker los maken als hij in een andere groep zit
  if (groupOf(coord.uuid).coordinator.uuid !== coord.uuid) {
    await soap(coord.ip, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', I);
    t = await refreshTopology(true);
  }
  // kamers die er niet bij horen uit de groep halen, ontbrekende kamers toevoegen
  const want = new Set(rooms);
  for (const m of groupOf(coord.uuid).members) {
    if (!want.has(m.uuid)) await soap(m.ip, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', I).catch(() => null);
  }
  for (const u of rooms.slice(1)) {
    if (groupOf(u).coordinator.uuid === coord.uuid) continue;
    await soap(t.players[u].ip, 'AVTransport', 'SetAVTransportURI', { ...I, CurrentURI: `x-rincon:${coord.uuid}`, CurrentURIMetaData: '' }).catch(() => null);
  }
  t = await refreshTopology(true);
  if (sc.volume !== null) {
    await Promise.all(rooms.map(u => soap(t.players[u].ip, 'RenderingControl', 'SetVolume', { ...I, Channel: 'Master', DesiredVolume: sc.volume }).catch(() => null)));
  }
  const g = t.groups.find(x => x.coordinator.uuid === coord.uuid);
  if (sc.favoriteId) {
    if (!favCache.length) await loadFavorites();
    const fav = favCache.find(f => f.id === sc.favoriteId) || favCache.find(f => f.title === sc.favoriteTitle);
    if (!fav) throw Object.assign(new Error(`Favoriet "${sc.favoriteTitle || sc.favoriteId}" bestaat niet meer`), { status: 404 });
    await playUri(g, fav.uri, fav.meta, 'replace');
  } else {
    await soap(coord.ip, 'AVTransport', 'Play', { ...I, Speed: 1 });
  }
  selectedGroup = coord.uuid;
  bus.emit('selected', selectedGroup);
}

// ---------------------------------------------------------------- Klank
async function getEq(uuid) {
  const p = await getPlayer(uuid);
  const I = { InstanceID: 0 };
  const [b, t, l, nm, dl] = await Promise.all([
    soap(p.ip, 'RenderingControl', 'GetBass', I),
    soap(p.ip, 'RenderingControl', 'GetTreble', I),
    soap(p.ip, 'RenderingControl', 'GetLoudness', { ...I, Channel: 'Master' }),
    soap(p.ip, 'RenderingControl', 'GetEQ', { ...I, EQType: 'NightMode' }).catch(() => null),
    soap(p.ip, 'RenderingControl', 'GetEQ', { ...I, EQType: 'DialogLevel' }).catch(() => null),
  ]);
  return {
    bass: +tag(b, 'CurrentBass') || 0,
    treble: +tag(t, 'CurrentTreble') || 0,
    loudness: tag(l, 'CurrentLoudness') === '1',
    nightMode: nm ? tag(nm, 'CurrentValue') === '1' : null, // null = geen soundbar
    speech: dl ? tag(dl, 'CurrentValue') === '1' : null,
  };
}

// ---------------------------------------------------------------- Wekkers
let alarmCache = [];
const DAYS = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
function recurrenceText(r = '') {
  if (r === 'DAILY') return 'Elke dag';
  if (r === 'WEEKDAYS') return 'Ma t/m vr';
  if (r === 'WEEKENDS') return 'Za en zo';
  if (r === 'ONCE') return 'Eenmalig';
  const m = r.match(/^ON_(\d+)$/);
  if (!m) return r;
  const set = new Set(m[1].split('').map(Number));
  return [1, 2, 3, 4, 5, 6, 0].filter(d => set.has(d)).map(d => DAYS[d]).join(', ');
}
function alarmSource(a) {
  if (/^x-rincon-buzzer:/.test(a.ProgramURI || '')) return 'Sonos-geluid';
  return decode(tag(a.ProgramMetaData || '', 'title')) || 'Muziek';
}
function anyPlayerIp() {
  const p = Object.values(topo.players)[0];
  return p && p.ip;
}
async function listAlarms() {
  const t = await refreshTopology();
  const ip = anyPlayerIp();
  if (!ip) return [];
  const r = await soap(ip, 'AlarmClock', 'ListAlarms', {});
  const xml = decode(tag(r, 'CurrentAlarmList')) || '';
  alarmCache = [...xml.matchAll(/<Alarm\s([^>]*?)\/?>/g)].map(m => attrs(m[1]));
  if (!favCache.length) await loadFavorites().catch(() => { });
  return alarmCache.map(a => {
    const base = u => String(u || '').split('?')[0];
    const title = decode(tag(a.ProgramMetaData || '', 'title'));
    const fav = favCache.find(f => f.uri && f.uri === a.ProgramURI)
      || favCache.find(f => f.uri && base(f.uri) === base(a.ProgramURI))
      || (title && favCache.find(f => f.title === title));
    return {
      id: a.ID,
      time: (a.StartTime || '').slice(0, 5),
      days: recurrenceText(a.Recurrence),
      recurrence: a.Recurrence,
      enabled: a.Enabled === '1',
      room: (t.players[a.RoomUUID] && t.players[a.RoomUUID].name) || 'Onbekende kamer',
      roomId: a.RoomUUID,
      source: alarmSource(a),
      sourceId: /^x-rincon-buzzer:/.test(a.ProgramURI || '') ? 'buzzer' : fav ? fav.id : 'keep',
      volume: +a.Volume || 0,
      duration: a.Duration || '',
    };
  }).sort((x, y) => x.time.localeCompare(y.time));
}

// Wekker aanmaken of wijzigen. Velden: time 'HH:MM', recurrence, roomId, sourceId ('buzzer' | favoriet-id | 'keep'),
// volume, enabled, duration 'HH:MM:SS' ('' = tot je hem stopt).
const RECURRENCE_RE = /^(ONCE|DAILY|WEEKDAYS|WEEKENDS|ON_[0-6]{1,7})$/;
async function saveAlarm(id, body) {
  let a = {};
  if (id) {
    if (!alarmCache.some(x => x.ID === id)) await listAlarms();
    a = alarmCache.find(x => x.ID === id);
    if (!a) throw Object.assign(new Error('Wekker niet gevonden'), { status: 404 });
  }
  const bad = msg => Object.assign(new Error(msg), { status: 400 });
  const time = body.time ?? (a.StartTime || '').slice(0, 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time || '')) throw bad('Ongeldige tijd');
  const recurrence = body.recurrence ?? a.Recurrence;
  if (!RECURRENCE_RE.test(recurrence || '')) throw bad('Ongeldige herhaling');
  const roomId = body.roomId ?? a.RoomUUID;
  if (!topo.players[roomId]) throw bad('Kies een kamer');
  let uri = a.ProgramURI, meta = a.ProgramMetaData || '';
  const src = body.sourceId ?? 'keep';
  if (src === 'buzzer' || (!id && src === 'keep')) { uri = 'x-rincon-buzzer:0'; meta = ''; }
  else if (src !== 'keep') {
    if (!favCache.length) await loadFavorites();
    const f = favCache.find(x => x.id === src);
    if (!f) throw bad('Favoriet niet gevonden');
    uri = f.uri; meta = f.meta;
  }
  const duration = body.duration ?? a.Duration ?? '01:00:00';
  if (duration && !/^\d{2}:\d{2}:\d{2}$/.test(duration)) throw bad('Ongeldige duur');
  const args = {
    StartLocalTime: time + ':00', Duration: duration, Recurrence: recurrence,
    Enabled: (body.enabled ?? (a.Enabled !== '0')) ? 1 : 0, RoomUUID: roomId,
    ProgramURI: uri, ProgramMetaData: meta, PlayMode: a.PlayMode || 'NORMAL',
    Volume: clamp(body.volume ?? a.Volume ?? 20), IncludeLinkedZones: a.IncludeLinkedZones || 0,
  };
  if (id) await soap(anyPlayerIp(), 'AlarmClock', 'UpdateAlarm', { ID: id, ...args });
  else await soap(anyPlayerIp(), 'AlarmClock', 'CreateAlarm', args);
  alarmCache = [];
}
async function deleteAlarm(id) {
  await soap(anyPlayerIp(), 'AlarmClock', 'DestroyAlarm', { ID: id });
  alarmCache = [];
}

// ---------------------------------------------------------------- Systeeminformatie
// Combineert de apparaatbeschrijving met de diagnosepagina /support/review van elke speaker.
const fmtBytes = n => {
  if (!n) return null;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0).replace('.', ',')} ${u[i]}`;
};

async function playerInfo(p) {
  const base = `http://${p.ip}:1400`;
  const [desc, review] = await Promise.all([
    httpGet(`${base}/xml/device_description.xml`, 4000).catch(() => ''),
    httpGet(`${base}/support/review`, 6000).catch(() => ''),
  ]);
  const t = (xml, name) => decode(tag(xml, name)) || null;
  const zp = tag(review, 'ZPInfo') || '';
  const wifi = tag(review, 'WirelessInfo') || '';
  const radio = (review.match(/<File name='\/proc\/ath_rincon\/status'>([\s\S]*?)<\/File>/) || [])[1] || '';
  const ifc = (review.match(/<Command cmdline='\/sbin\/ifconfig'>([\s\S]*?)<\/Command>/) || [])[1] || '';
  const br = (ifc.split(/\n(?=\S)/).find(b => b.startsWith('br0')) || ifc);
  const rx = +((br.match(/RX bytes:(\d+)/) || [])[1] || 0);
  const tx = +((br.match(/TX bytes:(\d+)/) || [])[1] || 0);
  const channel = +((radio.match(/IEEE channel:\s*(\d+)/) || [])[1] || 0);
  const noise = (radio.match(/Noise Floor:\s*(-\d+) dBm/) || [])[1];
  const connection = t(wifi, 'ConnectionTypeString') || (/eth\d.*\n.*inet addr/.test(ifc) ? 'Ethernet' : null);
  const swGen = t(desc, 'swGen') || t(zp, 'SWGen');
  return {
    uuid: p.uuid,
    room: p.name,
    model: t(desc, 'modelName') || t(desc, 'displayName'),
    modelNumber: t(desc, 'modelNumber'),
    ip: p.ip,
    mac: t(desc, 'MACAddress') || t(zp, 'MACAddress'),
    serial: t(desc, 'serialNum') || t(zp, 'SerialNumber'),
    version: t(desc, 'displayVersion'),
    software: t(desc, 'softwareVersion') || t(zp, 'SoftwareVersion'),
    softwareDate: (t(zp, 'SoftwareDate') || '').slice(0, 10) || null,
    hardware: t(desc, 'hardwareVersion') || t(zp, 'HardwareVersion'),
    generation: swGen ? `S${swGen}` : null,
    connection: connection === 'WiFi' ? 'Wifi' : connection,
    wifiChannel: channel || null,
    wifiBand: channel ? (channel > 14 ? '5 GHz' : '2,4 GHz') : null,
    noiseFloor: noise ? +noise : null,
    sonosNet: t(wifi, 'SonosNetDisabled') === '0' ? 'aan' : t(wifi, 'SonosNetDisabled') === '1' ? 'uit' : null,
    received: fmtBytes(rx),
    sent: fmtBytes(tx),
    supportUrl: `${base}/support/review`,
    error: !desc && !review ? 'Speaker reageert niet' : null,
  };
}

async function systemInfo() {
  const t = await refreshTopology();
  const players = Object.values(t.players).sort((a, b) => a.name.localeCompare(b.name));
  return Promise.all(players.map(playerInfo));
}

// ---------------------------------------------------------------- Live updates
// De server abonneert zich op UPnP-events van de speakers. Bij elke melding wordt
// de status opnieuw opgehaald en via Server-Sent Events naar alle vensters gestuurd.
// Komen er geen events binnen (bijv. door de firewall), dan haalt hij elke 2 s op.
const bus = new EventEmitter();
const sseClients = new Set();
let lastState = null;
let lastStateJson = '';
let lastPush = 0;
let pushTimer = null;
let computing = null;
let pushAgain = false;
let eventsOk = false;
let selectedGroup = null;

function broadcast(event, data) {
  for (const res of sseClients) res.write(`event: ${event}\ndata: ${data}\n\n`);
}

async function computeState() {
  const t = await refreshTopology();
  const groups = await Promise.all(t.groups.map(groupState));
  return { groups, live: eventsOk };
}

function pushState() {
  if (computing) { pushAgain = true; return computing; }
  computing = (async () => {
    try {
      const s = await computeState();
      lastState = s;
      const json = JSON.stringify(s);
      if (json !== lastStateJson) {
        lastStateJson = json;
        broadcast('state', json);
        bus.emit('state', s);
      }
    } catch (e) {
      broadcast('failure', JSON.stringify({ error: e.message }));
    } finally {
      lastPush = Date.now();
    }
  })().finally(() => {
    computing = null;
    if (pushAgain) { pushAgain = false; scheduleStatePush(100); }
  });
  return computing;
}
function scheduleStatePush(ms = 150) {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushState, ms);
}

let pingAt = 0;
setInterval(() => {
  if (!sseClients.size && !bus.listenerCount('state')) return;
  if (Date.now() - lastPush > (eventsOk ? 5000 : 2000)) pushState(); // vangnet naast de events
  if (Date.now() - pingAt > 25000) { pingAt = Date.now(); for (const r of sseClients) r.write(': ping\n\n'); }
}, 1000).unref();

// --- UPnP-abonnementen
let notifyServer = null;
let notifyPort = 0;
const subs = new Map();     // sleutel -> { key, ip, path, sid, timer }
const sidIndex = new Map(); // SID -> sleutel
// Kort houden: een abonnement van een afgesloten app blijft anders lang hangen, en
// de speaker wacht dan bij elke melding op een time-out voor hij de rest bedient.
const SUB_SECONDS = 300;

// Een vaste poort zorgt dat abonnementen van een vorige sessie bij ons uitkomen
// (en dan netjes geweigerd worden) in plaats van te verdwijnen in de firewall.
function startNotifyServer(preferredPort = 0) {
  return new Promise(resolve => {
    notifyServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url.startsWith('/pc-audio.mp3') && pcStreamHandler) return pcStreamHandler(req, res);
      if (req.method !== 'NOTIFY') { res.writeHead(404); return res.end(); }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
      req.on('end', () => {
        const sid = req.headers.sid;
        // Onbekend abonnement (bijv. van een eerdere sessie): weigeren, dan stopt de speaker ermee.
        // Tijdens het abonneren kan de eerste melding eerder binnenkomen dan het antwoord; die accepteren we.
        if (sid && !sidIndex.has(sid) && !pendingSubs.size) { res.writeHead(412); return res.end(); }
        res.writeHead(200);
        res.end();
        onNotify(sid, body);
      });
    });
    let port = preferredPort;
    notifyServer.on('error', e => {
      if (e.code === 'EADDRINUSE' && port !== 0) { port = 0; return notifyServer.listen(0, '0.0.0.0'); }
      console.log('Live updates niet beschikbaar:', e.message);
      notifyServer = null;
      resolve(false);
    });
    notifyServer.on('listening', () => { notifyPort = notifyServer.address().port; resolve(true); });
    notifyServer.listen(port, '0.0.0.0');
  });
}

function callbackIp(speakerIp) {
  const ifs = localIPv4();
  const toInt = ip => ip.split('.').reduce((n, x) => ((n << 8) + (+x)) >>> 0, 0);
  const match = ifs.find(i => ((toInt(i.address) & toInt(i.netmask)) >>> 0) === ((toInt(speakerIp) & toInt(i.netmask)) >>> 0));
  return (match || ifs[0] || { address: '127.0.0.1' }).address;
}

function upnpRequest(ip, method, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: ip, port: 1400, path: p, method, headers, timeout: 4000 }, res => {
      res.resume();
      res.on('end', () => (res.statusCode === 200 ? resolve(res.headers) : reject(new Error(`${method} ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function subscribe(key, ip, p) {
  const h = await upnpRequest(ip, 'SUBSCRIBE', p, {
    CALLBACK: `<http://${callbackIp(ip)}:${notifyPort}/notify>`, NT: 'upnp:event', TIMEOUT: `Second-${SUB_SECONDS}`,
  });
  const s = { key, ip, path: p, sid: h.sid };
  subs.set(key, s);
  sidIndex.set(s.sid, key);
  s.timer = setTimeout(() => renew(s), (SUB_SECONDS - 60) * 1000);
  s.timer.unref();
}
async function renew(s) {
  try {
    await upnpRequest(s.ip, 'SUBSCRIBE', s.path, { SID: s.sid, TIMEOUT: `Second-${SUB_SECONDS}` });
    s.timer = setTimeout(() => renew(s), (SUB_SECONDS - 60) * 1000);
    s.timer.unref();
  } catch {
    subs.delete(s.key);
    sidIndex.delete(s.sid);
    subscribe(s.key, s.ip, s.path).catch(() => { });
  }
}
function unsubscribe(s) {
  clearTimeout(s.timer);
  subs.delete(s.key);
  sidIndex.delete(s.sid);
  return upnpRequest(s.ip, 'UNSUBSCRIBE', s.path, { SID: s.sid }).catch(() => { });
}

const pendingSubs = new Set();
async function syncSubscriptions() {
  if (!notifyPort) return;
  const want = new Map();
  const players = Object.values(topo.players);
  for (const p of players) want.set(`${p.uuid}|rc`, [p.ip, '/MediaRenderer/RenderingControl/Event']);
  for (const g of topo.groups) {
    const c = g.coordinator;
    want.set(`${c.uuid}|av`, [c.ip, '/MediaRenderer/AVTransport/Event']);
    want.set(`${c.uuid}|grc`, [c.ip, '/MediaRenderer/GroupRenderingControl/Event']);
    want.set(`${c.uuid}|cd`, [c.ip, '/MediaServer/ContentDirectory/Event']);
  }
  if (players[0]) {
    want.set('topo', [players[0].ip, '/ZoneGroupTopology/Event']);
    want.set('alarm', [players[0].ip, '/AlarmClock/Event']);
  }
  for (const [key, s] of subs) {
    const w = want.get(key);
    if (!w || w[0] !== s.ip) unsubscribe(s);
  }
  await Promise.all([...want].filter(([k]) => !subs.has(k) && !pendingSubs.has(k)).map(([k, [ip, p]]) => {
    pendingSubs.add(k);
    return subscribe(k, ip, p)
      .catch(e => console.log(`Abonneren op ${k} mislukt:`, e.message))
      .finally(() => pendingSubs.delete(k));
  }));
}

const DEBUG = !!process.env.SONOS_DEBUG;
function onNotify(sid, body) {
  eventsOk = true;
  const key = sidIndex.get(sid) || '';
  if (DEBUG) console.log(new Date().toISOString(), 'NOTIFY', key || sid, (decode(body).match(/TransportState val="([A-Z_]+)"/) || [])[1] || '');
  if (body.includes('ZoneGroupState')) {
    refreshTopology(true).then(() => scheduleStatePush(100)).catch(() => { });
    return;
  }
  if (key.endsWith('|cd') || body.includes('ContainerUpdateIDs')) {
    if (/ContainerUpdateIDs>[^<]*Q:0/.test(body)) broadcast('queue', JSON.stringify({ group: key.split('|')[0] }));
    if (body.includes('FavoritesUpdateID')) { favCache = []; broadcast('favorites', '{}'); }
    return;
  }
  if (key === 'alarm' || body.includes('AlarmListVersion')) { broadcast('alarms', '{}'); return; }
  scheduleStatePush(150);
}

function shutdown() {
  return Promise.all([...subs.values()].map(unsubscribe));
}

// ---------------------------------------------------------------- Web server
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // na 'api'
  try {
    if (req.method === 'GET' && parts[0] === 'state') {
      return send(res, 200, await computeState());
    }
    if (req.method === 'GET' && parts[0] === 'events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      sseClients.add(res);
      if (lastState) res.write(`event: state\ndata: ${lastStateJson}\n\n`);
      pushState();
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'GET' && parts[0] === 'group' && parts[2] === 'queue') {
      return send(res, 200, await getQueue(parts[1]));
    }
    if (req.method === 'GET' && parts[0] === 'player' && parts[2] === 'eq') {
      return send(res, 200, await getEq(parts[1]));
    }
    if (req.method === 'GET' && parts[0] === 'artist-images') {
      const names = (url.searchParams.get('names') || '').split('|').map(x => x.trim()).filter(Boolean).slice(0, 10);
      const out = await Promise.all(names.map(n => artistImage(n).catch(() => null)));
      return send(res, 200, Object.fromEntries(names.map((n, i) => [n, out[i]])));
    }
    if (req.method === 'GET' && parts[0] === 'artist') {
      return send(res, 200, await artistInfo(url.searchParams.get('name')));
    }
    if (parts[0] === 'pc') {
      if (req.method === 'GET' && parts[1] === 'resolve') return send(res, 200, await pcResolve(Object.fromEntries(url.searchParams)));
      if (req.method === 'GET' && parts[1] === 'now') return send(res, 200, await pcNowPlaying(url.searchParams.get('url'), url.searchParams.get('station')));
      if (req.method === 'POST' && parts[1] === 'from-sonos') return send(res, 200, await pcFromSonos((await readBody(req)).group));
      if (req.method === 'POST' && parts[1] === 'listen') { notePcListen(await readBody(req)); return send(res, 200, { ok: true }); }
      if (req.method === 'POST' && parts[1] === 'to-sonos') return send(res, 200, (await pcToSonos(await readBody(req))) || { ok: true });
    }
    if (parts[0] === 'spotify' && parts[1] === 'player') {
      if (req.method === 'GET') return send(res, 200, await spotifyPcState());
      return send(res, 200, (await spotifyPcAction(await readBody(req))) || { ok: true });
    }
    if (req.method === 'POST' && parts[0] === 'spotify' && parts[1] === 'pc-play') {
      const b = await readBody(req);
      return send(res, 200, await spotifyPcPlay(b, b.position || 0));
    }
    if (parts[0] === 'spotify') {
      if (req.method === 'GET' && parts[1] === 'status') return send(res, 200, await spotifyStatus());
      if (req.method === 'GET' && parts[1] === 'login') {
        res.writeHead(302, { Location: spotifyLoginUrl(req.socket.localPort), 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && parts[1] === 'callback') {
        let msg = 'Spotify is gekoppeld. Je kunt dit venster sluiten en teruggaan naar Sonos Control.', ok = true;
        try { await spotifyCallback(url.searchParams); } catch (e) { msg = e.message; ok = false; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>Sonos Control</title><body style="font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh;margin:0"><div style="max-width:420px;text-align:center"><h2 style="color:${ok ? '#1ed760' : '#ff8a80'}">${ok ? 'Gelukt' : 'Koppelen mislukt'}</h2><p>${xmlEsc(msg)}</p></div>`);
      }
      if (req.method === 'POST' && parts[1] === 'logout') { saveSpotifyTok(null); broadcast('spotify', '{}'); return send(res, 200, { ok: true }); }
      if (req.method === 'GET' && parts[1] === 'library') return send(res, 200, await spotifyLibrary(url.searchParams.get('type')));
      if (req.method === 'GET' && parts[1] === 'find') return send(res, 200, await spotifyFindTrack(url.searchParams.get('artist'), url.searchParams.get('title')) || {});
      if (req.method === 'GET' && parts[1] === 'artist') return send(res, 200, await spotifyArtistTracks(url.searchParams.get('name'), url.searchParams.get('id')));
    }
    if (req.method === 'GET' && parts[0] === 'recent') {
      return send(res, 200, recentList());
    }
    if (req.method === 'GET' && parts[0] === 'listening') {
      const src = ['own', 'radio'].includes(url.searchParams.get('src')) ? url.searchParams.get('src') : 'all';
      return send(res, 200, listeningStats(url.searchParams.get('days'), src, Math.max(3, Math.min(10, +url.searchParams.get('n') || 5))));
    }
    if (req.method === 'POST' && parts[0] === 'listening' && parts[1] === 'clear') {
      return send(res, 200, clearListening());
    }
    if (req.method === 'GET' && parts[0] === 'album') {
      return send(res, 200, await albumInfo(url.searchParams.get('artist'), url.searchParams.get('album')));
    }
    if (req.method === 'GET' && parts[0] === 'stats') {
      return send(res, 200, await songStats(url.searchParams.get('artist'), url.searchParams.get('title')));
    }
    if (req.method === 'GET' && parts[0] === 'video') {
      return send(res, 200, await findVideo({ artist: url.searchParams.get('artist'), title: url.searchParams.get('title') }));
    }
    if (req.method === 'GET' && parts[0] === 'prefs') {
      const pr = loadPrefs();
      return send(res, 200, { ticketmaster: !!pr.ticketmasterKey, youtube: !!pr.youtubeKey, spotify: !!pr.spotifyClientId, spotifyClientId: pr.spotifyClientId || '' });
    }
    if (req.method === 'POST' && parts[0] === 'prefs') {
      return send(res, 200, savePrefs(await readBody(req)));
    }
    if (req.method === 'GET' && parts[0] === 'lyrics') {
      const p = url.searchParams;
      return send(res, 200, await getLyrics({ artist: p.get('artist'), title: p.get('title'), album: p.get('album'), duration: p.get('duration') }));
    }
    if (req.method === 'GET' && parts[0] === 'radio' && parts[1] === 'search') {
      return send(res, 200, await searchRadio(url.searchParams.get('q')));
    }
    if (req.method === 'POST' && parts[0] === 'radio' && parts[1] === 'favorite') {
      await saveRadioFavorite(await readBody(req));
      broadcast('favorites', '{}');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[0] === 'favorites' && parts[2] === 'delete') {
      await deleteFavorite(parts[1]);
      broadcast('favorites', '{}');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && parts[0] === 'scenes') {
      return send(res, 200, loadScenes());
    }
    if (req.method === 'POST' && parts[0] === 'scenes') {
      const body = await readBody(req);
      if (parts[2] === 'delete') { deleteScene(parts[1]); return send(res, 200, { ok: true }); }
      if (parts[2] === 'run') { await runScene(parts[1]); scheduleStatePush(200); return send(res, 200, { ok: true }); }
      return send(res, 200, saveScene({ ...body, id: parts[1] || body.id }));
    }
    if (req.method === 'GET' && parts[0] === 'browse') {
      return send(res, 200, await browse(url.searchParams.get('id') || 'root', url.searchParams.get('start')));
    }
    if (req.method === 'POST' && parts[0] === 'playlists' && parts[2] === 'delete') {
      await deletePlaylist(parts[1]);
      broadcast('browse', '{}');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && parts[0] === 'sysinfo') {
      return send(res, 200, await systemInfo());
    }
    if (req.method === 'GET' && parts[0] === 'alarms') {
      return send(res, 200, await listAlarms());
    }
    if (req.method === 'POST' && parts[0] === 'alarms') {
      const body = await readBody(req);
      if (parts[2] === 'delete') await deleteAlarm(parts[1]);
      else await saveAlarm(parts[1] || null, body);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parts[0] === 'selected') {
      selectedGroup = (await readBody(req)).id || null;
      bus.emit('selected', selectedGroup);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && parts[0] === 'favorites') {
      return send(res, 200, (await loadFavorites()).map(({ uri, meta, ...f }) => f));
    }
    if (req.method === 'POST' && parts[0] === 'rescan') {
      seedIPs = [];
      topo.players = {};
      await refreshTopology(true);
      return send(res, 200, { ok: true, speakers: Object.keys(topo.players).length });
    }
    if (req.method === 'POST' && parts.length === 3 && (parts[0] === 'group' || parts[0] === 'player')) {
      const body = await readBody(req);
      await (parts[0] === 'group' ? groupAction : playerAction)(parts[1], parts[2], body);
      scheduleStatePush(250);
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'Niet gevonden' });
  } catch (e) {
    send(res, e.status || 502, { error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  let file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Niet gevonden'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// Start de server. Geeft de daadwerkelijke poort terug.
// Met fallbackPort (bijv. 0 = willekeurig) wordt die gebruikt als de gewenste poort bezet is.
function start({ port = PORT, host = HOST, fallbackPort = null, configFile = null } = {}) {
  if (configFile) {
    dataDir = path.dirname(configFile);
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { /* optioneel */ }
  }
  const notify = startNotifyServer(port ? port + 10 : 0);
  return new Promise((resolve, reject) => {
    const onError = e => {
      if (e.code === 'EADDRINUSE' && fallbackPort !== null && port !== fallbackPort) {
        port = fallbackPort;
        return server.listen(port, host);
      }
      reject(e);
    };
    server.on('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      notify.then(() => refreshTopology()).catch(e => console.log(e.message));
      resolve(server.address().port);
    });
  });
}

// Kies de groep die in de app geselecteerd is (of een logische terugval)
function pickGroup(state = lastState) {
  const groups = (state && state.groups) || [];
  return groups.find(g => g.id === selectedGroup)
    || groups.find(g => g.members.some(m => m.uuid === selectedGroup))
    || groups.find(g => g.state === 'PLAYING')
    || groups[0] || null;
}

module.exports = {
  start, shutdown, bus, groupAction, playerAction, pushState, pickGroup, loadScenes, runScene, setPcStream,
  getState: () => lastState,
};

if (require.main === module) {
  const stop = () => { shutdown().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  start().then(port => {
    console.log(`Sonos Control: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${port}`);
  }).catch(e => {
    if (e.code === 'EADDRINUSE') { console.log(`Sonos Control draait al op poort ${PORT}.`); process.exit(0); }
    throw e;
  });
}
