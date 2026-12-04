'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pcAudio', {
  ready: error => ipcRenderer.send('pc-audio-ready', error || null),
  send: bytes => ipcRenderer.send('pc-audio-data', bytes),
});
