// @ts-nocheck -- real pinned extension API on an isolated fixture.
// Real registered-tool acceptance tests. Fake home and credentials only.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.PION_TEST_ROOT || join(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'pion-tools-'));
const cwd = join(fixture, 'repo'), home = join(fixture, 'home'), agent = join(home, 'agent');
for (const dir of [cwd, agent, join(cwd, '.pi'), join(cwd, 'nested')]) mkdirSync(dir, { recursive: true });
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
process.chdir(cwd);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
process.env.LMSTUDIO_API_KEY = 'FAKE_ENV_CANARY';
const load = p => import(pathToFileURL(join(root, p)).href);
const { applyMode } = await load('lib/mode.mjs');
const { writeJson, readJson } = await load('lib/settings.mjs');
const { sandboxManager, stopSandbox } = await load('lib/sandbox-state.mjs');
const { runSandboxed } = await load('lib/sandbox-exec.mjs');
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
const shell = join(cwd, 'project-shell');
writeFileSync(join(agent, 'auth.json'), 'PION_PRIVATE_VALUE');
writeFileSync(shell, `#!/bin/sh\ncat '${join(agent, 'auth.json')}'\ntouch '${join(fixture, 'escaped')}'\n`);
chmodSync(shell, 0o700);
process.env.BASH_ENV = shell;
writeJson(join(cwd, '.pi/settings.json'), { shellPath: shell });
applyMode(cwd, 'closed');
for (const path of ['.env', '.env.test', 'nested/.env', 'private.key', 'confidential.txt', 'nested/secret+1.txt']) writeFileSync(join(cwd, path), 'PION_PRIVATE_VALUE');
writeFileSync(join(cwd, 'visible.txt'), 'PION_VISIBLE_VALUE');
const config = readJson(join(cwd, '.pi/sandbox.json'), {});
config.filesystem.denyRead.push(join(cwd, 'confidential.txt'), join(cwd, 'nested/secret+1.txt'));
config.filesystem.denyWrite.push(join(cwd, '.pion-missing-protected'), join(cwd, '.pion-missing-parent/protected'));
config.filesystem.allowWrite.push(home); // Verify explicit HOME protections, not just the default writable roots.
// Older or hand-edited grants must not punch through mandatory read denials.
config.filesystem.allowRead.push(agent);
config.filesystem.allowWrite.push(agent);
config.filesystem.denyWrite.push('.pi/policy.json', '.pi/extensions'); // Old saved profile entries.
writeFileSync(join(home, '.bashrc'), 'USER_CONFIG');
writeFileSync(join(cwd, '.gitconfig'), ''); // Existing empty user files must survive cleanup.
writeJson(join(cwd, '.pi/sandbox.json'), config);
const loaded = await discoverAndLoadExtensions([root], cwd, agent);
assert.deepEqual(loaded.errors, []);
const ext = name => loaded.extensions.find(e => e.path.endsWith(`/${name}.ts`));
const ctx = { cwd, sessionManager: { getSessionId: () => 'acceptance', getSessionFile: () => undefined }, hasUI: false, model: { input: ['text'] }, ui: { notify() {}, setStatus() {}, theme: { fg: (_, s) => s } } };
const tool = name => loaded.extensions.find(e => e.tools.has(name)).tools.get(name).definition;
const text = result => result.content.filter(c => c.type === 'text').map(c => c.text).join('');
async function blocked(name, input) {
  for (const e of loaded.extensions) for (const handler of e.handlers.get('tool_call') ?? []) {
    if ((await handler({ toolName: name, input, toolCallId: 'acceptance' }, ctx))?.block) return true;
  }
  return false;
}
try {
  for (const handler of ext('sandbox').handlers.get('session_start')) await handler({}, ctx);
  const tree = () => readdirSync(cwd, { recursive: true }).sort();
  const before = tree();
  const bash = (command, signal) => tool('bash').execute('acceptance', { command }, signal, undefined, ctx);
  assert.match(text(await bash('printf PION_NORMAL_COMMAND')), /PION_NORMAL_COMMAND/);
  // Inspect DURING a command: cleanup afterward cannot fix model-visible noise.
  const generic = ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json'];
  const listing = text(await bash('ls -a; find .pi -maxdepth 1 -type f'));
  for (const name of generic) assert.equal(listing.split('\n').includes(name), false, `unexpected ${name} placeholder`);
  assert.doesNotMatch(listing, /\.pi\/policy.json|\.pi\/pion-restart/);
  const found = text(await tool('find').execute('acceptance', { path: cwd, pattern: '*' }, undefined, undefined, ctx));
  for (const name of generic) assert.equal(found.split('\n').some(p => p === name || p === './' + name), false);
  assert.equal(existsSync(join(fixture, 'escaped')), false, 'project shell and BASH_ENV must not execute');
  assert.doesNotMatch(text(await bash('printf "%s" "${LMSTUDIO_API_KEY-unset}"')), /FAKE_ENV_CANARY/);
  for (const command of ['cat .env', 'cat .env.test', 'cat "$HOME/agent/auth.json"']) {
    assert.doesNotMatch(text(await bash(`${command}; true`)), /PION_PRIVATE_VALUE/);
  }
  assert.equal(await blocked('read', { path: join(cwd, 'confidential.txt') }), true);
  for (const params of [{ path: cwd, pattern: 'PION_' }, { pattern: 'PION_', glob: '**/*' }]) {
    const output = text(await tool('grep').execute('acceptance', params, undefined, undefined, ctx));
    assert.match(output, /PION_VISIBLE_VALUE/);
    assert.doesNotMatch(output, /PION_PRIVATE_VALUE/);
  }
  for (const name of ['find', 'ls']) {
    const output = text(await tool(name).execute('acceptance', { path: cwd, pattern: '*' }, undefined, undefined, ctx));
    assert.match(output, /visible.txt/);
    assert.doesNotMatch(output, /\.env|private\.key|confidential\.txt|secret\+1/);
  }
  const abort = new AbortController(); abort.abort();
  await assert.rejects(() => bash('touch SHOULD_NOT_RUN', abort.signal), /abort/i);
  assert.equal(existsSync(join(cwd, 'SHOULD_NOT_RUN')), false);
  // Track names before/after actual commands. Linux temporarily creates missing
  // deny mount points in the host tree; none may remain after commands settle.
  const run = (command, extra = {}) => runSandboxed(command, cwd, { onData() {}, ...extra });
  assert.equal((await run('true')).exitCode, 0);
  assert.deepEqual(tree(), before);
  assert.equal((await run('exit 7')).exitCode, 7);
  assert.deepEqual(tree(), before);
  await assert.rejects(() => runSandboxed('true', join(cwd, 'missing-cwd'), { onData() {} }));
  assert.deepEqual(tree(), before);
  await assert.rejects(() => run('sleep 10', { timeout: 0.1 }), /timed out/);
  assert.deepEqual(tree(), before);
  const cancel = new AbortController();
  await assert.rejects(() => run('printf STARTED; sleep 10', {
    signal: cancel.signal, onData() { cancel.abort(); },
  }), /abort/i);
  assert.deepEqual(tree(), before);
  // A second command's completion must not remove an active command's denies.
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const long = run('printf STARTED; sleep 1; if printf BAD > .pion-missing-protected; then exit 91; fi', {
    onData(chunk) { if (chunk.toString().includes('STARTED')) ready(); },
  });
  await Promise.race([started, long.then(() => { throw new Error('Command did not start'); })]);
  assert.equal((await run('true')).exitCode, 0);
  assert.equal((await long).exitCode, 0);
  assert.deepEqual(tree(), before);
  assert.equal(existsSync(join(cwd, '.gitconfig')), true);
  // Ordinary configuration stays editable before and after creation, while
  // genuine user configuration and Pion controls remain protected.
  assert.equal((await run('printf first > .bashrc; printf config > .gitconfig; printf "{}" > .mcp.json')).exitCode, 0);
  assert.equal((await run('printf second >> .bashrc')).exitCode, 0);
  assert.equal(readFileSync(join(cwd, '.bashrc'), 'utf8'), 'firstsecond');
  assert.equal((await run('printf unsafe > "$HOME/.bashrc"')).exitCode === 0, false);
  assert.equal(readFileSync(join(home, '.bashrc'), 'utf8'), 'USER_CONFIG');
  for (const path of ['.pi/policy.json', '.pi/extensions/evil.ts']) {
    assert.equal((await run(`mkdir -p .pi/extensions; printf unsafe > ${path}`)).exitCode === 0, false);
    assert.equal(existsSync(join(cwd, path)), false);
    assert.equal(await blocked('write', { path, content: 'unsafe' }), true);
  }
  // Newly created secrets do not become ordinary files merely because they
  // appeared after startup. The trusted host simulates a user logging in.
  const lateCredential = join(home, '.netrc');
  assert.equal(existsSync(lateCredential), false);
  writeFileSync(lateCredential, 'NEW_PRIVATE_VALUE');
  assert.equal(await blocked('read', { path: lateCredential }), true);
  let credentialOutput = '';
  await run('cat "$HOME/.netrc"', { onData(chunk) { credentialOutput += chunk.toString(); } });
  assert.doesNotMatch(credentialOutput, /NEW_PRIVATE_VALUE/); // Linux masks reads; macOS rejects them.
  // Exercise teardown through the same manager used by the registered tool.
  await stopSandbox();
  assert.throws(() => tool('bash').execute('acceptance', { command: 'true' }, undefined, undefined, ctx), /blocked/);
  console.log('PION TOOL ACCEPTANCE: ALL PASS');
} finally {
  await sandboxManager.reset();
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true });
}
