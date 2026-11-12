// The global AGENTS.md is seeded once and must keep receiving instruction
// fixes, without ever overwriting a file the user edited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PREVIOUS_DEFAULTS, refreshAgentInstructions } from '../lib/agent-instructions.mjs';

const ROOT = join(import.meta.dirname, '..');
const TEMPLATE = join(ROOT, 'templates/agent/AGENTS.md');
const sha = (/** @type {string | Buffer} */ data) => createHash('sha256').update(data).digest('hex');

test('AGENTS.md is seeded, updated from an unchanged old default, and never overwritten when edited', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pion-agents-'));
  try {
    const installed = join(dir, 'AGENTS.md');
    assert.equal(refreshAgentInstructions(installed, TEMPLATE), 'seeded');
    assert.equal(refreshAgentInstructions(installed, TEMPLATE), 'current');
    const old = join(dir, 'old.md');
    writeFileSync(old, 'old default\n');
    PREVIOUS_DEFAULTS.add(sha('old default\n'));
    try {
      writeFileSync(installed, 'old default\n');
      assert.equal(refreshAgentInstructions(installed, TEMPLATE), 'updated');
      assert.deepEqual(readFileSync(installed), readFileSync(TEMPLATE));
    } finally { PREVIOUS_DEFAULTS.delete(sha('old default\n')); }
    writeFileSync(installed, 'my own instructions\n');
    assert.equal(refreshAgentInstructions(installed, TEMPLATE), 'customized');
    assert.equal(readFileSync(installed, 'utf8'), 'my own instructions\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Editing the template without recording the outgoing version would strand
// every existing install on it. Checks the committed version when git is here.
test('the last committed AGENTS.md default is either current or recorded as a previous default', (t) => {
  let committed;
  try {
    committed = execFileSync('git', ['show', 'HEAD:templates/agent/AGENTS.md'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { t.skip('no git checkout'); return; }
  const hash = sha(committed);
  assert.ok(hash === sha(readFileSync(TEMPLATE)) || PREVIOUS_DEFAULTS.has(hash),
    `add ${hash} to PREVIOUS_DEFAULTS in lib/agent-instructions.mjs`);
});

// install.sh runs the script by path; started through a symlinked folder
// (macOS /tmp -> /private/tmp) it used to exit silently without seeding.
test('the install-time script also runs when started through a symlinked path', async () => {
  const { mkdirSync, symlinkSync, existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'pion-agents-cli-'));
  try {
    symlinkSync(join(ROOT, 'lib'), join(dir, 'lib-link'));
    mkdirSync(join(dir, 'home'));
    execFileSync(process.execPath, [join(dir, 'lib-link', 'agent-instructions.mjs'), join(dir, 'home', 'AGENTS.md'), TEMPLATE]);
    assert.ok(existsSync(join(dir, 'home', 'AGENTS.md')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
