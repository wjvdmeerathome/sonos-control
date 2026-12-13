'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sonosApp', {
  showMain: () => ipcRenderer.send('show-main'),
  hideMini: () => ipcRenderer.send('hide-mini'),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', key, !!value),
  onSettings: cb => ipcRenderer.on('settings', (e, s) => cb(s)),
  getVersion: () => ipcRenderer.invoke('get-version'),
  getUpdateStatus: () => ipcRenderer.invoke('get-update-status'),
  onUpdateStatus: cb => ipcRenderer.on('update-status', (e, s) => cb(s)),
  checkForUpdates: () => ipcRenderer.send('check-updates'),
  installUpdate: () => ipcRenderer.send('install-update'),
  // scènes
  runScene: id => ipcRenderer.invoke('run-scene', id),
  checkHotkey: accel => ipcRenderer.invoke('check-hotkey', accel),
  getHotkeyStatus: () => ipcRenderer.invoke('hotkey-status'),
  // videoclip zoeken in een eigen venster (zonder geluid; Sonos speelt de muziek)
  openVideoWindow: url => ipcRenderer.send('open-video-window', url),
  // Spotify-app openen (spotify:-links), als die geïnstalleerd is
  hasSpotify: () => ipcRenderer.invoke('has-spotify'),
  openSpotify: uri => ipcRenderer.send('open-spotify', uri),
  startSpotify: () => ipcRenderer.invoke('start-spotify'),
  showSpotify: () => ipcRenderer.send('show-spotify'),
  // pc-geluid naar Sonos
  startPcAudio: groupId => ipcRenderer.invoke('pc-audio-start', groupId),
  getPcAudioStatus: () => ipcRenderer.invoke('pc-audio-status'),
  onPcAudioStatus: cb => ipcRenderer.on('pc-audio-status', (e, s) => cb(s)),
});
