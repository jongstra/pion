import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { commandFixture } from './command-fixture.mjs';

const { home, cwd, sandboxState, run, saved, skip } = await commandFixture('closed');
const { saveGrant } = await import('../lib/exceptions.mjs');

test('/sandbox-revoke takes a grant back when its path is a link to nowhere by now', { skip }, async () => {
  const gone = join(home, 'Projects/gone');
  mkdirSync(gone);
  saveGrant(cwd, 'project', 'write', gone);
  sandboxState.allowances.writePaths.push(gone);
  rmSync(gone, { recursive: true });
  symlinkSync(join(home, 'nowhere'), gone);
  assert.match(await run('sandbox-revoke', `project write ${gone}`), /Exception removed/);
  assert.ok(!saved().allowWrite.includes(gone));
  assert.match(await run('sandbox-revoke', `session write ${gone}`), /Exception removed/);
  assert.ok(!sandboxState.allowances.writePaths.includes(gone));
});
