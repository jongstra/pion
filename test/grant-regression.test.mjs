import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { effectivePolicy } from '../lib/policy.mjs';
import { addException, removeException, saveGrant, revokeGrant, setLocalPorts, userExceptions } from '../lib/exceptions.mjs';
import { applyMode } from '../lib/mode.mjs';
import { buildRuntimeConfig } from '../lib/sandbox-policy.mjs';
import { formatPermissions } from '../lib/permissions.mjs';
import { readJson, writeJson } from '../lib/settings.mjs';
import { projectStatePath } from '../lib/paths.mjs';

test('actual project/global grants preserve mandatory and custom denies', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-grants-')));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    writeJson(join(root, 'agent/sandbox.json'), { filesystem: { denyRead: ['/custom-secret'], denyWrite: ['/custom-locked'] } });
    writeJson(projectStatePath(root, 'sandbox.json'), { filesystem: { denyWrite: [] } });
    for (const scope of /** @type {const} */ (['project', 'global'])) {
      saveGrant(root, scope, 'write', join(root, 'granted'));
      saveGrant(root, scope, 'domain', 'EXAMPLE.COM');
      const file = scope === 'global' ? join(root, 'agent', 'sandbox.json') : projectStatePath(root, 'sandbox.json');
      assert.ok(readJson(file, {}).network.allowedDomains.includes('example.com'));
      const policy = effectivePolicy(root);
      assert.ok(policy.filesystem.allowWrite.includes(join(root, 'granted')));
      for (const rule of ['.env', '.pi', '/custom-locked']) assert.ok(policy.filesystem.denyWrite.includes(rule));
      assert.ok(policy.filesystem.denyRead.includes('/custom-secret'));
    }
    const session = { domains: ['session.example'], readPaths: [], writePaths: [] };
    for (const mode of /** @type {const} */ (['restricted', 'closed', 'open', 'closed', 'restricted'])) {
      applyMode(root, mode);
      const policy = effectivePolicy(root);
      assert.equal(policy.network.allowedDomains.includes('example.com'), mode !== 'closed');
      assert.equal(buildRuntimeConfig(policy, session, root).network.allowedDomains.includes('session.example'), mode !== 'closed');
      const allowed = formatPermissions(root, session).split('\n').find(line => line.startsWith('Allowed:'));
      assert.equal(allowed?.includes('session.example'), mode !== 'closed');
    }
    applyMode(root, 'closed');
    const view = formatPermissions(root, session);
    assert.match(view, /suspended/);
    assert.match(view, /example.com/);
    assert.match(view, /session.example/);
    revokeGrant(root, 'project', 'domain', 'EXAMPLE.COM');
    applyMode(root, 'restricted');
    assert.ok(effectivePolicy(root).network.allowedDomains.includes('example.com'), 'global grant still applies');
    revokeGrant(root, 'global', 'domain', 'example.com');
    assert.equal(effectivePolicy(root).network.allowedDomains.includes('example.com'), false);
    // Valid JSON null is treated like an empty profile, just as at startup.
    writeJson(projectStatePath(root, 'sandbox.json'), null);
    revokeGrant(root, 'project', 'domain', 'example.com');
    saveGrant(root, 'project', 'domain', 'example.com');
    assert.ok(effectivePolicy(root).network.allowedDomains.includes('example.com'));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('an exception is added, listed and taken back the same way, in memory and saved', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-exceptions-')));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    /** @type {import('../lib/sandbox-policy.mjs').SessionAllowances} */
    const allowances = { domains: [], readPaths: [], writePaths: [] };
    /** @type {import('../lib/exceptions.mjs').UserException[]} */
    const all = [
      { scope: 'session', kind: 'domain', value: 'a.example' }, { scope: 'project', kind: 'domain', value: 'b.example' }, { scope: 'global', kind: 'domain', value: 'c.example' },
      { scope: 'session', kind: 'read', value: join(root, 'docs') }, { scope: 'project', kind: 'write', value: join(root, 'out') }, { scope: 'global', kind: 'read', value: join(root, 'shared') },
      { scope: 'session', kind: 'secret', value: `read:${join(root, '.npmrc')}` }, { scope: 'session', kind: 'local', value: 'local' }, { scope: 'project', kind: 'local', value: 'local' },
    ];
    const sorted = (/** @type {unknown[]} */ list) => list.map(one => JSON.stringify(one)).sort();
    // Twice: a second time adds nothing.
    for (const one of [...all, ...all]) addException(root, allowances, one);
    assert.deepEqual(sorted(userExceptions(root, allowances)), sorted(all));
    assert.deepEqual(allowances, { domains: ['a.example'], readPaths: [join(root, 'docs')], writePaths: [], secretPaths: [`read:${join(root, '.npmrc')}`], localPorts: true });
    for (const one of all) removeException(root, allowances, one);
    assert.deepEqual(userExceptions(root, allowances), []);
    assert.deepEqual(allowances, { domains: [], readPaths: [], writePaths: [], secretPaths: [], localPorts: false });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a saved profile that does not parse is never written over: a grant into it is refused', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-broken-profile-')));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    const file = projectStatePath(root, 'sandbox.json'), broken = '{"network": {"allowedDomains": ["mine.example",]}}\n';
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, broken);
    assert.throws(() => saveGrant(root, 'project', 'domain', 'new.example'), /sandbox\.json does not parse, so nothing was saved to it/);
    assert.throws(() => setLocalPorts(root, true), /does not parse/);
    // Taking something back changes nothing: as it is, the file grants nothing.
    revokeGrant(root, 'project', 'domain', 'mine.example');
    setLocalPorts(root, false);
    assert.equal(readFileSync(file, 'utf8'), broken, 'as the user left it');
    // Another file is not held up by it.
    saveGrant(root, 'global', 'domain', 'new.example');
    assert.ok(effectivePolicy(root).network.deniedDomains.length === 0 && readJson(join(root, 'agent/sandbox.json'), {}).network.allowedDomains.includes('new.example'));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
