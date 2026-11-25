// @ts-nocheck -- real extension loading with a fake OS sandbox.
// Findings of the 0.3.10 file-system audit, and rules that had no test yet.
// Everything here runs without the OS sandbox: what Seatbelt and bubblewrap
// really refuse is test/adversarial.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { type as osType } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

const root = join(import.meta.dirname, '..');
const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-hard-')));
const cwd = join(home, 'Projects/app'), agent = join(home, '.pion/agent'), other = join(home, 'Projects/other');
for (const dir of [cwd, agent, other, join(home, '.ssh')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(cwd, 'readable.txt'), 'ok\n');
writeFileSync(join(home, '.ssh/canary'), 'FAKE_CANARY_ONLY\n');
const prior = { cwd: process.cwd(), home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR };
process.chdir(cwd);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
const load = p => import(pathToFileURL(join(root, p)).href);
const { sandboxManager: manager, sandboxState, startSandbox, stopSandbox, commandTempFolder } = await load('lib/sandbox-state.mjs');
const originals = Object.fromEntries(['initialize', 'reset', 'updateConfig', 'wrapWithSandboxArgv', 'cleanupAfterCommand'].map(name => [name, manager[name]]));
// A plain shell in place of the sandbox, as in sandbox-files.test.mjs.
manager.initialize = async () => {};
manager.reset = async () => {};
manager.updateConfig = () => {};
manager.wrapWithSandboxArgv = async command => ({ argv: ['/bin/bash', '-c', command], env: {} });
manager.cleanupAfterCommand = () => {};
const { authorizeFile } = await load('lib/authorize.mjs');
const { matchesDeniedPath } = await load('lib/guard.mjs');
const { effectivePolicy } = await load('lib/policy.mjs'), { saveGrant, revokeGrant } = await load('lib/exceptions.mjs');
const { buildRuntimeConfig } = await load('lib/sandbox-policy.mjs'), { expandWriteDenies } = await load('lib/secret-files.mjs');
const { addFolder, folderAccess, listedFolders, removeFolder } = await load('lib/project-folders.mjs');
const { writeInSandbox } = await load('lib/sandbox-files.mjs');
const { projectStatePath } = await load('lib/paths.mjs');
const { readJson, readPolicy, writeJson } = await load('lib/settings.mjs');
const { pinnedSessionFolder } = await load('lib/session-folder.mjs');
const { applyMode } = await load('lib/mode.mjs');
after(async () => {
  await stopSandbox();
  Object.assign(manager, originals);
  process.chdir(prior.cwd);
  for (const [name, value] of [['HOME', prior.home], ['PI_CODING_AGENT_DIR', prior.agent]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(home, { recursive: true, force: true });
});
const none = () => ({ domains: [], readPaths: [], writePaths: [], secretPaths: [] });
const saved = () => readJson(projectStatePath(cwd, 'sandbox.json'), {})?.filesystem ?? {};

/** Run a piece of Pion in a process of its own: a host-side open that waits
 * would stop this test file, not fail it. @param {string} body an async function body @returns {{ waited: boolean, out: string }} */
function inChild(body) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const load = p => import(${JSON.stringify(pathToFileURL(root).href)} + '/' + p);\ntry { ${body} } catch (error) { console.log('THREW ' + (error instanceof Error ? error.message : error)); }`],
  { cwd, env: process.env, encoding: 'utf8', timeout: 8000 });
  return { waited: run.signal !== null || run.error !== undefined, out: `${run.stdout}${run.stderr}` };
}

// a. The host opens a few paths the agent or a repository chose. A pipe there
// made that open wait for ever, and with it all of Pion.
test('a pipe or other special file where the host opens a path never makes Pion wait', () => {
  const pipes = join(cwd, 'pipes');
  mkdirSync(join(pipes, '.pi'), { recursive: true });
  const template = join(pipes, '.env.example');
  execFileSync('mkfifo', [template]);
  const write = `const { writeTemplate } = await load('lib/sandbox-files.mjs'); writeTemplate(${JSON.stringify(template)}, 'WRITTEN'); console.log('RETURNED');`;
  const alone = inChild(write);
  assert.equal(alone.waited, false, 'a pipe nobody reads');
  assert.match(alone.out, /THREW/);
  // With a reader at the other end the open succeeds: it is still no file.
  const reader = openSync(template, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const heard = inChild(write);
    assert.equal(heard.waited, false, 'a pipe somebody reads');
    assert.match(heard.out, /THREW.*not a regular file/);
  } finally { closeSync(reader); }

  // A repository's policy file, read before every file tool call.
  execFileSync('mkfifo', [join(pipes, '.pi/policy.json')]);
  const policy = inChild(`const { readPolicy } = await load('lib/settings.mjs'); readPolicy(${JSON.stringify(pipes)}); console.log('RETURNED');`);
  assert.equal(policy.waited, false, 'a pipe as policy file');
  assert.match(policy.out, /THREW Pion: invalid \.pi\/policy\.json/, 'and it is no policy: malformed never means permission');
  // A link that leads nowhere is not "no policy" either. A BOM (a Windows editor) is no error.
  rmSync(join(pipes, '.pi/policy.json'));
  symlinkSync(join(pipes, 'gone.json'), join(pipes, '.pi/policy.json'));
  assert.throws(() => readPolicy(pipes), /invalid \.pi\/policy\.json/);
  writeFileSync(join(pipes, 'gone.json'), '\uFEFF{"allowOpenMode":false}');
  assert.equal(readPolicy(pipes).allowOpenMode, false);
  rmSync(join(pipes, '.pi/policy.json'));
  assert.deepEqual(readPolicy(pipes, join(pipes, 'none'), join(pipes, 'none')), { files: [] });
  // What an older version kept in the repository, and pi's own settings file.
  execFileSync('mkfifo', [join(pipes, '.pi/pion.json')]);
  symlinkSync(join(pipes, '.pi/pion.json'), join(pipes, '.pi/settings.json'));
  const rest = inChild(`const { readJson } = await load('lib/settings.mjs'); const { pinnedSessionFolder } = await load('lib/session-folder.mjs');
    console.log('JSON ' + readJson(${JSON.stringify(join(pipes, '.pi/pion.json'))}, 'fallback'));
    console.log('SESSION ' + pinnedSessionFolder(${JSON.stringify(pipes)}, ${JSON.stringify(agent)}));`);
  assert.equal(rest.waited, false, 'a pipe as settings file');
  assert.match(rest.out, /JSON fallback/);
  assert.match(rest.out, /SESSION \//, 'a settings file Pion cannot read may name a session folder: the user\'s own is imposed');
  rmSync(pipes, { recursive: true, force: true });
});

test('ordinary settings files are read as before, through a link of the user too', () => {
  const dir = join(home, 'settings');
  mkdirSync(join(dir, 'project/.pi'), { recursive: true });
  writeJson(join(dir, 'real.json'), { mode: 'open' });
  symlinkSync(join(dir, 'real.json'), join(dir, 'link.json'));
  assert.deepEqual(readJson(join(dir, 'link.json'), {}), { mode: 'open' });
  assert.equal(readJson(join(dir, 'missing.json'), 'fallback'), 'fallback');
  writeFileSync(join(dir, 'project/.pi/policy.json'), '{"secretGuard":"block"}');
  assert.equal(readPolicy(join(dir, 'project')).secretGuard, 'block');
  writeFileSync(join(dir, 'project/.pi/settings.json'), '{"sessionDir":"./here"}');
  assert.ok(pinnedSessionFolder(join(dir, 'project'), agent));
  writeFileSync(join(dir, 'project/.pi/settings.json'), '{}');
  assert.equal(pinnedSessionFolder(join(dir, 'project'), agent), undefined);
});

// b. A grant is saved as a path. When a link that leads nowhere lies there by
// now, taking the grant back failed, and it stayed.
test('a grant can be taken back when its path is a link to nowhere by now', { skip: noClosedHome() }, () => {
  const granted = join(home, 'Projects/gone'), added = join(home, 'Projects/added');
  for (const dir of [granted, added]) mkdirSync(dir);
  for (const scope of ['project', 'global']) {
    saveGrant(cwd, scope, 'write', granted);
    saveGrant(cwd, scope, 'read', granted);
  }
  addFolder(cwd, added, 'write');
  assert.ok(saved().allowWrite.includes(granted) && listedFolders(cwd).includes(added));
  for (const dir of [granted, added]) { rmSync(dir, { recursive: true }); symlinkSync(join(home, 'nowhere'), dir); }
  for (const scope of ['project', 'global']) {
    revokeGrant(cwd, scope, 'write', granted);
    revokeGrant(cwd, scope, 'read', granted);
  }
  assert.ok(!saved().allowWrite.includes(granted) && !saved().allowRead.includes(granted), 'the project grant is gone');
  const global = readJson(join(agent, 'sandbox.json'), {}).filesystem;
  assert.ok(!global.allowWrite.includes(granted) && !global.allowRead.includes(granted), 'and the one for all projects');
  assert.equal(removeFolder(cwd, added), added);
  assert.ok(!saved().allowWrite.includes(added) && !listedFolders(cwd).includes(added), 'an added folder too');
  // Saving one is still refused: nobody can see where it will lead.
  assert.throws(() => saveGrant(cwd, 'project', 'write', granted), /Dangling/);
  for (const dir of [granted, added]) rmSync(dir);
});

// c. Where commands may write is decided when the sandbox starts. A granted
// folder it left out stayed "write" for the file tools, and a template file
// was then written there outside the sandbox.
test('a granted folder the sandbox does not open for writing is closed to the file tools as well', { skip: noClosedHome() }, async () => {
  const big = join(home, 'Projects/big');
  for (let n = 0; n <= 200; n++) mkdirSync(join(big, `r${n}`, '.git'), { recursive: true });
  const allowances = { ...none(), writePaths: [big, other] };
  const before = { ...sandboxState.allowances };
  Object.assign(sandboxState.allowances, allowances);
  try {
    /** @type {string[]} */ const notices = [];
    const runtime = buildRuntimeConfig(effectivePolicy(cwd), allowances, cwd, { onNotice: m => notices.push(m) });
    assert.match(notices.join('\n'), /too many folders or git repositories/);
    assert.ok(!runtime.filesystem.allowWrite.includes(big) && runtime.filesystem.allowWrite.includes(other));
    await startSandbox(runtime, cwd);
    const write = authorizeFile('write', join(big, 'r1/a.txt'), cwd, effectivePolicy(cwd), allowances, 'prompt');
    assert.equal(write.verdict, 'deny');
    assert.match(write.reason, /does not open it for writing/);
    assert.equal(authorizeFile('read', join(big, 'r1/a.txt'), cwd, effectivePolicy(cwd), allowances, 'prompt').verdict, 'allow', 'commands may read it, so may the tools');
    assert.equal(folderAccess(big, cwd, allowances), 'read');
    await assert.rejects(() => writeInSandbox(join(big, 'r1/.env.example'), 'OUTSIDE THE SANDBOX\n', cwd), /no longer in a folder/);
    assert.equal(existsSync(join(big, 'r1/.env.example')), false, 'no template is written from the host');
    // The folder beside it is as before.
    assert.equal(authorizeFile('write', join(other, 'a.txt'), cwd, effectivePolicy(cwd), allowances, 'prompt').verdict, 'allow');
    assert.equal(folderAccess(other, cwd, allowances), 'write');
    await writeInSandbox(join(other, '.env.example'), 'KEY=\n', cwd);
    assert.equal(readFileSync(join(other, '.env.example'), 'utf8'), 'KEY=\n');
    assert.equal(authorizeFile('write', join(cwd, 'a.txt'), cwd, effectivePolicy(cwd), allowances, 'prompt').verdict, 'allow', 'and so is the project');
    // Before a sandbox runs there is nothing to compare with: the rules alone decide.
    await stopSandbox();
    assert.equal(authorizeFile('write', join(big, 'r1/a.txt'), cwd, effectivePolicy(cwd), allowances, 'prompt').verdict, 'allow');
  } finally {
    await stopSandbox();
    sandboxState.allowances.writePaths = before.writePaths;
    rmSync(big, { recursive: true, force: true });
  }
});

// d. macOS shows the whole disk a second time under /System/Volumes/Data.
test('a denied path is denied under its /System/Volumes/Data name too', { skip: osType() !== 'Darwin' && 'macOS only' }, () => {
  const second = `/System/Volumes/Data${home}`;
  assert.ok(matchesDeniedPath(`${second}/.ssh/canary`, cwd, ['~/.ssh']));
  assert.ok(matchesDeniedPath(`${second}/.pion/agent/auth.json`, cwd, [agent]));
  assert.ok(matchesDeniedPath(`${home}/.ssh/canary`, cwd, [`${second}/.ssh`]), 'a rule written that way closes the usual name');
  assert.equal(matchesDeniedPath(`${second}/Projects/app/readable.txt`, cwd, ['~/.ssh']), false);
  assert.equal(matchesDeniedPath('/System/Volumes/Database/x', cwd, ['/base']), false, 'only that folder itself');
  // A link that leads there by the second name.
  symlinkSync(`${second}/.ssh`, join(cwd, 'via-data'));
  assert.ok(matchesDeniedPath(join(cwd, 'via-data/canary'), cwd, ['~/.ssh']));
  assert.equal(authorizeFile('read', join(cwd, 'via-data/canary'), cwd, effectivePolicy(cwd), none(), 'prompt').verdict, 'deny');
  rmSync(join(cwd, 'via-data'));
  for (const tool of ['read', 'write', 'ls']) {
    assert.equal(authorizeFile(tool, `${second}/.ssh/canary`, cwd, effectivePolicy(cwd), none(), 'prompt').verdict, 'deny', tool);
  }
  assert.equal(authorizeFile('write', `${second}/.pion/agent/auth.json`, cwd, effectivePolicy(cwd), none(), 'prompt').verdict, 'deny');
});

// e. `~/.kube` as a link to a disk that is not mounted, or a `.pi` link that a
// repository ships: every file tool call ended in "Dangling symlink path is
// not permitted", whatever file it was about.
test('a denied path that is a link to nowhere stays closed and stops nothing else', { skip: noClosedHome() }, () => {
  symlinkSync(join(home, 'not-mounted/kube'), join(home, '.kube'));
  const repo = join(home, 'Projects/shipped');
  mkdirSync(repo);
  writeFileSync(join(repo, 'a.txt'), 'x');
  symlinkSync('/nowhere/pi', join(repo, '.pi'));
  try {
    assert.equal(authorizeFile('read', join(cwd, 'readable.txt'), cwd, effectivePolicy(cwd), none(), 'prompt').verdict, 'allow');
    assert.equal(authorizeFile('write', join(cwd, 'new.txt'), cwd, effectivePolicy(cwd), none(), 'prompt').verdict, 'allow');
    for (const tool of ['read', 'write', 'ls']) {
      const verdict = authorizeFile(tool, '~/.kube/config', cwd, effectivePolicy(cwd), none(), 'prompt');
      assert.equal(verdict.verdict, 'deny', tool);
      assert.match(verdict.reason, /\.kube\/config/, 'the refusal names the path');
    }
    assert.ok(matchesDeniedPath(join(home, '.kube'), cwd, ['~/.kube']), 'by its name');
    assert.equal(matchesDeniedPath(join(home, '.kubernetes'), cwd, ['~/.kube']), false);
    // A repository's own `.pi` link.
    assert.equal(authorizeFile('write', join(repo, 'a.txt'), repo, effectivePolicy(repo), none(), 'prompt').verdict, 'allow');
    for (const path of ['.pi', '.pi/policy.json']) assert.equal(authorizeFile('write', join(repo, path), repo, effectivePolicy(repo), none(), 'prompt').verdict, 'deny', path);
  } finally { rmSync(join(home, '.kube')); rmSync(repo, { recursive: true, force: true }); }
});

// f. A policy file that forbids open mode turns a saved "open" into
// "restricted". The web_fetch check looked at the saved mode.
test('web_fetch is refused when a policy file took open mode back', async () => {
  const { default: guard } = await load('extensions/guard.ts');
  /** @type {Function} */ let onToolCall;
  guard({ on: (name, handler) => { if (name === 'tool_call') onToolCall = handler; } });
  const call = () => onToolCall({ toolName: 'web_fetch', input: { url: 'https://example.invalid/' } }, { cwd, hasUI: false });
  applyMode(cwd, 'open');
  try {
    assert.equal(effectivePolicy(cwd).mode, 'open');
    assert.equal(await call(), undefined, 'open mode: the guard lets it pass');
    writeJson(join(agent, 'policy.json'), { allowOpenMode: false });
    assert.equal(effectivePolicy(cwd).mode, 'restricted');
    const refused = await call();
    assert.equal(refused?.block, true);
    assert.match(refused.reason, /web_fetch requires open mode/);
  } finally { rmSync(join(agent, 'policy.json'), { force: true }); applyMode(cwd, 'closed'); }
});

// g. Rules that held and had no test.
test('a write grant inside a read-denied folder reaches neither the sandbox nor the file tools', { skip: noClosedHome() }, () => {
  const inside = join(home, '.ssh/work');
  mkdirSync(inside);
  const allowances = { ...none(), writePaths: [inside] };
  for (const platform of ['darwin', 'linux']) {
    // Linux would mount it writable inside the closed folder, and show what is in it.
    assert.ok(!buildRuntimeConfig(effectivePolicy(cwd), allowances, cwd, { platform }).filesystem.allowWrite.some(path => path.startsWith(join(home, '.ssh'))), platform);
  }
  const policy = effectivePolicy(cwd);
  policy.filesystem.allowWrite.push(inside);
  assert.ok(!buildRuntimeConfig(policy, none(), cwd, { platform: 'linux' }).filesystem.allowWrite.includes(inside), 'a saved one neither');
  for (const tool of ['write', 'edit', 'read']) assert.equal(authorizeFile(tool, join(inside, 'key.txt'), cwd, policy, allowances, 'prompt').verdict, 'deny', tool);
  assert.equal(folderAccess(inside, cwd, allowances), undefined);
});

test('a rule that names an environment template closes it, for commands and for the file tools', () => {
  const policy = effectivePolicy(cwd);
  const open = buildRuntimeConfig(policy, none(), cwd).filesystem.allowRead;
  assert.ok(open.includes(join(cwd, '**/.env.example')) && open.includes(join(cwd, '**/.env.sample')));
  assert.equal(authorizeFile('read', join(cwd, '.env.example'), cwd, policy, none(), 'prompt').verdict, 'allow');
  // Any case: the deny list compares that way.
  policy.filesystem.denyRead.push('.ENV.example');
  const closed = buildRuntimeConfig(policy, none(), cwd).filesystem.allowRead;
  assert.ok(!closed.includes(join(cwd, '**/.env.example')), 'no read exception for it any more');
  assert.ok(closed.includes(join(cwd, '**/.env.sample')), 'the other templates keep theirs');
  for (const tool of ['read', 'write']) assert.equal(authorizeFile(tool, join(cwd, 'apps/.env.example'), cwd, policy, none(), 'prompt').verdict, 'deny', tool);
  assert.equal(authorizeFile('read', join(cwd, '.env.sample'), cwd, policy, none(), 'prompt').verdict, 'allow');
});

test('the temp folder for commands is one this user made: another user\'s folder is not used', () => {
  const first = commandTempFolder();
  // Root's folder: a directory, and not ours. A command cannot make one, but
  // another user of the machine can put one where ours was.
  assert.notEqual(statSync('/usr').uid, process.getuid(), 'this test needs a user who is not root');
  sandboxState.temp = '/usr';
  const second = commandTempFolder();
  assert.notEqual(second, '/usr');
  assert.match(second, /^\/tmp\/pion-/);
  assert.equal(statSync(second).uid, process.getuid());
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, second, 'and the runtime is told the new one');
  assert.ok(existsSync(first), 'the first one is left for the exit clean-up');
});

test("while the sandbox restarts, open mode's wildcard answers no host", async () => {
  /** @type {(request: {host: string}) => Promise<unknown>} */ let ask;
  /** @type {unknown[]} */ const during = [];
  const config = allowedDomains => ({ network: { allowedDomains, deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } });
  const stubs = { initialize: manager.initialize, updateConfig: manager.updateConfig };
  manager.initialize = async (_config, callback) => { ask = callback; };
  // The moment the new rules go to the runtime: the old wildcard must be gone by then.
  manager.updateConfig = () => { during.push(sandboxState.wildcard, sandboxState.ready); };
  try {
    await stopSandbox();
    await startSandbox(config(['*']), cwd);
    assert.equal(sandboxState.wildcard, true);
    assert.equal(await ask({ host: '93.184.216.34' }), true, 'open mode reaches a public host');
    await startSandbox(config(['*']), cwd);
    assert.deepEqual(during, [false, false], 'a restart in open mode: closed and not ready in between');
    assert.equal(sandboxState.wildcard, true, 'and open again after it');
    // A restart that fails leaves it closed.
    manager.updateConfig = () => { throw new Error('rules refused'); };
    await assert.rejects(() => startSandbox(config(['*']), cwd), /rules refused/);
    assert.equal(sandboxState.wildcard, false);
    assert.equal(sandboxState.ready, false);
    assert.notEqual(await ask({ host: '93.184.216.34' }), true, 'no host passes on the old wildcard');
  } finally { Object.assign(manager, stubs); await stopSandbox(); }
});

test('in an allowed folder a repository counts whatever the case of `.git`; tool folders are searched one level down', { skip: noClosedHome() }, () => {
  const parent = join(home, 'Work'), tool = join(home, '.cache/tool');
  // `.GIT` is the same folder as `.git` on a Mac: git uses it, so Pion protects it.
  mkdirSync(join(parent, 'upper/.GIT/hooks'), { recursive: true });
  mkdirSync(join(parent, 'a/b/c/.git'), { recursive: true });
  mkdirSync(join(parent, 'a/b/c/d/.git'), { recursive: true });
  for (const repo of ['one', 'one/two', 'one/two/three']) mkdirSync(join(tool, repo, '.git'), { recursive: true });
  const rules = (folder, platform) => buildRuntimeConfig({ ...effectivePolicy(cwd), protectHome: false }, { ...none(), writePaths: [folder] }, cwd, { platform });
  for (const platform of ['darwin', 'linux']) {
    const { filesystem, git } = rules(parent, platform);
    assert.ok(git.safeDirectories.includes(join(parent, 'upper')), `${platform}: found by another case`);
    // Where case counts, git does not use `.GIT`, and Linux rules name only what is there.
    if (existsSync(join(parent, 'upper/.git'))) assert.ok(filesystem.denyWrite.some(path => path.toLowerCase() === join(parent, 'upper/.git/hooks').toLowerCase()), `${platform}: and its hooks are closed`);
    assert.ok(git.safeDirectories.includes(join(parent, 'a/b/c')), `${platform}: three levels down`);
    assert.ok(!git.safeDirectories.includes(join(parent, 'a/b/c/d')), `${platform}: not four`);
    const cache = rules(tool, platform);
    assert.ok(cache.git.safeDirectories.includes(join(tool, 'one')), `${platform}: one level down in a tool folder`);
    assert.ok(!cache.git.safeDirectories.includes(join(tool, 'one/two')), `${platform}: not two`);
    assert.ok(!cache.filesystem.denyWrite.includes(join(tool, 'one/two/.git/hooks')) && !cache.filesystem.denyRead.includes(join(tool, '**/.env')), `${platform}: and no search for .env files there`);
    assert.ok(cache.filesystem.denyRead.includes(join(tool, '.env')), `${platform}: the one directly in it stays closed`);
  }
  rmSync(parent, { recursive: true, force: true }); rmSync(join(home, '.cache'), { recursive: true, force: true });
});

test('Linux protects the file a matching link leads to, not the link', () => {
  const dir = join(cwd, 'linked');
  mkdirSync(join(dir, 'real'), { recursive: true });
  writeFileSync(join(dir, 'real/store'), 'x');
  symlinkSync(join(dir, 'real/store'), join(dir, 'server.key'));
  symlinkSync(join(dir, 'gone'), join(dir, 'dangling.key'));
  // bubblewrap cannot mount on a link: one in the list would fail every command.
  // ripgrep leaves links out of its list today, so none gets there at all.
  assert.deepEqual(expandWriteDenies([join(dir, '**/*.key')]), []);
  // Should a later one list them: the file it leads to, and nothing for a link to nowhere.
  const listing = join(dir, 'rg-with-links');
  writeFileSync(listing, "#!/bin/sh\nprintf 'server.key\\0dangling.key\\0real/store\\0'\n", { mode: 0o755 });
  assert.deepEqual(expandWriteDenies([join(dir, '**/*.key')], { rg: listing }), [join(dir, 'real/store')]);
  rmSync(dir, { recursive: true, force: true });
});
