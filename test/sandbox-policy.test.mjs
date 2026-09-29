import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesPattern, buildRuntimeConfig, extractDomainsFromCommand } from '../lib/sandbox-policy.mjs';
import { effectivePolicy } from '../lib/policy.mjs';
import { promptPermission } from '../lib/permissions.mjs';
import { searchExclusions } from '../lib/search.mjs';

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
    const runtime = buildRuntimeConfig(config, allowances, root);
    assert.deepEqual(runtime.filesystem.allowRead, []);
    assert.ok(runtime.filesystem.allowWrite.includes(join(root, 'real')));
    assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.env')));
    assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.pi')));
    assert.equal(runtime.filesystem.denyWrite.some(p => p.startsWith(join(root, '.pi') + '/')), false);
    assert.ok(runtime.network.allowedDomains.includes('added.example'));
    assert.deepEqual(extractDomainsFromCommand('curl HTTPS://EXAMPLE.COM/a http://127.0.0.1:1234/x'), ['example.com', '127.0.0.1']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('saved and session grants cannot re-expose read-denied paths to the OS sandbox', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-denied-grants-')));
  try {
    const denied = join(root, 'private');
    mkdirSync(denied);
    symlinkSync(denied, join(root, 'alias'));
    const config = effectivePolicy(root);
    config.filesystem.denyRead.push(denied);
    config.filesystem.allowRead.push(denied);
    config.filesystem.allowWrite.push(join(denied, 'saved'));
    const runtime = buildRuntimeConfig(config, {
      domains: [], readPaths: [denied], writePaths: [denied, join(root, 'alias/new')],
    }, root);
    assert.deepEqual(runtime.filesystem.allowRead, []);
    assert.ok(runtime.filesystem.allowWrite.includes(root), 'the writable parent remains usable');
    assert.equal(runtime.filesystem.allowWrite.some(path => path === denied || path.startsWith(denied + '/')), false);
    assert.ok(runtime.filesystem.denyRead.includes(denied));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runtime conversion preserves literal punctuation in roots, grants, denials and symlink targets', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-policy-path-')));
  try {
    const cwd = join(root, 'repo[1]?'); mkdirSync(cwd);
    symlinkSync(cwd, join(root, 'alias'));
    const exclusions = searchExclusions(cwd, root, [join(root, 'alias/nested/file[1]?.*')]);
    assert.ok(exclusions.includes('!nested/file\\[1\\]\\?.*'));
    for (const key of /** @type {const} */ (['denyRead', 'denyWrite', 'allowWrite'])) {
      const config = effectivePolicy(cwd);
      config.filesystem[key].push('name[1]?', join(root, 'alias/new[?]'));
      const runtime = buildRuntimeConfig(config, { domains: [], readPaths: [], writePaths: [] }, cwd);
      assert.ok(runtime.filesystem[key].includes(join(cwd, 'name[1]?')));
      assert.ok(runtime.filesystem[key].includes(join(cwd, 'new[?]')));
    }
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
  assert.match(f.saved[0], /including future sessions, until revoked/);
  assert.match(f.saved[0], /\/sandbox-revoke project domain \*\.example.com/);
  const session = fixture(['Allow for this session']);
  assert.equal((await promptPermission(session.pi, session.ctx, 'read', '/tmp')).action, 'session');
  assert.deepEqual(session.saved, []);
});
