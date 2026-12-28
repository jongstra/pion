// Check what install.sh ships, including the entry points that npm's bin
// links and Pi's public RPC export still resolve to. No account or model.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PI_PACKAGE } from '../lib/extension-check.mjs';

if (!process.argv[2]) throw new Error('Pass the installed runtime directory.');
const root = resolve(process.argv[2]);
assert.equal(readFileSync(join(root, '.pion-runtime'), 'utf8').trim(), 'pion-runtime-v1');
let bytes = 0, files = 0, cacheBytes = 0;
for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const path = join(file.parentPath, file.name), size = statSync(path).size;
  if (path.startsWith(join(root, '.compile-cache') + '/')) { cacheBytes += size; continue; }
  bytes += size;
  files++;
}
const lock = JSON.parse(readFileSync(join(root, 'node_modules/.package-lock.json'), 'utf8'));
const packages = Object.keys(lock.packages).length;
console.log(`Pion installation weighs ${(bytes / 2 ** 20).toFixed(2)} MiB (${bytes} bytes, ${files} files, ${packages} packages).`);
if (cacheBytes) console.log(`Local Node bytecode uses another ${(cacheBytes / 2 ** 20).toFixed(2)} MiB.`);
assert.ok(bytes <= 52 * 2 ** 20, 'Review runtime growth beyond 52 MiB');
assert.ok(packages <= 130, 'Review the installed dependency tree beyond 130 packages');
for (const arch of ['arm64', 'x64']) {
  const helper = join(root, 'node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp', arch, 'apply-seccomp');
  if (process.platform === 'darwin') assert.ok(!existsSync(helper), 'macOS needs no seccomp binary');
  else assert.ok(statSync(helper).mode & 0o111, `Missing executable seccomp helper for ${arch}`);
}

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

const installed = createRequire(join(root, 'package.json'));
const typebox = join(root, 'node_modules/typebox');
const exports = JSON.parse(readFileSync(join(typebox, 'package.json'), 'utf8')).exports;
assert.equal(Object.keys(exports).length, 9);
for (const key of Object.keys(exports)) {
  const spec = 'typebox' + key.slice(1);
  const [before, after] = await Promise.all([import(spec), import(pathToFileURL(installed.resolve(spec)).href)]);
  assert.deepEqual(Object.keys(after), Object.keys(before), spec);
  for (const name of Object.keys(before)) assert.equal(typeof after[name], typeof before[name], spec + ' ' + name);
}
const { Type } = installed('typebox');
assert.equal(Type.Object, installed('typebox/type').Object);
const schema = Type.Object({ value: Type.Integer() });
const validator = installed('typebox/compile').Compile(schema);
for (const value of [42, '42', 1.5, null]) {
  assert.equal(validator.Check({ value }), value === 42);
  assert.equal(installed('typebox/value').Value.Check(schema, { value }), value === 42);
}
const chunks = readdirSync(join(typebox, 'build'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.mjs'));
assert.ok(chunks.length <= 20, 'TypeBox must be bundled');
assert.match(readFileSync(join(typebox, 'license'), 'utf8'), /MIT License/);
assert.ok(!readdirSync(root).some(name => name.startsWith('.typebox-')));
assert.ok(!existsSync(join(root, 'node_modules/@rollup/wasm-node')));
console.log(`Installed TypeBox: all exports, shared types and validation verified (${chunks.length} modules).`);

const sdk = join(root, 'node_modules/@google/genai/dist');
const [generic, node, web] = await Promise.all(['index.mjs', 'node/index.mjs', 'web/index.mjs'].map(file => import(join(sdk, file))));
const original = resolve(import.meta.dirname, '../node_modules/@google/genai/dist');
assert.deepEqual(Object.keys(generic), Object.keys(await import(join(original, 'index.mjs'))));
assert.deepEqual(Object.keys(installed(join(sdk, 'index.cjs'))).sort(), Object.keys(installed(join(original, 'index.cjs'))).sort());
assert.deepEqual(Object.keys(generic), Object.keys(node));
assert.equal(generic.GoogleGenAI, node.GoogleGenAI);
assert.equal(typeof web.GoogleGenAI, 'function');
assert.equal(installed(join(sdk, 'index.cjs')), installed('@google/genai'));
for (const name of ['', 'light', 'minimal']) {
  const protobuf = installed(name ? 'protobufjs/' + name : 'protobufjs');
  const bytes = protobuf.Writer.create().uint32(42).finish();
  assert.equal(protobuf.Reader.create(bytes).uint32(), 42);
  assert.ok(!existsSync(join(root, 'node_modules/protobufjs/dist', name, 'protobuf.js')));
}
console.log('Installed Google SDK and protobuf entry points verified.');
