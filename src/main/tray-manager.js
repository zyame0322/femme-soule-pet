'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { listValidPacks, samePackId } = require('./pack-inspection');
const { resolveRuntimePaths } = require('./runtime-paths');

// Electron's native Windows bitmap is premultiplied BGRA.
function rgbToPremulBgra(r, g, b, a) {
  const premul = c => Math.round(c * a / 255);
  return [premul(b), premul(g), premul(r), a];
}

// High contrast plus on a dark rounded tile. Transparent pixels have zero RGB.
function buildFallbackTrayBitmap(size = 16) {
  const pixels = Buffer.alloc(size * size * 4);
  const light = rgbToPremulBgra(255, 241, 255, 255);
  const rose = rgbToPremulBgra(239, 65, 186, 255);
  const dark = rgbToPremulBgra(35, 17, 39, 255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.abs((x + 0.5) / size - 0.5);
      const dy = Math.abs((y + 0.5) / size - 0.5);
      if (Math.hypot(Math.max(0, dx - 0.26), Math.max(0, dy - 0.26)) > 0.24) continue;
      const cross = Math.min(dx, dy) < 0.08 && Math.max(dx, dy) < 0.29;
      const color = cross ? light : Math.hypot(dx, dy) < 0.39 ? rose : dark;
      pixels.set(color, (y * size + x) * 4);
    }
  }
  return pixels;
}

function loadOptionalIcon(assetsDir, nativeImage) {
  for (const filename of ['tray-icon.ico', 'tray-icon.png']) {
    try {
      const file = path.join(assetsDir, filename);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size) continue;
      if (!nativeImage) return file;
      const image = nativeImage.createFromPath(file);
      if (!image.isEmpty()) return image;
    } catch {
      // 可选图标缺失或解码失败时继续尝试下一种格式。
    }
  }
  return undefined;
}

function loadIcon(assetsDir, nativeImage) {
  const icon = loadOptionalIcon(assetsDir, nativeImage);
  if (icon) return icon;
  const image = nativeImage.createEmpty?.();
  if (image?.addRepresentation) {
    for (const scaleFactor of [1, 2]) {
      const size = 16 * scaleFactor;
      image.addRepresentation({ scaleFactor, width: size, height: size, buffer: buildFallbackTrayBitmap(size) });
    }
    if (!image.isEmpty()) return image;
  }
  const bitmap = nativeImage.createFromBitmap(buildFallbackTrayBitmap(), { width: 16, height: 16 });
  if (!bitmap || bitmap.isEmpty?.()) throw new Error('Unable to create a non-empty tray icon');
  return bitmap;
}

function createTrayManager({
  repoRoot, runtimePaths = resolveRuntimePaths({ repoRoot }), config, windowManager, settingsWindow,
  services = {}, isDevMode = false, onAction, electron = require('electron'),
}) {
  const { Tray, Menu, nativeImage, app } = electron;
  const tray = new Tray(loadIcon(runtimePaths.assetsDir, nativeImage));
  const command = (label, action, payload) => ({ label, click: () => onAction(action, payload) });
  const refreshAfter = fn => item => {
    fn(item);
    rebuildMenu();
  };

  function rebuildMenu() {
    const features = config.features;
    const packs = isDevMode ? listValidPacks(runtimePaths.packsRoots) : [];
    const active = packs.find(pack => samePackId(pack.id, config.pet.activePack));
    const choices = packs.map(pack => ({
      label: pack.name, type: 'radio', checked: pack === active,
      click() {
        // Native radio clicks change the selection before the renderer can
        // prepare the pack. Keep the committed selection until IPC succeeds.
        rebuildMenu();
        onAction('switchPack', pack.id);
      },
    }));
    const current = !isDevMode ? config.pet.activePack : active?.id ?? `当前不可用 · ${config.pet.activePack}`;
    if (isDevMode && !active) {
      choices.unshift({ label: current, type: 'radio', enabled: false, checked: true });
    }
    tray.setToolTip(`梵·醺儿 · ${current}`);
    const quick = [];
    if (features.drinkFeedBar) quick.push(command('🍸 请她喝一杯', 'openDrinkMenu'));
    if (features.focusCoasterTimer) quick.push(command('⏳ 收杯专注', 'toggleFocusMode'));
    if (features.threeStageSleep) quick.push(command('🌙 睡觉 / 叫醒她', 'toggleSleep'));
    if (features.weatherBubble) quick.push(command('🌦️ 查询天气', 'queryWeather'));
    const items = [
      { label: '显示 / 隐藏桌宠', click: refreshAfter(windowManager.toggleVisible) },
      { label: '复位位置到主屏右下角', click: refreshAfter(windowManager.resetPosition) },
      ...(windowManager.isAutoGamePaused?.() ? [{ label: '🎮 自动全屏免打扰中', enabled: false }] : []),
      {
        label: '🎮 游戏免打扰（隐藏并暂停播放）', type: 'checkbox',
        checked: windowManager.isGamePaused(),
        click: refreshAfter(item => windowManager.setPaused(item.checked)),
      },
      {
        label: '鼠标穿透', type: 'checkbox', checked: windowManager.isClickThroughLocked(),
        click: refreshAfter(item => windowManager.setClickThroughLock(item.checked)),
      },
      { type: 'separator' },
      { label: '⚙️ 偏好设置', click: () => settingsWindow.open() },
      ...(isDevMode ? [{
        label: '切换角色包', enabled: packs.length > 0 && !windowManager.isPaused(),
        submenu: choices,
      }] : []),
    ];
    if (features.roaming) {
      items.push({ label: '活动模式', submenu: [
        command('自由漫游', 'setMotionMode', 'roam'),
        command('温柔跟随鼠标', 'setMotionMode', 'follow'),
        command('原地待着', 'setMotionMode', 'stay'),
      ] });
    }
    if (features.nowPlayingMusic === true) {
      const song = services.media?.getSnapshot();
      const label = song?.available && song.status === 'playing'
        ? `🎵 ${song.title || '未知曲目'}${song.artist ? ' - ' + song.artist : ''}` : '🎵 听歌联动 · 未在播放';
      items.push({ label: label.replaceAll('&', '&&'), enabled: false });
      quick.push(command('🎵 查询正在播放', 'queryMedia'));
    }
    if (quick.length) items.push({ label: '快速互动', submenu: quick, enabled: !windowManager.isPaused() });
    if (isDevMode && features.intoxicationSystem === true) {
      items.push({ label: '切换醉意测试 (A/B/C)', enabled: !windowManager.isPaused(), submenu: [
        command('A · 清醒', 'forceStage', 'A'),
        command('B · 微醺', 'forceStage', 'B'),
        command('C · 烂醉', 'forceStage', 'C'),
      ] });
    }
    if (features.sfxAudio) items.push(command('🔈 声音开关', 'toggleMute'));
    items.push({ type: 'separator' }, { label: '退出桌宠', click: () => app.quit() });
    tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    tray.destroy();
  }
  try {
    tray.on('click', refreshAfter(windowManager.revealPet));
    rebuildMenu();
    return { rebuildMenu, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

module.exports = { createTrayManager, buildFallbackTrayBitmap, loadIcon, loadOptionalIcon };
