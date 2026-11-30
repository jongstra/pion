import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

/** @param {ReturnType<typeof fixture>} f @param {string} script @param {string[]} args @param {Record<string, string>} [extra] @param {number} [status] @param {string} [input] */
function run(f, script, args = [], extra = {}, status = 0, input = '') {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: f.home, PION_AGENT_DIR: f.agent, PION_DIST_DIR: f.dist,
    PION_BIN_DIR: f.bin, ...extra };
  delete env.PION_DIR;
  const result = spawnSync('/bin/sh', [join(root, script), ...args], { cwd: root, env, input, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, status, result.error?.message || result.stderr || result.stdout);
  return result;
}

/** @param {ReturnType<typeof fixture>} f @param {boolean} [terminal] */
function stubInstaller(f, terminal = false) {
  const stubs = join(f.dir, 'stubs');
  mkdirSync(stubs);
  // Exercise the complete shell flow without downloads or running an installed
  // agent. Runtime dependency validation has its own production-layout tests.
  writeFileSync(join(stubs, 'npm'), `#!/bin/sh
set -eu
mkdir -p node_modules/.bin node_modules/@earendil-works/pi-coding-agent/dist
printf '{"version":"fixture"}\n' > node_modules/@earendil-works/pi-coding-agent/package.json
printf 'process.exit(0);\n' > node_modules/@earendil-works/pi-coding-agent/dist/cli.js
printf '#!/bin/sh\nexit 0\n' > node_modules/.bin/pi
cp "$PION_TEST_CONTEXT" node_modules/.bin/context
chmod +x node_modules/.bin/pi node_modules/.bin/context
`, { mode: 0o700 });
  writeFileSync(join(stubs, 'node'), `#!/bin/sh
case "$1" in */bin/check-runtime.mjs) exit 0 ;; esac
exec "$PION_TEST_NODE" "$@"
`, { mode: 0o700 });
  const context = join(stubs, 'context-fixture');
  writeFileSync(context, `#!/bin/sh
case "$1" in
  --version) exit 0 ;;
  list) printf '%s\n' "$PION_TEST_INSTALLED_DOCS"; exit 0 ;;
esac
printf '%s\n' "$*" >> "$PION_TEST_DOC_LOG"
case "$*" in *"$PION_TEST_FAIL_DOC"*) [ -z "$PION_TEST_FAIL_DOC" ] || exit 1 ;; esac
exit 0
`, { mode: 0o700 });
  const tty = join(stubs, 'tty.mjs');
  // Simulate terminal detection while exercising the real prompt and stdin.
  writeFileSync(tty, 'process.stdin.isTTY = true; process.stdout.isTTY = true;');
  return { PATH: `${stubs}:${process.env.PATH}`, PION_TEST_NODE: process.execPath,
    PION_TEST_CONTEXT: context, PION_TEST_DOC_LOG: join(f.dir, 'docs.log'), PION_TEST_INSTALLED_DOCS: '',
    PION_TEST_FAIL_DOC: '', PION_SKIP_DOC_PACKAGES: '', PION_REFRESH_DOC_PACKAGES: '',
    PION_LMSTUDIO_URL: 'http://localhost:1234/v1', CI: '',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''}${terminal ? ` --import=${pathToFileURL(tty).href}` : ''}` };
}

test('installer seeds closed policy and safely encodes the endpoint, preserving existing config', t => {
  const f = fixture(t);
  const url = 'http://localhost:1234/a&b|$&/v1';
  const extra = { ...stubInstaller(f), PION_LMSTUDIO_URL: url };
  run(f, 'install.sh', [], extra);
  assert.equal(loadEndpoints(f.agent).find(endpoint => endpoint.id === 'lmstudio')?.baseUrl, url);
  const profile = JSON.parse(readFileSync(join(f.agent, 'sandbox.json'), 'utf8'));
  const org = JSON.parse(readFileSync(join(root, 'org-config.json'), 'utf8'));
  assert.deepEqual(profile.network.allowedDomains, org.restrictedDomains);
  const models = readFileSync(join(f.agent, 'models.json'), 'utf8');
  assert.match(models, /^\/\/ Pion LLM endpoints/);
  run(f, 'install.sh', [], { ...extra, PION_LMSTUDIO_URL: 'http://different.example/v1' });
  assert.equal(readFileSync(join(f.agent, 'models.json'), 'utf8'), models);
  assert.equal(existsSync(extra.PION_TEST_DOC_LOG), false, 'non-interactive installs and updates do not download docs');
});

test('an existing settings file is given Pion\'s request settings at a reinstall, once, and keeps everything else', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const settings = join(f.agent, 'settings.json');
  // What Pion's template said until now.
  writeFileSync(settings, JSON.stringify({ defaultProvider: 'org', enabledModels: ['org/**'], httpIdleTimeoutMs: 3600000,
    retry: { enabled: true, maxRetries: 0, provider: { timeoutMs: 3600000, maxRetries: 0 } } }));
  const first = run(f, 'install.sh', [], extra);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { defaultProvider: 'org', enabledModels: ['org/**'], httpIdleTimeoutMs: 10800000,
    retry: { enabled: true, maxRetries: 2, provider: { timeoutMs: 10800000, maxRetries: 0 }, baseDelayMs: 20000 }, _pionRequestDefaults: 2 });
  assert.match(first.stdout, /settings\.json exists\. Pion's settings for a slow model server:\n +replaced: httpIdleTimeoutMs \(was 3600000\), retry\.maxRetries \(was 0\), retry\.provider\.timeoutMs \(was 3600000\)\n +this happens once: set other values afterwards and they stay\n +added: retry\.baseDelayMs\n/);
  // The user's own choice afterwards survives the next reinstall.
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), httpIdleTimeoutMs: 600000 }));
  const before = readFileSync(settings, 'utf8');
  const second = run(f, 'install.sh', [], extra);
  assert.match(second.stdout, /settings\.json exists, leaving untouched/);
  assert.equal(readFileSync(settings, 'utf8'), before);
  // A first install copies the template, which has them.
  const fresh = fixture(t);
  const seeded = run(fresh, 'install.sh', [], stubInstaller(fresh));
  assert.doesNotMatch(seeded.stdout, /settings\.json exists/);
  assert.equal(readFileSync(join(fresh.agent, 'settings.json'), 'utf8'), readFileSync(join(root, 'templates/agent/settings.json'), 'utf8'));
});

test('interactive installation offers only missing default docs and skips a complete bundle', t => {
  const f = fixture(t), extra = stubInstaller(f, true);
  const installed = 'python/docs@main\ngo/docs@master\nrust/book@main\npip/pandas@main\nkubernetes/docs@main\nhelm/docs@main';
  const result = run(f, 'install.sh', [], { ...extra, PION_TEST_INSTALLED_DOCS: installed }, 0, 'YeS\n');
  assert.match(result.stdout, /Pion runtime installed\.[\s\S]*Missing from the default bundle: node\r?\n/);
  assert.match(result.stdout, /Install these docs now\? \[y\/N\]/);
  assert.match(result.stdout, /1 installed, 6 already present, 0 failed/);
  assert.match(readFileSync(extra.PION_TEST_DOC_LOG, 'utf8'), /--name node\/docs --tag main\n$/);
  rmSync(extra.PION_TEST_DOC_LOG);
  const complete = run(f, 'install.sh', [], { ...extra, PION_TEST_INSTALLED_DOCS: installed + '\nnode/docs@main' });
  assert.doesNotMatch(complete.stdout, /Install these docs now/);
  assert.equal(existsSync(extra.PION_TEST_DOC_LOG), false);
});

test('declining, Enter, EOF or an unrecognized answer skips optional docs and completes installation', t => {
  const f = fixture(t), extra = stubInstaller(f, true);
  f.dist = join(f.dir, "runtime with 'quotes' and $spaces");
  let retry = '';
  for (const input of ['n\n', '\n', '', 'maybe\n']) {
    const result = run(f, 'install.sh', [], extra, 0, input);
    assert.match(result.stdout, /Install these docs now\? \[y\/N\]/);
    assert.match(result.stdout, /Skipped optional docs[\s\S]*==> Ready\./);
    assert.equal(existsSync(extra.PION_TEST_DOC_LOG), false);
    retry = result.stdout.split('\n').find(line => line.startsWith('  node '))?.trim() || '';
    assert.ok(retry, 'skipping should show a command for the whole default bundle');
  }
  const resumed = spawnSync('/bin/sh', ['-c', retry], { cwd: f.home,
    env: { ...process.env, ...extra, HOME: f.home }, encoding: 'utf8', timeout: 30000 });
  assert.equal(resumed.status, 0, resumed.error?.message || resumed.stderr);
  assert.match(resumed.stdout, /7 installed, 0 already present, 0 failed/);
});

test('CI and explicit doc choices never prompt even in a terminal', t => {
  const f = fixture(t), extra = stubInstaller(f, true);
  for (const [args, settings, expected] of [
    [[], { CI: 'true' }, 0],
    [[], { PION_SKIP_DOC_PACKAGES: '1' }, 0],
    [[], { PION_SKIP_DOC_PACKAGES: '0' }, 7],
    [[], { PION_REFRESH_DOC_PACKAGES: '1' }, 7],
    [['--docs', 'none'], {}, 0],
    [['--docs', 'default'], {}, 7],
    [['--docs', 'python'], {}, 1],
  ]) {
    rmSync(extra.PION_TEST_DOC_LOG, { force: true });
    const result = run(f, 'install.sh', /** @type {string[]} */ (args), { ...extra, .../** @type {Record<string,string>} */ (settings) });
    assert.doesNotMatch(result.stdout, /Install these docs now/);
    const lines = existsSync(extra.PION_TEST_DOC_LOG) ? readFileSync(extra.PION_TEST_DOC_LOG, 'utf8').trim().split('\n') : [];
    assert.equal(lines.length, expected);
  }
});

test('doc selection uses catalog aliases, skips exact installed versions and does not mistake a similar name for a match', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const result = run(f, 'install.sh', ['--docs', 'py,python,node,typescript'], {
    ...extra, PION_TEST_INSTALLED_DOCS: '  python/docs@main 1 MB\n  my-node/docs@main 1 MB\n  typescript@5 1 MB',
  });
  const calls = readFileSync(extra.PION_TEST_DOC_LOG, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /--name node\/docs --tag main/);
  assert.match(result.stdout, /1 installed, 2 already present, 0 failed/);
  const refreshed = run(f, 'install.sh', ['--docs', 'python'], {
    ...extra, PION_REFRESH_DOC_PACKAGES: '1', PION_TEST_INSTALLED_DOCS: 'python/docs@main',
  });
  assert.match(refreshed.stdout, /1 installed, 0 already present, 0 failed/);
});

test('optional docs can fail without invalidating a successful runtime installation', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const result = run(f, 'install.sh', ['--docs', 'python,node'], { ...extra, PION_TEST_FAIL_DOC: 'python/docs' });
  assert.ok(existsSync(join(f.dist, 'BUILD_INFO')));
  assert.equal(readlinkSync(join(f.bin, 'pion')), join(f.dist, 'bin/pion'));
  assert.match(result.stdout, /Pion runtime installed\.[\s\S]*Installing optional docs/);
  assert.match(result.stdout, /1 installed, 0 already present, 1 failed/);
  assert.match(result.stderr, /Retry inside Pion: \/context install python/);
  assert.match(result.stderr, /Pion is installed/);
});

test('invalid docs or options fail before changing an existing runtime, and help is read-only', t => {
  const f = fixture(t), extra = stubInstaller(f);
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, 'keep'), 'OLD_RUNTIME');
  for (const args of [['--docs', 'pythno'], ['--docs'], ['--typo']]) {
    run(f, 'install.sh', args, extra, 1);
    assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'OLD_RUNTIME');
    assert.equal(existsSync(f.dist + '.new'), false);
  }
  const help = run(f, 'install.sh', ['--help'], extra);
  assert.match(help.stdout, /Usage: sh install.sh/);
  assert.equal(existsSync(join(f.agent, 'auth.json')), false);
});

test('the default doc bundle is explicit and legacy skip/refresh settings remain usable', t => {
  const f = fixture(t), extra = stubInstaller(f);
  for (const [args, settings, expected] of [
    [['--docs', 'default'], {}, 7],
    [[], { PION_SKIP_DOC_PACKAGES: '0' }, 7],
    [[], { PION_REFRESH_DOC_PACKAGES: '1' }, 7],
    [[], { PION_REFRESH_DOC_PACKAGES: '1', PION_SKIP_DOC_PACKAGES: '1' }, 0],
    [['--docs', 'node'], { PION_SKIP_DOC_PACKAGES: '1' }, 1],
  ]) {
    rmSync(extra.PION_TEST_DOC_LOG, { force: true });
    run(f, 'install.sh', /** @type {string[]} */ (args), { ...extra, .../** @type {Record<string,string>} */ (settings) });
    const lines = existsSync(extra.PION_TEST_DOC_LOG) ? readFileSync(extra.PION_TEST_DOC_LOG, 'utf8').trim().split('\n') : [];
    assert.equal(lines.length, expected);
  }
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
