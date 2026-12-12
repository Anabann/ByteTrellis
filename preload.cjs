'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('byteTrellis', {
  volumes: () => ipcRenderer.invoke('disk:volumes'),
  scan: args => ipcRenderer.invoke('disk:scan', args),
  cancel: () => ipcRenderer.invoke('disk:cancel'),
  details: id => ipcRenderer.invoke('disk:details', id),
  cancelDetails: () => ipcRenderer.invoke('disk:cancel-details'),
  zoom: value => ipcRenderer.invoke('disk:zoom', value),
  cloudList: () => ipcRenderer.invoke('disk:cloud-list'),
  cloudConnect: args => ipcRenderer.invoke('disk:cloud-connect', args),
  cloudFolder: () => ipcRenderer.invoke('disk:cloud-folder'),
  cloudDisconnect: id => ipcRenderer.invoke('disk:cloud-disconnect', id),
  reveal: id => ipcRenderer.invoke('disk:reveal', id),
  remove: args => ipcRenderer.invoke('disk:remove', args),
  cleanCache: args => ipcRenderer.invoke('disk:clean-cache', args),
  installed: () => ipcRenderer.invoke('disk:installed'),
  usage: () => ipcRenderer.invoke('disk:usage'),
  tracking: enabled => ipcRenderer.invoke('disk:tracking', enabled),
  clearUsage: language => ipcRenderer.invoke('disk:clear-usage', language),
  onProgress: callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('disk:progress', listener);
  }
});
