'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const subscribe = channel => callback => {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
};

contextBridge.exposeInMainWorld('settingsBridge', {
  getState: () => ipcRenderer.invoke('settings:get-state'),
  saveConfig: patch => ipcRenderer.invoke('settings:save', patch),
  listPacks: () => ipcRenderer.invoke('settings:list-packs'),
  switchPack: packId => ipcRenderer.invoke('settings:switch-pack', packId),
  testAiConnection: (overrides = {}) => ipcRenderer.invoke('settings:test-ai-connection', overrides),
  clearMemory: () => ipcRenderer.invoke('settings:clear-memory'),
  saveNotes: notes => ipcRenderer.invoke('settings:save-notes', notes),
  clearStats: () => ipcRenderer.invoke('settings:clear-stats'),
  getMemorySummary: () => ipcRenderer.invoke('settings:get-memory-summary'),
  onStateUpdated: subscribe('settings:state-updated'),
  onSelectTab: subscribe('settings:select-tab'),
});
