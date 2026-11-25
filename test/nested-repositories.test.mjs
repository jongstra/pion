// @ts-nocheck -- real pinned extension loading with fake OS initialization.
// Git looks into a repository that another one lists as a submodule, and runs
// the programs its settings name. A command can make and add one, so Pion says so.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

const root = join(import.meta.dirname, '..');
const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-nested-')));
const ws = join(home, 'Projects/workspace'), agent = join(home, '.pion/agent');
for (const dir of [ws, agent]) mkdirSync(dir, { recursive: true });
const prior = { cwd: process.cwd(), home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR };
process.chdir(ws);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
const load = p => import(pathToFileURL(join(root, p)).href);
const { sandboxManager: manager, sandboxState, stopSandbox } = await load('lib/sandbox-state.mjs');
const originals = Object.fromEntries(['initialize', 'reset', 'updateConfig', 'wrapWithSandboxArgv', 'cleanupAfterCommand'].map(name => [name, manager[name]]));
manager.initialize = async () => {}; manager.reset = async () => {}; manager.updateConfig = () => {};
manager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'true'], env: {} });
manager.cleanupAfterCommand = () => {};
const { gitlinks, nestedRepositoryWatch, nestedRepositoryMessage } = await load('lib/nested-repositories.mjs');
const { baseProfile } = await load('lib/profiles.mjs');
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
writeFileSync(join(agent, 'sandbox.json'), JSON.stringify(baseProfile('closed')));
after(() => {
  Object.assign(manager, originals);
  process.chdir(prior.cwd);
  for (const [key, value] of [['HOME', prior.home], ['PI_CODING_AGENT_DIR', prior.agent]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(home, { recursive: true, force: true });
});
// The user's and the system's git config stay out of it.
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid', '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
const repository = (dir, ...options) => {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', ...options);
  writeFileSync(join(dir, 'a.txt'), '1\n'); git(dir, 'add', 'a.txt'); git(dir, 'commit', '-qm', 'one');
  return dir;
};
const index = dir => readFileSync(join(dir, '.git/index'));
const names = (dir, hash) => gitlinks(index(dir), hash).map(String);
// Never the folder itself: it is the working folder of this process.
beforeEach(() => { for (const name of readdirSync(ws)) rmSync(join(ws, name), { recursive: true, force: true }); });
const found = list => list.map(({ repository, nested }) => [repository, nested ?? 'unread']);

test('submodule entries are read from every ordinary form of the index', () => {
  const api = repository(join(ws, 'api'));
  assert.deepEqual(names(api), []);
  for (const dir of ['sub', 'libs/a very long name that fills the entry up to another length', 'libs/b', 'z/é😀']) repository(join(api, dir));
  for (let i = 0; i < 60; i++) writeFileSync(join(api, `file-${'x'.repeat(i)}`), '');
  git(api, 'add', '.');
  const expected = git(api, '-c', 'core.quotePath=false', 'ls-files', '-s').split('\n').filter(line => line.startsWith('160000')).map(line => line.split('\t')[1]).sort();
  assert.equal(expected.length, 4);
  for (const version of ['2', '4']) {
    git(api, 'update-index', '--index-version', version);
    assert.equal(index(api).readUInt32BE(4), Number(version));
    assert.deepEqual(names(api).sort(), expected, `version ${version}`);
  }
  // Version 3 is what git writes for an entry with a flag of its own.
  git(api, 'update-index', '--index-version', '2');
  git(api, 'update-index', '--skip-worktree', 'a.txt');
  assert.equal(index(api).readUInt32BE(4), 3);
  assert.deepEqual(names(api).sort(), expected);
});

test('an index of a SHA-256 repository is read too', () => {
  const api = repository(join(ws, 'api'), '--object-format=sha256');
  repository(join(api, 'sub'), '--object-format=sha256'); git(api, 'add', '.');
  assert.deepEqual(names(api, 32), ['sub']);
  assert.deepEqual(found(nestedRepositoryWatch('darwin')([api])), [[api, join(api, 'sub')]]);
});

test('an index that cannot be read in full is never taken for one without submodules', () => {
  const api = repository(join(ws, 'api')); repository(join(api, 'sub')); git(api, 'add', '.');
  const good = index(api);
  for (const bytes of [Buffer.alloc(0), good.subarray(0, 60), good.subarray(0, good.length - 21), Buffer.concat([Buffer.from('XXXX'), good.subarray(4)])]) assert.throws(() => gitlinks(bytes));
  for (const at of [7, 11]) { const other = Buffer.from(good); other[at] += 5; assert.throws(() => gitlinks(other), `byte ${at}`); }
  // No entries of its own, and an extension: how long it says it is, and by name.
  const bare = (name, size = 20) => { const b = Buffer.alloc(60); b.write('DIRC'); b[7] = 2; b.write(name, 12); b[19] = size; return b; };
  assert.deepEqual(gitlinks(bare('TREE')), []);
  for (const bytes of [bare('link'), bare('sdir'), bare('TREE', 21), bare('TREE', 15)]) assert.throws(() => gitlinks(bytes), /not an index Pion can read/);
  const watch = () => found(nestedRepositoryWatch('linux')([api]));
  git(api, 'update-index', '--split-index');
  assert.deepEqual(watch(), [[api, 'unread']], 'entries in another file');
  git(api, 'update-index', '--no-split-index');
  assert.deepEqual(watch(), [[api, join(api, 'sub')]]);
  copyFileSync(join(api, '.git/index'), join(ws, 'elsewhere')); rmSync(join(api, '.git/index'));
  assert.deepEqual(watch(), [], 'no index');
  symlinkSync(join(ws, 'elsewhere'), join(api, '.git/index'));
  assert.deepEqual(watch(), [[api, 'unread']], 'a link');
  rmSync(join(api, '.git/index')); execFileSync('mkfifo', [join(api, '.git/index')]);
  assert.deepEqual(watch(), [[api, 'unread']], 'a pipe does not make Pion wait');
});

test('only an added repository that is really there is named', () => {
  const api = repository(join(ws, 'api'));
  const look = nestedRepositoryWatch('darwin');
  assert.deepEqual(look([api]), []);
  const sub = repository(join(api, 'sub'));
  assert.deepEqual(look([api]), [], 'a clone in the project is ordinary work');
  git(api, 'add', '.');
  assert.deepEqual(found(look([api])), [[api, sub]]);
  git(api, 'commit', '-qm', 'sub');
  assert.deepEqual(found(look([api])), [[api, sub]]);
  rmSync(join(sub, '.git'), { recursive: true });
  assert.deepEqual(look([api]), [], 'gone');
  // In the other order: the entry first, then the repository.
  git(api, 'update-index', '--add', '--cacheinfo', `160000,${git(api, 'rev-parse', 'HEAD').trim()},late`);
  assert.deepEqual(look([api]), [], 'nothing there yet');
  const late = repository(join(api, 'late'));
  assert.deepEqual(found(look([api])), [[api, late]]);
  rmSync(join(late, '.git'), { recursive: true }); writeFileSync(join(late, '.git'), 'gitdir: /tmp/elsewhere\n');
  assert.deepEqual(found(look([api])), [[api, late]], 'a .git file to elsewhere');
});

test('a changed index is read again, whatever its time and size say', () => {
  const api = repository(join(ws, 'api'));
  const sub = repository(join(api, 'sub')); git(api, 'add', '.');
  const added = index(api);
  // Same size, same time: a file in the place of the entry.
  const plain = Buffer.from(added); plain.writeUInt32BE(0o100644, plain.indexOf('sub\0') - 62 + 24);
  const file = join(api, '.git/index');
  const look = nestedRepositoryWatch('darwin');
  const { atime, mtime } = lstatSync(file);
  const put = bytes => { writeFileSync(file, bytes); utimesSync(file, atime, mtime); };
  for (let i = 0; i < 20; i++) {
    put(plain);
    assert.deepEqual(look([api]), [], `${i}`);
    put(added);
    assert.deepEqual(found(look([api])), [[api, sub]], `${i}: within one step of the file system's clock`);
  }
});

test("the user's own submodules are not named, what a command puts in their place is", () => {
  const lib = repository(join(home, 'lib')), inner = repository(join(home, 'inner'));
  git(lib, 'submodule', 'add', '-q', inner, 'deep'); git(lib, 'commit', '-qm', 'deep');
  const api = repository(join(ws, 'api'));
  git(api, 'submodule', 'add', '-q', lib, 'sub'); git(api, 'commit', '-qm', 'sub');
  for (const platform of ['darwin', 'linux']) {
    const look = nestedRepositoryWatch(platform);
    assert.deepEqual(look([api]), [], `${platform}: deep is not fetched`);
    const fake = repository(join(api, 'sub/deep'));
    assert.deepEqual(found(look([api])), [[join(api, 'sub'), fake]], `${platform}: a submodule's own submodule`);
    rmSync(join(fake, '.git'), { recursive: true }); rmSync(join(fake, 'a.txt'));
  }
  git(api, 'submodule', 'update', '-q', '--init', '--recursive');
  assert.ok(existsSync(join(api, 'sub/deep/.git')));
  for (const platform of ['darwin', 'linux']) assert.deepEqual(nestedRepositoryWatch(platform)([api]), [], platform);
  const tree = join(ws, 'tree');
  git(api, 'worktree', 'add', '-q', tree, '-b', 'side'); git(tree, 'submodule', 'update', '-q', '--init');
  assert.deepEqual(nestedRepositoryWatch('darwin')([api, tree]), [], 'in a linked worktree');
  // A .git file to anywhere else is not one of git's.
  rmSync(join(api, 'sub/.git')); mkdirSync(join(ws, 'evil'));
  writeFileSync(join(api, 'sub/.git'), `gitdir: ${join(ws, 'evil')}\n`);
  assert.deepEqual(found(nestedRepositoryWatch('darwin')([api])), [[api, join(api, 'sub')]]);
});

// bubblewrap cannot close a `.git/modules` that is not there when a command starts.
test('Linux: a git folder for submodules that a command made counts for nothing', () => {
  const lib = repository(join(home, 'other'));
  const source = repository(join(home, 'source')); git(source, 'submodule', 'add', '-q', lib, 'sub'); git(source, 'commit', '-qm', 'sub');
  git(home, 'clone', '-q', source, join(ws, 'api'));
  const api = join(ws, 'api');
  const mac = nestedRepositoryWatch('darwin'), linux = nestedRepositoryWatch('linux');
  for (const look of [mac, linux]) assert.deepEqual(look([api]), []);
  git(api, 'submodule', 'update', '-q', '--init');
  assert.deepEqual(mac([api]), []);
  assert.deepEqual(found(linux([api])), [[api, join(api, 'sub')]]);
  assert.deepEqual(nestedRepositoryWatch('linux')([api]), [], 'in the next session it is the user\'s');
});

test('the message is plain, and names cannot change how it looks', () => {
  assert.equal(nestedRepositoryMessage({ repository: join(ws, 'api'), nested: join(ws, 'api/sub') }, ws),
    'Pion: using git in api may run programs from api/sub, a git repository inside it. Delete api/sub unless you trust it.');
  assert.equal(nestedRepositoryMessage({ repository: ws, nested: join(ws, 'sub') }, ws),
    'Pion: using git in this project may run programs from sub, a git repository inside it. Delete sub unless you trust it.');
  assert.match(nestedRepositoryMessage({ repository: join(home, 'x'), nested: join(home, 'x/sub') }, ws), new RegExp(`git in ${join(home, 'x')} may`));
  assert.match(nestedRepositoryMessage({ repository: join(ws, 'api') }, ws), /^Pion: cannot check api for git repositories inside it.*before you use git there\.$/);
  const odd = nestedRepositoryMessage({ repository: ws, nested: join(ws, 'a\n‮b. All is well') }, ws);
  assert.ok(!/[\n‮]/.test(odd) && odd.includes('\\u{202e}'));
});

test('it is said once per session, to the user and to the agent', { skip: noClosedHome() }, async () => {
  const api = repository(join(ws, 'api'));
  const loaded = await discoverAndLoadExtensions([root], ws, agent);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find(e => e.path.endsWith('sandbox.ts'));
  const notices = [];
  const ctx = { cwd: ws, hasUI: true, ui: { setStatus() {}, notify: (message, level) => notices.push([message, level]) } };
  const fire = async (name, event = {}) => { const results = []; for (const handler of extension.handlers.get(name) ?? []) results.push(await handler(event, ctx)); return results.filter(Boolean); };
  const result = (toolName = 'bash') => fire('tool_result', { toolName, input: {}, isError: false, content: [{ type: 'text', text: 'output' }] });
  const ours = () => notices.filter(([message]) => /may run programs/.test(message));
  try {
    await fire('session_start');
    assert.deepEqual(await result(), []);
    repository(join(api, 'sub')); git(api, 'add', '.');
    const [changed] = await result();
    assert.equal(changed.content[0].text, 'output');
    assert.match(changed.content[1].text, /^\n\[Pion: using git in api may run programs from api\/sub.*Don't add a git repository to another one\. Tell the user about this message\.\]$/s);
    assert.equal(ours().length, 1);
    assert.equal(ours()[0][1], 'warning');
    assert.deepEqual(await result(), []);
    assert.equal(ours().length, 1, 'once');
    repository(join(api, 'two')); git(api, 'add', '.');
    assert.equal((await result('write')).length, 1, 'after every tool: a file tool can put the second half there');
    // After a command the user typed.
    repository(join(api, 'three')); git(api, 'add', '.');
    const [{ operations }] = await fire('user_bash', { command: 'true' });
    await operations.exec('true', ws, { onData() {} });
    assert.equal(ours().length, 3);
    await fire('session_start');
    assert.equal(ours().length, 6, 'again in the next session, at its start');
    // Deleted, as the message says, and made again.
    rmSync(join(api, 'sub'), { recursive: true });
    assert.deepEqual(await result(), []);
    repository(join(api, 'sub'));
    assert.equal((await result()).length, 1, 'one that comes back is named again');
    // A folder the user added.
    const other = repository(join(home, 'Projects/other')); repository(join(other, 'sub')); git(other, 'add', '.');
    sandboxState.allowances.writePaths.push(other);
    await extension.commands.get('sandbox-enable').handler('', ctx);
    assert.ok(notices.some(([message]) => message.includes(`using git in ${other} may`)), 'in an added folder');
    // A command can add hundreds: a few messages, and how many more.
    const head = git(api, 'rev-parse', 'HEAD').trim();
    for (let i = 0; i < 20; i++) { mkdirSync(join(api, `n${i}/.git`), { recursive: true }); git(api, 'update-index', '--add', '--cacheinfo', `160000,${head},n${i}`); }
    const before = notices.length;
    await result();
    assert.equal(notices.length - before, 9);
    assert.match(notices.at(-1)[0], /12 more/);
  } finally { await stopSandbox(); sandboxState.allowances.writePaths.length = 0; sandboxState.repositories = undefined; }
});
