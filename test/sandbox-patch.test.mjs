import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkSandboxPatch } from '../lib/sandbox-patch.mjs';
import { wrapCommandWithSandboxLinux, cleanupBwrapMountPoints } from '../node_modules/@carderne/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js';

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
  const directory = join(root, 'node_modules/@carderne/sandbox-runtime');
  mkdirSync(join(directory, 'dist/sandbox'), { recursive: true });
  const marker = '        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n';
  const files = [
    ['linux-sandbox-utils.js', '        ...(await linuxGetMandatoryDenyPaths(ripgrepConfig, mandatoryDenySearchDepth, abortSignal)),\n'],
    ['macos-sandbox-utils.js', '        ...macGetMandatoryDenyPatterns(),\n'],
  ];
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '0.0.72' }));
    for (const [name, original] of files) {
      const patched = readFileSync(new URL(`../node_modules/@carderne/sandbox-runtime/dist/sandbox/${name}`, import.meta.url), 'utf8');
      writeFileSync(join(directory, 'dist/sandbox', name), patched.replace(marker, original));
    }
    assert.throws(() => checkSandboxPatch({ root }), /patch missing/);
    checkSandboxPatch({ root, apply: true });
    checkSandboxPatch({ root, apply: true });
    checkSandboxPatch({ root });
    const path = join(directory, 'dist/sandbox', files[0][0]);
    writeFileSync(path, readFileSync(path, 'utf8') + '\n// changed upstream\n');
    assert.throws(() => checkSandboxPatch({ root, apply: true }), /unexpected sandbox source/);
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: '0.0.73' }));
    assert.throws(() => checkSandboxPatch({ root, apply: true }), /runtime pin/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
