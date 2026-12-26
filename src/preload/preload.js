'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel) {
  return callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
  };
}

contextBridge.exposeInMainWorld('petBridge', {
  getBootstrap: () => ipcRenderer.invoke('pet:get-bootstrap'),
  openSettings: options => ipcRenderer.invoke(options?.tab === 'ai' ? 'pet:open-ai-settings' : 'pet:open-settings'),
  showChat: state => ipcRenderer.invoke('pet:show-chat', state),
  closeChat: () => ipcRenderer.invoke('pet:close-chat'),
  onChatAction: subscribe('pet:chat-action'),
  showBubble: state => ipcRenderer.invoke('pet:show-bubble', state),
  hideBubble: id => ipcRenderer.invoke('pet:hide-bubble', id),
  onBubbleEnd: subscribe('pet:bubble-end'),
  recordDrink: drinkId => ipcRenderer.invoke('pet:record-drink', drinkId),
  listPacks: () => ipcRenderer.invoke('pet:list-packs'),
  preparePack: packId => ipcRenderer.invoke('pet:prepare-pack', packId),
  switchPack: packId => ipcRenderer.invoke('pet:switch-pack', packId),
  setInteractive: value => ipcRenderer.invoke('pet:set-interactive', value),
  moveWindow: rect => ipcRenderer.invoke('pet:move-window', rect),
  setVisualInsets: insets => ipcRenderer.invoke('pet:set-visual-insets', insets),
  getCursorAndDisplays: () => ipcRenderer.invoke('pet:get-cursor'),
  setClickThrough: locked => ipcRenderer.invoke('pet:set-click-through', locked),
  copyText: text => ipcRenderer.invoke('pet:copy-text', text),
  setGamePause: paused => ipcRenderer.invoke('pet:set-game-pause', paused),
  setFocusState: active => ipcRenderer.invoke('pet:set-focus-state', active),
  updateCoaster: state => ipcRenderer.invoke('pet:update-coaster', state),
  onCoasterSolid: subscribe('pet:coaster-solid'),
  resetPosition: () => ipcRenderer.invoke('pet:reset-position'),
  queryWeather: () => ipcRenderer.invoke('service:query-weather'),
  queryMedia: () => ipcRenderer.invoke('service:query-media'),
  getChatHistory: () => ipcRenderer.invoke('service:chat-history'),
  onChatHistoryReset: subscribe('service:chat-history-reset'),
  sendAiChat: ({ message, stage, context }) => ipcRenderer.invoke('service:ai-chat', { message, stage, context }),
  cancelAiChat: () => ipcRenderer.invoke('service:cancel-chat'),
  onCommand: subscribe('pet:command'),
  onConfigUpdated: subscribe('pet:config-updated'),
  onPauseState: subscribe('pet:pause-state'),
  onWeather: subscribe('service:weather'),
  onMedia: subscribe('service:media'),
  onSysmonAlert: subscribe('service:sysmon-alert'),
  onAgentEvent: subscribe('service:agent-event'),
});
