'use strict';

const electronApi = require('electron');
if (typeof electronApi === 'string' || !electronApi?.app) {
  console.error('[femme-soule-pet] 需要 Electron 主进程。请清除 ELECTRON_RUN_AS_NODE 后用 npm start 启动。');
  process.exit(3);
} else {
  start(electronApi);
}

function start({ app, powerMonitor, clipboard, globalShortcut, BrowserWindow }) {
  const path = require('node:path');
  const repoRoot = path.resolve(__dirname, '..', '..');
  const { resolveRuntimePaths } = require('./runtime-paths');
  const { loadConfig } = require('./services/config-store');
  const { createAutoLaunchManager } = require('./services/auto-launch');
  const { createMemoryStore } = require('./services/memory-store');
  const { createDisplayBounds } = require('./display-bounds');
  const { createWindowManager } = require('./window-manager');
  const { createCoasterWindow } = require('./coaster-window');
  const { createChatWindow } = require('./chat-window');
  const { createBubbleWindow } = require('./bubble-window');
  const { createSettingsWindow } = require('./settings-window');
  const { createTrayManager } = require('./tray-manager');
  const { registerIpcBridge } = require('./ipc-bridge');
  const { createWeatherService } = require('./services/weather-service');
  const { createWin32Bridge } = require('./services/win32-bridge');
  const { prepareWindowsServices } = require('./live-services');
  const { createSystemMonitor } = require('./services/system-monitor');
  const { createAiChatService } = require('./services/ai-chat-service');
  const { createAgentHookServer } = require('./services/agent-hook-server');

  app.setName('femme-soule-pet');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  if (!app.requestSingleInstanceLock()) return app.quit();

  const services = {};
  const win32Bridge = createWin32Bridge();
  let windowManager, coasterWindow, chatWindow, bubbleWindow, settingsWindow, win, tray, unregister, memoryStore;
  let closed = false, suspended = false, hotkeyEnabled = false, registered = false;
  const accelerator = 'Alt+Shift+C';

  function send(channel, payload) {
    if (!closed && win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
  function reveal() {
    windowManager.revealPet();
    tray.rebuildMenu();
  }
  function toggleChat() {
    if (!registered || closed || suspended || !hotkeyEnabled || windowManager.isPaused()
        || !win || win.isDestroyed() || !win.isVisible() || win.isMinimized?.()) return;
    send('pet:command', { action: 'toggleChat' });
  }
  function syncHotkey(enabled = hotkeyEnabled) {
    hotkeyEnabled = enabled === true;
    const wanted = hotkeyEnabled && !closed && !suspended;
    if (wanted === registered || !globalShortcut) return;
    try {
      if (wanted) {
        registered = globalShortcut.register(accelerator, toggleChat) === true;
        if (!registered) console.warn('[femme-soule-pet] 聊天快捷键已被占用', accelerator);
      } else {
        globalShortcut.unregister(accelerator);
        registered = false;
      }
    } catch {
      console.warn('[femme-soule-pet] 无法更新聊天快捷键', accelerator);
    }
  }
  function suspend() {
    suspended = true;
    syncHotkey();
    windowManager.setPaused(true, 'suspend');
    tray.rebuildMenu();
  }
  function resume() {
    suspended = false;
    syncHotkey();
    windowManager.setPaused(false, 'suspend');
    tray.rebuildMenu();
  }
  function onWindowsClosed() {
    if (!closed && process.platform !== 'darwin') app.quit();
  }
  function onPetClosed() {
    // Settings may still be open, so window-all-closed need not fire.
    if (closed) return;
    cleanup();
    app.quit();
  }
  function release(fn) {
    try {
      fn?.();
    } catch (error) {
      console.error('[femme-soule-pet] 资源清理失败', error);
    }
  }
  function cleanup() {
    if (closed) return;
    closed = true;
    app.removeListener('before-quit', cleanup);
    app.removeListener('second-instance', reveal);
    powerMonitor.removeListener('suspend', suspend);
    powerMonitor.removeListener('resume', resume);
    syncHotkey(false);
    release(unregister);
    for (const service of Object.values(services)) release(() => service.stop?.());
    release(() => win32Bridge.stop({ force: true }));
    release(() => memoryStore?.recordSessionEnd());
    release(() => settingsWindow?.dispose());
    release(() => bubbleWindow?.dispose());
    release(() => chatWindow?.close());
    release(() => coasterWindow?.dispose());
    release(() => windowManager?.dispose());
    release(() => tray?.dispose());
    app.removeListener('window-all-closed', onWindowsClosed);
  }
  function startupFailed(error) {
    if (closed) return;
    console.error('[femme-soule-pet] 初始化失败，正在退出', error);
    cleanup();
    // Last resort if disposing the native window itself failed.
    if (win && !win.isDestroyed?.()) {
      release(() => win.setIgnoreMouseEvents(false));
      release(() => win.destroy());
    }
    if (app.exit) app.exit(1);
    else app.quit();
  }

  app.on('window-all-closed', onWindowsClosed);
  app.whenReady().then(() => {
    try {
      app.once('before-quit', cleanup);
      const runtimePaths = resolveRuntimePaths({ app, repoRoot });
      const { isDevMode } = runtimePaths;
      const config = loadConfig(runtimePaths);
      const autoLaunch = createAutoLaunchManager({ app, repoRoot: runtimePaths.appRoot });
      const syncAutoLaunch = enabled => autoLaunch.apply(enabled);
      const displays = createDisplayBounds();
      const windowPaths = { repoRoot: runtimePaths.appRoot, assetsDir: runtimePaths.assetsDir };
      coasterWindow = createCoasterWindow({ ...windowPaths, config, displays, send, electron: electronApi });
      windowManager = createWindowManager({ ...windowPaths, config, displays, isDevMode, coasterWindow });
      chatWindow = createChatWindow({
        ...windowPaths, BrowserWindow, displays, windowManager, coasterWindow,
        onClose: () => send('pet:chat-action', { action: 'close' }),
      });
      bubbleWindow = createBubbleWindow({ ...windowPaths, BrowserWindow, displays, windowManager, coasterWindow, chatWindow, send });
      settingsWindow = createSettingsWindow({ ...windowPaths, electron: electronApi });
      let returningAfterHours = 0;
      try {
        memoryStore = createMemoryStore({
          filePath: path.join(runtimePaths.userDataDir, 'tavern-memory.json'), maxHistoryRounds: 50,
        });
        ({ returningAfterHours } = memoryStore.recordSessionStart());
      } catch {
        console.warn('[femme-soule-pet] 无法保存本次会话记录');
      }
      const features = config.features;
      if (features.weatherBubble) services.weather = createWeatherService(config);
      if (features.systemMonitor) services.sysmon = createSystemMonitor(config);
      if (features.agentHookServer) services.agentHook = createAgentHookServer(config);
      if (features.aiChatAndWhisper) {
        services.ai = createAiChatService(config, { memoryStore, getWeather: () => services.weather?.getSnapshot() ?? null });
      }
      const rebuildMenu = () => tray?.rebuildMenu();
      // loadFile can start the renderer as soon as the window is created.
      unregister = registerIpcBridge({
        repoRoot, runtimePaths, config, isDevMode, displays, windowManager, settingsWindow, services, send, memoryStore,
        returningAfterHours, rebuildMenu, win32Bridge, coasterWindow, chatWindow, bubbleWindow, syncHotkey, syncAutoLaunch,
        writeClipboard: text => clipboard?.writeText(text),
      });
      win = windowManager.createPetWindow(startupFailed);
      win.once('closed', onPetClosed);
      win.webContents?.on('did-start-loading', () => {
        bubbleWindow.dispose();
        chatWindow.close();
      });
      tray = createTrayManager({
        repoRoot, runtimePaths, config, isDevMode, windowManager, settingsWindow, services,
        onAction: (action, payload) => send('pet:command', { action, payload }),
      });
      app.on('second-instance', reveal);
      powerMonitor.on('suspend', suspend);
      powerMonitor.on('resume', resume);
      syncHotkey(features.chatHotkey);
      autoLaunch.apply(config.pet.autoLaunch, { startup: true });
      services.weather?.start(snapshot => send('service:weather', snapshot));
      services.sysmon?.start(alert => send('service:sysmon-alert', alert));
      prepareWindowsServices({ next: config, services, win32Bridge, windowManager, send, rebuildMenu }).commit();
      const hook = services.agentHook;
      hook?.start(event => send('service:agent-event', event), error => {
        if (closed || hook !== services.agentHook) return;
        if (!error.code) return startupFailed(error);
        delete services.agentHook;
        console.warn('[femme-soule-pet] 本机接口已停用', error.code);
      });
    } catch (error) {
      startupFailed(error);
    }
  }, startupFailed);
}
