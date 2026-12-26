import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
let checked = 0;
let failures = 0;

function checkDirectory(dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      checkDirectory(file);
    } else if (entry.isFile() && /\.m?js$/i.test(entry.name)) {
      checked++;
      const result = spawnSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
      if (result.status !== 0) {
        failures++;
        console.error(file, result.error?.message ?? 'syntax check failed');
      }
    }
  }
}

for (const dir of ['src', 'tests', 'scripts']) checkDirectory(dir);
console.log(`Checked ${checked} JavaScript files, ${failures} failures.`);
if (failures) process.exitCode = 1;
