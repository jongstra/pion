import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effectivePolicy, saveGrant } from '../lib/policy.mjs';
import { readJson, writeJson } from '../lib/settings.mjs';

test('actual project/global grants preserve mandatory and custom denies', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-grants-')));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  try {
    writeJson(join(root, 'agent/sandbox.json'), { filesystem: { denyRead: ['/custom-secret'], denyWrite: ['/custom-locked'] } });
    writeJson(join(root, '.pi/sandbox.json'), { filesystem: { denyWrite: [] } });
    for (const scope of /** @type {const} */ (['project', 'global'])) {
      saveGrant(root, scope, 'write', join(root, 'granted'));
      saveGrant(root, scope, 'domain', 'EXAMPLE.COM');
      const file = join(root, scope === 'global' ? 'agent' : '.pi', 'sandbox.json');
      assert.ok(readJson(file, {}).network.allowedDomains.includes('example.com'));
      const policy = effectivePolicy(root);
      assert.ok(policy.filesystem.allowWrite.includes(join(root, 'granted')));
      for (const rule of ['.env', '.pi/sandbox.json', '/custom-locked']) assert.ok(policy.filesystem.denyWrite.includes(rule));
      assert.ok(policy.filesystem.denyRead.includes('/custom-secret'));
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
