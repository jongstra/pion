import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSandbox } from '../lib/profiles.mjs';
import { domainMatches } from '../lib/web.mjs';
import { matchesDeniedPath } from '../lib/guard.mjs';
import { agentEnvironment, gitGlobalConfig, shellQuote } from '../lib/sandbox-exec.mjs';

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
    NODE_OPTIONS: '--import=evil', PYTHONPATH: '/evil', DYLD_INSERT_LIBRARIES: '/evil' }))
    .filter(k => k !== 'NODE_USE_ENV_PROXY' && k !== 'GIT_CONFIG_GLOBAL').sort(), ['HOME', 'PATH']);
  assert.equal(shellQuote("literal'$(echo bad)"), "'literal'\\''$(echo bad)'");
});

// Linux CI: an absent, write-protected ~/.gitconfig under a writable home is an
// unreadable placeholder inside the sandbox, and git aborts on it ("unknown
// error occurred while reading the configuration files"). Git must only ever be
// pointed at global config files that exist, exactly as it would read them.
test('git is pointed only at global config files that exist', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'pion-gitcfg-'));
  try {
    assert.deepEqual(gitGlobalConfig(home), { GIT_CONFIG_GLOBAL: '/dev/null' }, 'none: read nothing');
    mkdirSync(join(home, '.config/git'), { recursive: true });
    writeFileSync(join(home, '.config/git/config'), '');
    assert.deepEqual(gitGlobalConfig(home), { GIT_CONFIG_GLOBAL: join(home, '.config/git/config') }, 'XDG only');
    writeFileSync(join(home, '.gitconfig'), '');
    assert.deepEqual(gitGlobalConfig(home), {}, 'both: git default reads both');
    rmSync(join(home, '.config/git/config'));
    assert.deepEqual(gitGlobalConfig(home), { GIT_CONFIG_GLOBAL: join(home, '.gitconfig') }, '~/.gitconfig only');
    assert.deepEqual(gitGlobalConfig(undefined), {});
  } finally { rmSync(home, { recursive: true, force: true }); }
});
