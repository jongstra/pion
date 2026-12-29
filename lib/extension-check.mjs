import { lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire, enableCompileCache, getCompileCacheDir } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared with --version and doctor. Resolving paths must not load pi.
export const PI_PACKAGE = 'node_modules/@earendil-works/pi-coding-agent';
export const PI_CLI = `${PI_PACKAGE}/dist/cli.js`;

// Keep bytecode inside the install, which the command sandbox protects
// against writes. Replacing the install also removes every old Node cache.
// Never change an inherited preference or pass a cache path to subprocesses.
export function enableStartupCache(root = fileURLToPath(new URL('../', import.meta.url)), { create = true } = {}) {
  if (process.env.NODE_DISABLE_COMPILE_CACHE || process.env.NODE_COMPILE_CACHE || getCompileCacheDir()) return;
  const privateDir = (/** @type {string} */ dir) => {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    return info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077);
  };
  try {
    root = resolve(root); // Drop a trailing slash before lstat checks the root itself.
    const marker = join(root, '.pion-runtime');
    if (!privateDir(root) || !lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
        readFileSync(marker, 'utf8').trim() !== 'pion-runtime-v1') return;
    const dir = join(root, '.compile-cache');
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    if (privateDir(dir)) enableCompileCache(dir);
  } catch { /* Read-only installs and simultaneous first launches can run cold. */ }
}

// pi can silently skip a missing extension. In particular, without files.ts
// the built-in read, edit and write tools would open files on the host.
// Check the staged installation and check again each time Pion starts.
export function checkExtensionManifest() {
  const root = new URL('../', import.meta.url);
  const { pi, dependencies } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const order = pi?.extensions;
  for (const name of ['provider', 'mode', 'search', 'files', 'guard', 'read-guard', 'write-guard', 'sandbox']) {
    const path = `./extensions/${name}.ts`;
    if (!Array.isArray(order) || !order.includes(path) || !statSync(new URL(path, root), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Pion: mandatory extension ${name} is missing; repair the installation.`);
    }
  }
  if (order.indexOf('./extensions/read-guard.ts') > order.indexOf('./extensions/write-guard.ts') ||
      order.indexOf('./extensions/sandbox.ts') !== order.length - 1) {
    throw new Error('Pion: mandatory extension order is invalid; repair the installation.');
  }
  // The model picker and Pion's authorization check must interpret the same globs.
  const pion = createRequire(import.meta.url);
  const resolver = createRequire(new URL(`${PI_PACKAGE}/dist/core/model-resolver.js`, root));
  if (pion.resolve('minimatch/package.json') !== resolver.resolve('minimatch/package.json') ||
      pion('minimatch/package.json').version !== dependencies?.minimatch) {
    throw new Error('Pion: pi and Pion must share the pinned minimatch version. Run npm ci or reinstall Pion.');
  }
}
