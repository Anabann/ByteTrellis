'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('byteTrellis', {
  volumes: () => ipcRenderer.invoke('disk:volumes'),
  scan: args => ipcRenderer.invoke('disk:scan', args),
  cancel: () => ipcRenderer.invoke('disk:cancel'),
  reveal: id => ipcRenderer.invoke('disk:reveal', id),
  remove: args => ipcRenderer.invoke('disk:remove', args),
  installed: () => ipcRenderer.invoke('disk:installed'),
  usage: () => ipcRenderer.invoke('disk:usage'),
  tracking: enabled => ipcRenderer.invoke('disk:tracking', enabled),
  clearUsage: language => ipcRenderer.invoke('disk:clear-usage', language),
  onProgress: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('disk:progress', listener);
  }
});
