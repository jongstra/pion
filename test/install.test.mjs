import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadEndpoints } from '../lib/endpoints.mjs';

const root = resolve(import.meta.dirname, '..');

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pion-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home'), agent = join(dir, 'custom agent'), dist = join(dir, 'dist'), bin = join(dir, 'bin');
  for (const path of [home, agent, bin]) mkdirSync(path);
  return { dir, home, agent, dist, bin };
}

/** @param {ReturnType<typeof fixture>} f @param {string} script @param {string[]} args @param {Record<string, string>} [extra] */
function run(f, script, args = [], extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: f.home, PION_AGENT_DIR: f.agent, PION_DIST_DIR: f.dist,
    PION_BIN_DIR: f.bin, PION_SKIP_DOC_PACKAGES: '1', ...extra };
  delete env.PION_DIR;
  const result = spawnSync('/bin/sh', [join(root, script), ...args], { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result;
}

test('installer seeds closed policy and safely encodes the endpoint, preserving existing config', t => {
  const f = fixture(t), stubs = join(f.dir, 'stubs');
  mkdirSync(stubs);
  // Exercise the complete shell flow without downloads or running an installed
  // agent. Runtime dependency validation has its own production-layout tests.
  writeFileSync(join(stubs, 'npm'), `#!/bin/sh
set -eu
mkdir -p node_modules/.bin node_modules/@earendil-works/pi-coding-agent
printf '{"version":"fixture"}\n' > node_modules/@earendil-works/pi-coding-agent/package.json
for tool in pi context; do
  printf '#!/bin/sh\nexit 0\n' > "node_modules/.bin/$tool"
  chmod +x "node_modules/.bin/$tool"
done
`, { mode: 0o700 });
  writeFileSync(join(stubs, 'node'), `#!/bin/sh
case "$1" in */bin/check-runtime.mjs) exit 0 ;; esac
exec "$PION_TEST_NODE" "$@"
`, { mode: 0o700 });
  const url = 'http://localhost:1234/a&b|$&/v1';
  const extra = { PATH: `${stubs}:${process.env.PATH}`, PION_TEST_NODE: process.execPath, PION_LMSTUDIO_URL: url };
  run(f, 'install.sh', [], extra);
  assert.equal(loadEndpoints(f.agent).find(endpoint => endpoint.id === 'lmstudio')?.baseUrl, url);
  const profile = JSON.parse(readFileSync(join(f.agent, 'sandbox.json'), 'utf8'));
  const org = JSON.parse(readFileSync(join(root, 'org-config.json'), 'utf8'));
  assert.deepEqual(profile.network.allowedDomains, org.restrictedDomains);
  const models = readFileSync(join(f.agent, 'models.json'), 'utf8');
  assert.match(models, /^\/\/ Pion LLM endpoints/);
  run(f, 'install.sh', [], { ...extra, PION_LMSTUDIO_URL: 'http://different.example/v1' });
  assert.equal(readFileSync(join(f.agent, 'models.json'), 'utf8'), models);
});

test('custom purge removes only its configured runtime, credentials and launchers', t => {
  const f = fixture(t), other = join(f.home, '.pion/agent');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'auth.json'), 'OTHER_INSTALL');
  writeFileSync(join(f.agent, 'auth.json'), 'CUSTOM_INSTALL');
  mkdirSync(f.dist);
  symlinkSync(join(f.dist, 'bin/pion'), join(f.bin, 'pion'));
  const otherContext = join(f.home, '.pion/dist/node_modules/.bin/context');
  symlinkSync(otherContext, join(f.bin, 'pion-context'));
  run(f, 'uninstall.sh', ['--purge']);
  assert.equal(existsSync(f.dist), false);
  assert.equal(existsSync(f.agent), false);
  assert.throws(() => readlinkSync(join(f.bin, 'pion')), { code: 'ENOENT' });
  assert.equal(readFileSync(join(other, 'auth.json'), 'utf8'), 'OTHER_INSTALL');
  assert.equal(readlinkSync(join(f.bin, 'pion-context')), otherContext);
});

test('ordinary uninstall retains custom credentials', t => {
  const f = fixture(t);
  writeFileSync(join(f.agent, 'auth.json'), 'KEEP_CONFIG');
  run(f, 'uninstall.sh');
  assert.equal(readFileSync(join(f.agent, 'auth.json'), 'utf8'), 'KEEP_CONFIG');
});
