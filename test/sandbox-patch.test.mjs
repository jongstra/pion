import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSandboxPatch, sandboxFiles } from '../lib/sandbox-patch.mjs';
import { wrapCommandWithSandboxLinux, cleanupBwrapMountPoints } from '../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js';
import { containsGlobChars, expandGlobPattern } from '../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js';
import { globToRegex } from '../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js';

test('Linux command generation retains explicit protection without generic dotfile mounts', async () => {
  // Runs on macOS too; actual Bubblewrap enforcement is covered by Linux acceptance.
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'pion-linux-policy-')));
  const previous = process.cwd();
  let wrapped = false;
  mkdirSync(join(directory, '.pi'));
  try {
    process.chdir(directory);
    const command = await wrapCommandWithSandboxLinux({
      command: 'true', needsNetworkRestriction: false,
      writeConfig: { allowOnly: [directory], denyWithinAllow: [join(directory, '.pi')] },
      allowAllUnixSockets: true, binShell: '/bin/bash', bwrapPath: 'bwrap',
    });
    wrapped = true;
    assert.ok(command.includes(`--ro-bind ${directory}/.pi ${directory}/.pi`));
    for (const name of ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.gitconfig', '.ripgreprc', '.mcp.json']) {
      assert.ok(!command.includes(join(directory, name)), `unexpected mount for ${name}`);
    }
    assert.deepEqual(readdirSync(directory), ['.pi']);
  } finally {
    if (wrapped) cleanupBwrapMountPoints();
    process.chdir(previous);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the runtime patch is reproducible, idempotent, and rejects unreviewed source', () => {
  checkSandboxPatch();
  const root = mkdtempSync(join(tmpdir(), 'pion-patch-'));
  const directory = join(root, 'node_modules/@anthropic-ai/sandbox-runtime');
  mkdirSync(join(directory, 'dist/sandbox'), { recursive: true });
  try {
    writeFileSync(join(directory, 'package.json'), readFileSync(new URL('../node_modules/@anthropic-ai/sandbox-runtime/package.json', import.meta.url)));
    for (const patch of sandboxFiles) {
      const patched = readFileSync(new URL(`../node_modules/@anthropic-ai/sandbox-runtime/${patch.file}`, import.meta.url), 'utf8');
      // The original whole-file hash anchors this reconstruction to upstream.
      const original = patch.edits.toReversed().reduce((text, [before, after]) => text.replaceAll(after, () => before), patched);
      writeFileSync(join(directory, patch.file), original);
    }
    assert.throws(() => checkSandboxPatch({ root }), /patch missing/);
    checkSandboxPatch({ root, apply: true });
    checkSandboxPatch({ root, apply: true });
    checkSandboxPatch({ root });
    for (const { file } of sandboxFiles) {
      const path = join(directory, file), before = readFileSync(path, 'utf8');
      writeFileSync(path, before + '\n// changed upstream\n');
      assert.throws(() => checkSandboxPatch({ root, apply: true }), /unexpected sandbox source/, file);
      writeFileSync(path, before);
    }
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '0.0.0' }));
    assert.throws(() => checkSandboxPatch({ root, apply: true }), /runtime pin/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Linux cleanup removes overlapping child mounts before their temporary parent', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'pion-mount-cleanup-')));
  const parent = join(directory, 'missing'), child = join(parent, 'protected');
  let active = 0;
  const wrap = async () => {
    await wrapCommandWithSandboxLinux({
      command: 'true', needsNetworkRestriction: false,
      writeConfig: { allowOnly: [directory], denyWithinAllow: [child] },
      allowAllUnixSockets: true, binShell: '/bin/bash', bwrapPath: 'bwrap',
    });
    active++;
  };
  try {
    await wrap();
    mkdirSync(parent); // Simulate Bubblewrap creating the first mount point.
    await wrap();
    writeFileSync(child, ''); // The overlapping command now mounts the child.
    cleanupBwrapMountPoints(); active--;
    assert.deepEqual(readdirSync(parent), ['protected']);
    cleanupBwrapMountPoints(); active--;
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    while (active > 0) { cleanupBwrapMountPoints(); active--; }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime glob matching and Linux expansion preserve literal question marks and brackets', () => {
  for (const path of ['name?.txt', 'name[1].txt', 'name[.txt', 'name].txt']) {
    assert.equal(containsGlobChars(path), false, path);
    assert.ok(new RegExp(globToRegex(path)).test(path), path);
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-globs-')));
  const directory = join(root, 'repo[1]?');
  mkdirSync(directory);
  try {
    for (const name of ['item[1]?.txt', 'item1x.txt', 'item[.txt', 'item].txt']) writeFileSync(join(directory, name), '');
    const pattern = join(directory, 'item[1]?.*');
    assert.equal(containsGlobChars(pattern), true);
    const regex = new RegExp(globToRegex(pattern));
    assert.ok(regex.test(join(directory, 'item[1]?.txt')));
    assert.equal(regex.test(join(directory, 'item1x.txt')), false);
    assert.equal(regex.test(join(root, 'repo1x/item[1]?.txt')), false);
    assert.deepEqual(expandGlobPattern(pattern), [join(directory, 'item[1]?.txt')]);
    assert.deepEqual(expandGlobPattern(join(directory, 'item[.*')), [join(directory, 'item[.txt')]);
    assert.deepEqual(expandGlobPattern(join(directory, 'item].*')), [join(directory, 'item].txt')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
