import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSandbox } from '../lib/profiles.mjs';
import { domainMatches } from '../lib/web.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';
import { agentEnvironment, shellQuote } from '../lib/sandbox-exec.mjs';

test('domain retraction remains a deny under open and persisted wildcard grants', () => {
  const org = { restrictedDomains: [], openModeExtraDomains: [], retractedDomains: ['REVOKED.EXAMPLE'] };
  for (const mode of /** @type {const} */ (['closed', 'restricted', 'open'])) {
    const p = reconcileSandbox({ network: { allowedDomains: ['*.example', '*'] } }, mode, org);
    assert.ok(p.network.deniedDomains.some(pattern => domainMatches('revoked.example', pattern)));
    assert.deepEqual(reconcileSandbox(p, mode, org), p);
  }
});

test('custom filesystem denies cover descendants and treat glob metacharacters literally except star', () => {
  assert.ok(matchesDeniedPath('/project/file', '/project', ['/']));
  assert.ok(matchesDeniedPath('/project/confidential/file.txt', '/project', ['confidential']));
  assert.ok(matchesDeniedPath('/project/secret[1].txt', '/project', ['/project/secret[1].txt']));
  assert.equal(matchesDeniedPath('/project/secret1.txt', '/project', ['/project/secret[1].txt']), false);
});

test('agent environment excludes credentials and interpreter startup hooks', () => {
  assert.deepEqual(Object.keys(agentEnvironment({ HOME: '/fixture', PATH: '/usr/bin',
    AWS_SECRET_ACCESS_KEY: 'fake', CUSTOM_API_KEY: 'fake', BASH_ENV: '/evil',
    NODE_OPTIONS: '--import=evil', PYTHONPATH: '/evil', DYLD_INSERT_LIBRARIES: '/evil' })).filter(k => k !== 'NODE_USE_ENV_PROXY').sort(), ['HOME', 'PATH']);
  assert.equal(shellQuote("literal'$(echo bad)"), "'literal'\\''$(echo bad)'");
});
