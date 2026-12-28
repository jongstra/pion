// Only install.sh's disposable tree. Keep the checkout and npm cache intact.
import { lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bundleTypeBox } from './bundle-typebox.mjs';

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

// Never write through a link, including a hard link outside the stage.
/** @param {string} name @param {string} source */
function replaceEntry(name, source) {
  if (!files.has(name)) throw new Error(`Missing regular entry point: ${name}`);
  const file = join(modules, name);
  const mode = lstatSync(file).mode & 0o777;
  unlinkSync(file);
  writeFileSync(file, source, { flag: 'wx', mode });
}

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
      JSON.parse(readFileSync(join(modules, pi, 'package.json'), 'utf8')).version !== '1.12.0') {
    throw new Error('Review the pinned Pi entry points before trimming the bundle.');
  }
  for (const [from, to] of entries) {
    const statement = from === 'index.js' ? 'export * from' : 'import';
    replaceEntry(bundle + '/' + from, `#!/usr/bin/env node\n// Pion uses Pi's modular distribution.\n${statement} '../${to}';\n`);
  }
  for (const file of chunks) unlinkSync(join(modules, file));
}

// Pion always runs in Node. Keep both Node formats, ./web and the explicit
// subpaths intact. The SDK's generic fallbacks expose the same names.
const google = '@google/genai';
if (files.has(google + '/package.json')) {
  const sdk = JSON.parse(readFileSync(join(modules, google, 'package.json'), 'utf8'));
  const entry = sdk.exports?.['.'], dir = google + '/dist/';
  if (sdk.version === '3.6.1' && entry?.node?.import === './dist/node/index.mjs' && entry.node.require === './dist/node/index.cjs' &&
      ['index.mjs', 'index.cjs', 'node/index.mjs', 'node/index.cjs'].every(name => files.has(dir + name))) {
    const notice = '// Copyright 2025 Google LLC, Apache-2.0. Pion forwards this fallback to the Node build.\n';
    replaceEntry(dir + 'index.mjs', notice + "export * from './node/index.mjs';\n");
    replaceEntry(dir + 'index.cjs', notice + "module.exports = require('./node/index.cjs');\n");
  }
}

// Pi's quickstart and usage guide still use interactive-mode.png.
const omit = new Set([
  ...['exy', 'tree-view', 'doom-extension'].map(image => `${pi}/docs/images/${image}.png`),
  ...['arm64', 'x64'].map(arch => `@anthropic-ai/sandbox-runtime/vendor/srt-win/${arch}/srt-win.exe`),
  'node-forge/dist/forge.min.js', 'node-forge/dist/forge.all.min.js', // browser builds
  'openai/CHANGELOG.md', '@anthropic-ai/sdk/CHANGELOG.md', // Pi uses its own changelog
]);
// This installation runs locally. Linux and WSL need the seccomp helpers.
if (process.platform === 'darwin') {
  for (const arch of ['arm64', 'x64']) omit.add(`@anthropic-ai/sandbox-runtime/vendor/seccomp/${arch}/apply-seccomp`);
}
// protobufjs uses src/ for all three Node entry points. dist/ is for script tags.
if (['index.js', 'light.js', 'minimal.js', 'src/index.js', 'src/index-light.js', 'src/index-minimal.js']
    .every(name => files.has('protobufjs/' + name))) {
  for (const dir of ['', 'light/', 'minimal/']) {
    for (const file of ['protobuf.js', 'protobuf.min.js']) omit.add('protobufjs/dist/' + dir + file);
  }
}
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

if (lstatSync(join(modules, 'typebox'), { throwIfNoEntry: false })) {
  if (!files.has('typebox/package.json')) throw new Error('Missing regular TypeBox manifest.');
  await bundleTypeBox(stage, files);
}
