'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('coasterBridge', {
  getState: () => ipcRenderer.invoke('coaster:get-state'),
  resize: width => ipcRenderer.invoke('coaster:resize', width),
  move: point => ipcRenderer.invoke('coaster:move', point),
  cancel: () => ipcRenderer.invoke('coaster:cancel'),
  chat: () => ipcRenderer.invoke('coaster:chat'),
  enterFocus: () => ipcRenderer.invoke('coaster:enter-focus'),
  leaveFocus: () => ipcRenderer.invoke('coaster:leave-focus'),
  dismiss: key => ipcRenderer.invoke('coaster:dismiss', key),
  onState(callback) {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('coaster:state', listener);
    return () => { ipcRenderer.removeListener('coaster:state', listener); };
  },
});
