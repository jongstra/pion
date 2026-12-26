// Only install.sh's disposable tree. Keep the checkout and npm cache intact.
import { lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const stage = process.argv[2];
if (!stage || !/\.new\.[a-zA-Z0-9]{8}$/.test(basename(stage)) || !lstatSync(stage).isDirectory()) {
  throw new Error('Expected the temporary installation directory.');
}
const modules = join(stage, 'node_modules');
if (!lstatSync(modules).isDirectory()) throw new Error('Expected a local dependency directory.');

// Only work on regular files reached without descending through links.
const files = new Set();
/** @param {string} dir */
function collect(dir) {
  for (const entry of readdirSync(join(modules, dir), { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) collect(file);
    else if (entry.isFile()) files.add(file);
  }
}
collect('');

const pi = '@earendil-works/pi-coding-agent';
const dist = pi + '/dist';
const bundle = dist + '/bundle';
// Keep npm's bin, its compile-cache bootstrap, the RPC export and the
// alternate index. Forward to the modular files already used by Pion.
// The preload still requires the exact dist/cli.js entry point.
const chunks = [...files].filter(file => file.startsWith(bundle + '/chunks/') && file.endsWith('.js'));
if (chunks.length) {
  const entries = [
    ['cli-runtime.js', 'cli.js'],
    ['rpc-entry.js', 'rpc-entry.js'],
    ['index.js', 'index.js'],
  ];
  const required = [pi + '/package.json', bundle + '/cli.js',
    ...entries.flatMap(([from, to]) => [bundle + '/' + from, dist + '/' + to])];
  if (!required.every(file => files.has(file)) ||
      JSON.parse(readFileSync(join(modules, pi, 'package.json'), 'utf8')).version !== '1.11.0') {
    throw new Error('Review the pinned Pi entry points before trimming the bundle.');
  }
  for (const [from, to] of entries) {
    const file = join(modules, bundle, from);
    const statement = from === 'index.js' ? 'export * from' : 'import';
    const mode = lstatSync(file).mode & 0o777;
    unlinkSync(file);
    writeFileSync(file, `#!/usr/bin/env node\n// Pion uses Pi's modular distribution.\n${statement} '../${to}';\n`, { flag: 'wx', mode });
  }
  for (const file of chunks) unlinkSync(join(modules, file));
}

// Pi's quickstart and usage guide still use interactive-mode.png.
const omit = new Set([
  ...['exy', 'tree-view', 'doom-extension'].map(image => `${pi}/docs/images/${image}.png`),
  ...['arm64', 'x64'].map(arch => `@anthropic-ai/sandbox-runtime/vendor/srt-win/${arch}/srt-win.exe`),
  'node-forge/dist/forge.min.js', 'node-forge/dist/forge.all.min.js', // browser builds
]);
const compiledRoots = new Map([
  ['openai', ''], ['@anthropic-ai/sdk', ''], ['lovely-mermaid', 'dist/'],
  ['lru-cache', 'dist/esm/'], ['minimatch', 'dist/esm/'],
]);
for (const file of files) {
  if (omit.has(file) || /(?:\.d\.[cm]?ts(?:\.map)?|\.[cm]?js\.map|\.tsbuildinfo)$/.test(file) ||
      /^zod\/src\/.+\/tests\/.+\.ts$/.test(file)) {
    unlinkSync(join(modules, file));
    continue;
  }
  // Keep TypeScript unless the corresponding compiled module is present.
  const source = /^(.+?)\/src\/(.+\.[cm]?)ts$/.exec(file);
  if (!source) continue;
  const [, pkg, name] = source, target = compiledRoots.get(pkg);
  if (target !== undefined && files.has(`${pkg}/${target}${name}js`)) unlinkSync(join(modules, file));
}
