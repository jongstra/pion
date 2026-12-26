// Check what install.sh ships, including the entry points that npm's bin
// links and Pi's public RPC export still resolve to. No account or model.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PI_PACKAGE } from '../lib/extension-check.mjs';

if (!process.argv[2]) throw new Error('Pass the installed runtime directory.');
const root = resolve(process.argv[2]);
assert.equal(readFileSync(join(root, '.pion-runtime'), 'utf8').trim(), 'pion-runtime-v1');
let bytes = 0, files = 0;
for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  bytes += statSync(join(file.parentPath, file.name)).size;
  files++;
}
const lock = JSON.parse(readFileSync(join(root, 'node_modules/.package-lock.json'), 'utf8'));
const packages = Object.keys(lock.packages).length;
console.log(`Pion installation weighs ${(bytes / 2 ** 20).toFixed(2)} MiB (${bytes} bytes, ${files} files, ${packages} packages).`);
assert.ok(bytes <= 56 * 2 ** 20, 'Review runtime growth beyond 56 MiB');
assert.ok(packages <= 130, 'Review the installed dependency tree beyond 130 packages');

const pi = join(root, PI_PACKAGE);
const { version } = JSON.parse(readFileSync(join(pi, 'package.json'), 'utf8'));
const env = { ...process.env, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', NODE_DISABLE_COMPILE_CACHE: '1' };
for (const command of [join(root, 'node_modules/.bin/pi'), join(pi, 'dist/bundle/rpc-entry.js')]) {
  const result = spawnSync(command, ['--version'], { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(result.stdout.trim(), version);
  const guarded = spawnSync(process.execPath, ['--import', './lib/runtime.mjs', command, '--version'],
    { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  assert.notEqual(guarded.status, 0);
  assert.match(guarded.stderr, /must start from its modular entry/);
}
const [api, alternate] = await Promise.all([import(join(pi, 'dist/index.js')), import(join(pi, 'dist/bundle/index.js'))]);
assert.deepEqual(Object.keys(alternate), Object.keys(api));
assert.equal(alternate.ModelRuntime, api.ModelRuntime);
assert.deepEqual(readdirSync(join(pi, 'dist/bundle/chunks')).filter(file => file.endsWith('.js')), []);
console.log('Installed Pi CLI, RPC and modular API verified.');
