'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatBridge', {
  draft: message => ipcRenderer.invoke('chat:action', { action: 'draft', message }),
  send: message => ipcRenderer.invoke('chat:action', { action: 'send', message }),
  cancel: () => ipcRenderer.invoke('chat:action', { action: 'cancel' }),
  expand: expanded => ipcRenderer.invoke('chat:action', { action: 'expand', expanded }),
  settings: () => ipcRenderer.invoke('chat:action', { action: 'settings' }),
  close: () => ipcRenderer.invoke('chat:action', { action: 'close' }),
  onState(callback) {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('chat:state', listener);
    return () => ipcRenderer.removeListener('chat:state', listener);
  },
});
