'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('byteTrellis', {
  volumes: () => ipcRenderer.invoke('disk:volumes'),
  scan: args => ipcRenderer.invoke('disk:scan', args),
  cancel: () => ipcRenderer.invoke('disk:cancel'),
  reveal: id => ipcRenderer.invoke('disk:reveal', id),
  remove: args => ipcRenderer.invoke('disk:remove', args),
  installed: () => ipcRenderer.invoke('disk:installed'),
  onProgress: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('disk:progress', listener);
  }
});
