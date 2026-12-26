'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createWin32Bridge, resolveTrustedPowerShell } = require('../src/main/services/win32-bridge');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveRuntimePaths } = require('../src/main/runtime-paths');
const { loadPack, listValidPacks, registerIpcBridge } = require('../src/main/ipc-bridge');
const { loadConfig, validateConfigPatch, sanitizeConfigForRenderer } = require('../src/main/services/config-store');
const { createMediaService } = require('../src/main/services/media-service');
const { createFullscreenMonitor } = require('../src/main/services/fullscreen-monitor');
const { createWindowManager } = require('../src/main/window-manager');
const { createSettingsWindow } = require('../src/main/settings-window');
const { createTrayManager } = require('../src/main/tray-manager');
const { prepareLiveServices, prepareWindowsServices } = require('../src/main/live-services');
const { setImmediate: flush } = require('node:timers/promises');

function windowsFs({ root = 'D:\\Windows', missing, link, redirect, wrongType } = {}) {
  return {
    realpathSync(file) {
      if (file === '\\\\?\\GLOBALROOT\\SystemRoot') return root;
      return file === redirect ? 'D:\\other' : file;
    },
    lstatSync(file) {
      if (file === missing) throw new Error('missing');
      const regular = /\.(dll|exe)$/i.test(file) !== (file === wrongType);
      return { isSymbolicLink: () => file === link, isDirectory: () => !regular, isFile: () => regular };
    },
  };
}

function mockBridge(t, options = {}) {
  const children = [];
  const bridge = createWin32Bridge({
    platform: 'win32', env: { SystemRoot: 'D:\\Windows' }, fs: windowsFs(), ...options,
    spawnFn(executable, args, spawnOptions) {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        executable, args, spawnOptions, writes: [], killed: false,
        kill() { this.killed = true; this.emit('close'); },
      });
      child.stdin.on('data', chunk => child.writes.push(String(chunk)));
      children.push(child);
      return child;
    },
  });
  t.after(() => bridge.stop({ force: true }));
  return { bridge, children };
}

test('Win32 bridge rejects unsupported platforms, non-allowlisted operations and untrusted executable paths', async t => {
  const off = mockBridge(t, { platform: 'linux' });
  assert.deepEqual(await off.bridge.request('ping'), { ok: false, reason: 'unsupported_platform' });
  assert.equal(off.children.length, 0);
  const { bridge, children } = mockBridge(t);
  for (const op of ['dir', 'ping\nquns', ['smtc'], '__proto__', null]) {
    assert.equal((await bridge.request(op)).reason, 'invalid_op');
  }
  assert.equal(children.length, 0);
  for (const SystemRoot of [undefined, '', 'Windows', 'C:Windows', '\\Windows', '\\\\share\\Windows',
    '\\\\?\\C:\\Windows', '\\\\.\\C:\\Windows', 'C:/Windows', 'C:\\..\\fake', 'C:\\.\\fake', 'C:\\foo.\\bar',
    'C:\\bad*name', 'C:\\bad:name', 'C:\\bad\x00name', 'C:\\Windows ', 'C:\\NUL', 'C:\\COM1.ext']) {
    const bad = mockBridge(t, { env: { SystemRoot }, fs: windowsFs({ root: SystemRoot }) });
    assert.equal((await bad.bridge.request('quns')).reason, 'invalid_system_root');
    assert.equal(bad.children.length, 0);
  }
});

test('a drive-absolute SystemRoot pointing at a lookalike Windows tree never starts PowerShell', async t => {
  const env = { SystemRoot: 'C:\\Users\\Public\\Custom', SYSTEMROOT: 'C:\\Windows' };
  // Even a tree containing ordinary files with all the expected names is untrusted.
  const { bridge, children } = mockBridge(t, { env, fs: windowsFs({ root: 'C:\\Windows' }) });
  assert.deepEqual(await bridge.request('quns'), { ok: false, reason: 'invalid_system_root' });
  assert.equal(children.length, 0);
  if (process.platform === 'win32') assert.equal(resolveTrustedPowerShell({ env }).ok, false);
});

test('PowerShell resolution checks every ancestor, core file and executable on each launch', async t => {
  const root = 'D:\\OS\\Windows';
  const env = { SYSTEMROOT: root.toUpperCase() };
  const system = root + '\\System32';
  const shell = system + '\\WindowsPowerShell';
  const executable = shell + '\\v1.0\\powershell.exe';
  const resolve = options => resolveTrustedPowerShell({ env, fs: windowsFs({ root, ...options }) });
  assert.deepEqual(resolve(), { ok: true, executable });
  for (const file of ['D:\\', 'D:\\OS', root, system, system + '\\kernel32.dll', system + '\\ntoskrnl.exe',
    shell, shell + '\\v1.0', executable]) {
    for (const fault of ['link', 'redirect', 'missing', 'wrongType']) {
      assert.deepEqual(resolve({ [fault]: file }), { ok: false, reason: 'invalid_system_root' }, fault + ' ' + file);
    }
  }
  const mockFs = windowsFs({ root });
  const { bridge, children } = mockBridge(t, { env, fs: mockFs });
  const first = bridge.request('quns');
  bridge.stop();
  assert.equal((await first).reason, 'stopped');
  mockFs.lstatSync = windowsFs({ link: executable }).lstatSync;
  assert.equal((await bridge.request('quns')).reason, 'invalid_system_root');
  assert.equal(children.length, 1);
});

test('the ready handshake tolerates other stderr lines and rejects oversized startup output', async t => {
  const { bridge, children } = mockBridge(t);
  const first = bridge.request('ping');
  children[0].stderr.write('not ready\r\nreadying\n  rea');
  assert.equal(children[0].writes.length, 1);
  children[0].stderr.write('dy  \r\nmore noise\n');
  assert.equal(children[0].writes.length, 2);
  children[0].stdout.write('{"id":1,"ok":true}\n');
  assert.equal((await first).ok, true);
  bridge.stop();
  const next = bridge.request('ping');
  children[1].stderr.write('x'.repeat(65536) + '\nready\n');
  assert.equal((await next).reason, 'startup_failed');
  assert.equal(children[1].writes.length, 1);
});

test('Win32 bridge queues until PowerShell is ready, correlates UTF-8 lines and reuses its child', async t => {
  const { bridge, children } = mockBridge(t);
  assert.equal(children.length, 0);
  const first = bridge.request('quns');
  const second = bridge.request('smtc');
  const [child] = children;
  assert.equal(children.length, 1);
  assert.equal(child.executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(child.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-']);
  assert.equal(child.spawnOptions.windowsHide, true);
  assert.deepEqual(child.spawnOptions.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(child.writes.length, 1);
  assert.doesNotMatch(child.writes[0], /Invoke-Expression/i);
  child.stderr.write('rea');
  child.stderr.write('dy\r\n');
  assert.deepEqual(child.writes.slice(1), ['{"id":1,"op":"quns"}\n', '{"id":2,"op":"smtc"}\n']);

  const reply = { id: 2, ok: true, title: '一首歌 🎵' };
  const bytes = Buffer.from(JSON.stringify(reply) + '\r\n');
  const cut = bytes.indexOf('首') + 1;
  child.stdout.write('noise\n{"id":99,"ok":true}\n');
  child.stdout.write(bytes.subarray(0, cut));
  child.stdout.write(bytes.subarray(cut));
  child.stdout.write('{"id":2,"ok":false}\n{"id":1,"ok":true,"stateCode":3}\n');
  assert.deepEqual(await second, reply);
  assert.equal((await first).stateCode, 3);

  const third = bridge.request('ping');
  assert.equal(children.length, 1);
  bridge.stop();
  assert.equal((await third).reason, 'stopped');
  assert.equal(child.stdin.writableEnded, true);
  bridge.stop();
  const next = bridge.request('ping');
  child.emit('exit', 0);
  child.emit('close');
  children[1].stderr.write('ready\r\n');
  children[1].stdout.write('{"id":4,"ok":true}\n');
  assert.equal((await next).ok, true);
});

test('Win32 bridge retires a stalled helper, kills it after the grace period and caps unterminated output', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, children } = mockBridge(t, { requestTimeoutMs: 20, backoffMs: [0] });
  const request = bridge.request('quns');
  children[0].stderr.write('ready\r\n');
  t.mock.timers.tick(10);
  const queued = bridge.request('ping');
  t.mock.timers.tick(10);
  assert.equal((await request).reason, 'timeout');
  assert.equal(children[0].stdin.writableEnded, false);
  children[0].stdout.write('{"id":2,"ok":true}\n');
  assert.equal((await queued).ok, true);
  const stalled = bridge.request('smtc');
  t.mock.timers.tick(20);
  assert.equal((await stalled).reason, 'timeout');
  assert.equal(children[0].stdin.writableEnded, true);
  assert.equal(children[0].killed, false);
  t.mock.timers.tick(500);
  assert.equal(children[0].killed, true);
  const overflow = bridge.request('ping');
  children[1].stdout.write('x'.repeat(65537));
  assert.equal((await overflow).reason, 'response_too_large');
  assert.equal(children[1].stdin.writableEnded, true);
  children[1].emit('close');
  t.mock.timers.tick(500);
  assert.equal(children[1].killed, false);
});

test('forced shutdown immediately kills the current helper and all unclosed retiring helpers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, children } = mockBridge(t);
  for (let i = 0; i < 3; i++) {
    const pending = bridge.request('smtc');
    bridge.stop();
    assert.equal((await pending).reason, 'stopped');
    assert.equal(children[i].stdin.writableEnded, true);
  }
  children[0].emit('close');
  children[1].emit('exit', 0);
  const current = bridge.request('quns');
  t.mock.timers.tick(499);
  assert.ok(children.every(child => !child.killed));
  bridge.stop({ force: true });
  assert.deepEqual(children.map(child => child.killed), [false, true, true, true]);
  assert.equal((await current).reason, 'stopped');
  t.mock.timers.tick(500);
  assert.equal(children[0].killed, false);
});

test('identical bridge requests share one promise only until completion or retirement', async t => {
  const { bridge, children } = mockBridge(t);
  const media = bridge.request('smtc');
  assert.equal(bridge.request('smtc'), media);
  const quns = bridge.request('quns');
  children[0].stderr.write('ready\n');
  assert.equal(bridge.request('quns'), quns);
  assert.equal(children[0].writes.length, 3);
  children[0].stdout.write('{"id":1,"ok":false,"reason":"smtc_timeout"}\n');
  assert.equal((await media).reason, 'smtc_timeout');
  const retry = bridge.request('smtc');
  assert.notEqual(retry, media);
  assert.equal(children[0].writes.length, 4);
  bridge.stop();
  const next = bridge.request('quns');
  assert.notEqual(next, quns);
  assert.equal((await quns).reason, 'stopped');
  assert.equal((await retry).reason, 'stopped');
  children[1].stderr.write('ready\n');
  children[1].stdout.write('{"id":4,"ok":true,"stateCode":5}\n');
  assert.equal((await next).stateCode, 5);
});

test('Win32 bridge backs off consecutive exit and pipe failures and resets after a valid response', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { bridge, children } = mockBridge(t, { backoffMs: [10, 30] });
  const first = bridge.request('quns');
  children[0].emit('exit', 1);
  assert.equal((await first).reason, 'exited');
  now = 9;
  assert.equal((await bridge.request('quns')).reason, 'backoff');
  assert.equal(children.length, 1);
  now = 10;
  const second = bridge.request('smtc');
  children[1].stdin.emit('error', new Error('EPIPE'));
  assert.equal((await second).reason, 'pipe_error');
  children[1].emit('close');
  now = 39;
  assert.equal((await bridge.request('ping')).reason, 'backoff');
  now = 40;
  const third = bridge.request('ping');
  children[2].stderr.write('ready\r\n');
  children[2].stdout.write('{"id":3,"ok":true}\n');
  assert.equal((await third).ok, true);
  children[2].emit('exit', 1);
  now = 50;
  const fourth = bridge.request('ping');
  assert.equal(children.length, 4);
  bridge.stop();
  assert.equal((await fourth).reason, 'stopped');
});

test('Windows PowerShell 5.1 live probe exercises Shell32 QUNS and WinRT SMTC', {
  skip: process.platform !== 'win32',
}, async t => {
  const bridge = createWin32Bridge({ requestTimeoutMs: 10000 });
  t.after(bridge.stop);
  const [quns, media, ping] = await Promise.all(['quns', 'smtc', 'ping'].map(bridge.request));
  assert.equal(quns.ok, true, quns.reason);
  assert.ok(Number.isInteger(quns.stateCode) && quns.stateCode >= 1 && quns.stateCode <= 7);
  assert.match(ping.version, /^5\.1\./);
  t.diagnostic('PowerShell ' + ping.version + ', QUNS ' + quns.stateCode);
  if (!media.ok && media.reason === 'smtc_unavailable') {
    // Only accept a missing Windows service if WinRT independently confirms it.
    const probe = require('node:child_process').execFileSync(resolveTrustedPowerShell().executable, [
      '-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $type = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
        $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
          $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1 -and
          $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
        } | Select-Object -First 1
        try { $asTask.MakeGenericMethod($type).Invoke($null, @($type::RequestAsync())).Wait(2500) }
        catch { $_.Exception.GetBaseException().HResult.ToString('X8') }
      `,
    ], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.equal(probe.trim(), '80070424');
    t.diagnostic('Windows SMTC service not installed (0x80070424). Live metadata remains unverified.');
  } else if (!media.ok) {
    assert.equal(media.reason, 'smtc_access_denied');
    t.diagnostic('Windows denied WinRT RequestAsync (E_ACCESSDENIED). Live playback metadata remains unverified.');
  } else {
    assert.equal(typeof media.available, 'boolean');
    assert.ok(['playing', 'paused', 'stopped'].includes(media.status));
    for (const key of ['title', 'artist', 'album', 'appId']) assert.equal(typeof media[key], 'string');
    t.diagnostic('SMTC ' + (media.available ? media.status : 'no current session'));
  }
  assert.equal((await bridge.request('ping')).ok, true);
});

test('runtime paths isolate app code, bundled defaults, portable overrides and private user data', () => {
  const repoRoot = path.join(__dirname, 'app.asar');
  const resourcesPath = path.join(__dirname, 'resources');
  const userData = path.join(__dirname, 'profile');
  const portable = path.join(__dirname, 'portable app');
  const env = { PORTABLE_EXECUTABLE_DIR: portable };
  const dev = resolveRuntimePaths({ repoRoot, env });
  assert.equal(dev.appRoot, repoRoot);
  assert.equal(dev.defaultConfigPath, path.join(repoRoot, 'config', 'default.config.jsonc'));
  assert.equal(dev.localConfigPath, path.join(repoRoot, 'config', 'local.config.jsonc'));
  assert.equal(dev.assetsDir, path.join(repoRoot, 'assets'));
  assert.equal(dev.userDataDir, path.join(repoRoot, 'user-data'));
  assert.deepEqual(dev.packsRoots, [path.join(repoRoot, 'pet-packs')]);
  assert.equal(dev.primaryPacksRoot, dev.packsRoots[0]);
  const app = { isPackaged: true, getPath: key => key === 'userData' && userData };
  const packaged = dir => resolveRuntimePaths({
    app, repoRoot, resourcesPath, env: { PORTABLE_EXECUTABLE_DIR: dir },
  });
  for (const dir of [undefined, '', '  ', '../elsewhere', 'C:relative']) {
    const paths = packaged(dir);
    assert.equal(paths.localConfigPath, path.join(userData, 'config', 'local.config.jsonc'));
    assert.equal(paths.defaultConfigPath, path.join(resourcesPath, 'config', 'default.config.jsonc'));
    assert.equal(paths.assetsDir, path.join(resourcesPath, 'assets'));
    assert.deepEqual(paths.packsRoots, [path.join(userData, 'pet-packs'), path.join(resourcesPath, 'pet-packs')]);
  }
  const paths = packaged(portable);
  assert.equal(paths.localConfigPath, path.join(portable, 'config', 'local.config.jsonc'));
  assert.equal(paths.userDataDir, userData);
  assert.deepEqual(paths.packsRoots, [path.join(portable, 'pet-packs'), path.join(resourcesPath, 'pet-packs')]);
  assert.equal(paths.primaryPacksRoot, paths.packsRoots[0]);
  assert.deepEqual(packaged(resourcesPath).packsRoots, [path.join(resourcesPath, 'pet-packs')]);
});

test('packaged bootstrap, switching and Settings share ordered, validated packs and writable config', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-portable-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, 'resources');
  const runtimePaths = resolveRuntimePaths({
    repoRoot: path.join(resourcesPath, 'app.asar'), resourcesPath,
    env: { PORTABLE_EXECUTABLE_DIR: path.join(root, 'external') },
    app: { isPackaged: true, getPath: () => path.join(root, 'profile') },
  });
  const { packsRoots, defaultConfigPath, localConfigPath } = runtimePaths;
  const [external, bundled] = packsRoots;
  const defaults = JSON.stringify({ pet: { activePack: 'demo', scale: 1 }, features: {} });
  fs.mkdirSync(path.dirname(defaultConfigPath), { recursive: true });
  fs.writeFileSync(defaultConfigPath, defaults);
  const writePack = (base, id, name, file = 'art.webm') => {
    const dir = path.join(base, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pack.json'), JSON.stringify({
      name, animations: { actions: { wave: { file } } },
    }));
    return dir;
  };
  const original = writePack(bundled, 'demo', 'Bundled');
  fs.writeFileSync(path.join(original, 'art.webm'), '');
  writePack(bundled, 'other', 'Other');
  assert.equal(loadPack(packsRoots, 'demo').packDir, original);
  const override = writePack(external, 'demo', 'External');
  writePack(external, 'other', 'Unsafe', '../art.webm');
  const picked = loadPack(packsRoots, 'demo');
  assert.equal(picked.packDir, override);
  assert.deepEqual(Object.keys(picked.resolvedAssetUrls), []);
  assert.equal(loadPack(packsRoots, '../demo'), null);
  assert.equal(loadPack(packsRoots, 'other').packManifest.name, 'Other');
  assert.deepEqual(listValidPacks(packsRoots).map(pack => pack.name), ['External', 'Other']);

  const handlers = new Map();
  t.after(registerIpcBridge({
    isDevMode: true, runtimePaths, config: loadConfig(runtimePaths), displays: { getAllWorkAreas: () => [] },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    windowManager: {
      isPetFrame: () => true, isPaused: () => false, getWindowBounds: () => ({}),
      snapshotConfig() {}, applyConfig() {},
    },
    settingsWindow: { isSettingsFrame: () => true, isOpen: () => false, send() {} },
  }));
  const invoke = (key, ...args) => handlers.get(key)({}, ...args);
  assert.equal((await invoke('pet:get-bootstrap')).packManifest.name, 'External');
  const editor = await invoke('settings:get-state');
  assert.deepEqual(editor.packs, await invoke('pet:list-packs'));
  assert.equal(editor.revision, 'none');
  const result = await invoke('settings:save', { expectedRevision: editor.revision, pet: { scale: 1.25 } });
  assert.equal(result.ok, true);
  assert.equal(loadConfig(runtimePaths).pet.scale, 1.25);
  assert.ok(fs.existsSync(localConfigPath));
  assert.equal(fs.readFileSync(defaultConfigPath, 'utf8'), defaults);
  assert.deepEqual(fs.readdirSync(path.dirname(defaultConfigPath)), ['default.config.jsonc']);
  assert.equal((await invoke('pet:prepare-pack', 'demo')).packManifest.name, 'External');
  fs.writeFileSync(path.join(override, 'pack.json'), '{broken');
  assert.equal((await invoke('pet:switch-pack', 'demo')).ok, false, 'reject stale detached player');
  assert.equal((await invoke('pet:prepare-pack', 'demo')).packManifest.name, 'Bundled');
  assert.equal((await invoke('pet:switch-pack', 'demo')).packManifest.name, 'Bundled');
  assert.deepEqual((await invoke('settings:list-packs')).map(pack => pack.name), ['Bundled', 'Other']);
});

test('portable x64 build includes only application code, notices, icons, defaults and the chibi pack', () => {
  const pkg = require('../package.json');
  assert.deepEqual(pkg.dependencies, {});
  assert.ok(pkg.devDependencies['electron-builder']);
  assert.equal(pkg.scripts['build:portable'], 'electron-builder --win portable --x64 --config electron-builder.yml');
  assert.ok(!Object.hasOwn(pkg.scripts, 'build:portable:x64'));
  const yaml = fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8');
  assert.match(yaml, /target: portable\s+arch: \[x64\]/);
  assert.match(yaml, /^win:\r?\n  icon: "assets\/tray-icon\.ico"$/m);
  // Check the two string lists independently. An archive exclusion alone does
  // not exclude that file from extraResources.
  const [files, resources] = yaml.split(/^files:\s*$/m)[1].split(/^extraResources:\s*$/m)
    .map(section => [...section.matchAll(/^  - "(.+)"\s*$/gm)].map(match => match[1]));
  assert.deepEqual(resources, ['config/default.config.jsonc', 'pet-packs/femme-chibi-webm/pack.json',
    'pet-packs/femme-chibi-webm/webm/**',
    'assets/tray-icon.ico', 'assets/tray-icon.png']);
  const matches = (patterns, file) => patterns.reduce((included, pattern) => {
    const exclude = pattern.startsWith('!');
    return path.posix.matchesGlob(file, exclude ? pattern.slice(1) : pattern) ? !exclude : included;
  }, false);
  for (const include of ['src/main/index.js', 'src/settings/index.html', 'src/renderer/styles/pet.css',
    'src/main/chat-window.js', 'src/preload/chat-preload.js', 'src/chat/index.html',
    'src/chat/chat-app.js', 'src/chat/chat.css', 'src/chat/package.json',
    'src/main/bubble-window.js', 'src/preload/bubble-preload.js', 'src/bubble/index.html',
    'src/bubble/bubble-app.js', 'src/bubble/bubble-queue.js', 'src/bubble/bubble.css',
    'src/bubble/package.json', 'src/renderer/core/bubble-segments.js',
    'src/main/coaster-window.js', 'src/preload/coaster-preload.js', 'src/coaster/index.html',
    'src/coaster/coaster-app.js', 'src/coaster/coaster.css', 'src/coaster/package.json']) {
    assert.ok(matches(files, include), include);
  }
  for (const exclude of ['extracted_assets/game.exe', 'config/local.config.jsonc', 'tests/sample.test.js',
    'docs/style_refs/picker.html', 'pet-packs/demo/audio/voice/test.wav', 'pet-packs/demo/webm/video.webm',
    'pet-packs/demo/sprites/image.png', 'pet-packs/demo/art.webp', 'src/renderer/preview.mp3']) {
    assert.equal(matches(files, exclude) || matches(resources, exclude), false, exclude);
  }
});

function pollingFixture() {
  const requests = [];
  let timer = null;
  const options = {
    bridge: {
      request(op) {
        const deferred = Promise.withResolvers();
        requests.push({ op, ...deferred });
        return deferred.promise;
      },
    },
    setIntervalFn(callback, delay) {
      assert.equal(timer, null);
      timer = { callback, delay };
      return timer;
    },
    clearIntervalFn(id) {
      assert.equal(timer, id);
      timer = null;
    },
  };
  return { requests, options, timer: () => timer };
}

const track = (title, status = 'playing') => ({
  ok: true, available: true, title, status, artist: 'Artist', album: 'Album', appId: 'app',
});

test('music caches fresh normalized metadata, joins polls, and publishes only meaningful changes', async () => {
  const { requests, options, timer } = pollingFixture();
  let now = 100;
  const service = createMediaService({ features: { nowPlayingMusic: true } }, { ...options, now: () => ++now });
  const events = [];
  assert.equal((await service.queryNow()).available, false);
  assert.equal(service.getSnapshot(), null);
  assert.equal(requests.length, 0);
  service.start(value => events.push(value));
  assert.equal(timer().delay, 2500);
  const tick = timer().callback;
  const first = service.queryNow();
  tick();
  assert.deepEqual(requests.map(r => r.op), ['smtc']);
  requests[0].resolve({ ...track('  🎵\0Title\n'), artist: 'Ar\x7ftist', album: '  A\r', appId: 'a\x85pp' });
  assert.deepEqual(await first, { available: true, listening: false, title: '🎵Title', status: 'playing',
    artist: 'Artist', album: 'A', appId: 'app', updatedAt: 101 });
  const query = service.queryNow();
  requests[1].resolve({ ...track('🎵Title'), appId: 'new' });
  assert.equal((await query).updatedAt, 102);
  assert.equal(service.getSnapshot().appId, 'new');
  assert.equal(events.length, 1);
  for (const data of [track('🎵Title', 'paused'), track('B', 'paused'), { ...track('B', 'paused'), artist: 'C' },
    { ...track('🎧'.repeat(450)), status: 'unknown' }, { ok: false, reason: 'unsupported_platform' }]) {
    const pending = tick();
    requests.at(-1).resolve(data);
    await pending;
  }
  assert.equal(events.length, 6);
  assert.equal(events[4].title, '🎧'.repeat(160));
  assert.equal(events[4].status, 'stopped');
  assert.equal(events[5].available, false);
  assert.equal(events[5].updatedAt, null);
  const late = service.queryNow();
  service.stop();
  requests.at(-1).resolve(track('late'));
  assert.equal((await late).available, false);
  assert.equal(timer(), null);
  assert.equal(events.length, 6);
  tick();
  assert.equal(requests.length, 8);
});

test('bridge pollers honor opt-in flags, interval limits and rejected queries', async () => {
  for (const [factory, flag, group, max] of [
    [createMediaService, 'nowPlayingMusic', 'music', 60000],
    [createFullscreenMonitor, 'autoGamePause', 'autoGamePause', 30000],
  ]) {
    const { options, requests, timer } = pollingFixture();
    const disabled = factory({ features: {} }, options);
    disabled.start(assert.fail);
    assert.equal(timer(), null);
    assert.equal(requests.length, 0);
    if (disabled.queryNow) assert.equal((await disabled.queryNow()).available, false);
    for (const [ms, expected] of [[1, 1000], [100000, max], [NaN, 2500]]) {
      const service = factory({ features: { [flag]: true }, [group]: { pollIntervalMs: ms } }, options);
      const events = [];
      service.start(value => events.push(value));
      assert.equal(timer().delay, expected);
      const current = timer().callback();
      requests.at(-1).reject(new Error('unavailable'));
      await current;
      if (service.getSnapshot) assert.equal(service.getSnapshot().available, false);
      else assert.deepEqual(events, []);
      service.stop();
    }
  }
});

test('QUNS requires consecutive matching classifications, ignores transient failures and cancels late polls', async () => {
  const { requests, options, timer } = pollingFixture();
  const monitor = createFullscreenMonitor({ features: { autoGamePause: true } }, options);
  const events = [];
  monitor.start(value => events.push(value));
  const tick = timer().callback;
  async function sample(stateCode) {
    const pending = tick();
    const last = requests.at(-1);
    assert.equal(last.op, 'quns');
    last.resolve({ ok: stateCode !== null, stateCode });
    await pending;
  }
  tick();
  assert.equal(requests.length, 1);
  for (const code of [2, 5, 4, 6, 3]) await sample(code);
  assert.equal(events.length, 0);
  await sample(2);
  for (const code of [3, 4, 1, 7, null, 5, 3, 5, 99, 7]) await sample(code);
  assert.deepEqual(events, [{ fullscreen: true, stateCode: 2 }]);
  for (const code of [5, 7, 5, 4]) await sample(code);
  assert.deepEqual(events.at(-1), { fullscreen: false, stateCode: 5 });
  const late = tick();
  monitor.stop();
  requests.at(-1).resolve({ ok: true, stateCode: 4 });
  await late;
  assert.equal(timer(), null);
  assert.equal(events.length, 2);
});

function petWindow(t, config = { pet: {}, physics: {} }, paths = {}) {
  const rect = { x: 0, y: 0, width: 320, height: 320 };
  let visible = true;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
    }
    destroy() { this.emit('closed'); }
    webContents = Object.assign(new EventEmitter(), { send() {}, setWindowOpenHandler() {} });
    getBounds() { return rect; }
    isDestroyed() { return false; }
    isVisible() { return visible; }
    showInactive() { visible = true; }
    hide() { visible = false; }
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    setIgnoreMouseEvents() {}
    loadFile() {}
  }
  const manager = createWindowManager({
    repoRoot: __dirname, ...paths, config, electron: { BrowserWindow, screen: new EventEmitter() },
    displays: { getDefaultAnchor: () => rect, getNearestDisplay: () => ({ id: 1 }),
      getAllWorkAreas: () => [], ensureVisible: () => rect },
  });
  const win = manager.createPetWindow();
  t.after(manager.dispose);
  return { manager, win, BrowserWindow };
}

test('主窗口和偏好窗口共用开发或打包图标，目录缺失时省略 icon', t => {
  const repoRoot = path.resolve(__dirname, '..');
  const assetsDir = path.join(repoRoot, 'assets');
  for (const paths of [{ repoRoot }, { repoRoot: __dirname, assetsDir }, { repoRoot, assetsDir: __dirname }]) {
    const { win, BrowserWindow } = petWindow(t, undefined, paths);
    const settings = createSettingsWindow({ ...paths, electron: { BrowserWindow } });
    t.after(settings.dispose);
    for (const { options } of [win, settings.open()]) {
      if (paths.assetsDir === __dirname) assert.equal(Object.hasOwn(options, 'icon'), false);
      else assert.equal(options.icon, path.join(assetsDir, 'tray-icon.ico'));
    }
  }
});

test('auto-game, manual game, hide and suspend remain independent until explicit reveal or reset', t => {
  const { manager, win } = petWindow(t);
  for (const reason of ['hidden', 'game', 'suspend']) {
    for (const first of [reason, 'auto-game']) {
      manager.setPaused(true, reason);
      manager.setPaused(true, 'auto-game');
      assert.equal(manager.isAutoGamePaused(), true);
      manager.setPaused(false, first);
      assert.equal(win.isVisible(), false);
      assert.equal(manager.isPaused(), true);
      assert.equal(manager.isGamePaused(), reason === 'game' && first === 'auto-game');
      manager.setPaused(false, first === reason ? 'auto-game' : reason);
      assert.equal(win.isVisible(), true);
      assert.equal(manager.isPaused(), false);
    }
  }
  for (const reason of ['game', 'hidden', 'auto-game', 'suspend']) manager.setPaused(true, reason);
  manager.revealPet();
  assert.equal(manager.isGamePaused() || manager.isAutoGamePaused(), false);
  assert.equal(manager.isPaused(), true);
  manager.setPaused(false, 'suspend');
  assert.equal(manager.isPaused(), false);
  manager.setPaused(true, 'auto-game');
  manager.resetPosition();
  assert.equal(win.isVisible(), true);
  assert.equal(manager.isPaused(), false);
});

test('reconfiguring both Settings intervals shares pending polls and publishes only from the new services', async t => {
  const { bridge, children } = mockBridge(t);
  const services = {}, messages = [], pauses = [];
  t.after(() => Object.values(services).forEach(service => service.stop()));
  const configure = (previous, interval) => {
    const next = {
      features: { nowPlayingMusic: true, autoGamePause: true },
      music: { pollIntervalMs: interval }, autoGamePause: { pollIntervalMs: interval, confirmPolls: 1 },
    };
    prepareWindowsServices({
      previous, next, services, win32Bridge: bridge, send: (...args) => messages.push(args),
      windowManager: { setPaused: (...args) => pauses.push(args) },
    }).commit();
    return next;
  };
  const first = configure(null, 2000);
  const old = { ...services };
  const [child] = children;
  child.stderr.write('ready\n');
  configure(first, 3000);
  assert.notEqual(old.media, services.media);
  assert.notEqual(old.fullscreen, services.fullscreen);
  assert.equal(children.length, 1);
  assert.deepEqual(child.writes.slice(1).map(line => JSON.parse(line).op), ['smtc', 'quns']);
  child.stdout.write(JSON.stringify({ id: 1, ...track('Shared') }) + '\n{"id":2,"ok":true,"stateCode":4}\n');
  await flush();
  assert.equal(old.media.getSnapshot(), null);
  assert.equal(services.media.getSnapshot().title, 'Shared');
  assert.deepEqual(messages, [['service:media', services.media.getSnapshot()]]);
  assert.deepEqual(pauses, [[true, 'auto-game']]);
});

test('Settings commits both Windows services on one bridge, preserves rollback and releases only auto-game on disable', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-windows-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoRoot, 'config'));
  const config = { features: {}, pet: { activePack: 'demo' }, physics: {} };
  fs.writeFileSync(path.join(repoRoot, 'config', 'default.config.jsonc'), JSON.stringify(config));
  const { manager } = petWindow(t, config);
  const handlers = new Map(), messages = [], requests = [], services = {};
  let stops = 0, menus = 0;
  const win32Bridge = {
    request(op) {
      requests.push(op);
      return op === 'smtc' ? track('New') : { ok: true, stateCode: 4 };
    },
    stop() { stops++; },
  };
  const options = {
    repoRoot, config, services, win32Bridge, windowManager: manager, displays: { getAllWorkAreas: () => [] },
    settingsWindow: { isSettingsFrame: () => true, isOpen: () => false, send() {} },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    send: (...args) => messages.push(args), rebuildMenu: () => menus++,
  };
  t.after(registerIpcBridge(options));
  t.after(() => Object.values(services).forEach(service => service.stop()));
  const save = patch => handlers.get('settings:save')({}, patch);
  const enable = { features: { nowPlayingMusic: true, autoGamePause: true },
    music: { pollIntervalMs: 2000, showBubbleOnTrackChange: true },
    autoGamePause: { pollIntervalMs: 1200, confirmPolls: 1 }, physics: { motionMode: 'follow' } };
  const staged = await prepareLiveServices({ ...options, previous: config, next: enable });
  staged.rollback();
  assert.deepEqual(requests, []);
  assert.equal(stops, 0);
  const saved = await save(enable);
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.state.config.music, enable.music);
  assert.deepEqual(saved.state.config.autoGamePause, enable.autoGamePause);
  await flush();
  assert.deepEqual(requests, ['smtc', 'quns']);
  assert.deepEqual(messages.map(([channel]) => channel), ['pet:config-updated', 'service:media']);
  assert.equal(messages[0][1].music.showBubbleOnTrackChange, true);
  assert.equal(messages[1][1].title, 'New');
  assert.ok(menus >= 3);
  assert.equal(manager.isAutoGamePaused(), true);
  const media = services.media;
  manager.setPaused(true, 'game');
  assert.equal((await save({ features: { autoGamePause: false }, music: { showBubbleOnTrackChange: false } })).ok, true);
  assert.equal(manager.isAutoGamePaused(), false);
  assert.equal(manager.isGamePaused(), true);
  assert.equal(services.media, media);
  assert.equal(stops, 0);
  assert.equal((await save({ features: { nowPlayingMusic: false } })).ok, true);
  assert.deepEqual(Object.keys(services), []);
  assert.equal(stops, 1);
  assert.equal((await media.queryNow()).available, false);
  assert.equal(manager.isGamePaused(), true);
});

test('Windows settings validate boundaries and project only the required renderer preference', () => {
  for (const [section, key, min, max] of [
    ['autoGamePause', 'confirmPolls', 1, 10], ['autoGamePause', 'pollIntervalMs', 1000, 30000],
    ['music', 'pollIntervalMs', 1000, 60000],
  ]) {
    const change = n => validateConfigPatch({ [section]: { [key]: n } });
    for (const number of [min, max]) assert.equal(change(number)[section][key], number);
    for (const value of [min - 1, max + 1, NaN, String(min), min + 0.1]) assert.throws(() => change(value), TypeError);
  }
  assert.throws(() => validateConfigPatch({ music: { showBubbleOnTrackChange: 'true' } }), TypeError);
  const safe = sanitizeConfigForRenderer({ music: { pollIntervalMs: 1500, showBubbleOnTrackChange: false, key: 'secret' } });
  assert.deepEqual(safe.music, { showBubbleOnTrackChange: false });
});

test('向独立杯垫同步天气、歌名和倒计时，专注优先且切歌提醒尊重开关', async t => {
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const { createUiOverlays } = await import('../src/renderer/core/ui-overlays.js');
  const elements = new Map();
  function byId(id) {
    if (!elements.has(id)) {
      const classes = new Set(['hidden']);
      elements.set(id, Object.assign(new EventTarget(), {
        replaceChildren() {}, textContent: '',
        classList: { contains: name => classes.has(name), add: name => classes.add(name),
          remove: name => classes.delete(name), toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
      }));
    }
    return elements.get(id);
  }
  const old = globalThis.document;
  globalThis.document = { getElementById: byId };
  t.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
  const config = { features: { nowPlayingMusic: true, clockBadge: false, weatherBubble: true },
    music: { showBubbleOnTrackChange: true } };
  const bus = createEventBus();
  const state = { mode: 'idle' };
  let coaster;
  const ui = createUiOverlays({ config, bus, stateMachine: { getState: () => state },
    bridge: { queryMedia: async () => track('Quick'), updateCoaster: async data => { coaster = data; } } });
  t.after(ui.dispose);
  const visible = id => !byId(id).classList.contains('hidden');
  const bubble = () => visible('bubble') ? byId('bubble-text').textContent : '';
  ui.setWeatherSnapshot({ ok: true, tempC: 20, label: '晴朗', city: '不显示城市名' });
  assert.deepEqual(coaster, { weatherText: '20°C 晴朗', remainingSec: 0, song: '', pendingHint: null });
  ui.setMediaSnapshot(track('First'));
  assert.equal(coaster.song, '🎵 First - Artist');
  assert.equal(coaster.weatherText, '20°C 晴朗');
  assert.equal(bubble(), '');
  ui.setMediaSnapshot(track('First', 'paused'));
  assert.equal(coaster.song, '');
  assert.equal(coaster.weatherText, '20°C 晴朗');
  ui.setMediaSnapshot(track('First'));
  assert.equal(bubble(), '');
  ui.setMediaSnapshot({ ...track('Second'), artist: '' });
  assert.equal(coaster.song, '🎵 Second');
  assert.match(bubble(), /正在听「Second」/);
  bus.emit('focus:tick', { active: true, remainingSec: 125 });
  ui.setMediaSnapshot(track('Third'));
  ui.setWeatherSnapshot({ ok: true, tempC: 19, label: '雨', stale: true });
  assert.equal(coaster.remainingSec, 125, 'media and weather updates must preserve the countdown');
  assert.equal(bubble(), '');
  bus.emit('focus:tick', { active: false, remainingSec: 0 });
  assert.equal(coaster.remainingSec, 0);
  assert.equal(coaster.song, '🎵 Third - Artist');
  ui.setPaused(true);
  ui.setMediaSnapshot(track('Fourth'));
  ui.setPaused(false);
  ui.setMediaSnapshot(track('Fourth', 'paused'));
  ui.setMediaSnapshot(track('Fourth'));
  assert.equal(bubble(), '');
  for (const mode of ['focused', 'sleep_start', 'sleep_loop', 'sleep_end']) {
    state.mode = mode;
    ui.setMediaSnapshot(track(mode));
    assert.equal(bubble(), '');
  }
  state.mode = 'idle';
  ui.setMediaSnapshot(track('sleep_end', 'stopped'));
  assert.equal(coaster.weatherText, '19°C 雨（缓存）');
  assert.equal(coaster.song, '');
  ui.updateConfig({ ...config, music: { showBubbleOnTrackChange: false } });
  ui.setMediaSnapshot(track('Silent'));
  assert.equal(bubble(), '');
  await ui.announceMedia();
  assert.equal(bubble(), '🎵 Quick - Artist');
  ui.updateConfig({ ...config, features: { ...config.features, nowPlayingMusic: false, clockBadge: true } });
  ui.setMediaSnapshot(track('Stale'));
  assert.equal(coaster.weatherText, '19°C 雨（缓存）');
  assert.equal(coaster.song, '');
  assert.equal(elements.has('hud-pill'), false);
  ui.updateConfig(config);
  ui.setMediaSnapshot(track('Enabled'));
  assert.equal(bubble(), '');
  ui.setMediaSnapshot({ ...track('Enabled'), artist: 'Someone else' });
  assert.match(bubble(), /Someone else/);
});

test('tray keeps automatic pause separate from manual controls and can refresh music and select follow', t => {
  const { manager } = petWindow(t);
  let menu, song = track('Current');
  class Tray extends EventEmitter {
    setContextMenu(items) { menu = items; }
    setToolTip() {}
    destroy() {}
  }
  const actions = [];
  const tray = createTrayManager({
    repoRoot: __dirname, config: { features: { nowPlayingMusic: true, roaming: true }, pet: {} },
    services: { media: { getSnapshot: () => song } }, windowManager: manager,
    onAction: (...args) => actions.push(args),
    electron: { Tray, Menu: { buildFromTemplate: items => items }, nativeImage: { createFromBitmap: () => ({}) } },
  });
  t.after(tray.dispose);
  const item = label => menu.find(entry => entry.label === label);
  assert.equal(item('🎵 Current - Artist').enabled, false);
  item('快速互动').submenu.find(entry => entry.label.includes('正在播放')).click();
  item('活动模式').submenu.find(entry => entry.label === '温柔跟随鼠标').click();
  assert.deepEqual(actions, [['queryMedia', undefined], ['setMotionMode', 'follow']]);
  song = track('Current', 'paused');
  manager.setPaused(true, 'auto-game');
  tray.rebuildMenu();
  assert.equal(item('🎵 听歌联动 · 未在播放').enabled, false);
  assert.equal(item('🎮 自动全屏免打扰中').enabled, false);
  const manual = menu.find(entry => entry.label?.includes('游戏免打扰'));
  assert.equal(manual.checked, false);
  manual.click({ checked: true });
  manager.setPaused(false, 'auto-game');
  assert.equal(manager.isGamePaused(), true);
});

async function motionHarness(t, { mode = 'stay', stage = 'A', poll, floor = Infinity } = {}) {
  const { createPhysicsMotion } = await import('../src/renderer/core/physics-motion.js');
  const { createEventBus } = await import('../src/renderer/core/event-bus.js');
  const bus = createEventBus();
  const state = { mode: 'idle', stage };
  const styles = new Map();
  const cursor = { x: 0, y: 0 };
  const queries = [], moves = [];
  const config = {
    physics: { motionMode: mode, gravityPxPerSec2: 0, walkSpeedPxPerSec: 100 },
    features: { roaming: true, dragAndToss: true, rightClickSlingshot: true },
  };
  let time = 0, frame;
  const motion = createPhysicsMotion({
    config, bus, stateMachine: { getState: () => state },
    stageWrap: {
      style: { setProperty: (key, value) => styles.set(key, value) },
      classList: { remove() {}, toggle() {} },
    },
    bridge: {
      getCursorAndDisplays() {
        queries.push(time);
        return poll ? poll() : { cursor: { ...cursor } };
      },
      moveWindow({ x, y }) {
        const bounds = { x, y: Math.min(y, floor), width: 80, height: 120 };
        moves.push(bounds);
        return { bounds, hitBottom: y >= floor, clampedY: y > floor };
      },
    },
    now: () => time,
    raf(callback) { frame = callback; return 1; },
    cancelRaf() { frame = null; },
  });
  motion.initGeometry({ x: -40, y: -60, width: 80, height: 120 });
  motion.start();
  t.after(motion.dispose);
  const css = () => ['--pet-tilt-deg', '--pet-scale-x', '--pet-scale-y'].map(key => parseFloat(styles.get(key)));
  async function tick(frames = 1, ms = 20) {
    for (let i = 0; i < frames; i++) {
      await frame(time += ms);
      const [angle, sx, sy] = css();
      assert.ok(angle >= -14 && angle <= 14 && sx >= 1 && sx <= 1.24 && sy >= 0.76 && sy <= 1);
    }
  }
  return { motion, tick, css, cursor, queries, moves, config, state, bus };
}

test('spring tilt follows drag, toss and slingshot velocity and returns to rest on cancel, peek and pause', async t => {
  const { motion, tick, css, bus, state } = await motionHarness(t);
  motion.beginDrag(0, 0);
  await motion.updateDrag(200, 0);
  await tick();
  assert.ok(css()[0] > 0 && css()[0] < 14);
  await motion.endDrag();
  await tick(40);
  assert.equal(css()[0], 14);
  motion.cancelDrag();
  assert.deepEqual(css(), [0, 1, 1]);
  motion.beginDrag(0, 0);
  await motion.updateDrag(200, 0);
  assert.ok(motion.triggerSlingshot());
  await tick(40);
  assert.equal(css()[0], -14);
  motion.setPaused(true);
  assert.deepEqual(css(), [0, 1, 1]);
  motion.setPaused(false);
  motion.setMotionMode('roam');
  await tick(5);
  assert.ok(css()[0] > 0);
  motion.setMotionMode('stay');
  await tick(40);
  assert.equal(css()[0], 0);
  motion.setMotionMode('roam');
  await tick(5);
  state.mode = 'edge_peek';
  bus.emit('state:changed', state);
  assert.deepEqual(css(), [0, 1, 1]);
});

test('landing squash uses pre-bounce impact speed, decays in about 220 ms and clears on pause and dispose', async t => {
  for (const speed of [180, 500, 1200, 1600]) {
    const { motion, tick, css } = await motionHarness(t, { floor: 30 });
    motion.beginDrag(0, 0);
    await tick(1, 50);
    await motion.updateDrag(0, speed * 0.05);
    await motion.endDrag();
    await tick(Math.ceil((90 / speed - 0.05) / 0.05), 50);
    const [, peakX, peakY] = css();
    if (speed === 180) assert.deepEqual(css(), [0, 1, 1]);
    if (speed === 500) {
      assert.ok(peakX > 1 && peakX < 1.24 && peakY < 1 && peakY > 0.76);
      await tick(3);
      assert.ok(css()[1] > 1 && css()[1] < peakX);
      await tick(8);
      assert.ok(css()[1] < 1.002 && css()[2] > 0.998);
      motion.setPaused(true);
    }
    if (speed >= 1200) {
      assert.deepEqual(css(), speed === 1200 ? [0, 1.2, 0.8] : [0, 1.24, 0.76]);
      motion.dispose();
    }
    assert.deepEqual(css(), [0, 1, 1]);
  }
});

test('follow approaches diagonally, stops outside 95 DIP, and waits for the cursor to leave 130 DIP', async t => {
  const { tick, cursor, moves, queries, css } = await motionHarness(t, { mode: 'follow' });
  Object.assign(cursor, { x: 240, y: -320 });
  await tick(10);
  assert.ok(css()[0] > 0);
  await tick(200);
  const distances = moves.map(({ x, y }) => Math.hypot(cursor.x - (x + 40), cursor.y - (y + 60)));
  assert.ok(distances.every((d, i) => d >= 95 && (!i || d < distances[i - 1])));
  assert.ok(distances.at(-1) <= 97);
  const stopped = moves.length;
  assert.equal(css()[0], 0);
  cursor.x += 20;
  await tick(50);
  assert.equal(moves.length, stopped);
  cursor.x += 100;
  await tick(10);
  assert.ok(moves.length > stopped);
  assert.ok(queries.length > 30 && queries.every((time, i) => !i || time - queries[i - 1] >= 120));
});

test('follow caps speed at 1.8 times walking speed, halves it in C and honors live roaming settings', async t => {
  for (const [stage, expected] of [['A', 180], ['C', 90]]) {
    const { tick, cursor, moves, queries, config, motion } = await motionHarness(t, { stage });
    cursor.x = 1000;
    motion.updateConfig({ ...config, physics: { ...config.physics, motionMode: 'follow' } });
    await tick(21, 50);
    assert.equal(moves.at(-1).x + 40, expected);
    const calls = [moves.length, queries.length];
    motion.updateConfig({ ...config, features: { ...config.features, roaming: false }, physics: { motionMode: 'follow' } });
    await tick(20);
    assert.deepEqual([moves.length, queries.length], calls);
  }
});

test('follow serializes cursor queries and discards late answers after pausing or dragging', async t => {
  const request = Promise.withResolvers();
  const { motion, tick, moves, queries, state, bus } = await motionHarness(t, { mode: 'follow', poll: () => request.promise });
  await tick(30);
  assert.equal(queries.length, 1);
  motion.setPaused(true);
  motion.setPaused(false);
  await tick(10);
  assert.equal(queries.length, 1);
  request.resolve({ cursor: { x: 600, y: 0 } });
  await Promise.resolve();
  await tick();
  assert.equal(moves.length, 0);
  motion.beginDrag(0, 0);
  await tick(20);
  motion.cancelDrag();
  state.mode = 'focused';
  bus.emit('state:changed', state);
  await tick(20);
  assert.equal(queries.length, 2);
  assert.equal(moves.length, 0);
});

test('stage CSS composes peek, squish and spring values in one unmirrored transform', () => {
  const { readFileSync } = require('node:fs');
  const css = readFileSync(require.resolve('../src/renderer/styles/pet.css'), 'utf8');
  const transform = css.match(/\.stage-wrap\s*\{[^}]*\btransform:\s*([^;]+)/)?.[1];
  for (const name of ['tilt-deg', 'scale-x', 'scale-y', 'peek', 'squish']) {
    assert.ok(transform?.includes('var(--pet-' + name + ')'));
  }
  assert.doesNotMatch(css, /scaleX\(\s*-1\s*\)/i);
});
