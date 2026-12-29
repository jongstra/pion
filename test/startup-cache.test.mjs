import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempFolder } from './home-fixture.mjs';
import { baseProfile } from '../lib/profiles.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';

// Node enables the cache for the lifetime of one process. Test both outcomes
// in new processes even when the test runner has its own cache settings.
const helper = new URL('../lib/extension-check.mjs', import.meta.url);
const source = `
  import { getCompileCacheDir } from 'node:module';
  import { enableStartupCache } from ${JSON.stringify(helper.href)};
  const before = process.env.NODE_COMPILE_CACHE;
  const options = { create: process.argv[2] !== 'reuse' };
  enableStartupCache(process.argv[1], options);
  enableStartupCache(process.argv[1], options);
  if (process.env.NODE_COMPILE_CACHE !== before) throw new Error('inherited cache changed');
  console.log(getCompileCacheDir() ?? '');`;
/** @param {string} root @param {Record<string, string>} [settings] */
function cacheFor(root, settings = {}, mode = 'create') {
  const env = { ...process.env };
  delete env.NODE_DISABLE_COMPILE_CACHE;
  delete env.NODE_COMPILE_CACHE;
  return execFileSync(process.execPath, ['--input-type=module', '-e', source, root, mode],
    { env: { ...env, ...settings }, encoding: 'utf8' }).trim();
}

test('a writable project cannot replace bytecode in its Pion runtime', () => {
  const runtime = dirname(import.meta.dirname);
  const path = join(runtime, '.compile-cache', 'version', 'entry');
  for (const mode of /** @type {const} */ (['closed', 'restricted', 'open'])) {
    const { filesystem } = baseProfile(mode);
    assert.ok(filesystem.denyWrite.includes(runtime));
    assert.ok(matchesDeniedPath(path, runtime, filesystem.denyWrite));
  }
});

test('interactive bytecode is private to the installed runtime and respects Node settings', () => {
  const root = realpathSync(tempFolder('pion-private-'));
  const marker = join(root, '.pion-runtime'), cache = join(root, '.compile-cache');
  assert.equal(cacheFor(root), '', 'no cache in a checkout');
  writeFileSync(marker, 'unrecognized');
  assert.equal(cacheFor(root), '');
  writeFileSync(marker, 'pion-runtime-v1\n');
  assert.equal(cacheFor(root, { NODE_DISABLE_COMPILE_CACHE: '1' }), '');
  const other = join(root, 'user-cache');
  assert.ok(cacheFor(root, { NODE_COMPILE_CACHE: other }).startsWith(other));
  assert.ok(!existsSync(cache));
  chmodSync(root, 0o755);
  assert.equal(cacheFor(root), '');
  chmodSync(root, 0o700);
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  assert.equal(cacheFor(alias + '/'), '');
  symlinkSync(other, cache);
  assert.equal(cacheFor(root), '');
  assert.equal(cacheFor(root, {}, 'reuse'), '');
  rmSync(cache);
  mkdirSync(cache);
  chmodSync(cache, 0o755);
  assert.equal(cacheFor(root), '');
  assert.equal(cacheFor(root, {}, 'reuse'), '');
  rmSync(cache, { recursive: true });
  assert.equal(cacheFor(root, {}, 'reuse'), '');
  assert.ok(!existsSync(cache), 'a print-only install stays cold');
  const dir = cacheFor(root);
  assert.ok(dir.startsWith(cache + '/') || dir === cache, dir);
  assert.equal(statSync(cache).mode & 0o777, 0o700);
  assert.equal(cacheFor(root), dir, 'the same Node release reuses its own directory');
  assert.equal(cacheFor(root, {}, 'reuse'), dir, 'print can reuse an interactive cache');
  assert.equal(cacheFor(root, { NODE_DISABLE_COMPILE_CACHE: '1' }, 'reuse'), '');
  assert.ok(cacheFor(root, { NODE_COMPILE_CACHE: other }, 'reuse').startsWith(other));
});
