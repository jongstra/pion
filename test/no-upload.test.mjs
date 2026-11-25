// @ts-nocheck -- fixture class and dynamic imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-no-upload-')));
const cwd = join(root, 'repo'), agent = join(root, 'agent');
mkdirSync(cwd); mkdirSync(agent);
const before = process.cwd();
process.chdir(cwd);
process.env.PI_CODING_AGENT_DIR = agent;
process.on('exit', () => { process.chdir(before); rmSync(root, { recursive: true, force: true }); });
const { enforceNoUpload } = await import('../lib/no-upload.mjs');
const { applyMode } = await import('../lib/mode.mjs');

test('/share is refused outside open mode and logged in it, and /bug is off', async () => {
  const sent = [], errors = [];
  class Interactive {
    async handleShareCommand() { sent.push('share'); }
    async handleBugCommand() { sent.push('bug'); }
    showError(text) { errors.push(text); }
  }
  enforceNoUpload(Interactive);
  const pi = new Interactive();
  await pi.handleShareCommand();
  for (const mode of ['closed', 'restricted']) { applyMode(cwd, mode); await pi.handleShareCommand(); await pi.handleBugCommand('it broke'); }
  assert.deepEqual(sent, []);
  assert.match(errors.join('\n'), /off in closed mode[\s\S]*off in restricted mode/);
  assert.match(errors.join('\n'), /\/bug sends a report to the developers of pi/);
  applyMode(cwd, 'open');
  await pi.handleShareCommand();
  await pi.handleBugCommand();
  assert.deepEqual(sent, ['share']);
  assert.match(readFileSync(join(agent, 'audit.log'), 'utf8'), /"kind":"share"/);
  // A policy file that forbids open mode takes a saved "open" back.
  mkdirSync(join(cwd, '.pi'));
  writeFileSync(join(cwd, '.pi/policy.json'), '{"allowOpenMode":false}');
  await pi.handleShareCommand();
  assert.deepEqual(sent, ['share']);
});

test('a pi without these functions does not start', () => {
  assert.throws(() => enforceNoUpload(class { async handleShareCommand() {} }), /incompatible Pi runtime/);
  assert.throws(() => enforceNoUpload(undefined), /incompatible Pi runtime/);
  const pinned = join(import.meta.dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js');
  assert.ok(existsSync(pinned));
  const source = readFileSync(pinned, 'utf8');
  // The only two callers, so nothing else in pi uploads a session.
  assert.equal(source.match(/await shareSession\(/g)?.length, 1);
  assert.equal(source.match(/await reportBug\(/g)?.length, 1);
});
