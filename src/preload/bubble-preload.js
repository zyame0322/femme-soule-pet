'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel) {
  return callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('bubbleBridge', {
  onState: subscribe('bubble:state'),
  onLayout: subscribe('bubble:layout'),
  measure: (id, height) => ipcRenderer.invoke('bubble:measure', { id, height }),
  hover: (id, hovered) => ipcRenderer.invoke('bubble:hover', { id, hovered }),
  done: id => ipcRenderer.invoke('bubble:done', id),
});
