// A cache folder is a write grant like any other, but a shell command cannot
// ask for one while it runs. Pion reads the refusal from the command's output
// and offers the grant for that one folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockedCacheWrite, prepareCacheFolder } from '../lib/cache-offer.mjs';

const mac = '/Users/dev', linux = '/home/dev';
/** @param {string} output @param {string} [home] @param {NodeJS.Platform} [platform] @param {(path: string) => 'directory'|'file'|undefined} [kindOf] */
const folder = (output, home = mac, platform = 'darwin', kindOf = () => undefined) =>
  blockedCacheWrite(output, home, platform, kindOf)?.folder;

test('the cache folder is read from a permission error, whatever the tool', () => {
  for (const [output, home, platform, expected] of /** @type {[string, string, NodeJS.Platform, string][]} */ ([
    ['error: failed to create directory `/Users/dev/.cache/uv`: Operation not permitted (os error 1)', mac, 'darwin', '/Users/dev/.cache/uv'],
    ['  File "<frozen os>", line 236, in makedirs\nPermissionError: [Errno 1] Operation not permitted: \'/Users/dev/.cache/outlines\'', mac, 'darwin', '/Users/dev/.cache/outlines'],
    ["Error: EACCES: permission denied, mkdir '/Users/dev/.cache/node-gyp'", mac, 'darwin', '/Users/dev/.cache/node-gyp'],
    ["PermissionError: [Errno 13] Permission denied: '/Users/dev/Library/Caches/pip/http-v2'", mac, 'darwin', '/Users/dev/Library/Caches/pip'],
    ["OSError: [Errno 30] Read-only file system: '/home/dev/.cache/huggingface/hub/models--x/blobs'", linux, 'linux', '/home/dev/.cache/huggingface'],
    ["mkdir: cannot create directory '/home/dev/.cache/pre-commit': Read-only file system", linux, 'linux', '/home/dev/.cache/pre-commit'],
    ['zig: unable to create ~/.cache/zig/o/abc: permission denied', linux, 'linux', '/home/dev/.cache/zig'],
  ])) {
    assert.equal(folder(output, home, platform), expected, output);
  }
});

test('the refusal may be on the line beside the path', () => {
  assert.equal(folder('error: could not prepare the cache\n  path: /Users/dev/.cache/ms-playwright/chromium\n  cause: Operation not permitted'),
    '/Users/dev/.cache/ms-playwright');
  assert.equal(folder('Operation not permitted\n\n\nlater: /Users/dev/.cache/uv/x'), undefined, 'three lines apart is unrelated');
});

test('the full path that failed comes along, for the deny-list check', () => {
  const found = blockedCacheWrite("OSError: [Errno 30] Read-only file system: '/home/dev/.cache/huggingface/hub/models--x/blobs'", linux, 'linux', () => undefined);
  assert.deepEqual(found, { folder: '/home/dev/.cache/huggingface', path: '/home/dev/.cache/huggingface/hub/models--x/blobs' });
});

test('no offer without a refusal, for other folders, or for the cache root itself', () => {
  for (const output of [
    'Using cache at /Users/dev/.cache/uv',
    'ls: /Users/dev/.ssh: Operation not permitted',
    'mkdir: /Users/dev/.cache: Operation not permitted',
    "PermissionError: [Errno 13] Permission denied: '/Users/dev/.cache/../.ssh/authorized_keys'",
    "PermissionError: [Errno 13] Permission denied: '/Users/dev/.cachefoo/x'",
    '',
  ]) {
    assert.equal(folder(output), undefined, output);
  }
  // ~/Library/Caches is a cache root on macOS only.
  assert.equal(folder("Permission denied: '/home/dev/Library/Caches/pip/x'", linux, 'linux'), undefined);
});

// Files directly in the cache folder are what a shell loads when it starts
// (a prompt file, a completion dump). Only a folder is offered, and only when
// the output leaves no doubt that it is one.
test('a file that sits directly in the cache folder is never offered, existing or new', () => {
  const refusal = 'zsh: operation not permitted: /Users/dev/.cache/p10k-instant-prompt-dev.zsh';
  assert.equal(folder(refusal, mac, 'darwin', () => 'file'), undefined);
  assert.equal(folder(refusal, mac, 'darwin', () => undefined), undefined);
  assert.equal(folder("PermissionError: [Errno 1] Operation not permitted: '/Users/dev/.cache/demo.lock'"), undefined);
  assert.equal(folder("touch: cannot touch '/home/dev/.cache/stamp': Read-only file system", linux, 'linux'), undefined);
  // The same bare path is offered once it is known to be a folder.
  assert.equal(folder('touch: /Users/dev/.cache/uv: Operation not permitted', mac, 'darwin', () => 'directory'), '/Users/dev/.cache/uv');
  assert.equal(folder('rm: /Users/dev/.cache/notes/x: Operation not permitted', mac, 'darwin', () => 'file'), undefined, 'a path below a file is no folder');
});

test('only the end of a long output is searched', () => {
  const refusal = "PermissionError: [Errno 1] Operation not permitted: '/Users/dev/.cache/uv/x'\n";
  assert.equal(folder(refusal + 'x'.repeat(30000)), undefined);
  assert.equal(folder('x'.repeat(30000) + '\n' + refusal), '/Users/dev/.cache/uv');
});

// The Linux sandbox can only open a folder that exists, so a granted cache
// folder is created there. macOS needs nothing: the tool creates it itself.
test('a granted cache folder is created on Linux when it is missing, and left alone otherwise', () => {
  const home = mkdtempSync(join(tmpdir(), 'pion-cache-'));
  try {
    const missing = join(home, '.cache', 'uv');
    assert.equal(prepareCacheFolder(missing, 'darwin'), false);
    assert.equal(existsSync(missing), false);
    assert.equal(prepareCacheFolder(missing, 'linux'), true);
    assert.ok(statSync(missing).isDirectory());
    assert.equal(prepareCacheFolder(missing, 'linux'), false, 'already there');
    writeFileSync(join(home, 'file'), '');
    assert.equal(prepareCacheFolder(join(home, 'file', 'x'), 'linux'), false, 'a failure is not an error');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
