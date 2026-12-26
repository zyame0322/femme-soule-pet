import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadPackAsync } from '../src/main/pack-inspection.js';

const packsRoot = fileURLToPath(new URL('../pet-packs', import.meta.url));

async function validatePack(id, strict) {
  const result = { id, ok: false, rendererType: null, available: 0, missing: [], errors: [], warnings: [] };
  try {
    const pack = await loadPackAsync(packsRoot, id, {
      onRejected: file => result.errors.push('Invalid media path, extension or file type: ' + file),
      onMissing: file => result.missing.push(file),
    });
    if (!pack) {
      if (!result.errors.length) result.errors.push('Missing pack, unsafe path or invalid pack.json');
      return result;
    }
    result.rendererType = pack.packManifest.rendererType;
    result.available = Object.keys(pack.resolvedAssetUrls).length;
    if (result.missing.length) {
      const messages = strict ? result.errors : result.warnings;
      messages.push('Missing local media files: ' + result.missing.length);
    }
  } catch (error) {
    result.errors.push('Cannot read pack.json: ' + error.message);
  }
  result.ok = result.errors.length === 0;
  return result;
}

try {
  const { values } = parseArgs({ options: {
    pack: { type: 'string' }, 'strict-assets': { type: 'boolean' }, json: { type: 'boolean' },
  } });
  // Include invalid packs too. The tray deliberately filters them out.
  const ids = values.pack !== undefined ? [values.pack] : readdirSync(packsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  const packs = [];
  for (const id of ids) packs.push(await validatePack(id, values['strict-assets']));
  const ok = packs.every(pack => pack.ok);
  if (values.json) {
    console.log(JSON.stringify({ ok, packs }));
  } else {
    for (const pack of packs) {
      console.log(`[${pack.ok ? 'OK' : 'FAIL'}] ${pack.id} (${pack.rendererType ?? 'unknown'}, ${pack.available} available)`);
      for (const error of pack.errors) console.error('  ERROR ' + error);
      for (const warning of pack.warnings) console.warn('  WARN ' + warning);
      for (const file of pack.missing) console.warn('    ' + file);
    }
  }
  if (!ok) process.exitCode = 1;
} catch (error) {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, packs: [], errors: [error.message] }));
  else console.error(error.message);
  process.exitCode = 1;
}
