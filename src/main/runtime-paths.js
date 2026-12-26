'use strict';

const path = require('node:path');

// Apply the same Windows filename rules to system paths, portable roots and
// pack references, including when a pack is validated on another OS.
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
function isWindowsPathSegment(name) {
  return typeof name === 'string' && Boolean(name.trim())
    && !/[\\/:*?"<>|\p{Cc}]|[. ]$/u.test(name) && !deviceName.test(name);
}

function usablePortableDir(dir, fs) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  // Require a drive or a full UNC share on Windows. Check the original segments
  // before normalization so device prefixes, traversal and alternate streams fail.
  if (process.platform === 'win32' && path.parse(dir).root.length === 1) return false;
  if (!dir.replace(/^[a-z]:/i, '').split(/[\\/]/).every(part => !part || isWindowsPathSegment(part))) return false;
  try {
    return fs.statSync(path.resolve(dir)).isDirectory();
  } catch (error) {
    // A missing directory may be created on the first save.
    return error.code === 'ENOENT';
  }
}

function resolveRuntimePaths({
  app, env = process.env, argv = process.argv, repoRoot, resourcesPath = process.resourcesPath, fs = require('node:fs'),
}) {
  const packaged = app?.isPackaged === true;
  const userDataDir = app?.getPath?.('userData') || path.join(repoRoot, 'user-data');
  const resources = packaged ? resourcesPath : repoRoot;
  let writableRoot = repoRoot;
  if (packaged) {
    const portable = env.PORTABLE_EXECUTABLE_DIR;
    writableRoot = usablePortableDir(portable, fs) ? portable : userDataDir;
  }
  const primaryPacksRoot = path.join(writableRoot, 'pet-packs');
  const bundledPacksRoot = path.join(resources, 'pet-packs');
  const packsRoots = [primaryPacksRoot];
  if (path.relative(primaryPacksRoot, bundledPacksRoot)) packsRoots.push(bundledPacksRoot);
  return {
    appRoot: repoRoot,
    isDevMode: argv.includes('--dev') || (!packaged && env.FEMME_PET_DEV === '1'),
    defaultConfigPath: path.join(resources, 'config', 'default.config.jsonc'),
    localConfigPath: path.join(writableRoot, 'config', 'local.config.jsonc'),
    packsRoots, primaryPacksRoot,
    assetsDir: path.join(resources, 'assets'),
    userDataDir,
  };
}

module.exports = { resolveRuntimePaths, isWindowsPathSegment };
