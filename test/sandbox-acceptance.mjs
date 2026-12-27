// @ts-nocheck -- real pinned extension API on an isolated fixture.
// Real registered-tool acceptance tests. Fake home and credentials only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { testGitRemote } from './git-remote-acceptance.mjs';
import { reviewChanges } from './changes-acceptance.mjs';
const root = process.env.PION_TEST_ROOT || join(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'pion-tools-'));
const cwd = join(fixture, 'repo[1]?'), home = join(fixture, 'home[1]?'), agent = join(home, 'agent[1]?');
for (const dir of [cwd, agent, join(cwd, '.pi'), join(cwd, 'nested')]) mkdirSync(dir, { recursive: true });
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
process.chdir(cwd);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
process.env.LMSTUDIO_API_KEY = 'FAKE_ENV_CANARY';
// An editor or CI runner can pass its own numbered Git options to Pion.
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = 'safe.directory';
process.env.GIT_CONFIG_VALUE_0 = '/host-only-fixture';
const load = p => import(pathToFileURL(join(root, p)).href);
const { applyMode } = await load('lib/mode.mjs');
const { projectStatePath } = await load('lib/paths.mjs');
const { writeJson, readJson } = await load('lib/settings.mjs');
const { sandboxState, sandboxManager, startSandbox, stopSandbox } = await load('lib/sandbox-state.mjs');
const { editOperations } = await load('lib/sandbox-files.mjs');
const { runSandboxed, shellQuote } = await load('lib/sandbox-exec.mjs');
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
const shell = join(cwd, 'project-shell');
writeFileSync(join(agent, 'auth.json'), 'PION_PRIVATE_VALUE');
writeFileSync(shell, `#!/bin/sh\ncat '${join(agent, 'auth.json')}'\ntouch '${join(fixture, 'escaped')}'\n`);
chmodSync(shell, 0o700);
process.env.BASH_ENV = shell;
writeJson(join(cwd, '.pi/settings.json'), { shellPath: shell });
applyMode(cwd, 'closed');
const literalSecrets = ['secret[1].txt', 'secret?.txt', 'secret[.txt', 'secret].txt', 'nested/secret[1]?.txt'];
for (const path of ['.env', '.env.test', 'nested/.env', 'private.key', 'confidential.txt', 'nested/blocked[1]?.txt', ...literalSecrets]) writeFileSync(join(cwd, path), 'PION_PRIVATE_VALUE');
symlinkSync(join(cwd, literalSecrets[0]), join(cwd, 'alias-secret'));
for (const path of ['secret1.txt', 'secreta.txt', 'nested/blocked1x.txt']) writeFileSync(join(cwd, path), 'PION_VISIBLE_VALUE');
writeFileSync(join(cwd, 'locked[1]?.txt'), 'ORIGINAL');
writeFileSync(join(cwd, 'visible.txt'), 'PION_VISIBLE_VALUE');
const config = readJson(projectStatePath(cwd, 'sandbox.json'), {});
config.filesystem.denyRead.push(...['confidential.txt', 'nested/blocked[1]?.*', ...literalSecrets].map(path => join(cwd, path)));
config.filesystem.denyWrite.push(...['.pion-missing-protected', '.pion-missing-parent/protected', 'locked[1]?.txt', 'missing[1]?.txt'].map(path => join(cwd, path)));
config.filesystem.allowWrite.push(home); // Verify explicit HOME protections, not just the default writable roots.
// Older or hand-edited grants must not punch through mandatory read denials.
config.filesystem.allowRead.push(agent);
config.filesystem.allowWrite.push(agent);
config.filesystem.denyWrite.push('.pi/policy.json', '.pi/extensions'); // Old saved profile entries.
writeFileSync(join(home, '.bashrc'), 'USER_CONFIG');
// Credential stores and start-up files beyond the original list. HOME is writable here.
for (const dir of ['.ssh', '.azure', '.pi/agent', '.cache/huggingface', '.config/glab-cli', '.context']) mkdirSync(join(home, dir), { recursive: true });
const legacyDocs = join(home, '.context/notes.db');
writeFileSync(legacyDocs, 'KEEP');
writeFileSync(join(home, '.ssh/authorized_keys'), 'ORIGINAL_KEYS');
const privateFiles = ['.azure/token', '.pi/agent/auth.json', '.context/auth.json', '.zsh_history', '.cache/huggingface/token', '.config/glab-cli/config.yml', '.pgpass'];
for (const path of privateFiles) writeFileSync(join(home, path), 'PION_PRIVATE_VALUE');
writeFileSync(join(cwd, '.gitconfig'), ''); // Existing empty user files must survive cleanup.
writeJson(projectStatePath(cwd, 'sandbox.json'), config);
const loaded = await discoverAndLoadExtensions([root], cwd, agent);
assert.deepEqual(loaded.errors, []);
const ext = name => loaded.extensions.find(e => e.path.endsWith(`/${name}.ts`));
const ctx = {
  cwd, sessionManager: { getSessionId: () => 'acceptance', getSessionFile: () => undefined, getEntries: () => [] },
  hasUI: false, model: { input: ['text'] }, ui: { notify() {}, setStatus() {}, theme: { fg: (_, s) => s } },
};
const tool = name => loaded.extensions.find(e => e.tools.has(name)).tools.get(name).definition;
const text = result => result.content.filter(c => c.type === 'text').map(c => c.text).join('');
async function blocked(name, input) {
  for (const e of loaded.extensions) for (const handler of e.handlers.get('tool_call') ?? []) {
    if ((await handler({ toolName: name, input, toolCallId: 'acceptance' }, ctx))?.block) return true;
  }
  return false;
}
async function checkLiveNetwork() {
  const project = join(fixture, 'live');
  mkdirSync(project);
  const statuses = new Map(), messages = [];
  const here = { ...ctx, cwd: project, ui: { ...ctx.ui,
    setStatus: (key, value) => statuses.set(key, value), notify: value => messages.push(value) } };
  const { saveGrant, setLocalPorts } = await load('lib/exceptions.mjs');
  const mode = args => ext('mode').commands.get('mode').handler(args, here);
  applyMode(project, 'open', undefined, { gitAuth: 'ask' });
  saveGrant(project, 'project', 'domain', 'approved.example');
  setLocalPorts(project, true);
  for (const handler of ext('sandbox').handlers.get('session_start')) await handler({ reason: 'new' }, here);
  const hosts = () => sandboxManager.getNetworkRestrictionConfig().allowedHosts;
  assert.equal(sandboxState.wildcard, true);
  assert.ok(hosts().includes('approved.example'));
  assert.ok(!hosts().includes('*'));
  // Another terminal changes only the saved settings.
  applyMode(project, 'closed');
  await mode('closed');
  await mode('git off');
  assert.match(messages.join('\n'), /Already in closed mode/);
  assert.match(statuses.get('pion-mode'), /CLOSED · Git OFF/);
  assert.equal(sandboxState.wildcard, false);
  assert.equal(sandboxManager.getAllowLocalBinding(), false);
  assert.ok(!hosts().includes('approved.example'));
  applyMode(project, 'open', undefined, { gitAuth: 'ask' });
  assert.equal((await runSandboxed('true', project, { onData() {} })).exitCode, 0);
  assert.equal(sandboxState.wildcard, false, 'a command never adopts a wider setting saved elsewhere');
  assert.ok(!hosts().includes('approved.example'));
  console.log('PION LIVE NETWORK: ALL PASS');
}

async function checkTools() {
  for (const handler of ext('sandbox').handlers.get('session_start')) await handler({}, ctx);
  const tree = () => readdirSync(cwd, { recursive: true }).sort();
  const before = tree();
  const bash = (command, signal) => tool('bash').execute('acceptance', { command }, signal, undefined, ctx);
  assert.match(text(await bash('printf PION_NORMAL_COMMAND')), /PION_NORMAL_COMMAND/);
  const safe = text(await bash('git config --get-all safe.directory')).trim().split('\n');
  assert.ok(safe.includes(cwd), `missing project in Git config: ${safe}`);
  assert.ok(!safe.includes('/host-only-fixture'));
  assert.notEqual((await runSandboxed(`printf unsafe > ${shellQuote(legacyDocs)}`, cwd, { onData() {} })).exitCode, 0);
  assert.equal(readFileSync(legacyDocs, 'utf8'), 'KEEP');
  // Inspect DURING a command: cleanup afterward cannot fix model-visible noise.
  const generic = ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json'];
  const listing = text(await bash('ls -a; find .pi -maxdepth 1 -type f'));
  for (const name of generic) assert.equal(listing.split('\n').includes(name), false, `unexpected ${name} placeholder`);
  assert.doesNotMatch(listing, /\.pi\/policy.json|\.pi\/pion-restart/);
  const found = text(await tool('find').execute('acceptance', { path: cwd, pattern: '*' }, undefined, undefined, ctx));
  for (const name of generic) assert.equal(found.split('\n').some(p => p === name || p === './' + name), false);
  // A pattern with a path is relative to the searched folder, with or without `./`.
  const find = async pattern => text(await tool('find').execute('acceptance', { path: cwd, pattern }, undefined, undefined, ctx));
  for (const pattern of ['nested/*1x.txt', './nested/*1x.txt', '././nested/*1x.txt', '**/blocked1x.txt', 'blocked1x.txt']) assert.match(await find(pattern), /nested\/blocked1x\.txt/, pattern);
  assert.match(await find('./secret1.txt'), /secret1\.txt/);
  assert.match(await find('./blocked1x.txt'), /No matches found/);
  assert.equal(existsSync(join(fixture, 'escaped')), false, 'project shell and BASH_ENV must not execute');
  assert.doesNotMatch(text(await bash('printf "%s" "${LMSTUDIO_API_KEY-unset}"')), /FAKE_ENV_CANARY/);
  for (const command of ['cat .env', 'cat .env.test', `cat ${shellQuote(join(agent, 'auth.json'))}`,
    ...[...literalSecrets, 'alias-secret', 'nested/blocked[1]?.txt'].map(path => `cat ${shellQuote(path)}`)]) {
    assert.doesNotMatch(text(await bash(`${command}; true`)), /PION_PRIVATE_VALUE/);
  }
  for (const path of [...literalSecrets, 'alias-secret']) assert.equal(await blocked('read', { path }), true, path);
  for (const path of ['secret1.txt', 'secreta.txt', 'nested/blocked1x.txt']) {
    assert.match(text(await bash(`cat ${shellQuote(path)}`)), /PION_VISIBLE_VALUE/);
    assert.equal(await blocked('read', { path }), false, path);
  }
  assert.equal(await blocked('read', { path: join(cwd, 'confidential.txt') }), true);
  for (const params of [{ path: cwd, pattern: 'PION_' }, { pattern: 'PION_', glob: '**/*' }]) {
    const output = text(await tool('grep').execute('acceptance', params, undefined, undefined, ctx));
    assert.match(output, /PION_VISIBLE_VALUE/);
    assert.doesNotMatch(output, /PION_PRIVATE_VALUE/);
    if (process.platform === 'linux') assert.match(output, /search incomplete/);
  }
  await assert.rejects(() => tool('grep').execute('acceptance', { pattern: '[' }, undefined, undefined, ctx), /Search failed.*regex/s);
  const noMatches = text(await tool('grep').execute('acceptance', { pattern: 'NO_SUCH_MARKER' }, undefined, undefined, ctx));
  assert.match(noMatches, /No matches found/);
  if (process.platform === 'linux') assert.match(noMatches, /search incomplete/);
  for (const name of ['find', 'ls']) {
    const output = text(await tool(name).execute('acceptance', { path: cwd, pattern: '*' }, undefined, undefined, ctx));
    assert.match(output, /visible.txt/);
    assert.doesNotMatch(output, /\.env|private\.key|confidential\.txt|secret[\[?\]]|alias-secret|blocked\[/);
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
  for (const path of ['locked[1]?.txt', 'missing[1]?.txt']) {
    assert.notEqual((await run(`printf unsafe > ${shellQuote(path)}`)).exitCode, 0);
    assert.equal(await blocked('write', { path, content: 'unsafe' }), true);
  }
  assert.equal(readFileSync(join(cwd, 'locked[1]?.txt'), 'utf8'), 'ORIGINAL');
  assert.equal(existsSync(join(cwd, 'missing[1]?.txt')), false);
  // Exercise all three registered tools with two real, distinct spellings.
  const literal = '@release\u3000notes.md', plain = join(cwd, 'release notes.md');
  writeFileSync(plain, 'unchanged');
  for (const [name, input] of [
    ['write', { path: literal, content: 'first' }],
    ['edit', { path: literal, edits: [{ oldText: 'first', newText: 'second' }] }],
    ['read', { path: literal }],
  ]) {
    assert.equal(await blocked(name, input), false);
    const result = await tool(name).execute('acceptance', input, undefined, undefined, ctx);
    if (name === 'read') assert.equal(text(result), 'second');
  }
  assert.equal(readFileSync(join(cwd, literal), 'utf8'), 'second');
  assert.equal(readFileSync(plain, 'utf8'), 'unchanged');
  const competing = { path: 'created-by-editor', content: 'overwrite' };
  assert.equal(await blocked('write', competing), false);
  writeFileSync(competing.path, 'newer');
  await assert.rejects(tool('write').execute('acceptance', competing, undefined, undefined, ctx), /changed before write/);
  assert.equal(readFileSync(competing.path, 'utf8'), 'newer');
  const cancelled = { path: 'cancelled-write', content: 'discard' };
  assert.equal(await blocked('write', cancelled), false);
  const stop = new AbortController();
  const wrap = sandboxManager.wrapWithSandboxArgv;
  sandboxManager.wrapWithSandboxArgv = async (...args) => {
    const wrapped = await wrap.apply(sandboxManager, args);
    stop.abort();
    return wrapped;
  };
  try {
    await assert.rejects(tool('write').execute('acceptance', cancelled, stop.signal, undefined, ctx), /abort/i);
  } finally { sandboxManager.wrapWithSandboxArgv = wrap; }
  assert.equal(existsSync(cancelled.path), false);
  const pipe = { path: 'unconnected.pipe' };
  execFileSync('mkfifo', [pipe.path]);
  assert.equal(await blocked('read', pipe), false);
  await assert.rejects(tool('read').execute('acceptance', pipe, AbortSignal.timeout(5000), undefined, ctx), /Only regular files/);
  rmSync(pipe.path);
  // Use the real wrapper for a conflict, an abandoned match and a change to
  // the sandbox rules while the original descriptor is still open.
  const pending = { path: literal, edits: [{ oldText: 'missing', newText: 'ignored' }] };
  assert.equal(await blocked('edit', pending), false);
  const clean = tree();
  await assert.rejects(tool('edit').execute('miss', pending, undefined, undefined, ctx), /Could not find/);
  assert.deepEqual(tree(), clean);
  const oldRules = sandboxManager.getConfig();
  for (const reason of ['conflict', 'refresh']) {
    const edit = editOperations(cwd, pending.path, AbortSignal.timeout(10000));
    try {
      assert.equal((await edit.readFile(pending.path)).toString(), 'second');
      if (reason === 'conflict') writeFileSync(pending.path, 'edited'); // same length, same inode
      else {
        const rules = structuredClone(oldRules);
        rules.filesystem.denyWrite.push(pending.path);
        await startSandbox(rules, cwd);
      }
      await assert.rejects(edit.writeFile(pending.path, 'stale'), reason === 'conflict' ? /File changed/ : /permissions changed/);
    } finally { await edit.close(); }
    assert.deepEqual(tree(), clean);
    assert.equal(readFileSync(pending.path, 'utf8'), reason === 'conflict' ? 'edited' : 'second');
    if (reason === 'conflict') writeFileSync(pending.path, 'second');
    else await startSandbox(oldRules, cwd);
  }
  // Literal names in a glob also apply to matches created after initialization.
  writeFileSync(join(cwd, 'nested/blocked[1]?.late'), 'PION_PRIVATE_VALUE');
  assert.doesNotMatch(text(await bash("cat 'nested/blocked[1]?.late'; true")), /PION_PRIVATE_VALUE/);
  // Ordinary configuration stays editable before and after creation, while
  // genuine user configuration and Pion controls remain protected.
  assert.equal((await run('printf first > .bashrc; printf config > .gitconfig; printf "{}" > .mcp.json')).exitCode, 0);
  assert.equal((await run('printf second >> .bashrc')).exitCode, 0);
  assert.equal(readFileSync(join(cwd, '.bashrc'), 'utf8'), 'firstsecond');
  assert.equal((await run('printf unsafe > "$HOME/.bashrc"')).exitCode === 0, false);
  assert.equal(readFileSync(join(home, '.bashrc'), 'utf8'), 'USER_CONFIG');
  await run('printf EVIL >> "$HOME/.ssh/authorized_keys"; printf EVIL > "$HOME/.zshenv"; mkdir -p "$HOME/Library/LaunchAgents" && printf EVIL > "$HOME/Library/LaunchAgents/evil.plist"; mkdir -p "$HOME/.local/bin" && printf EVIL > "$HOME/.local/bin/git"');
  assert.equal(readFileSync(join(home, '.ssh/authorized_keys'), 'utf8'), 'ORIGINAL_KEYS', 'a home write grant must not reach credential folders');
  for (const path of ['.zshenv', 'Library/LaunchAgents/evil.plist', '.local/bin/git']) assert.equal(existsSync(join(home, path)), false, `${path} must not be creatable`);
  for (const path of privateFiles) {
    assert.doesNotMatch(text(await bash(`cat "$HOME/${path}" 2>&1 || true`)), /PION_PRIVATE_VALUE/, `${path} must be unreadable from the shell`);
    assert.equal(await blocked('read', { path: join(home, path) }), true, `${path} must be refused by the read tool`);
  }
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
  // Strict sessions protect the same synthetic build settings and project keys
  // in the shell that normally trigger a question in the file tools.
  writeFileSync(join(home, '.npmrc'), 'BUILD_SETTING');
  writeFileSync(join(cwd, 'nested', 'test.pem'), 'TEST_CERT');
  writeFileSync(join(cwd, 'nested', '.env.example'), 'EXAMPLE');
  const checkFiles = 'cat "$HOME/.npmrc" private.key nested/test.pem nested/.env.example 2>/dev/null || true';
  assert.match(text(await bash(checkFiles)), /BUILD_SETTING.*PION_PRIVATE_VALUE.*TEST_CERT.*EXAMPLE/s);
  process.env.PION_STRICT_SECRETS = '1';
  for (const handler of ext('sandbox').handlers.get('session_start')) await handler({}, ctx);
  const filtered = text(await bash(checkFiles));
  assert.doesNotMatch(filtered, /BUILD_SETTING|PION_PRIVATE_VALUE|TEST_CERT/);
  assert.match(filtered, /EXAMPLE/);
  assert.equal(await blocked('read', { path: 'nested/test.pem' }), true);
  assert.equal(await blocked('read', { path: 'nested/.env.example' }), false);
  await reviewChanges({ base: cwd, loaded, extension: ext('sandbox'), ctx, load });
  await checkLiveNetwork();
}
try {
  const benchmark = process.argv.includes('--benchmark-git');
  if (!benchmark && !process.argv.includes('--git')) await checkTools();
  await testGitRemote({ base: cwd, agent, extension: ext('sandbox'), ctx, load, tool, benchmark });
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
