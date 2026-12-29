// Compare the Linux candidate filter with a full walk of the same tree.
// Check every result. Timings are observations, never a CI threshold.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_FILE_NAMES } from '../lib/guard.mjs';
import { expandWriteDenies } from '../lib/secret-files.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-scan-bench-')));
try {
  const targets = ['.env', '.env.local', 'app.pem', 'app.key', 'app.p12', 'id_rsa', 'id_ed25519'];
  const expected = targets.flatMap(name => [join(root, name), join(root, '.hidden', name)]).sort();
  mkdirSync(join(root, '.hidden'));
  for (const file of expected) writeFileSync(file, '');
  for (let i = 0; i < 100; i++) {
    const dir = join(root, 'packages', 'module-' + i, 'dist');
    mkdirSync(dir, { recursive: true });
    for (let j = 0; j < 400; j++) writeFileSync(join(dir, 'module-' + j + '.js'), '');
  }
  const defaults = SECRET_FILE_NAMES.map(name => join(root, '**', name));
  // An extra rule already covered by .env.* requires the generic walk.
  const full = [...defaults, join(root, '**/.env.local')];
  /** @param {string[]} patterns */
  function run(patterns) {
    const start = performance.now();
    const found = expandWriteDenies(patterns, { onNotice: message => assert.fail(message) });
    const ms = performance.now() - start;
    assert.deepEqual(found.sort(), expected);
    return ms;
  }
  run(full);
  run(defaults);
  const all = [], filtered = [];
  for (let i = 0; i < 7; i++) {
    if (i % 2 === 0) all.push(run(full));
    filtered.push(run(defaults));
    if (i % 2 !== 0) all.push(run(full));
  }
  const median = (/** @type {number[]} */ times) => times.sort((a, b) => a - b)[3].toFixed(1);
  console.log('Linux scan on %s, 40,000 ordinary files, %d protected. Median of seven runs in ms, full %s, filtered %s.',
    process.platform, expected.length, median(all), median(filtered));
} finally {
  rmSync(root, { recursive: true, force: true });
}
