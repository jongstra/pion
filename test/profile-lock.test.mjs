import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadEndpoints, saveEndpoint } from '../lib/endpoints.mjs';
import { revokeGrant, saveGrant, savedFile, setLocalPorts } from '../lib/exceptions.mjs';
import { applyMode, preferences } from '../lib/mode.mjs';
import { withProfileLock } from '../lib/profile-lock.mjs';
import { readJson, writeJson } from '../lib/settings.mjs';
import { tempFolder } from './home-fixture.mjs';

const cwd = tempFolder('pion-writers-');
const agent = process.env.PI_CODING_AGENT_DIR = join(cwd, 'agent');
const options = { cwd: dirname(import.meta.dirname), env: { HOME: cwd, PI_CODING_AGENT_DIR: agent } };

// Pause the writer exactly between preparing and publishing its version.
// The competing revoke should wait, then read the just-published grant.
const save = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { saveGrant, savedFile } from './lib/exceptions.mjs';
  import { saveMaxSubagents } from './lib/endpoints.mjs';
  const [cwd, scope] = process.argv.slice(1);
  const file = scope === 'models' ? fs.realpathSync(cwd + '/models.json') : savedFile(cwd, scope), rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === file) {
      fs.writeSync(1, 'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    rename(from, to);
  };
  syncBuiltinESMExports();
  if (scope === 'models') {
    if (!saveMaxSubagents(cwd, 'local', 8)) throw new Error('Could not set the limit');
  } else saveGrant(cwd, scope, 'domain', 'new.example');
`;

/** @param {string} dir @param {string} scope @param {() => void} update */
async function duringSave(dir, scope, update) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', save, dir, scope], options);
  const done = once(child, 'close');
  const [ready] = await Promise.race([once(child.stdout, 'data'), done]);
  assert.equal(String(ready), 'ready');
  update();
  assert.equal((await done)[0], 0);
}

for (const scope of /** @type {const} */ (['project', 'global'])) {
  test(`overlapping ${scope} updates preserve both the grant and the revocation`, async () => {
    saveGrant(cwd, scope, 'domain', 'old.example');
    await duringSave(cwd, scope, () => assert.equal(revokeGrant(cwd, scope, 'domain', 'old.example'), true));
    assert.deepEqual(readJson(savedFile(cwd, scope), {}).network.allowedDomains, ['new.example']);
  });
}

test('a concurrent subagent limit change cannot lose a new provider', async () => {
  const dir = join(agent, 'models');
  writeJson(join(dir, 'models.json'), { providers: { local: { baseUrl: 'http://localhost/v1' } } });
  await duringSave(dir, 'models', () => assert.ok(saveEndpoint(dir, 'other', 'https://other.example/v1')));
  const servers = loadEndpoints(dir);
  assert.equal(servers.find(s => s.id === 'local')?.maxSubagents, 8);
  assert.equal(servers.find(s => s.id === 'other')?.baseUrl, 'https://other.example/v1');
});

test('a stopped writer and a thrown update leave the next profile change usable', () => {
  const file = savedFile(cwd, 'project');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { withProfileLock } from './lib/profile-lock.mjs';
    withProfileLock(process.argv[1], () => process.exit(0));
  `, file], options);
  assert.equal(setLocalPorts(cwd, true), true);
  assert.throws(() => withProfileLock(file, () => { throw new Error('test failure'); }), /test failure/);
  applyMode(cwd, 'restricted');
  assert.equal(readJson(file, {}).network.allowLocalBinding, true);
  assert.deepEqual(readdirSync(dirname(file)).sort(), ['pion.json', 'sandbox.json']);
});

test('startup reconciles the latest mode and an obsolete choice cannot reopen it', () => {
  applyMode(cwd, 'open', undefined, { gitAuth: 'ask' });
  const expected = preferences(cwd);
  applyMode(cwd, 'closed');
  assert.throws(() => applyMode(cwd, 'open', undefined, { expected }), /permissions changed/);
  applyMode(cwd, undefined);
  assert.equal(preferences(cwd).mode, 'closed');
  assert.equal(preferences(cwd).gitAuth, 'off');
});
