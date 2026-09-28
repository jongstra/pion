import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesPattern, buildRuntimeConfig, extractDomainsFromCommand } from '../lib/sandbox-policy.mjs';
import { effectivePolicy } from '../lib/policy.mjs';
import { promptPermission } from '../lib/permissions.mjs';

test('allow rules resolve against the project, follow symlinks and preserve literal punctuation', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-rules-')));
  try {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
    assert.ok(matchesPattern('link/new', ['real'], root));
    assert.equal(matchesPattern('real-other/new', ['real'], root), false);
    assert.ok(matchesPattern('real/a?.txt', ['real/*?.txt'], root));
    assert.equal(matchesPattern('real/ab.txt', ['real/*?.txt'], root), false);
    assert.ok(matchesPattern('real/new', ['/'], root));
    const config = { ...effectivePolicy(root), mode: /** @type {const} */ ('restricted') };
    // Older installations retain per-file entries; these must not become
    // mounts beneath the already protected .pi directory.
    config.filesystem.denyWrite.push('.pi/policy.json', '.pi/extensions');
    const allowances = { domains: ['added.example'], readPaths: [], writePaths: [join(root, 'link')] };
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      const runtime = buildRuntimeConfig(config, allowances, root, platform);
      assert.ok(runtime.filesystem.allowRead?.includes(join(root, 'real')));
      assert.ok(runtime.filesystem.allowWrite.includes(join(root, 'real')));
      assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.env')));
      assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.pi')));
      assert.equal(runtime.filesystem.denyWrite.some(p => p.startsWith(join(root, '.pi') + '/')), false);
      assert.ok(runtime.network.allowedDomains.includes('added.example'));
      assert.equal(runtime.filesystem.allowRead?.some(p => p.endsWith('/vendor/seccomp')), platform === 'linux');
    }
    assert.deepEqual(extractDomainsFromCommand('curl HTTPS://EXAMPLE.COM/a http://127.0.0.1:1234/x'), ['example.com', '127.0.0.1']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** @param {Array<string|undefined>} choices @param {boolean} confirm @param {boolean} hasUI */
function fixture(choices, confirm = true, hasUI = true) {
  const saved = /** @type {string[]} */ ([]);
  const ctx = /** @type {any} */ ({ cwd: process.cwd(), hasUI, ui: {
    select: async () => choices.shift(), input: async () => '*.example.com',
    confirm: async (/** @type {string} */ _title, /** @type {string} */ message) => { saved.push(message); return confirm; }, notify: () => {},
  } });
  const pi = /** @type {any} */ ({ events: { emit() {} } });
  return { ctx, pi, saved };
}

test('permission cancellation and headless execution fail closed', async () => {
  for (const f of [fixture([undefined]), fixture(['Abort']), fixture(['Allow for all projects'], false), fixture([], true, false)]) {
    assert.equal((await promptPermission(f.pi, f.ctx, 'domain', 'api.example.com')).action, 'abort');
  }
});

test('native permission dialogs validate edits and confirm persistent grants', async () => {
  const f = fixture(['Edit rule', 'Allow for this project']);
  assert.deepEqual(await promptPermission(f.pi, f.ctx, 'domain', 'api.example.com'), { action: 'project', value: '*.example.com' });
  assert.ok(f.saved[0].includes(join(process.cwd(), '.pi/sandbox.json')));
  const session = fixture(['Allow for this session']);
  assert.equal((await promptPermission(session.pi, session.ctx, 'read', '/tmp')).action, 'session');
  assert.deepEqual(session.saved, []);
});
