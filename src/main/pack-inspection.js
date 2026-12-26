'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { isWindowsPathSegment } = require('./runtime-paths');

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const PARALLEL_PATHS = 8;
function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
const isText = value => typeof value === 'string' && Boolean(value.trim());
const isTextList = value => Array.isArray(value) && value.every(isText);
const isPackId = isWindowsPathSegment;
const caseInsensitivePackIds = process.platform === 'win32';
const packIdKey = id => caseInsensitivePackIds && typeof id === 'string' ? id.toLowerCase() : id;
const samePackId = (a, b) => packIdKey(a) === packIdKey(b);

function isDrinkId(id) {
  return isText(id) && id.length <= 64 && id.trim() === id && id.isWellFormed()
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id) && id !== 'prototype' && !Object.hasOwn(Object.prototype, id);
}

const integerIn = (n, min, max) => Number.isInteger(n) && min <= n && n <= max;
const positiveUpTo = (n, max) => Number.isFinite(n) && 0 < n && n <= max;

function validLineIndices(pool, indices) {
  return Array.isArray(pool) && Array.isArray(indices) && indices.length <= pool.length
    && new Set(indices).size === indices.length
    && indices.every(i => integerIn(i, 0, pool.length - 1));
}

function validLines(lines) {
  return Object.entries(lines).every(([key, pool]) => key === 'romanceLineIndices'
    ? isRecord(pool) && Object.entries(pool).every(([name, indices]) =>
      Object.hasOwn(lines, name) && validLineIndices(lines[name], indices))
    : isTextList(pool) || isText(pool));
}

function validInset(value, key, max) {
  if (!Object.hasOwn(value, key)) return false;
  const size = value[key];
  return Number.isFinite(size) && size >= 0 && size <= max;
}

function validVisualInsets(value, crawl = false) {
  if (value === undefined) return true;
  return isRecord(value) && Object.keys(value).length === 4
    && validInset(value, 'top', crawl ? 0.75 : 0.49) && validInset(value, 'right', 0.49)
    && validInset(value, 'bottom', 0.49) && validInset(value, 'left', 0.49)
    && (!crawl || (value.top + value.bottom <= 0.90 && value.left + value.right <= 0.90));
}

const optionalFlag = value => value === undefined || typeof value === 'boolean';
const optionalText = value => value === undefined || isText(value);

function validSpriteClip({ file, cols, rows, frames, fps, loop }) {
  if ((fps !== undefined && !positiveUpTo(fps, 120)) || (loop !== undefined && typeof loop !== 'boolean')) return false;
  if (Array.isArray(frames)) {
    return file === undefined && cols === undefined && rows === undefined
      && integerIn(frames.length, 1, 256) && isTextList(frames);
  }
  return isText(file) && integerIn(cols, 1, 256) && integerIn(rows, 1, 256)
    && (frames === undefined || integerIn(frames, 1, cols * rows));
}

// Metadata also crosses IPC. Limit its depth before passing it to the structured clone.
function withinDepth(value, remaining = 32, plain = Object.keys(Object.prototype).length === 0) {
  if (value === null || typeof value !== 'object') return true;
  if (remaining <= 0) return false;
  if (Array.isArray(value)) {
    // Include non-index enumerable metadata and skip holes, just like objects.
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === 'object' && !withinDepth(child, remaining - 1, plain)) return false;
    }
    return true;
  }
  // JSON objects share an Object prototype with no enumerable properties.
  // Preserve own-only traversal for custom prototypes and inherited keys.
  const ownKeys = plain && Object.getPrototypeOf(value) === Object.prototype;
  for (const key in value) {
    if (!ownKeys && !Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (child !== null && typeof child === 'object' && !withinDepth(child, remaining - 1, plain)) return false;
  }
  return true;
}

function audioFiles(pack) {
  const effects = new Set(Object.values(pack?.sfx ?? {}));
  if (Array.isArray(pack?.drinks)) {
    for (const drink of pack.drinks) if (drink?.sfx !== undefined) effects.add(drink.sfx);
  }
  return effects;
}

function validateClip(clip, sprites) {
  return isRecord(clip) && (sprites ? validSpriteClip(clip) : isText(clip.file))
    && optionalFlag(clip.loop) && optionalFlag(clip.anchor) && optionalFlag(clip.nativeEdge)
    && optionalFlag(clip.postDrink) && optionalFlag(clip.skipPostDrink)
    && (clip.transition === undefined || ['none', 'puff', 'shatter'].includes(clip.transition))
    && (clip.exitTransition === undefined || ['puff', 'shatter'].includes(clip.exitTransition))
    && (clip.returnToAnchor === undefined || (Array.isArray(clip.returnToAnchor)
      && clip.returnToAnchor.length === 2
      && clip.returnToAnchor.every(Number.isFinite)
      && clip.returnToAnchor[0] > 0
      && clip.returnToAnchor[0] <= clip.returnToAnchor[1]
      && clip.returnToAnchor[1] <= 300))
    && (clip.intro === undefined || isText(clip.intro)) && (clip.outro === undefined || isText(clip.outro))
    && (clip.sequence === undefined || (isText(clip.sequence) && /^[\w-]{1,64}$/.test(clip.sequence)))
    && (clip.behavior === undefined || clip.behavior === 'wall-crawl' || clip.behavior === 'bumper-bounce'
      || clip.behavior === 'edge-pin-any' || clip.behavior === 'edge-pin-bottom')
    && (clip.baselineRatio === undefined || (Number.isFinite(clip.baselineRatio)
      && clip.baselineRatio >= 0.5 && clip.baselineRatio <= 1))
    && validVisualInsets(clip.visualInsets, clip.behavior === 'wall-crawl'
      || clip.behavior === 'edge-pin-any' || clip.behavior === 'edge-pin-bottom')
    && (clip.weight === undefined || (Number.isFinite(clip.weight) && clip.weight > 0));
}

const spriteClip = clip => validateClip(clip, true);
const webmClip = clip => validateClip(clip, false);

function validateAndNormalizeManifest(raw) {
  if (!isRecord(raw) || Object.hasOwn(raw, 'voice') || !withinDepth(raw)) return null;
  const { rendererType = 'webm-alpha', animations = {}, drinks = [], lines = {}, sfx = {}, hitZones } = raw;
  if (!['webm-alpha', 'sprite-sheet', 'live2d'].includes(rendererType) || !isRecord(animations)
      || !Array.isArray(drinks) || !isRecord(lines) || !isRecord(sfx)
      || !optionalText(raw.id) || !optionalText(raw.name)) return null;

  const sprites = rendererType === 'sprite-sheet';
  const { canvas } = raw;
  if (!validVisualInsets(canvas?.visualInsets)) return null;
  if (sprites && canvas !== undefined && (!isRecord(canvas)
      || !integerIn(canvas.width, 64, 4096) || !integerIn(canvas.height, 64, 4096)
      || (canvas.groundYRatio !== undefined && !positiveUpTo(canvas.groundYRatio, 1)))) return null;

  const { idle = {}, actions = {}, sleep = {}, agentStatus = {}, idleExtras = {},
    move = {}, drag = {}, edgePeek = {}, vfx = {} } = animations;
  const clipGroups = [actions, move, drag, edgePeek, vfx];
  if (![idle, sleep, agentStatus, idleExtras, ...clipGroups].every(isRecord)) return null;
  const validClip = sprites ? spriteClip : webmClip;
  const validPool = pool => Array.isArray(pool) && pool.every(validClip);
  const nonEmptyPool = pool => validPool(pool) && pool.length > 0;
  if (!Object.values(idle).every(validPool) || !Object.values(idleExtras).every(nonEmptyPool)
      || !clipGroups.every(group => Object.values(group).every(entry => validClip(entry) || nonEmptyPool(entry)))
      || !Object.values(sleep).every(sprites ? validPool : isTextList)
      || !Object.values(agentStatus).every(isText) || !Object.values(sfx).every(isText)
      || !validLines(lines)) return null;
  // Partial packs can still provide actions or sleep clips while idle uses the canvas.
  const hasPool = (group, key) => Object.hasOwn(group, key) && group[key].length > 0;
  if (rendererType !== 'live2d' && !['A', 'B', 'C'].some(stage => hasPool(idle, stage))
      && !Object.keys(actions).length && !['start', 'loop', 'end'].some(key => hasPool(sleep, key))) return null;

  for (const drink of drinks) {
    if (!isRecord(drink) || !isDrinkId(drink.id) || !isText(drink.name)
        || (drink.delta !== undefined && !Number.isFinite(drink.delta))
        || !optionalText(drink.action) || !optionalText(drink.sfx) || !optionalText(drink.line)
        || (drink.lines !== undefined && !isTextList(drink.lines))
        || (drink.romanceLineIndices !== undefined && !validLineIndices(drink.lines, drink.romanceLineIndices))) return null;
  }
  const validRange = range => Array.isArray(range) && range.length === 2 && range.every(Number.isFinite)
    && 0 <= range[0] && range[0] <= range[1] && range[1] <= 1;
  const validRect = zone => isRecord(zone) && validRange(zone.x) && validRange(zone.y);
  if (hitZones !== undefined && (!isRecord(hitZones) || !Object.values(hitZones)
    .every(zone => validRect(zone) || (Array.isArray(zone) && zone.length && zone.every(validRect))))) return null;
  let actionCodes;
  if (raw.actionCodes !== undefined) {
    if (!isRecord(raw.actionCodes)) return null;
    actionCodes = {};
    for (const fileKey of Object.keys(raw.actionCodes)) {
      const entry = raw.actionCodes[fileKey];
      if (!isText(fileKey) || !isRecord(entry) || typeof entry.code !== 'string' || typeof entry.tag !== 'string') return null;
      const code = entry.code.trim(), tag = entry.tag.trim();
      if (!code || !tag) return null;
      actionCodes[fileKey] = { code, tag };
    }
  }
  return {
    ...raw, rendererType,
    animations: { idle, actions, sleep, agentStatus, idleExtras, move, drag, edgePeek, vfx },
    ...(actionCodes ? { actionCodes } : {}),
    drinks, lines, sfx,
  };
}

// Both inputs are resolved paths here. The separator matters for sibling
// folders whose names share a prefix. Use relative() for casing/UNC aliases.
function isWithin(dir, file) {
  if (file.length > dir.length + 1 && file[dir.length] === path.sep && file.startsWith(dir)
      && !file.includes('..', dir.length)) return true;
  const rel = path.relative(dir, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function resolvePackAssetPath(packDir, relPath) {
  if (!isText(relPath) || !relPath.split(/[\\/]/).every(isWindowsPathSegment)) return null;
  const resolved = path.resolve(packDir, relPath.replaceAll('\\', '/'));
  return isWithin(packDir, resolved) ? resolved : null;
}

function resolvePackAssetUrl(packDir, relPath) {
  const file = resolvePackAssetPath(packDir, relPath);
  return file && pathToFileURL(file).href;
}

const VIDEO = new Set(['.webm']);
const IMAGE = new Set(['.png', '.webp']);
const AUDIO = new Set(['.wav', '.ogg', '.mp3', '.m4a']);
const animationExtensions = pack => pack?.rendererType === 'sprite-sheet' ? IMAGE : VIDEO;

function collectAssetPaths(packDir, packManifest, onRejected) {
  const paths = Object.create(null);
  const media = animationExtensions(packManifest);
  // Both players share this dictionary. A key claimed for conflicting uses is unsafe.
  const rejected = new Set();
  let lastDir, prefix;
  function resolve(file) {
    const end = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
    if (end <= 0) return resolvePackAssetPath(packDir, file);
    // Reuse only a directory that passed the full segment walk in this
    // collection. The leaf is still a single independently checked segment.
    const dir = file.slice(0, end);
    if (dir === lastDir) {
      const name = file.slice(end + 1);
      if (!isWindowsPathSegment(name)) return null;
      const resolved = prefix + name;
      return isWithin(packDir, resolved) ? resolved : null;
    }
    const resolved = resolvePackAssetPath(packDir, file);
    if (resolved) {
      lastDir = dir;
      prefix = path.dirname(resolved) + path.sep;
    }
    return resolved;
  }
  function add(file, extensions) {
    if (rejected.has(file)) return;
    const resolved = typeof file === 'string' && (paths[file] ?? resolve(file));
    if (!resolved || !extensions.has(path.win32.extname(file).toLowerCase())) {
      rejected.add(file);
      lastDir = undefined;
      delete paths[file];
      onRejected?.(file);
      return;
    }
    // Match the USVString conversion applied by a file URL to lone surrogates.
    paths[file] = resolved.toWellFormed();
  }
  function scan(clip) {
    if (typeof clip === 'string') add(clip, media);
    else if (clip) {
      if (clip.file !== undefined) add(clip.file, media);
      if (media === IMAGE && Array.isArray(clip.frames)) clip.frames.forEach(file => add(file, media));
    }
  }
  const animations = packManifest?.animations;
  for (const key of ['idle', 'sleep', 'actions', 'idleExtras', 'move', 'drag', 'edgePeek', 'vfx']) {
    for (const entry of Object.values(animations?.[key] ?? {})) {
      if (Array.isArray(entry)) entry.forEach(scan);
      else scan(entry);
    }
  }
  for (const file of audioFiles(packManifest)) add(file, AUDIO);
  return paths;
}

// Files are already absolute here. Only concatenate an unreserved leaf,
// never a raw relative path. All other spellings go through the URL API.
function createUrlEncoder() {
  let previous, prefix;
  return file => {
    const split = file.lastIndexOf(path.sep) + 1;
    const name = file.slice(split);
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return pathToFileURL(file).href;
    const dir = file.slice(0, split);
    if (dir !== previous) {
      prefix = pathToFileURL(dir).href;
      previous = dir;
    }
    return prefix + name;
  };
}

function collectPackAssetUrls(packDir, packManifest, onRejected) {
  const urls = collectAssetPaths(packDir, packManifest, onRejected);
  const encode = createUrlEncoder();
  for (const key of Object.keys(urls)) urls[key] = encode(urls[key]);
  return urls;
}

function existingRealPath(file) {
  // Successful native resolution already establishes existence. Only an
  // error needs the original distinction between absent and inaccessible.
  try { return fs.realpathSync.native(file); }
  catch (error) {
    if (!fs.existsSync(file)) return null;
    throw error;
  }
}

function readPackFile(packsRoot, id) {
  if (!isPackId(id)) return null;
  // On Windows the JS realpath implementation can preserve the caller's casing.
  // Native resolution returns the directory spelling used by readdir and the UI.
  const root = existingRealPath(packsRoot);
  if (!root) return null;
  const dir = path.resolve(root, id);
  if (!isWithin(root, dir) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const packDir = fs.realpathSync.native(dir);
  if (!isWithin(root, packDir)) return null;
  const real = existingRealPath(path.join(packDir, 'pack.json'));
  if (!real || !isWithin(packDir, real)) return null;
  const stat = fs.statSync(real);
  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return null;
  const bytes = fs.readFileSync(real);
  if (bytes.length > MAX_MANIFEST_BYTES) return null;
  return { packDir, bytes };
}

// A pack is usable only if every media reference passes inspection. Report
// missing art separately so a checkout without local assets can still run.
function prepareInspection(source, { onRejected, onMissing } = {}) {
  if (!source) return null;
  const { packDir, bytes } = source;
  const packManifest = validateAndNormalizeManifest(JSON.parse(bytes.toString('utf8')));
  if (!packManifest) return null;
  let rejected = false;
  const plan = planAssets(packDir, packManifest, {
    onMissing,
    onRejected(file) {
      rejected = true;
      onRejected?.(file);
    },
  });
  return {
    plan: rejected ? null : plan,
    finish() {
      const resolvedAssetUrls = verifyAssets(plan);
      return rejected ? null : { packId: path.basename(packDir), packDir, packManifest, resolvedAssetUrls };
    },
  };
}

function inspectPack(packsRoot, id, options) {
  return prepareInspection(readPackFile(packsRoot, id), options)?.finish() ?? null;
}

const asRoots = roots => Array.isArray(roots) ? roots : [roots];

// Resolve one entire pack at a time. Never fill missing media in an external
// pack with files from another directory that happens to share its id.
function loadPack(roots, id, options) {
  let failure;
  for (const root of asRoots(roots)) {
    try {
      const pack = inspectPack(root, id, options);
      if (pack) return pack;
    } catch (error) {
      // Preserve the original bootstrap diagnostic if no fallback succeeds.
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return null;
}

// Only the startup IPC and standalone CLI can yield. A hot switch must
// still verify and commit in the same turn as its prepared-player check.
async function loadPackAsync(roots, id, options) {
  let failure;
  for (const root of asRoots(roots)) {
    try {
      const source = readPackFile(root, id);
      let inspection = prepareInspection(source, options);
      const batch = inspection?.plan && preflight(inspection.plan);
      if (batch) {
        await batch;
        // After yielding, revalidate the complete root/manifest chain. A
        // changed pack gets one fresh, synchronous inspection, never a mix.
        const current = readPackFile(root, id);
        if (!current || current.packDir !== source.packDir || !current.bytes.equals(source.bytes)) {
          inspection = prepareInspection(current, options);
        }
      }
      const pack = inspection?.finish();
      if (pack) return pack;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return null;
}

function listValidPacks(roots) {
  const packs = [];
  const seen = new Set();
  for (const root of asRoots(roots)) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dir of entries) {
      if (!dir.isDirectory() || seen.has(packIdKey(dir.name))) continue;
      try {
        const pack = inspectPack(root, dir.name);
        if (!pack) continue;
        const { packId, packManifest } = pack;
        seen.add(packIdKey(packId));
        packs.push({ id: packId, name: packManifest.name || packId, rendererType: packManifest.rendererType });
      } catch {
        // A broken optional pack should not hide other packs.
      }
    }
  }
  return packs;
}

// One inspection owns one bounded index. A directory listing never grants
// access by itself: validate each ancestor, then the canonical leaf path.
// Unlisted entries (case aliases, links, non-files and partial scans) take
// the same full walk as a standalone file at the root of the pack.
function regularFiles(dir, budget) {
  const files = new Set();
  if (budget.left <= 0) return files;
  let stream;
  try {
    stream = fs.opendirSync(dir, { bufferSize: 128 });
    while (budget.left > 0) {
      const entry = stream.readSync();
      if (!entry) break;
      budget.left--;
      if (entry.isFile() && !entry.isSymbolicLink()) files.add(entry.name);
    }
  } catch {
    // List access may be denied even if individually named files are readable.
    files.clear();
  } finally {
    stream?.closeSync();
  }
  return files;
}

function checkPath(packDir, candidate, directory) {
  const info = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!info) return null;
  if (directory && info.isDirectory()) {
    const resolved = fs.realpathSync.native(candidate);
    if (!isWithin(packDir, resolved)) throw new Error('Asset outside pack');
    if (resolved === candidate) return resolved;
  }
  const real = fs.realpathSync(candidate);
  if (!isWithin(packDir, real)) throw new Error('Asset outside pack');
  const stat = fs.statSync(real);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('Invalid asset type');
  return real;
}

// Resolve first, then read the directory. A file can become a directory
// without changing its canonical path. A listing taken before realpath
// could silently admit that replacement.
function inspectLeaves(packDir, dir, group, budget) {
  if (!group || !budget.left) return null;
  const matches = group.canonical ?? new Map();
  if (!group.canonical) {
    for (const file of group.paths) {
      try { classifyLeaf(matches, packDir, file, fs.realpathSync.native(file)); }
      catch (error) {
        // A missing entry may also be a dangling link. Distinguish via lstat.
        if (error.code !== 'ENOENT') matches.set(file, false);
      }
    }
  }
  const files = regularFiles(dir, budget);
  for (const [file, valid] of matches) {
    if (valid && !files.has(path.basename(file))) matches.delete(file);
  }
  return matches;
}

function classifyLeaf(matches, packDir, file, real) {
  if (!isWithin(packDir, real)) matches.set(file, false);
  else if (real === file) matches.set(file, true);
  // Aliases and links use checkPath again at consumption time.
}

function checkParents(packDir, dir) {
  let real = packDir;
  for (const part of path.relative(packDir, dir).split(path.sep)) {
    real = checkPath(packDir, path.join(real, part), true);
    if (!real) break;
  }
  return real;
}

// Submit at most eight native calls at a time, with no persistent cache.
// Canonical names are only one input to verification. All ancestor and
// file-type checks run again synchronously after the last native callback.
function preflight({ packDir, groups }) {
  if (typeof fs.realpath.native !== 'function') return null;
  const queue = [];
  for (const [dir, group] of groups) {
    if (group.paths.size < PARALLEL_PATHS) continue;
    try { if (checkParents(packDir, dir) !== dir) continue; }
    catch { continue; } // Defer ordered diagnostics to the usual verifier.
    const matches = group.canonical = new Map();
    for (const file of group.paths) queue.push({ file, matches });
  }
  if (!queue.length) return null;
  const realpath = promisify(fs.realpath.native);
  let next = 0;
  async function worker() {
    while (next < queue.length) {
      const { file, matches } = queue[next++];
      try { classifyLeaf(matches, packDir, file, await realpath(file)); }
      catch (error) { if (error.code !== 'ENOENT') matches.set(file, false); }
    }
  }
  return Promise.all(Array.from({ length: Math.min(queue.length, PARALLEL_PATHS) }, worker));
}

function resolveExistingAsset(packDir, file, parents, groups, budget) {
  // An escaped junction followed by a missing leaf is unsafe, not missing.
  const dir = path.dirname(file);
  if (dir === packDir) return checkPath(packDir, file, false);
  let parent = parents.get(dir);
  if (!parent) {
    let real = checkParents(packDir, dir);
    if (!real) return null;
    let matches = real === dir ? inspectLeaves(packDir, dir, groups.get(dir), budget) : null;
    if (matches) {
      // Enumeration can follow a directory swapped after the leaf lookups.
      // Confirm every ancestor again before trusting the combined result.
      real = checkParents(packDir, dir);
      if (!real) return null;
      if (real !== dir) matches = null;
    }
    parent = { real, matches };
    parents.set(dir, parent);
  }
  const match = parent.matches?.get(file);
  if (match === true) return file;
  if (match === false) throw new Error('Invalid asset path');
  const leaf = parent.real === dir ? file : path.join(parent.real, path.basename(file));
  return checkPath(packDir, leaf, false);
}

function existingAssetUrls(packDir, packManifest, options) {
  return verifyAssets(planAssets(packDir, packManifest, options));
}

function planAssets(packDir, packManifest, { onRejected, onMissing } = {}) {
  packDir = path.resolve(packDir);
  const urls = collectAssetPaths(packDir, packManifest, onRejected);
  const budget = { left: 4096 };
  const keys = Object.keys(urls);
  const groups = new Map();
  for (let i = 0; i < keys.length && i < budget.left; i++) {
    const file = urls[keys[i]];
    const dir = path.dirname(file);
    if (dir === packDir) continue;
    if (!groups.has(dir)) groups.set(dir, { paths: new Set(), canonical: null });
    groups.get(dir).paths.add(file);
  }
  return { packDir, packManifest, keys, urls, groups, budget, onRejected, onMissing };
}

function verifyAssets({ packDir, packManifest, keys, urls, groups, budget, onRejected, onMissing }) {
  const parents = new Map();
  const encode = createUrlEncoder();
  for (const key of keys) {
    const file = urls[key];
    const ext = path.extname(file).toLowerCase();
    const extensions = AUDIO.has(ext) ? AUDIO : animationExtensions(packManifest);
    try {
      const real = resolveExistingAsset(packDir, file, parents, groups, budget);
      if (!real) {
        delete urls[key];
        if (onMissing) {
          // A callback can change any file. Discard preflight data and finish
          // with per-entry validation so diagnostics never cause a rescan loop.
          parents.clear();
          groups.clear();
          onMissing(key);
        }
        continue;
      }
      if (extensions.has(real === file ? ext : path.extname(real).toLowerCase())) {
        urls[key] = encode(real);
        continue;
      }
    } catch {
      // Unresolvable links and other filesystem errors are unsafe.
    }
    delete urls[key];
    if (onRejected) {
      parents.clear();
      groups.clear();
      onRejected(key);
    }
  }
  return urls;
}

module.exports = {
  caseInsensitivePackIds, samePackId,
  isRecord, isPackId, isDrinkId, resolvePackAssetUrl, collectPackAssetUrls, existingAssetUrls,
  validateAndNormalizeManifest, listValidPacks, loadPack, loadPackAsync,
};
