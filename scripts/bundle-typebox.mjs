import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';

/** TypeBox pulls in hundreds of tiny ESM files before the editor can open.
 * Preserve every public entry point and share their internals. Install the
 * portable build tool only in the disposable stage, with its own lockfile.
 * @param {string} stage @param {Set<string>} files regular files from stage-runtime */
export async function bundleTypeBox(stage, files) {
  const modules = resolve(stage, 'node_modules'), dir = join(modules, 'typebox');
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (pkg.version !== '1.3.27' || !files.has('typebox/license') || Object.keys(pkg.exports).length !== 9) {
    throw new Error('Review the pinned TypeBox exports and license before bundling.');
  }
  const input = Object.fromEntries(Object.keys(pkg.exports).map(key => {
    const name = key === '.' ? 'index' : key.slice(2) + '/index';
    const entry = './build/' + name + '.mjs';
    if (!/^(?:[a-z]+\/)?index$/.test(name) || pkg.exports[key].import !== entry || pkg.exports[key].default !== entry ||
        !files.has('typebox/' + entry.slice(2))) throw new Error('Unexpected TypeBox entry point.');
    return [name, join(dir, entry)];
  }));
  const build = mkdtempSync(join(stage, '.typebox-'));
  for (const file of ['package.json', 'package-lock.json']) {
    copyFileSync(new URL('./typebox/' + file, import.meta.url), join(build, file));
  }
  execFileSync('npm', ['ci', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', '--loglevel=error',
    ...(process.env.PION_REGISTRY ? ['--registry', process.env.PION_REGISTRY] : [])], { cwd: build, stdio: 'inherit' });
  const { rollup } = createRequire(resolve(build, 'package.json'))('@rollup/wasm-node');
  const bundle = await rollup({
    input, treeshake: false, preserveEntrySignatures: 'strict',
    onwarn(/** @type {{code: string, message: string}} */ warning) {
      // The pinned schema engine is recursive. Its emitted class helper
      // guards top-level `this`, which is already undefined in ESM.
      if (!['CIRCULAR_DEPENDENCY', 'THIS_IS_UNDEFINED'].includes(warning.code)) throw new Error(warning.message);
    },
    plugins: [{
      name: 'staged-typebox',
      resolveId(/** @type {string} */ source, /** @type {string | undefined} */ importer) {
        const path = resolve(importer ? dirname(importer) : dir, source);
        const file = relative(modules, path);
        if (!file.startsWith('typebox/build/') || !file.endsWith('.mjs') || !files.has(file)) {
          throw new Error('Missing or linked TypeBox module.');
        }
        return path;
      },
    }],
  });
  const output = join(build, 'output');
  try {
    await bundle.write({ dir: output, format: 'es', entryFileNames: '[name].mjs', chunkFileNames: 'shared/[name]-[hash].mjs' });
  } finally { await bundle.close(); }
  renameSync(join(dir, 'build'), join(build, 'original'));
  renameSync(output, join(dir, 'build'));
  rmSync(build, { recursive: true });
}
