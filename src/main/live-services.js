'use strict';

const { isDeepStrictEqual: equal } = require('node:util');
const { createWeatherService } = require('./services/weather-service');
const { createSystemMonitor } = require('./services/system-monitor');
const { createAiChatService } = require('./services/ai-chat-service');
const { createAgentHookServer } = require('./services/agent-hook-server');
const { createMediaService } = require('./services/media-service');
const { createFullscreenMonitor } = require('./services/fullscreen-monitor');

function stop(service) {
  try { service?.stop?.(); }
  catch { console.warn('[femme-soule-pet] 无法停止旧服务'); }
}

// Use the same activation path at startup and after a successful Settings save.
// A candidate service owns no timers or requests until commit.
function prepareWindowsServices({
  previous, next, services, win32Bridge, windowManager, send, rebuildMenu,
}) {
  const changes = {};
  const flags = next.features;
  const wasMonitoring = previous?.features?.autoGamePause === true;
  const options = { bridge: win32Bridge };
  if (flags.nowPlayingMusic !== true) changes.media = null;
  else if (!services.media || previous?.music?.pollIntervalMs !== next.music?.pollIntervalMs) {
    changes.media = createMediaService(next, options);
  }
  if (flags.autoGamePause !== true) changes.fullscreen = null;
  else if (!services.fullscreen || !equal(previous?.autoGamePause, next.autoGamePause)) {
    changes.fullscreen = createFullscreenMonitor(next, options);
  }

  function commit() {
    for (const [key, service] of Object.entries(changes)) {
      const old = services[key];
      stop(old);
      if (!service) {
        delete services[key];
        if (key === 'fullscreen' && (wasMonitoring || old || windowManager?.isAutoGamePaused?.())) {
          windowManager?.setPaused(false, 'auto-game');
        }
        continue;
      }
      services[key] = service;
      service.start(value => {
        if (services[key] !== service) return;
        try {
          if (key === 'media') send('service:media', value);
          else windowManager.setPaused(value.fullscreen, 'auto-game');
          rebuildMenu?.();
        } catch {
          console.warn('[femme-soule-pet] 无法同步 Windows 服务状态', key);
        }
      });
    }
    if (!services.media && !services.fullscreen) stop(win32Bridge);
  }
  return { commit, rollback: () => Object.values(changes).forEach(stop) };
}

// Prepare replacements without retiring the live services. In particular, a port
// change is only accepted once the new loopback listener has actually bound.
async function prepareLiveServices(options) {
  const { previous, next, services, memoryStore, send } = options;
  const replacements = {};
  const windows = prepareWindowsServices(options);
  function rollback() {
    windows.rollback();
    Object.values(replacements).forEach(stop);
  }
  const flags = next.features;
  const oldHook = services.agentHook;
  const changeAddress = previous.agentHook?.port !== next.agentHook?.port
    || previous.agentHook?.host !== next.agentHook?.host;
  const changeToken = previous.agentHook?.token !== next.agentHook?.token;
  // A failed startup bind must not block unrelated edits. Changing the hook
  // settings or re-enabling the feature explicitly retries the listener.
  const startListener = changeAddress || (!oldHook && (!previous.features.agentHookServer || changeToken));
  const changePersona = !equal(previous.persona, next.persona)
    || previous.features.intoxicationSystem !== flags.intoxicationSystem;
  const changeWeather = next.ai?.includeWeather === true && (previous.features.weatherBubble !== flags.weatherBubble
    || !equal(previous.weather, next.weather));
  const changeMemory = previous.features.shortTermMemory !== flags.shortTermMemory;
  const changeAi = changePersona || changeWeather || changeMemory || !equal(previous.ai, next.ai);
  const preserveChat = !changePersona && !changeWeather && !changeMemory && equal(
    { ...previous.ai, proactiveWhisper: next.ai?.proactiveWhisper }, next.ai,
  );

  try {
    if (!flags.agentHookServer) replacements.agentHook = null;
    else if (startListener) {
      const hook = replacements.agentHook = createAgentHookServer(next);
      await new Promise((resolve, reject) => {
        hook.start(event => {
          if (services.agentHook === hook) send('service:agent-event', event);
        }, () => {
          if (services.agentHook === hook) delete services.agentHook;
          reject(new Error('agent_hook_unavailable'));
        }, resolve);
      });
    }
    if (!flags.weatherBubble) replacements.weather = null;
    else if (!services.weather || !equal(previous.weather, next.weather)) {
      replacements.weather = createWeatherService(next);
    }
    if (!flags.systemMonitor) replacements.sysmon = null;
    else if (!services.sysmon || !equal(previous.systemMonitor, next.systemMonitor)) {
      replacements.sysmon = createSystemMonitor(next);
    }
    if (!flags.aiChatAndWhisper) replacements.ai = null;
    else if (!services.ai) {
      replacements.ai = createAiChatService(next, {
        memoryStore, getWeather: () => services.weather?.getSnapshot() ?? null,
      });
    }
  } catch (error) {
    rollback();
    throw error;
  }

  // Disk is already committed. Retire a failed service instead of leaving it
  // running with old credentials or losing the other, independent updates.
  function activate(key, update) {
    const service = services[key];
    if (!service) return;
    try {
      update(service);
    } catch {
      stop(service);
      delete services[key];
      console.warn('[femme-soule-pet] 无法应用服务设置', key);
    }
  }

  function commit() {
    if (flags.agentHookServer && !startListener && changeToken) {
      activate('agentHook', hook => hook.setToken(next.agentHook.token));
    }
    if (flags.aiChatAndWhisper && changeAi) activate('ai', ai => ai.updateConfig(next, { preserveChat }));
    for (const [key, replacement] of Object.entries(replacements)) {
      stop(services[key]);
      if (replacement) services[key] = replacement;
      else delete services[key];
    }
    // Publish each replacement before its first tick. Never poll tentative coordinates.
    for (const [key, channel] of [['weather', 'service:weather'], ['sysmon', 'service:sysmon-alert']]) {
      if (!replacements[key]) continue;
      activate(key, service => service.start(value => {
        if (services[key] === service) send(channel, value);
      }));
    }
    windows.commit();
  }

  return { commit, rollback };
}

module.exports = { prepareLiveServices, prepareWindowsServices };
