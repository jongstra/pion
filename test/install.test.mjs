import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync, readlinkSync, cpSync, renameSync } from 'node:fs';
import { tmpdir, type } from 'node:os';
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

/** @param {ReturnType<typeof fixture>} f @param {string} script @param {string[]} args @param {Record<string, string>} [extra] @param {number} [status] */
function run(f, script, args = [], extra = {}, status = 0) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: f.home, PION_AGENT_DIR: f.agent, PION_DIST_DIR: f.dist,
    PION_BIN_DIR: f.bin, ...extra };
  delete env.PION_DIR;
  const result = spawnSync('/bin/sh', [resolve(root, script), ...args], { cwd: f.dir, env, input: '', encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, status, result.error?.message || result.stderr || result.stdout);
  return result;
}

/** @param {ReturnType<typeof fixture>} f */
function stubInstaller(f) {
  const stubs = join(f.dir, 'stubs');
  mkdirSync(stubs);
  // Exercise the complete shell flow without downloads or running an installed
  // agent. Runtime dependency validation has its own production-layout tests.
  writeFileSync(join(stubs, 'npm'), `#!/bin/sh
set -eu
[ -z "$PION_TEST_FAIL_NPM" ] || exit 1
mkdir -p node_modules/.bin node_modules/@earendil-works/pi-coding-agent/dist node_modules/@anthropic-ai/sandbox-runtime
printf 'console.log("SETUP " + process.argv.slice(2) + " " + process.env.PI_CODING_AGENT_DIR); process.exitCode = 1;\n' > bin/setup.mjs
printf '{"version":"fixture"}\n' > node_modules/@earendil-works/pi-coding-agent/package.json
printf 'process.exit(0);\n' > node_modules/@earendil-works/pi-coding-agent/dist/cli.js
printf '#!/bin/sh\nexit 0\n' > node_modules/.bin/pi
chmod +x node_modules/.bin/pi
`, { mode: 0o700 });
  writeFileSync(join(stubs, 'node'), `#!/bin/sh
case "$1" in
  */bin/check-runtime.mjs) exit 0 ;;
  "$PION_DIST_DIR/node_modules/@earendil-works/pi-coding-agent/dist/cli.js")
    if [ "$PION_TEST_FAIL_FINAL" = 1 ]; then echo 'final check failed' >&2; exit 1; fi ;;
esac
exec "$PION_TEST_NODE" "$@"
`, { mode: 0o700 });
  return { PATH: `${stubs}:${process.env.PATH}`, PION_TEST_NODE: process.execPath,
    PION_TEST_FAIL_NPM: '', PION_TEST_FAIL_FINAL: '', PION_LMSTUDIO_URL: 'http://localhost:1234/v1' };
}

test('installer seeds closed policy and safely encodes the endpoint, preserving existing config', t => {
  const f = fixture(t);
  const url = 'http://localhost:1234/a&b|$&/v1';
  const extra = { ...stubInstaller(f), PION_LMSTUDIO_URL: url };
  run(f, 'install.sh', [], extra);
  for (const file of ['LICENSE', 'NOTICE', 'SECURITY.md', 'lib/pi.LICENSE', 'lib/pi-sandbox.LICENSE']) {
    assert.deepEqual(readFileSync(join(f.dist, file)), readFileSync(join(root, file)), file);
  }
  const manifest = JSON.parse(readFileSync(join(f.dist, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(f.dist, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.license, 'Apache-2.0');
  assert.equal(lock.packages[''].license, manifest.license);
  assert.equal(loadEndpoints(f.agent).find(endpoint => endpoint.id === 'lmstudio')?.baseUrl, url);
  const profile = JSON.parse(readFileSync(join(f.agent, 'sandbox.json'), 'utf8'));
  const org = JSON.parse(readFileSync(join(root, 'org-config.json'), 'utf8'));
  assert.deepEqual(profile.network.allowedDomains, org.restrictedDomains);
  const models = readFileSync(join(f.agent, 'models.json'), 'utf8');
  assert.match(models, /^\/\/ Pion LLM endpoints/);
  run(f, 'install.sh', [], { ...extra, PION_LMSTUDIO_URL: 'http://different.example/v1' });
  assert.equal(readFileSync(join(f.agent, 'models.json'), 'utf8'), models);
  assert.ok(!manifest.dependencies['@neuledge/context']);
  assert.ok(!lock.packages['node_modules/@neuledge/context']);
  assert.ok(!manifest.pi.extensions.includes('./extensions/context.ts'));
  assert.throws(() => readlinkSync(join(f.bin, 'pion-context')), { code: 'ENOENT' });
});

test('installer trims staged dependencies without following symlinks or dropping runtime sources', t => {
  const f = fixture(t), extra = stubInstaller(f);
  writeFileSync(join(f.home, 'outside.d.ts'), 'keep');
  writeFileSync(join(f.dir, 'stubs/npm'), `
: > extensions/keep.d.ts
mkdir -p node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64
: > node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe
for arch in arm64 x64; do
  folder=node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/$arch
  mkdir -p "$folder"
  : > "$folder/apply-seccomp"
  : > "$folder/keep"
done
mkdir -p node_modules/zod/src/v4/core/tests node_modules/lovely-mermaid/src node_modules/lovely-mermaid/dist
mkdir -p node_modules/@earendil-works/pi-coding-agent/docs/images node_modules/node-forge/dist
: > node_modules/zod/src/v4/core/tests/validation.ts
: > node_modules/zod/src/v4/core/tests/LICENSE
: > node_modules/zod/src/v4/core/other.ts
: > node_modules/lovely-mermaid/src/render.ts
: > node_modules/lovely-mermaid/dist/render.js
: > node_modules/lovely-mermaid/src/linked.ts
ln -s "$HOME/outside.d.ts" node_modules/lovely-mermaid/dist/linked.js
: > node_modules/@earendil-works/pi-coding-agent/docs/images/exy.png
: > node_modules/@earendil-works/pi-coding-agent/docs/images/interactive-mode.png
: > node_modules/node-forge/dist/forge.min.js
: > node_modules/node-forge/dist/other.min.js
mkdir -p node_modules/openai/src/sub node_modules/openai/sub node_modules/@anthropic-ai/sdk/src
: > node_modules/openai/src/sub/foo.ts
: > node_modules/openai/sub/foo.js
: > node_modules/openai/src/foo.ts
: > node_modules/openai/src/LICENSE
: > node_modules/openai/CHANGELOG.md
: > node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md
mkdir -p node_modules/protobufjs/dist node_modules/@google/genai/dist/node
: > node_modules/protobufjs/dist/protobuf.js
printf '{"version":"3.6.1","exports":{".":{"node":{"import":"./dist/node/index.mjs","require":"./dist/node/index.cjs"}}}}' > node_modules/@google/genai/package.json
ln -s "$HOME/outside.d.ts" node_modules/@google/genai/dist/index.mjs
touch node_modules/@google/genai/dist/index.cjs node_modules/@google/genai/dist/node/index.cjs node_modules/@google/genai/dist/node/index.mjs
: > node_modules/@anthropic-ai/sdk/src/entry.cts
: > node_modules/@anthropic-ai/sdk/entry.cjs
ln -s "$HOME" node_modules/openai/src/external
mkdir -p 'node_modules/fixture/with spaces'
cd 'node_modules/fixture/with spaces'
for file in index.d.ts index.d.mts index.d.cts index.d.ts.map index.d.mts.map index.d.cts.map \\
  index.js.map index.mjs.map index.cjs.map index.js index.mjs index.cjs index.ts data.map cache.tsbuildinfo LICENSE; do
  : > "$file"
done
ln -s "$HOME" linked
ln -s "$HOME/outside.d.ts" link.d.ts
`, { flag: 'a' });
  run(f, 'install.sh', [], extra);
  const folder = join(f.dist, 'node_modules/fixture/with spaces');
  assert.deepEqual(readdirSync(folder).sort(), ['LICENSE', 'data.map', 'index.cjs', 'index.js', 'index.mjs', 'index.ts', 'link.d.ts', 'linked']);
  assert.equal(readFileSync(join(folder, 'link.d.ts'), 'utf8'), 'keep');
  const installed = (/** @type {string} */ name) => existsSync(join(f.dist, 'node_modules', name));
  assert.ok(existsSync(join(f.dist, 'extensions/keep.d.ts')));
  assert.ok(!installed('@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe'));
  // The installer runs a separate Node process, even under test:as-linux.
  for (const arch of ['arm64', 'x64']) {
    const folder = `@anthropic-ai/sandbox-runtime/vendor/seccomp/${arch}`;
    assert.equal(installed(folder + '/apply-seccomp'), type() !== 'Darwin');
    assert.ok(installed(folder + '/keep'));
  }
  assert.ok(!installed('openai/src/sub/foo.ts'));
  assert.ok(!installed('@anthropic-ai/sdk/src/entry.cts'));
  assert.ok(!installed('zod/src/v4/core/tests/validation.ts'));
  assert.ok(!installed('lovely-mermaid/src/render.ts'));
  assert.ok(!installed('@earendil-works/pi-coding-agent/docs/images/exy.png'));
  assert.ok(!installed('node-forge/dist/forge.min.js'));
  assert.ok(!installed('openai/CHANGELOG.md'));
  assert.equal(readlinkSync(join(f.dist, 'node_modules/@google/genai/dist/index.mjs')), join(f.home, 'outside.d.ts'));
  assert.equal(readFileSync(join(f.dist, 'node_modules/@google/genai/dist/index.cjs'), 'utf8'), '', 'leave both SDK files alone if one is linked');
  assert.ok(installed('protobufjs/dist/protobuf.js'), 'keep bundles without the corresponding Node files');
  assert.ok(installed('@earendil-works/pi-coding-agent/CHANGELOG.md'));
  for (const file of ['openai/sub/foo.js', 'openai/src/foo.ts', 'openai/src/LICENSE', 'openai/src/external/outside.d.ts', '@anthropic-ai/sdk/entry.cjs',
    'zod/src/v4/core/tests/LICENSE', 'zod/src/v4/core/other.ts', 'lovely-mermaid/dist/render.js', 'lovely-mermaid/src/linked.ts',
    '@earendil-works/pi-coding-agent/docs/images/interactive-mode.png', 'node-forge/dist/other.min.js']) {
    assert.ok(installed(file), file);
  }
});

test('a linked Pi entry stops trimming before the swap, leaving the previous runtime in place', t => {
  const f = fixture(t), extra = stubInstaller(f);
  run(f, 'install.sh', [], extra);
  writeFileSync(join(f.dist, 'previous'), 'old');
  writeFileSync(join(f.home, 'standalone.js'), 'keep');
  writeFileSync(join(f.dir, 'stubs/npm'), `
cd node_modules/@earendil-works/pi-coding-agent
printf '{"version":"1.12.0"}' > package.json
mkdir -p dist/bundle/chunks
touch dist/bundle/chunks/one.js dist/bundle/cli.js dist/bundle/cli-runtime.js dist/bundle/rpc-entry.js dist/index.js dist/rpc-entry.js
ln -s "$HOME/standalone.js" dist/bundle/index.js
`, { flag: 'a' });
  assert.match(run(f, 'install.sh', [], extra, 1).stderr, /Review the pinned Pi entry points/);
  assert.equal(readFileSync(join(f.home, 'standalone.js'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(f.dist, 'previous'), 'utf8'), 'old');
});

test('a linked TypeBox entry aborts staging and preserves the previous installation', t => {
  const f = fixture(t), extra = stubInstaller(f);
  run(f, 'install.sh', [], extra);
  writeFileSync(join(f.dist, 'previous'), 'old');
  writeFileSync(join(f.home, 'original.mjs'), 'keep');
  writeFileSync(join(f.dir, 'stubs/npm'), `
cp -R "${root}/node_modules/typebox" node_modules/
cd node_modules/typebox
mv build/index.mjs build/index-original.mjs
ln -s "$HOME/original.mjs" build/index.mjs
`, { flag: 'a' });
  assert.match(run(f, 'install.sh', [], extra, 1).stderr, /Unexpected TypeBox entry point/);
  assert.equal(readFileSync(join(f.home, 'original.mjs'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(f.dist, 'previous'), 'utf8'), 'old');
});

// An organization's own template: a guessed address must not become an endpoint.
test('a given LM Studio address is used by a new install, and never added to an organization\'s template', t => {
  const f = fixture(t), copy = join(f.dir, 'copy'), models = join(copy, 'templates/agent/models.json');
  for (const name of ['bin', 'lib', 'templates', 'org-config.json', 'package.json']) cpSync(join(root, name), join(copy, name), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
  const prepare = (/** @type {string} */ agent) => {
    const result = spawnSync(process.execPath, [join(copy, 'bin/prepare-config.mjs')], { encoding: 'utf8',
      env: { ...process.env, HOME: f.home, PI_CODING_AGENT_DIR: agent, PION_LMSTUDIO_URL: 'http://relay:11234/v1' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(prepare(f.agent), /Model server: LM Studio at http:\/\/relay:11234\/v1\./);
  assert.deepEqual(loadEndpoints(f.agent), [{ id: 'lmstudio', baseUrl: 'http://relay:11234/v1' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(f.agent, 'settings.json'), 'utf8')).enabledModels, ['lmstudio/**']);
  writeFileSync(models, '{ "providers": { "your_org": { "baseUrl": "https://models.example/v1" } } }\n');
  const other = join(f.dir, 'other');
  assert.doesNotMatch(prepare(other), /Model server/);
  assert.deepEqual(readFileSync(join(other, 'models.json')), readFileSync(models));
});

// The marker file and the servers are stand-ins: whether a real engine passes
// these addresses on to the host is not seen here.
test('in a container a new install takes the server that runs on the host, and Unsloth Studio there when none does', t => {
  const f = fixture(t), preload = join(f.dir, 'container.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const exists = fs.existsSync, answers = JSON.parse(process.env.PION_TEST_ANSWERS);
fs.existsSync = path => path === '/.dockerenv' || exists(path);
syncBuiltinESMExports();
globalThis.fetch = async url => {
  if (answers.edit) {
    const dir = process.env.PI_CODING_AGENT_DIR;
    if (exists(dir + '/.pion-state.lock')) throw new Error('lock held during server discovery');
    fs.writeFileSync(dir + '/models.json', JSON.stringify({ providers: { edited: { baseUrl: 'https://edited.example/v1' } } }));
  }
  if (url in answers) return Response.json(answers[url]);
  throw new Error('off');
};
`);
  const chosen = (/** @type {Record<string, unknown>} */ answers) => {
    const agent = join(f.dir, `agent-${Object.keys(answers).length}-${Object.keys(answers)[0]?.length}`);
    const result = spawnSync(process.execPath, [`--import=${pathToFileURL(preload).href}`, join(root, 'bin/prepare-config.mjs')], { encoding: 'utf8',
      env: { ...process.env, HOME: f.home, PI_CODING_AGENT_DIR: agent, PION_LMSTUDIO_URL: '', PION_TEST_ANSWERS: JSON.stringify(answers) } });
    assert.equal(result.status, 0, result.stderr);
    return [...loadEndpoints(agent).map(({ id, baseUrl }) => `${id} ${baseUrl}`), /NOTE: no model server/.test(result.stderr)];
  };
  const host = 'http://host.docker.internal';
  assert.deepEqual(chosen({ edit: true, [`${host}:8000/health`]: { engine_pool: {} } }), ['edited https://edited.example/v1', false]);
  assert.deepEqual(chosen({}), [`unsloth ${host}:8888/v1`, true]);
  assert.deepEqual(chosen({ [`${host}:8888/api/health`]: { service: 'Unsloth UI Backend' } }), [`unsloth ${host}:8888/v1`, false]);
  assert.deepEqual(chosen({ [`${host}:8000/health`]: { engine_pool: {} }, [`${host}:1234/api/v0/models`]: { data: [] } }), [`omlx ${host}:8000/v1`, false]);
  assert.deepEqual(chosen({ 'http://172.17.0.1:11234/api/v0/models': { data: [] } }), ['lmstudio http://172.17.0.1:11234/v1', false]);
  assert.deepEqual(chosen({ [`${host}:8000/health`]: { status: 'some other program' } }), [`unsloth ${host}:8888/v1`, true]);
});

test('an existing settings file is given Pion\'s request settings at a reinstall, once, and keeps everything else', t => {
  const f = fixture(t), extra = stubInstaller(f);
  writeFileSync(join(f.agent, '.pion-agent'), 'pion-agent-v1\n');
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
  // A first install has them from the template.
  const fresh = fixture(t);
  const seeded = run(fresh, 'install.sh', [], stubInstaller(fresh));
  assert.doesNotMatch(seeded.stdout, /settings\.json exists/);
  const { httpIdleTimeoutMs, retry, _pionRequestDefaults } = JSON.parse(readFileSync(join(root, 'templates/agent/settings.json'), 'utf8'));
  assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(fresh.agent, 'settings.json'), 'utf8')), { httpIdleTimeoutMs, retry, _pionRequestDefaults });
});

test('only a first install without a given server address starts setup, and what is still needed comes last', t => {
  const f = fixture(t), extra = { ...stubInstaller(f), PION_LMSTUDIO_URL: '', SHELL: '/bin/zsh' };
  // With the sandbox's tools there, only the PATH can be missing.
  for (const tool of ['rg', 'bwrap', 'socat']) writeFileSync(join(f.dir, 'stubs', tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const first = run(f, 'install.sh', [], extra);
  assert.ok(first.stdout.includes(`SETUP --offer ${f.agent}\n`), 'a setup that was stopped does not fail the install');
  // A new Mac does not have the folder in its PATH.
  const last = `SETUP --offer ${f.agent}\n\n==> Before you can start Pion:\n    Add this line to ${f.home}/.zshrc and open a new terminal, or your shell won't find pion:\n      export PATH="${f.bin}:$PATH"\n`;
  assert.ok(first.stdout.endsWith(last), first.stdout.slice(-500));
  const update = run(f, 'install.sh', [], { ...extra, PATH: `${f.bin}:${extra.PATH}` });
  assert.doesNotMatch(update.stdout, /SETUP/, 'an update leaves the choice alone');
  assert.doesNotMatch(update.stdout, /Before you can start/);
  const given = fixture(t);
  assert.doesNotMatch(run(given, 'install.sh', [], stubInstaller(given)).stdout, /SETUP/);
});

test('upgrade retires only its own Context link and leaves standalone docs and tools alone', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const link = join(f.bin, 'pion-context'), standalone = join(f.bin, 'context');
  const docs = join(f.home, '.context/packages');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'notes.db'), 'my docs');
  writeFileSync(standalone, 'my tool');
  symlinkSync(join(f.dist, 'node_modules/.bin/context'), link);
  run(f, 'install.sh', ['--docs', 'none'], extra);
  assert.throws(() => readlinkSync(link), { code: 'ENOENT' });
  symlinkSync(standalone, link);
  run(f, 'install.sh', [], extra);
  assert.equal(readlinkSync(link), standalone);
  assert.equal(readFileSync(standalone, 'utf8'), 'my tool');
  assert.equal(readFileSync(join(docs, 'notes.db'), 'utf8'), 'my docs');
});

test('invalid docs or options fail before changing an existing runtime, and help is read-only', t => {
  const f = fixture(t), extra = stubInstaller(f);
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, 'keep'), 'OLD_RUNTIME');
  for (const args of [['--docs', 'default'], ['--docs', 'python'], ['--docs'], ['--typo']]) {
    run(f, 'install.sh', args, extra, 1);
    assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'OLD_RUNTIME');
    assert.equal(existsSync(f.dist + '.new'), false);
  }
  const help = run(f, 'install.sh', ['--help'], extra);
  assert.match(help.stdout, /Usage: sh install.sh/);
  assert.match(help.stdout, /--stable.*--tag/);
  assert.equal(existsSync(join(f.agent, 'auth.json')), false);
});

test('release installs use a published stable or exact tag, never a branch or fallback', t => {
  const f = fixture(t), remote = join(f.dir, 'remote'), tmp = join(f.dir, 'temp space');
  mkdirSync(remote);
  mkdirSync(tmp);
  const fake = join(f.dir, 'latest.mjs');
  writeFileSync(fake, `globalThis.fetch = async url => {
    if (url !== 'https://api.github.com/repos/jongstra/pion/releases/latest') throw Error('unexpected URL');
    return Response.json(JSON.parse(process.env.FAKE_RELEASE), {status: Number(process.env.FAKE_HTTP || 200)});
  };`);
  const release = { tag_name: 'v1.0.0', draft: false, prerelease: false };
  const env = {
    NODE_OPTIONS: '--import=' + pathToFileURL(fake).href, TMPDIR: tmp, FAKE_RELEASE: JSON.stringify(release),
    GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote).href}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/jongstra/pion.git',
  };
  /** @param {...string} args */
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=a@example.invalid', ...args],
    { cwd: remote, env: { ...process.env, HOME: f.home, ...env } });
  git('init', '-q', '--template=');
  writeFileSync(join(remote, 'install.sh'), 'cat package.json > "$HOME/installed"\n');
  for (const version of ['0.9.4', '1.0.0-rc.8', '1.0.0']) {
    writeFileSync(join(remote, 'package.json'), JSON.stringify({ name: 'pion', version }));
    git('add', '.');
    git('commit', '-qm', version);
    git('tag', '-a', 'v' + version, '-m', version);
  }
  git('branch', 'v1.0.0', 'refs/tags/v1.0.0-rc.8'); // deliberately points to the candidate
  git('tag', 'v9.9.9'); // wrong package version
  const version = () => JSON.parse(readFileSync(join(f.home, 'installed'), 'utf8')).version;
  for (const args of [['--tag', 'v0.9.4'], ['--stable']]) {
    assert.match(run(f, 'install.sh', args, { ...env, PION_BIN_DIR: 'relative' }, 1).stderr, /absolute/);
    assert.equal(existsSync(join(f.home, 'installed')), false);
  }
  for (const exact of ['1.0.0-rc.8', '1.0.0', '0.9.4']) {
    run(f, 'install.sh', ['--tag', 'v' + exact], { ...env, FAKE_RELEASE: 'offline' });
    assert.equal(version(), exact);
  }
  run(f, 'install.sh', ['--stable'], { ...env, GIT_DIR: join(remote, '.git'), GIT_WORK_TREE: remote });
  assert.equal(version(), '1.0.0');
  assert.equal(git('log', '-1', '--pretty=%s').toString().trim(), '1.0.0');
  for (const bad of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.0.0-rc.8' }, { tag_name: 'main' }]) {
    run(f, 'install.sh', ['--stable'], { ...env, FAKE_RELEASE: JSON.stringify({ ...release, ...bad }) }, 1);
  }
  run(f, 'install.sh', ['--stable'], { ...env, FAKE_HTTP: '403' }, 1);
  for (const args of [['--stable', '--tag'], ['--tag'], ['--tag', 'main'], ['--tag', 'v0.9.4', 'other'],
    ['--tag', 'v9.9.9'], ['--tag', 'v8.0.0'], ['--tag', 'v0.9.4^{}']]) run(f, 'install.sh', args, env, 1);
  assert.equal(version(), '1.0.0');
  assert.deepEqual(readdirSync(tmp).filter(n => n.startsWith('pion-release-')), []);
});

test('install refuses a conflicting launcher before changing the runtime', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const pion = join(f.bin, 'pion');
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, 'keep'), 'old');
  writeFileSync(pion, 'my own launcher');
  assert.match(run(f, 'install.sh', [], extra, 1).stderr, /bin\/pion\b/);
  assert.equal(readFileSync(pion, 'utf8'), 'my own launcher');
  assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'old');
});

test('install rejects relative runtime or launcher paths and invalid config destinations before the swap', t => {
  const f = fixture(t), extra = stubInstaller(f);
  assert.match(run(f, 'install.sh', [], { ...extra, PION_DIST_DIR: 'relative' }, 1).stderr, /absolute/);
  assert.match(run(f, 'install.sh', [], { ...extra, PION_BIN_DIR: 'relative' }, 1).stderr, /absolute/);
  assert.equal(existsSync(join(f.dir, 'relative')), false);
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, 'keep'), 'old');
  const invalid = join(f.home, 'not-a-directory');
  writeFileSync(invalid, 'config');
  run(f, 'install.sh', [], { ...extra, PION_AGENT_DIR: invalid }, 1);
  assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'old');
  assert.equal(readFileSync(invalid, 'utf8'), 'config');
  assert.throws(() => readlinkSync(join(f.bin, 'pion')), { code: 'ENOENT' });
});

test('install recovers an interrupted swap even if the new npm install fails', t => {
  const f = fixture(t), extra = stubInstaller(f);
  run(f, 'install.sh', [], extra);
  renameSync(f.dist, f.dist + '.old');
  writeFileSync(join(f.dist + '.old', 'keep'), 'recover me');
  run(f, 'install.sh', [], { ...extra, PION_TEST_FAIL_NPM: '1' }, 1);
  assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'recover me');
  assert.equal(existsSync(f.dist + '.old'), false);
  assert.ok(!readdirSync(f.dir).some(name => name.startsWith('dist.new')));
});

test('install preserves both candidates when a previous upgrade left its backup in place', t => {
  const f = fixture(t), extra = stubInstaller(f);
  for (const dir of [f.dist, f.dist + '.old']) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'keep'), dir);
  }
  assert.match(run(f, 'install.sh', [], { ...extra, PION_TEST_FAIL_FINAL: '1' }, 1).stderr, /backup/);
  for (const dir of [f.dist, f.dist + '.old']) assert.equal(readFileSync(join(dir, 'keep'), 'utf8'), dir);
});

test('runtime swaps cannot move the agent directory or launchers into the backup', t => {
  const f = fixture(t), extra = stubInstaller(f);
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, 'auth.json'), 'keep');
  symlinkSync(f.dir, join(f.home, 'alias'));
  const dirs = [f.dist, join(f.home, 'alias/dist/agent'), f.dist + '.old'];
  const alias = join(f.dir, 'Dist');
  if (existsSync(alias)) dirs.push(alias, join(alias, 'nested'));
  for (const agent of dirs) {
    for (const script of ['install.sh', 'uninstall.sh']) {
      run(f, script, [], { ...extra, PION_AGENT_DIR: agent }, 1);
      assert.equal(readFileSync(join(f.dist, 'auth.json'), 'utf8'), 'keep');
    }
  }
  run(f, 'install.sh', [], { ...extra, PION_BIN_DIR: join(f.dist + '.old', 'bin') }, 1);
  assert.equal(readFileSync(join(f.dist, 'auth.json'), 'utf8'), 'keep');
  assert.equal(existsSync(f.dist + '.old'), false);
  if (existsSync(alias)) {
    const first = fixture(t);
    run(first, 'install.sh', [], { ...extra, PION_AGENT_DIR: join(first.dir, 'Dist') }, 1);
    assert.ok(!existsSync(join(first.dist, 'BUILD_INFO')));
  }
});

test('purge refuses symlink and unsafe directory overrides before removing anything', t => {
  const f = fixture(t);
  const alias = join(f.dir, 'alias');
  symlinkSync(f.agent, alias);
  mkdirSync(f.dist);
  writeFileSync(join(f.agent, 'auth.json'), 'keep');
  const link = join(f.bin, 'pion');
  symlinkSync(join(f.dist, 'bin/pion'), link);
  for (const agent of [alias + '/', f.agent + '/.', f.agent + '/tmp/..', 'custom agent', f.home]) {
    run(f, 'uninstall.sh', ['--purge'], { PION_AGENT_DIR: agent }, 1);
    assert.equal(readFileSync(join(f.agent, 'auth.json'), 'utf8'), 'keep');
    assert.equal(readlinkSync(link), join(f.dist, 'bin/pion'));
  }
  symlinkSync(f.agent, f.dist + '.old');
  run(f, 'uninstall.sh', [], {}, 1);
  assert.equal(readlinkSync(f.dist + '.old'), f.agent);
  assert.equal(readlinkSync(link), join(f.dist, 'bin/pion'));
});

test('Linux readiness follows Bubblewrap even when unshare has different permissions', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const stub = (/** @type {string} */ name, /** @type {string} */ body) =>
    writeFileSync(join(f.dir, 'stubs', name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  stub('uname', 'echo Linux');
  stub('unshare', 'exit 1');
  stub('bwrap', 'exit 0');
  assert.doesNotMatch(run(f, 'install.sh', [], extra).stderr, /namespaces are blocked|could not start a test sandbox/);
  stub('unshare', 'exit 0');
  stub('bwrap', 'exit 1');
  assert.match(run(f, 'install.sh', [], extra).stderr, /Bubblewrap could not start a test sandbox/);
});

test('failed final checks restore the runtime and remove only newly created launchers', t => {
  const f = fixture(t), extra = { ...stubInstaller(f), PION_TEST_FAIL_FINAL: '1' };
  const pion = join(f.bin, 'pion'), context = join(f.bin, 'pion-context');
  assert.match(run(f, 'install.sh', [], extra, 1).stderr, /final check failed/);
  assert.equal(existsSync(f.dist), false);
  for (const link of [pion, context]) assert.throws(() => readlinkSync(link), { code: 'ENOENT' });
  mkdirSync(f.dist);
  writeFileSync(join(f.dist, '.pion-runtime'), 'pion-runtime-v1\n');
  writeFileSync(join(f.dist, 'keep'), 'old');
  symlinkSync(join(f.dist, 'bin/pion'), pion);
  symlinkSync(join(f.dist, 'node_modules/.bin/context'), context);
  writeFileSync(join(f.agent, '.pion-agent'), 'pion-agent-v1\n');
  writeFileSync(join(f.agent, 'auth.json'), 'keep my config');
  assert.match(run(f, 'install.sh', [], extra, 1).stderr, /final check failed/);
  assert.equal(readFileSync(join(f.dist, 'keep'), 'utf8'), 'old');
  assert.equal(readlinkSync(pion), join(f.dist, 'bin/pion'));
  assert.equal(readlinkSync(context), join(f.dist, 'node_modules/.bin/context'));
  assert.equal(readFileSync(join(f.agent, 'auth.json'), 'utf8'), 'keep my config');
});

test('uninstall help and invalid arguments leave runtime, backup, config and launchers alone', t => {
  const f = fixture(t);
  const files = [join(f.agent, 'auth.json'), ...['', '.old', '.new'].map(suffix => join(f.dist + suffix, 'keep'))];
  for (const suffix of ['', '.old', '.new']) mkdirSync(f.dist + suffix);
  for (const file of files) writeFileSync(file, 'keep');
  const link = join(f.bin, 'pion');
  symlinkSync(join(f.dist, 'bin/pion'), link);
  for (const args of [['--help'], ['-h'], ['--typo'], ['--purge', '--dry-run'], ['--purge', '--purge'], ['--help', '--purge']]) {
    const help = args.length === 1 && ['--help', '-h'].includes(args[0]);
    const result = run(f, 'uninstall.sh', args, {}, help ? 0 : 1);
    for (const file of files) assert.equal(readFileSync(file, 'utf8'), 'keep');
    assert.equal(readlinkSync(link), join(f.dist, 'bin/pion'));
    assert.match(help ? result.stdout : result.stderr, /Usage:.*uninstall\.sh/);
  }
});

test('custom purge removes only its configured runtime, credentials and launchers', t => {
  const f = fixture(t), other = join(f.home, '.pion/agent');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'auth.json'), 'OTHER_INSTALL');
  writeFileSync(join(f.agent, 'auth.json'), 'CUSTOM_INSTALL');
  writeFileSync(join(f.agent, '.pion-agent'), 'pion-agent-v1\n');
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

test('install and purge protect the source checkout and its parents through aliases', t => {
  const f = fixture(t), extra = stubInstaller(f);
  const parent = join(f.dir, 'code'), checkout = join(parent, 'repo');
  mkdirSync(checkout, { recursive: true });
  for (const file of ['install.sh', 'uninstall.sh', 'bin', 'lib', 'templates']) {
    cpSync(join(root, file), join(checkout, file), { recursive: true });
  }
  const alias = join(f.dir, 'alias');
  symlinkSync(f.dir, alias);
  writeFileSync(join(checkout, 'note'), 'keep');
  for (const dest of [checkout, parent, join(alias, 'code/repo'), join(alias, 'code')]) {
    for (const script of ['install.sh', 'uninstall.sh']) {
      const result = run(f, join(checkout, script), script === 'install.sh' ? [] : ['--purge'],
        { ...extra, PION_DIST_DIR: dest }, 1);
      assert.match(result.stderr, /contain the Pion checkout/);
      assert.equal(readFileSync(join(checkout, 'note'), 'utf8'), 'keep');
    }
  }
});

test('foreign runtime, backup, staging and purge directories survive along with launcher links', t => {
  for (const suffix of ['', '.old', '.new', 'config']) {
    const f = fixture(t), extra = stubInstaller(f);
    const dir = suffix === 'config' ? f.agent : f.dist + suffix;
    mkdirSync(dir, { recursive: true });
    const sentinel = join(dir, suffix === 'config' ? 'settings.json' : '.keep');
    writeFileSync(sentinel, 'mine');
    const link = join(f.bin, 'pion'), target = join(f.dist, 'bin/pion');
    symlinkSync(target, link);
    if (suffix !== '.new') assert.match(run(f, 'install.sh', [], extra, 1).stderr, /Unrecognized/);
    assert.match(run(f, 'uninstall.sh', ['--purge'], {}, 1).stderr, /Unrecognized/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'mine');
    assert.equal(existsSync(join(dir, '.pion-agent')), false);
    assert.equal(readlinkSync(link), target);
  }
});

test('upgrade recognizes a pre-marker installation and the installed uninstaller can purge it', t => {
  const f = fixture(t), extra = stubInstaller(f);
  run(f, 'install.sh', [], extra);
  for (const [dir, marker] of [[f.agent, '.pion-agent'], [f.dist, '.pion-runtime']]) rmSync(join(dir, marker));
  rmSync(join(f.dist, 'lib/launcher.mjs')); // older releases had a shell-only launcher
  run(f, 'install.sh', [], extra);
  run(f, join(f.dist, 'uninstall.sh'), ['--purge']);
  for (const dir of [f.agent, f.dist]) assert.equal(existsSync(dir), false);
});
