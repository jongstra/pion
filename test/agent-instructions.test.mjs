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

// Pin the shipped template even in a tarball. With Git history, check every
// earlier version as well, including edits already committed on this branch.
test('every shipped AGENTS.md is current or recognized for migration', () => {
  const current = sha(readFileSync(TEMPLATE));
  const check = (/** @type {string} */ hash) => assert.ok(hash === current || PREVIOUS_DEFAULTS.has(hash),
    `add ${hash} to PREVIOUS_DEFAULTS in lib/agent-instructions.mjs`);
  check('c930a139d1eccdb81ebe7328a90f661762a8e46a0977288249dc5af698fc774a');
  const file = 'templates/agent/AGENTS.md';
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
  let revisions;
  try { revisions = git('log', '--diff-filter=AM', '--format=%H', '--', file).toString().trim(); }
  catch { return; } // Source archive or Git unavailable.
  for (const id of revisions.split('\n').filter(Boolean)) check(sha(git('show', id + ':' + file)));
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
