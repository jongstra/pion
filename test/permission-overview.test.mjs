import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { commandFixture } from './command-fixture.mjs';

const { cwd, agent, applyMode, projectStatePath, run, asked, sandboxState, other, skip } = await commandFixture('closed');
const { audit, recentRefusals } = await import('../lib/audit.mjs');
const { addException, saveGrant, secretKey } = await import('../lib/exceptions.mjs');
const { permissionOverview } = await import('../lib/permission-overview.mjs');

test('permissions makes no changes, shows scope and separates grants from current access', { skip }, async () => {
  const session = sandboxState.allowances;
  addException(cwd, session, { scope: 'session', kind: 'domain', value: 'extra.example' });
  addException(cwd, session, { scope: 'session', kind: 'local', value: 'local' });
  addException(cwd, session, { scope: 'session', kind: 'secret', value: secretKey('read', join(cwd, 'app.pem')) });
  saveGrant(cwd, 'project', 'domain', 'project.example');
  saveGrant(cwd, 'global', 'read', other);
  const global = join(agent, 'sandbox.json'), config = JSON.parse(readFileSync(global, 'utf8'));
  config.filesystem.allowRead.push('~/.context');
  config.network.deniedDomains.push('project.example');
  writeFileSync(global, JSON.stringify(config));
  const snapshot = () => [readFileSync(global), readFileSync(projectStatePath(cwd, 'sandbox.json')), structuredClone(session)];
  const before = snapshot();
  const closed = await run('permissions');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(asked, []);
  assert.match(closed, /Project +read and change/);
  assert.match(closed, /Home +protected/);
  assert.match(closed, /Network +closed · no hosts/);
  assert.match(closed, /extra.example \(this session, suspended\)/);
  assert.match(closed, /project.example \(this project, denied by policy\)/);
  assert.match(closed, /secret file read .*app.pem/);
  assert.match(closed, /other \(all projects\)/);
  assert.doesNotMatch(closed, /~\/.context|allowed for this session/);
  assert.match(closed, /No refusals recorded/);
  applyMode(cwd, 'restricted');
  const restricted = await run('permissions');
  assert.match(restricted, /Network +restricted/);
  assert.doesNotMatch(restricted, /suspended/);
  assert.match(restricted, process.platform === 'darwin' ? /Local ports +allowed for this session/ : /Local ports +isolated/);
  assert.match(permissionOverview(cwd, session, false), /Sandbox unavailable.*blocked/);
});

test('refusals are recent, distinct, project specific and safe to show in the terminal', { skip }, async () => {
  const deny = (/** @type {string} */ name) => audit(cwd, 'deny', { tool: 'read', target: name, reason: 'protected file' });
  for (const name of ['oldest', 'first', 'second', 'third', 'first']) deny(name);
  audit(other, 'deny', { tool: 'read', target: 'OTHER_PROJECT' });
  audit(cwd, 'grant', { target: 'NOT_A_REFUSAL' });
  assert.deepEqual(recentRefusals(cwd).map(item => item.target), ['first', 'third', 'second']);
  audit(cwd, 'deny', { tool: 'bash', reason: 'refused\nFORGED\u001b[2J\u202e', command: undefined });
  const result = await run('permissions');
  assert.match(result, /bash — refused\\nFORGED/);
  assert.match(result, /first.*third/s);
  assert.doesNotMatch(result, /oldest|second|OTHER_PROJECT|NOT_A_REFUSAL|\nFORGED|[\x1b\u202e]/);
  assert.equal(asked.length, 0);
});

test('many exceptions stay discoverable without filling the whole screen', { skip }, async () => {
  for (let i = 0; i < 50; i++) addException(cwd, sandboxState.allowances,
    { scope: 'session', kind: 'domain', value: `example-${i}.test` });
  const overview = await run('permissions');
  assert.match(overview, /more in \/allow/);
  assert.doesNotMatch(overview, /example-49.test/);
  assert.match(await run('allow'), /example-49.test/);
});
