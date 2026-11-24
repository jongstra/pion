// The write guard compares a file with what the model saw of it. That read
// happens on the host, for a path the model chose: it may never wait, follow a
// link, or take in more than the model supplied.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRealFile } from '../lib/paths.mjs';

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pion-write-guard-')));
after(() => rmSync(cwd, { recursive: true, force: true }));
const { default: guard } = await import('../extensions/write-guard.ts');
/** @type {Record<string, (event: any, ctx: any) => Promise<any>>} */
const on = {};
guard(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {any} */ handler) => { on[name] = handler; } }));
const ctx = { cwd };
const result = (/** @type {string} */ toolName, /** @type {object} */ input, text = '') => on.tool_result({ toolName, input, isError: false, content: [{ type: 'text', text }] }, ctx);
const blocked = async (/** @type {string} */ path) => (await on.tool_call({ toolName: 'write', input: { path } }, ctx))?.block === true;

test('a file may be replaced after a full read of its current version, or after an own write', async () => {
  const path = join(cwd, 'a.txt');
  assert.equal(await blocked(path), false, 'a new file');
  writeFileSync(path, 'één\n');
  assert.equal(await blocked(path), true, 'unseen');
  await result('read', { path }, 'één\n');
  assert.equal(await blocked(path), false);
  writeFileSync(path, 'een!\n');
  assert.equal(await blocked(path), true, 'changed since');
  writeFileSync(path, 'mine');
  await result('write', { path, content: 'mine' });
  assert.equal(await blocked(path), false);
  writeFileSync(path, 'MINE');
  assert.equal(await blocked(path), true, 'same size, other content');
  writeFileSync(path, 'shown in part');
  await result('read', { path }, 'shown');
  assert.equal(await blocked(path), true);
});

test('an empty file that was read may be replaced', async () => {
  const path = join(cwd, 'empty.txt');
  writeFileSync(path, '');
  await result('read', { path }, '');
  assert.equal(await blocked(path), false);
});

test('a pipe put in the place of a seen file blocks the write, not Pion', () => {
  // In a process of its own: a hang here cannot be timed out from within.
  const script = `const { default: guard } = await import(${JSON.stringify(fileURLToPath(new URL('../extensions/write-guard.ts', import.meta.url)))});
    const { mkdtempSync, realpathSync, writeFileSync, rmSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const on = {}; guard({ on: (n, f) => { on[n] = f; } });
    const path = process.argv[1] + '/pipe', ctx = { cwd: process.argv[1] };
    const shown = () => on.tool_result({ toolName: 'read', input: { path }, isError: false, content: [{ type: 'text', text: 'x' }] }, ctx);
    writeFileSync(path, 'x'); await shown(); rmSync(path); execFileSync('mkfifo', [path]);
    const first = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
    await shown(); await on.tool_result({ toolName: 'write', input: { path, content: 'x' }, isError: false, content: [] }, ctx);
    const second = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
    console.log(first?.block, second?.block);`;
  const dir = join(cwd, 'own'); mkdirSync(dir);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.stdout.trim(), 'true true', run.stderr);
});

test('readRealFile: exact size or limit, regular files only, no links', () => {
  const path = join(cwd, 'file');
  writeFileSync(path, 'abc');
  assert.equal(readRealFile(path, { size: 3 })?.toString(), 'abc');
  assert.equal(readRealFile(path, { size: 4 }), undefined);
  assert.equal(readRealFile(path, { max: 3 })?.toString(), 'abc');
  assert.throws(() => readRealFile(path, { max: 2 }), /larger than/);
  truncateSync(path, 200 * 1024 * 1024);
  assert.equal(readRealFile(path, { size: 3 }), undefined);
  rmSync(path);
  symlinkSync('nowhere', path);
  assert.throws(() => readRealFile(path, { max: 10 }));
  rmSync(path);
  execFileSync('mkfifo', [path]);
  assert.throws(() => readRealFile(path, { max: 10 }), /not a regular file/);
  assert.throws(() => readRealFile('/dev/zero', { max: 10 }), /not a regular file/);
});
