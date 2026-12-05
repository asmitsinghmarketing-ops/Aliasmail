'use strict';

// The screen picker's only bridge: send back the id of the chosen source ('' to cancel).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', Object.freeze({
  choose: (id) => ipcRenderer.send('picker:choose', typeof id === 'string' ? id.slice(0, 200) : ''),
}));
