import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, realpathSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, type } from 'node:os';
import { dirname, join } from 'node:path';
import { allowedDomains, matchesPattern, buildRuntimeConfig, observe, sameLook, extractDomainsFromCommand, homeContentRules, writeRoots } from '../lib/sandbox-policy.mjs';
import { gitProtections, gitSafeDirectories } from '../lib/git-protections.mjs';
import { scanSandbox, scanWhileTyping } from '../lib/sandbox-scan.mjs';
import { expandWriteDenies, foldersWithSecrets } from '../lib/secret-files.mjs';
import { effectivePolicy, protectsHome } from '../lib/policy.mjs';
import { authorizeFile } from '../lib/authorize.mjs';
import { baseProfile, loadOrgConfig, resolveProfileSymlinks } from '../lib/profiles.mjs';
import { insideRoots, isWithin, leadsOut, outermostRules, projectStatePath } from '../lib/paths.mjs';
import { commandHostNeeds, LOCAL_ADDRESS_REASON, promptPermission } from '../lib/permissions.mjs';
import { searchExclusions } from '../lib/search.mjs';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

// Nobody's own grants or policy file: several checks below compare whole lists.
process.env.PION_AGENT_DIR = mkdtempSync(join(tmpdir(), 'pion-policy-agent-'));
process.on('exit', () => rmSync(String(process.env.PION_AGENT_DIR), { recursive: true, force: true }));

/** The temp folder may be one that commands may write in anyway. */
const mayWrite = (/** @type {{filesystem: {allowWrite: string[]}}} */ runtime, /** @type {string} */ path) =>
  runtime.filesystem.allowWrite.some(root => path === root || path.startsWith(root + '/'));
const TEMPLATES = (/** @type {string} */ root) => ['.env.example', '.env.sample', '.env.template'].map(name => `${root}/**/${name}`);

test('only literal ancestors cover other write rules, regardless of order', () => {
  const rules = ['/a/deep/child', '/ab', '/a/**/*.key', '/b/*', '/b/*/child',
    '/b/file', '/a', '/c[1]?/child', '/c[1]?', '/c1', '/d/**/.env'];
  assert.deepEqual(outermostRules(rules), ['/ab', '/b/*', '/b/*/child', '/b/file', '/a', '/c[1]?', '/c1', '/d/**/.env']);
  assert.deepEqual(outermostRules([...rules, '/']), ['/']);
  // An absolute gitdir can be supplied with its trailing slash intact.
  assert.deepEqual(outermostRules(['/git/', '/git/config', '/github', '/other/', '/other']), ['/git/', '/github', '/other']);
});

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
    const disconnected = join(root, 'disconnected');
    symlinkSync(join(root, 'offline'), disconnected);
    for (const rules of [[disconnected, 'real'], ['real', disconnected], [disconnected + '/*', 'real']]) {
      assert.ok(matchesPattern('real/new', rules, root));
    }
    assert.throws(() => matchesPattern(disconnected, ['/'], root), /Dangling/);
    assert.throws(() => matchesPattern('real/new', ['bad\0path', 'real'], root), /Invalid/);
    const hidden = searchExclusions(root, root, [disconnected, 'real/hidden']);
    assert.ok(hidden.includes('!disconnected') && hidden.includes('!real/hidden'));
    mkdirSync(join(root, 'offline'));
    assert.ok(searchExclusions(root, root, [disconnected]).includes('!offline'));
    assert.ok(matchesPattern('offline/now', [disconnected], root));
    const config = { ...effectivePolicy(root), mode: /** @type {const} */ ('restricted') };
    // Older installations retain per-file entries; these must not become
    // mounts beneath the already protected .pi directory. The folder exists
    // here: Linux protects a .pi only when there is one.
    mkdirSync(join(root, '.pi'));
    config.filesystem.denyWrite.push('.pi/policy.json', '.pi/extensions');
    const allowances = { domains: ['added.example'], readPaths: [], writePaths: [join(root, 'link')] };
    const runtime = buildRuntimeConfig(config, allowances, root);
    // The only read exceptions are the environment templates, which `.env.*` would otherwise hide.
    assert.deepEqual(runtime.filesystem.allowRead, TEMPLATES(root));
    // What the project covers already gets no rule of its own.
    assert.ok(mayWrite(runtime, root) && !runtime.filesystem.allowWrite.includes(join(root, 'real')));
    // A .env file is a secret at any depth, for reading and for writing.
    assert.ok(runtime.filesystem.denyWrite.includes(`${root}/**/.env`));
    assert.ok(runtime.filesystem.denyRead.includes(`${root}/**/.env`));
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
    assert.deepEqual(runtime.filesystem.allowRead, TEMPLATES(root), 'no grant becomes a read exception');
    assert.ok(mayWrite(runtime, root), 'the writable parent remains usable');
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
    const other = join(root, 'other[1]?'); mkdirSync(other);
    symlinkSync(other, join(root, 'other-alias'));
    for (const key of /** @type {const} */ (['denyRead', 'denyWrite', 'allowWrite'])) {
      const config = effectivePolicy(cwd);
      const [base, alias] = key === 'allowWrite' ? [other, 'other-alias'] : [cwd, 'alias'];
      config.filesystem[key].push(join(base, 'name[1]?'), join(root, alias, 'new[?]'));
      const none = { domains: [], readPaths: [], writePaths: [] };
      const rules = key === 'allowWrite' ? writeRoots(config, none, cwd).roots : buildRuntimeConfig(config, none, cwd).filesystem[key];
      assert.ok(rules.includes(join(base, 'name[1]?')));
      assert.ok(rules.includes(join(base, 'new[?]')));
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
  assert.ok(f.saved[0].includes(projectStatePath(process.cwd(), 'sandbox.json')));
  assert.match(f.saved[0], /including future sessions, until revoked/);
  assert.match(f.saved[0], /\/sandbox-revoke project domain \*\.example.com/);
  const session = fixture(['Allow for this session']);
  assert.equal((await promptPermission(session.pi, session.ctx, 'read', '/tmp')).action, 'session');
  assert.deepEqual(session.saved, []);
  const forged = fixture(['Allow for this project']);
  await promptPermission(forged.pi, forged.ctx, 'read', '/tmp/a\nAllow read: /tmp/b');
  assert.equal(forged.saved[0].split('\n').filter(line => line.startsWith('Allow read: ')).length, 1, 'nor can the second question be forged');
});

// Bare wildcard names (`*.key`, `.env.*`) used to resolve to `<cwd>/*.key`:
// top level only on macOS, and dropped entirely by the runtime on Linux.
test('wildcard secret-file denies cover the whole project, and Linux protects existing matches by path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-deny-depth-')));
  try {
    const files = ['a.pem', 'deep/x/b.key', 'apps/web/.env.local', 'apps/web/.env', 'node_modules/p/c.pem', '.git/d.key', 'plain.txt', 'weird[1]?.key'];
    for (const file of files) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), 'x'); }
    symlinkSync(join(root, 'deep/x/b.key'), join(root, 'link.key'));
    const allowances = { domains: [], readPaths: [], writePaths: [] };
    const relative = (/** @type {string[]} */ paths) => paths.filter(p => p.startsWith(root + '/')).map(p => p.slice(root.length + 1)).sort();

    const mac = buildRuntimeConfig(effectivePolicy(root), allowances, root, { platform: 'darwin' });
    assert.ok(mac.filesystem.denyWrite.includes(join(root, '**/*.key')), 'macOS gets an any-depth pattern');
    assert.ok(mac.filesystem.denyRead.includes(join(root, '**/.env.*')), 'read denies cover nested .env.* too');
    assert.ok(mac.filesystem.denyWrite.includes(join(root, '.env')), 'concrete entries stay concrete');
    assert.ok(mac.filesystem.denyWrite.includes(join(root, '**/.env')), 'and .env is also denied at any depth');
    assert.deepEqual(relative(mac.filesystem.denyWrite).filter(p => !p.includes('*') && p !== '.pion-pin'), ['.agents', '.env', '.git/.pion-pin', '.git/commondir', '.git/config', '.git/config.worktree', '.git/hooks', '.git/modules', '.pi', 'apps/web/.pion-pin', 'deep/x/.pion-pin', 'node_modules/p/.pion-pin'], 'no expansion off Linux: the folders are held instead');

    /** @type {string[]} */ const notices = [];
    const linux = buildRuntimeConfig(effectivePolicy(root), allowances, root, { platform: 'linux', onNotice: m => notices.push(m) });
    const concrete = relative(linux.filesystem.denyWrite).filter(p => !p.includes('*') || p === 'weird[1]?.key');
    assert.deepEqual(concrete, ['a.pem', 'apps/web/.env', 'apps/web/.env.local', 'deep/x/b.key', 'weird[1]?.key'],
      'existing nested matches are protected by path; node_modules/.git are skipped; a symlink resolves to its target; a missing .pi, .agents or .env gets no placeholder');
    assert.deepEqual(notices, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Linux filters default deny candidates before collecting names and falls back for custom patterns', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-scan-')));
  try {
    const rg = join(root, 'record-scan');
    writeFileSync(rg, '#!/bin/sh\nrg "$@" > listed\ncode=$?\ncat listed\nexit "$code"\n', { mode: 0o700 });
    const output = () => readFileSync(join(root, 'listed'), 'utf8').split('\0');
    const files = ['.env', '.private/.env.local', 'ignored/space name.pem', 'nested/1\n2.key',
      'nested/archive.p12', 'a.id_rsa.pub', 'id_ed25519'];
    const skipped = ['plain.txt', 'node_modules/foo.pem', 'src/.git/protected.key'];
    for (const file of [...files, ...skipped, 'other/example[1].special']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'x');
    }
    writeFileSync(join(root, '.ignore'), 'ignored/\n');
    symlinkSync('nested/archive.p12', join(root, 'alias.pem'));
    symlinkSync('missing', join(root, 'dangling.key'));
    const patterns = ['.env', '.env.*', '*.key', '*.pem', '*.p12', '*id_rsa*', '*id_ed25519*'].map(p => join(root, '**', p));
    const fast = expandWriteDenies(patterns, { rg }).sort();
    assert.deepEqual(fast, files.map(file => join(root, file)).sort());
    const listed = output();
    assert.ok(!skipped.some(path => listed.includes(path)), 'ordinary and excluded names stay out of the scan output');
    const full = expandWriteDenies([...patterns, join(root, '**/example[1].*')], { rg }).sort();
    assert.ok(output().includes('plain.txt'), 'a custom pattern must fall back to the full listing');
    assert.deepEqual(full, [...fast, join(root, 'other/example[1].special')].sort());
    // rg normally omits links. Even a name that became a link after the
    // listing must protect its target and never mount over a dangling link.
    writeFileSync(rg, '#!/bin/sh\nprintf "alias.pem\\0dangling.key\\0"\n');
    assert.deepEqual(expandWriteDenies(patterns, { rg }), [join(root, 'nested/archive.p12')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Linux wildcard deny expansion is capped and says so; a missing ripgrep is reported', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-deny-cap-')));
  try {
    for (const name of ['a', 'b', 'c']) writeFileSync(join(root, `${name}.pem`), 'x');
    /** @type {string[]} */ const notices = [];
    const capped = expandWriteDenies([join(root, '**/*.pem')], { limit: 2, onNotice: m => notices.push(m) });
    assert.equal(capped.length, 2);
    assert.match(notices.join('\n'), /more than 2 files/);
    /** @type {string[]} */ const missing = [];
    assert.deepEqual(expandWriteDenies([join(root, '**/*.pem')], { rg: join(root, 'no-such-rg'), onNotice: m => missing.push(m) }), []);
    assert.match(missing.join('\n'), /could not search/);
    const partial = join(root, 'partial');
    writeFileSync(partial, '#!/bin/sh\nprintf "a.pem\\0"\nexit 2\n', { mode: 0o700 });
    /** @type {(boolean | undefined)[]} */ const exposed = [];
    assert.deepEqual(expandWriteDenies([join(root, '**/*.pem')], { rg: partial, onNotice: (_, open) => exposed.push(open) }), [join(root, 'a.pem')]);
    assert.deepEqual(exposed, [true], 'an incomplete Linux scan is a real limitation, even without stderr');
    assert.deepEqual(expandWriteDenies(['/*.pem']), [], 'a pattern rooted at / is too broad to expand');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Hooks and config of the project's repository run outside the sandbox the
// next time the user runs git. The real-sandbox suite proves enforcement; this
// pins the per-platform policy, including layouts CI does not exercise.
test('git protections cover hooks and config of the project repository on both platforms', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-git-')));
  try {
    assert.deepEqual(gitProtections(root, 'darwin'), [join(root, '.git/hooks'), join(root, '.git/config'), join(root, '.git/config.worktree'), join(root, '.git/commondir'), join(root, '.git/modules')],
      'macOS denies them before a repository exists');
    assert.deepEqual(gitProtections(root, 'linux'), [], 'Linux: no repository, nothing to mount');

    for (const dir of ['.git/hooks', '.git/modules/sub/hooks', '.git/worktrees/wt']) mkdirSync(join(root, dir), { recursive: true });
    for (const file of ['.git/config', '.git/modules/sub/config', '.git/worktrees/wt/config.worktree']) writeFileSync(join(root, file), '');
    // The git folders of submodules are closed whole, those of worktrees name by name.
    const expected = ['.git/config', '.git/hooks', '.git/modules', '.git/worktrees/wt/config.worktree'].map(p => join(root, p)).sort();
    assert.deepEqual([...gitProtections(root, 'linux')].sort(), expected);
    // `commondir` sends git to another folder for its config: macOS denies it before there is one.
    const missing = ['.git/commondir', '.git/config.worktree', ...['hooks', 'config', 'commondir', 'modules'].map(name => '.git/worktrees/wt/' + name)].map(p => join(root, p));
    assert.deepEqual([...gitProtections(root, 'darwin')].sort(), [...expected, ...missing].sort());
    for (const path of missing) writeFileSync(path, '');
    for (const platform of /** @type {const} */ (['linux', 'darwin'])) {
      for (const path of missing) assert.ok(gitProtections(root, platform).includes(path), path);
    }
    for (const path of missing) rmSync(path);

    // A linked worktree: .git is a pointer file into the main repository.
    const main = join(root, 'main.git'), wt = join(root, 'checkout'), gitdir = join(main, 'worktrees', 'checkout');
    mkdirSync(join(main, 'hooks'), { recursive: true }); mkdirSync(gitdir, { recursive: true }); mkdirSync(wt);
    writeFileSync(join(main, 'config'), ''); writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
    assert.deepEqual([...gitProtections(wt, 'linux')].sort(), [join(wt, '.git'), join(main, 'config'), join(main, 'hooks'), join(gitdir, 'commondir')].sort());

    const runtime = buildRuntimeConfig(effectivePolicy(root), { domains: [], readPaths: [], writePaths: [] }, root, { platform: 'linux' });
    assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.git/hooks')));
    // Linux: the repository looks foreign-owned inside the sandbox; git needs it marked safe.
    assert.deepEqual(runtime.git?.safeDirectories, [root, wt]);
    mkdirSync(join(root, 'sub/dir'), { recursive: true });
    assert.deepEqual(gitSafeDirectories(join(root, 'sub/dir')), [join(root, 'sub/dir'), root], 'a subfolder launch also marks the repository root');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A home in /tmp would already be writable by the sandbox.
/** @param {(home: string) => void} run */
function inHome(run) {
  return () => {
    const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-home-')));
    const prior = { HOME: process.env.HOME, VIRTUAL_ENV: process.env.VIRTUAL_ENV };
    try {
      process.env.HOME = home;
      run(home);
    } finally {
      for (const [name, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  };
}

// A folder the user allowed for writing is a second place to work: what holds in
// the project holds there too.
test('a folder allowed for writing keeps its git hooks, git config and .env files', { skip: noClosedHome() },
  inHome(home => {
    const project = join(home, 'Projects/app'), lib = join(home, 'Projects/lib'), deep = join(home, 'Projects/group/team/deep');
    for (const repo of [project, lib, deep]) {
      mkdirSync(join(repo, '.git/hooks'), { recursive: true });
      writeFileSync(join(repo, '.git/config'), '');
    }
    const rules = (/** @type {string[]} */ writePaths, /** @type {NodeJS.Platform} */ platform = 'darwin', /** @type {string[]} */ notices = []) =>
      buildRuntimeConfig({ ...effectivePolicy(project), protectHome: false }, { domains: [], readPaths: [], writePaths }, project, { platform, onNotice: m => notices.push(m) });
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      const file = join(lib, 'notes.txt');
      writeFileSync(file, 'notes');
      /** @type {string[]} */ const notices = [];
      const one = rules([file], platform, notices);
      assert.ok(mayWrite(one, file) && !mayWrite(one, join(lib, 'sibling')));
      assert.ok(!notices.some(message => message.includes(file) || message.includes('ENOTDIR')), notices.join('\n'));
      assert.ok(![...one.filesystem.denyRead, ...one.filesystem.denyWrite].some(rule => rule.startsWith(file + '/')));
      const control = join(lib, '.git/config');
      assert.ok(rules([control], platform).filesystem.denyWrite.includes(control));
      const { filesystem, git } = rules([lib], platform);
      for (const name of ['.git/hooks', '.git/config']) assert.ok(filesystem.denyWrite.includes(join(lib, name)), `${platform} ${name}`);
      for (const name of ['.env', '**/.env', '**/.env.*']) assert.ok(filesystem.denyRead.includes(join(lib, name)), `${platform} ${name}`);
      assert.ok(filesystem.allowRead.includes(join(lib, '**/.env.example')), 'its templates stay readable');
      assert.ok(git?.safeDirectories?.includes(lib), 'git works there on Linux');
      // Every repository in an allowed parent, also when a command made a `.git` above them.
      const parent = rules([join(home, 'Projects')], platform);
      for (const repo of [project, lib, deep]) assert.ok(parent.filesystem.denyWrite.includes(join(repo, '.git/hooks')), `${platform} ${repo}`);
      assert.deepEqual(rules([lib, join(home, 'Projects')], platform), parent, 'overlapping grants keep the same rules');
      mkdirSync(join(home, 'Projects/.git'));
      assert.ok(rules([join(home, 'Projects')], platform).filesystem.denyWrite.includes(join(lib, '.git/hooks')), 'a .git above hides nothing');
      rmSync(join(home, 'Projects/.git'), { recursive: true });
      // An allowed folder inside `.git`, and a rule with a wildcard.
      assert.ok(rules([join(lib, '.git/hooks')], platform).filesystem.denyWrite.includes(join(lib, '.git/hooks')));
      assert.ok(rules([join(home, 'Projects/l*')], platform).filesystem.denyWrite.includes(join(lib, '.git/config')));
      // A hidden folder is looked into, not searched.
      mkdirSync(join(home, 'Projects/.hidden/.git'), { recursive: true });
      writeFileSync(join(home, 'Projects/.hidden/.git/config'), '');
      assert.ok(rules([join(home, 'Projects')], platform).filesystem.denyWrite.includes(join(home, 'Projects/.hidden/.git/config')));
    }
    const mac = rules([lib]).filesystem;
    for (const name of ['.git/commondir', '.git/config.worktree', '.env', '**/.env', '**/.env.*', '.pi', '.agents']) assert.ok(mac.denyWrite.includes(join(lib, name)), name);
    // Linux leaves no placeholder for what is not there, and closes what is.
    assert.ok(!rules([lib], 'linux').filesystem.denyWrite.some(path => ['.env', '.pi', '.agents'].includes(path.slice(lib.length + 1))));
    writeFileSync(join(lib, '.env'), 'x');
    assert.ok(rules([lib], 'linux').filesystem.denyWrite.includes(join(lib, '.env')));

    // A cache or tool folder is not searched for `.env` files on every command,
    // but a repository in it keeps its hooks.
    const cache = join(home, '.cache/tool');
    mkdirSync(join(cache, 'repo/.git'), { recursive: true });
    writeFileSync(join(cache, 'repo/.git/config'), '');
    const cached = rules([cache], 'linux').filesystem;
    assert.ok(!cached.denyRead.some(path => path.startsWith(cache) && path.includes('*')) && cached.denyWrite.includes(join(cache, 'repo/.git/config')));
    assert.ok(!rules([join(home, 'go')], 'linux').filesystem.denyRead.some(path => path.startsWith(join(home, 'go')) && path.includes('*')));
    // The temp folders are the agent's own.
    assert.ok(!rules([]).filesystem.denyRead.some(path => /^\/(?:private\/)?tmp\/(?:\.env|\*\*)/.test(path)));

    // Too many to protect: then the folder is not writable, with a notice.
    const many = join(home, 'many');
    for (let i = 0; i < 201; i++) mkdirSync(join(many, `r${i}`, '.git'), { recursive: true });
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      /** @type {string[]} */ const notices = [];
      const { filesystem } = rules([many, lib], platform, notices);
      assert.ok(!filesystem.allowWrite.includes(many) && filesystem.allowWrite.includes(lib));
      assert.equal(notices.filter(notice => notice.includes(many)).length, 1);
    }

    // The write and edit tools.
    const decide = (/** @type {string} */ tool, /** @type {string} */ path) => authorizeFile(tool, path, project, effectivePolicy(project), { domains: [], readPaths: [], writePaths: [join(home, 'Projects')] });
    for (const name of ['.git/hooks/pre-commit', '.GIT/Hooks/x', '.git/config', '.git', '.git/commondir', '.git/modules/sub/config', '.git/worktrees/wt/commondir']) {
      for (const tool of ['write', 'edit']) {
        const result = decide(tool, join(lib, name));
        assert.ok(result.verdict === 'deny' && /git hooks/.test(result.reason), `${tool} ${name}`);
      }
      const read = decide('read', join(lib, name));
      assert.equal(read.verdict, 'allow', `reading ${name}`);
    }
    for (const path of [join(lib, 'src/hooks/use.ts'), join(lib, '.git/info/exclude'), join(lib, '.gitignore'), join(project, 'vendor/x/.git/config')]) {
      assert.equal(decide('write', path).verdict, 'allow', path);
    }
    assert.equal(decide('write', join(project, '.git/commondir')).verdict, 'deny');
  }));

// A list is made at one moment, and a command decides what is readable at that
// moment: `chmod 000` on a folder, and what is in it was skipped. What cannot be
// listed or read is closed whole. Only "not there" means nothing is there.
const cannotHide = process.getuid?.() === 0 && 'root reads every folder';
test('a git folder that cannot be listed or read is closed whole, never skipped', { skip: cannotHide }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-git-hidden-')));
  /** @type {string[]} */ const hidden = [];
  const hide = (/** @type {string} */ path) => { chmodSync(path, 0); hidden.push(path); };
  const show = () => { for (const path of hidden.splice(0)) chmodSync(path, 0o755); };
  try {
    for (const dir of ['.git/hooks', '.git/worktrees/wt']) mkdirSync(join(root, dir), { recursive: true });
    for (const file of ['.git/config', '.git/worktrees/wt/commondir']) writeFileSync(join(root, file), '');
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      assert.ok(gitProtections(root, platform).includes(join(root, '.git/worktrees/wt/commondir')), `${platform}: listed`);
      /** @type {string[]} */ const notices = [];
      hide(join(root, '.git/worktrees'));
      assert.ok(gitProtections(root, platform, m => notices.push(m)).includes(join(root, '.git/worktrees')), `${platform}: worktrees unlistable`);
      assert.ok(notices.length === 1 && notices[0].includes(join(root, '.git/worktrees')), 'the notice names the folder');
      show();
      hide(join(root, '.git/worktrees/wt'));
      const one = gitProtections(root, platform);
      assert.ok(one.includes(join(root, '.git/worktrees/wt')) || one.includes(join(root, '.git/worktrees/wt/commondir')), `${platform}: one worktree unlistable`);
      show();
      hide(join(root, '.git'));
      const all = gitProtections(root, platform);
      assert.ok(all.includes(join(root, '.git')) || ['hooks', 'config', 'worktrees'].every(name => all.includes(join(root, '.git', name))), `${platform}: .git unlistable`);
      show();
    }
    // The project folder itself: whether there is a `.git` cannot be told.
    const shut = join(root, 'shut');
    mkdirSync(join(shut, '.git'), { recursive: true });
    hide(shut);
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) assert.ok(gitProtections(shut, platform).includes(join(shut, '.git')), `${platform}: project unreadable`);
    show();
    // Neither a folder nor a file: nothing git can use, and nothing a command may put something in.
    const odd = join(root, 'odd');
    mkdirSync(odd);
    assert.equal(spawnSync('mkfifo', [join(odd, '.git')]).status, 0);
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) assert.deepEqual(gitProtections(odd, platform), [join(odd, '.git')]);
    // A link to a git folder: the folder it leads to is the repository.
    const linked = join(root, 'linked');
    mkdirSync(linked);
    symlinkSync(join(root, '.git'), join(linked, '.git'));
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) assert.ok(gitProtections(linked, platform).includes(join(root, '.git/config')), `${platform}: linked .git`);

    // A linked worktree whose git folder cannot be read: where it sends git is unknown.
    const main = join(root, 'main.git'), wt = join(root, 'checkout'), gitdir = join(main, 'worktrees', 'checkout');
    mkdirSync(gitdir, { recursive: true }); mkdirSync(wt);
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      hide(gitdir);
      assert.ok(gitProtections(wt, platform).includes(gitdir), `${platform}: git folder of a worktree unreadable`);
      show();
      hide(join(gitdir, 'commondir'));
      const denies = gitProtections(wt, platform);
      assert.ok(denies.includes(gitdir) || denies.includes(join(gitdir, 'commondir')), `${platform}: commondir unreadable`);
      show();
    }
  } finally { show(); rmSync(root, { recursive: true, force: true }); }
});

test('a folder that cannot be listed in an allowed folder is closed whole, with a notice', { skip: cannotHide || noClosedHome() },
  inHome(home => {
    const project = join(home, 'Projects/app'), added = join(home, 'work'), group = join(added, 'group'), repo = join(group, 'repo');
    for (const dir of [project, join(repo, '.git/hooks')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(repo, '.git/config'), '');
    const rules = (/** @type {NodeJS.Platform} */ platform, /** @type {string[]} */ notices = []) =>
      buildRuntimeConfig({ ...effectivePolicy(project), protectHome: false }, { domains: [], readPaths: [], writePaths: [added] }, project, { platform, onNotice: m => notices.push(m) }).filesystem;
    // A cache folder is not searched for `.env` files, so only the look for repositories can see it.
    const cache = join(home, '.cache/tool'), sub = join(cache, 'sub');
    mkdirSync(join(sub, 'repo/.git'), { recursive: true });
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      chmodSync(sub, 0);
      /** @type {string[]} */ const notices = [];
      try {
        const { denyWrite } = buildRuntimeConfig({ ...effectivePolicy(project), protectHome: false }, { domains: [], readPaths: [], writePaths: [cache] }, project, { platform, onNotice: m => notices.push(m) }).filesystem;
        assert.ok(denyWrite.includes(sub), `${platform}: unlistable folder in a cache folder`);
        assert.equal(notices.filter(notice => notice.includes(sub)).length, 1);
      } finally { chmodSync(sub, 0o755); }
      chmodSync(join(sub, 'repo/.git'), 0);
      try {
        // One level down only there, so `sub/repo` is not looked at; `sub` as the allowed folder is.
        const seen = /** @type {string[]} */ ([]);
        const { denyWrite } = buildRuntimeConfig({ ...effectivePolicy(project), protectHome: false }, { domains: [], readPaths: [], writePaths: [sub] }, project, { platform, onNotice: m => seen.push(m) }).filesystem;
        assert.ok(denyWrite.some(path => path.startsWith(join(sub, 'repo/.git'))), `${platform}: unlistable .git in a cache folder`);
        if (platform === 'linux') assert.ok(seen.some(notice => notice.includes(join(sub, 'repo/.git'))), 'the notice of a git folder reaches the user');
      } finally { chmodSync(join(sub, 'repo/.git'), 0o755); }
    }
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      assert.ok(rules(platform).denyWrite.includes(join(repo, '.git/config')), `${platform}: listed`);
      for (const folder of [group, repo, join(repo, '.git')]) {
        chmodSync(folder, 0);
        /** @type {string[]} */ const notices = [];
        try {
          const { denyWrite, allowWrite } = rules(platform, notices);
          assert.ok(denyWrite.some(path => folder === path || folder.startsWith(path + '/') || path === join(repo, '.git/config')), `${platform}: ${folder} is closed`);
          assert.ok(allowWrite.includes(added), 'the rest of the allowed folder stays writable');
          assert.ok(notices.some(notice => notice.includes(folder)), `${platform}: the notice names ${folder}`);
        } finally { chmodSync(folder, 0o755); }
      }
    }
  }));

// `git submodule update --init` takes over a git folder that lies ready in
// .git/modules, with its config. Rules for names there (config, hooks) do not
// stop a prepared folder that is moved in, nor a link, so the folder is closed whole.
test('.git/modules is closed whole: a later submodule cannot be prepared', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-git-modules-')));
  try {
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git/config'), '');
    assert.ok(gitProtections(root, 'darwin').includes(join(root, '.git/modules')), 'macOS: before there is one');
    assert.ok(!gitProtections(root, 'linux').includes(join(root, '.git/modules')), 'Linux cannot close what is not there');
    mkdirSync(join(root, '.git/modules/sub/hooks'), { recursive: true });
    writeFileSync(join(root, '.git/modules/sub/config'), '');
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      const denies = buildRuntimeConfig(effectivePolicy(root), { domains: [], readPaths: [], writePaths: [] }, root, { platform }).filesystem.denyWrite;
      assert.ok(denies.includes(join(root, '.git/modules')), platform);
      assert.ok(!denies.some(path => path.startsWith(join(root, '.git/modules/'))), 'one rule, whatever is in it');
    }
    const none = { domains: [], readPaths: [], writePaths: [] };
    for (const name of ['.git/modules/new/HEAD', '.git/modules/sub/index', '.git/modules']) {
      assert.equal(authorizeFile('write', join(root, name), root, effectivePolicy(root), none).verdict, 'deny', name);
    }
    assert.equal(authorizeFile('write', join(root, 'src/modules/a.ts'), root, effectivePolicy(root), none).verdict, 'allow');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a folder that cannot be searched for closed files is closed whole; a search that failed otherwise counts as incomplete', { skip: cannotHide }, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-held-hidden-')));
  const apps = join(root, 'apps');
  try {
    mkdirSync(join(apps, 'web'), { recursive: true });
    mkdirSync(join(root, 'other'));
    for (const file of ['apps/web/.env', 'other/.env', 'apps/web/server.key']) writeFileSync(join(root, file), 'x');
    const none = { domains: [], readPaths: [], writePaths: [] };
    const rules = [join(root, '**/.env')];
    const before = observe(effectivePolicy(root), none, root, 'darwin');
    chmodSync(apps, 0);
    const held = foldersWithSecrets(rules);
    assert.deepEqual(held, { folders: [join(root, 'other')], complete: true, unread: [apps] });
    assert.ok(!sameLook(observe(effectivePolicy(root), none, root, 'darwin'), before), 'the rules are built again');
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      /** @type {string[]} */ const notices = [];
      const { denyWrite } = buildRuntimeConfig(effectivePolicy(root), none, root, { platform, onNotice: m => notices.push(m) }).filesystem;
      assert.ok(denyWrite.includes(apps), `${platform}: closed whole`);
      assert.ok(notices.some(notice => notice.includes(apps)), `${platform}: the notice names it`);
    }
    assert.ok(expandWriteDenies(rules).includes(apps));
    chmodSync(apps, 0o755);
    assert.deepEqual(foldersWithSecrets(rules).unread, []);
    // A folder with nothing to hold in it changes the state too: it must be closed before the next command.
    mkdirSync(join(root, 'empty'));
    const shown = observe(effectivePolicy(root), none, root, 'darwin');
    chmodSync(join(root, 'empty'), 0);
    assert.ok(!sameLook(observe(effectivePolicy(root), none, root, 'darwin'), shown));
    chmodSync(join(root, 'empty'), 0o755);
    // The folder to search cannot even be reached: that is not "nothing there".
    mkdirSync(join(root, 'closed/inner'), { recursive: true });
    chmodSync(join(root, 'closed'), 0);
    assert.equal(foldersWithSecrets([join(root, 'closed/inner/**/.env')]).complete, false);
    chmodSync(join(root, 'closed'), 0o755);
    // An error that names no folder, and an exit code that says "not everything".
    const rg = join(root, 'rg');
    for (const [script, complete] of /** @type {const} */ ([['printf "other/.env\\0"; echo "something else went wrong" >&2; exit 2', false],
      ['printf "other/.env\\0"; exit 2', false], ['printf "other/.env\\0"; exit 0', true], ['exit 1', true]])) {
      writeFileSync(rg, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      assert.equal(foldersWithSecrets(rules, { rg }).complete, complete, script);
    }
  } finally { chmodSync(apps, 0o755); rmSync(root, { recursive: true, force: true }); }
});

// A rule for `.env` at any depth closes the file where it lies. On macOS a
// command could move the folder to /tmp and read it there.
test('interactive startup yields to the editor and installs a complete, fresh scan', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-scan-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'app/.git'), { recursive: true });
  writeFileSync(join(root, 'app/.env'), 'fixture');
  const config = effectivePolicy(root);
  const grants = { domains: [], readPaths: [], writePaths: [] };
  // The worker does not inherit preloads such as test/as-linux.mjs.
  const platform = type() === 'Darwin' ? 'darwin' : 'linux';
  const pending = scanWhileTyping(config, grants, root);
  const turn = new Promise(resolve => setImmediate(() => resolve('editor')));
  assert.equal(await Promise.race([pending, turn]), 'editor');
  const initial = await pending;
  assert.deepEqual(initial.runtime, buildRuntimeConfig(config, grants, root, { platform }));
  assert.deepEqual(initial.repositories.found, [join(root, 'app')]);
  assert.ok(sameLook(observe(config, grants, root, platform), initial.observed));
  assert.deepEqual(initial.notices, new Set());
  mkdirSync(join(root, 'next/.git'), { recursive: true });
  const refresh = scanSandbox(config, grants, root, initial.repositories);
  assert.deepEqual(refresh.repositories.found, [join(root, 'app')]);
  const rechecked = await scanWhileTyping(config, grants, root, initial.repositories);
  assert.deepEqual(rechecked.repositories, initial.repositories, 'a command keeps the repository list from session start');
  assert.deepEqual(rechecked.runtime, buildRuntimeConfig(config, grants, root, { platform, repositories: initial.repositories }));
  const next = await scanWhileTyping(config, grants, root);
  assert.deepEqual(next.repositories.found, [join(root, 'app'), join(root, 'next')]);
  await assert.rejects(scanWhileTyping(config, grants, /** @type {any} */ (null)), { name: 'TypeError' });
});

test('macOS holds folders with closed files in place, and closes more when it cannot list them all', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-held-')));
  try {
    writeFileSync(join(root, '.gitignore'), 'ignored/\n');
    const pinned = ['apps/web', 'apps/web/deep', 'certs', 'node_modules/x', '.git/configs', 'ignored/deep', '.hidden'];
    for (const file of ['apps/web/.env', 'apps/web/deep/.env.local', 'certs/server.key', 'only/.env.example', 'plain/a.txt',
      'node_modules/x/.env', '.git/configs/.env', 'ignored/deep/.env', '.hidden/private.key']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'x');
    }
    const none = { domains: [], readPaths: [], writePaths: [] };
    const mac = buildRuntimeConfig(effectivePolicy(root), none, root, { platform: 'darwin' }).filesystem;
    for (const folder of pinned) assert.ok(mac.denyWrite.includes(join(root, folder, '.pion-pin')), folder);
    for (const folder of ['only', 'plain']) assert.ok(!mac.denyWrite.includes(join(root, folder, '.pion-pin')), folder);
    assert.ok(!mac.denyRead.some(path => /^\/(?:private\/)?tmp\/\*\*/.test(path)), 'temp folders stay usable');
    for (const terminal of ['/dev/tty*', '/dev/pty*', '/dev/cu.*', '/dev/console']) assert.ok(mac.denyRead.includes(terminal), terminal);
    const linux = buildRuntimeConfig(effectivePolicy(root), none, root, { platform: 'linux' }).filesystem;
    assert.ok(!linux.denyRead.some(path => path.startsWith('/dev/')) && !linux.denyWrite.some(path => path.endsWith('.pion-pin')));

    // A folder that gets such a file later changes the state, so the rules are built again.
    const before = observe(effectivePolicy(root), none, root, 'darwin');
    assert.ok(sameLook(observe(effectivePolicy(root), none, root, 'darwin'), before));
    writeFileSync(join(root, 'plain/.env'), 'x');
    assert.ok(!sameLook(observe(effectivePolicy(root), none, root, 'darwin'), before));
    assert.deepEqual(observe(effectivePolicy(root), none, root, 'linux').held, { folders: [], complete: true, unread: [] }, 'nothing is held there');
    // An added folder too.
    const other = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-held-other-')));
    mkdirSync(join(other, 'sub'));
    writeFileSync(join(other, 'sub/.env'), 'x');
    assert.ok(buildRuntimeConfig(effectivePolicy(root), { ...none, writePaths: [other] }, root, { platform: 'darwin' }).filesystem.denyWrite.includes(join(other, 'sub/.pion-pin')));
    rmSync(other, { recursive: true });

    // The search fails, ends early or finds too many folders: closed elsewhere as well.
    const rules = [join(root, '**/.env')];
    assert.equal(foldersWithSecrets(rules).complete, true);
    assert.equal(foldersWithSecrets(rules, { rg: join(root, 'no-such-rg') }).complete, false);
    for (let i = 0; i < 301; i++) { mkdirSync(join(root, `many/m${i}`), { recursive: true }); writeFileSync(join(root, `many/m${i}/.env`), 'x'); }
    assert.equal(foldersWithSecrets(rules).complete, false);
    /** @type {string[]} */ const notices = [];
    const full = buildRuntimeConfig(effectivePolicy(root), none, root, { platform: 'darwin', onNotice(message, open, detail) {
      if (detail && 'fallback' in detail) { assert.equal(open, false); notices.push(message); }
    } }).filesystem;
    for (const list of [full.denyRead, full.denyWrite]) {
      for (const name of ['**/.env', '**/.env.*']) assert.ok(list.some(path => /^\/(?:private\/)?tmp\//.test(path) && path.endsWith('/tmp/' + name)), name);
    }
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Secret scan incomplete.*Extra .env and key file restrictions/);
    // Key files are closed for writing only, so elsewhere too.
    assert.ok(full.denyWrite.some(path => path.endsWith('/tmp/**/*.key')) && !full.denyRead.some(path => path.endsWith('/tmp/**/*.key')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('macOS holds folders in node_modules and in a folder called .git too, and a name it cannot write as a rule counts as incomplete', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-held-names-')));
  try {
    const rules = [join(root, '**/.env'), join(root, '**/*.key')];
    for (const file of ['vendor/node_modules/pkg/.env', 'vendor/node_modules/pkg/tls.key', 'outer/.git/inner/.env', 'tab\tname/.env', 'star*name/.env']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), 'x');
    }
    assert.deepEqual(foldersWithSecrets(rules), { folders: ['outer/.git/inner', 'star*name', 'tab\tname', 'vendor/node_modules/pkg'].map(folder => join(root, folder)), complete: true, unread: [] });
    // A rule's `?` and brackets are plain characters; ripgrep is not asked for such a name.
    mkdirSync(join(root, 'brackets'));
    writeFileSync(join(root, 'brackets/odd[1]?.txt'), 'x');
    assert.deepEqual(foldersWithSecrets([join(root, '**/odd[1]?.txt')]).folders, [join(root, 'brackets')]);
    // A line break or another control character: the sandbox profile cannot spell the rule.
    for (const name of ['line\nbreak', 'carriage\rreturn', 'bell\x07']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, '.env'), 'x');
      const held = foldersWithSecrets(rules);
      assert.ok(!held.complete && !held.folders.includes(join(root, name)), JSON.stringify(name));
      rmSync(join(root, name), { recursive: true });
    }
    // Nor one that cannot be listed.
    if (!cannotHide) {
      mkdirSync(join(root, 'hidden\x07folder'));
      chmodSync(join(root, 'hidden\x07folder'), 0);
      assert.deepEqual({ ...foldersWithSecrets(rules), folders: [] }, { folders: [], complete: false, unread: [] });
      chmodSync(join(root, 'hidden\x07folder'), 0o755);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('local ports reach the runtime only when granted, and never in closed mode', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-local-ports-')));
  try {
    const none = { domains: [], readPaths: [], writePaths: [] };
    const base = effectivePolicy(root);
    const runtime = (/** @type {string} */ mode, /** @type {boolean} */ saved, /** @type {boolean} */ session) => buildRuntimeConfig(
      { ...base, mode: /** @type {any} */ (mode), network: { ...base.network, ...(saved ? { allowLocalBinding: true } : {}) } },
      { ...none, localPorts: session }, root).network.allowLocalBinding;
    assert.equal(runtime('restricted', false, false), false, 'off unless granted');
    assert.equal(runtime('restricted', true, false), true, 'a project grant');
    assert.equal(runtime('open', false, true), true, 'a session grant');
    assert.equal(runtime('closed', true, true), false, 'suspended in closed mode, like domain exceptions');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Linux can only stop a missing path from being created by putting a
// placeholder file in the project. Pion reads nothing in a project's `.pi`
// but policy.json, which can only tighten, and nothing at all in its
// `.agents`, so a missing one gets no placeholder. An existing one stays
// protected: the agent must not edit a policy, or skills other tools load.
test('Linux puts no placeholder where a project has no .pi or .agents folder; existing ones stay protected', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-nopi-')));
  const none = { domains: [], readPaths: [], writePaths: [] };
  const denies = (/** @type {NodeJS.Platform} */ platform, /** @type {string[]} */ extra = []) => {
    const policy = effectivePolicy(root);
    policy.filesystem.denyWrite.push(...extra);
    return buildRuntimeConfig(policy, none, root, { platform }).filesystem.denyWrite;
  };
  try {
    for (const name of ['.pi', '.agents']) {
      const folder = join(root, name);
      assert.ok(denies('darwin').includes(folder), `macOS denies ${name} without leaving anything behind`);
      assert.ok(!denies('linux').includes(folder), name);
    }
    // Entries of older saved profiles must not bring a placeholder back.
    assert.deepEqual(denies('linux', ['.pi/policy.json', '.pi/extensions', '.agents/skills'])
      .filter(path => path.startsWith(join(root, '.pi')) || path.startsWith(join(root, '.agents'))), []);
    for (const name of ['.pi', '.agents']) {
      mkdirSync(join(root, name));
      assert.ok(denies('linux').includes(join(root, name)), `an existing ${name} is protected`);
      assert.ok(denies('darwin').includes(join(root, name)));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The same for `.env`: a placeholder showed every command a file that is not
// there. The read deny stays, so a `.env` that exists when a command starts
// is closed, whoever made it; an existing one cannot be written either.
test('Linux puts no placeholder where a project has no .env; the read deny stays, and an existing one stays protected', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-noenv-')));
  const none = { domains: [], readPaths: [], writePaths: [] };
  const rules = (/** @type {NodeJS.Platform} */ platform) => buildRuntimeConfig(effectivePolicy(root), none, root, { platform }).filesystem;
  const env = join(root, '.env');
  try {
    assert.ok(rules('darwin').denyWrite.includes(env), 'macOS denies it without leaving anything behind');
    assert.ok(!rules('linux').denyWrite.includes(env), 'no placeholder on Linux');
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      assert.ok(rules(platform).denyRead.includes(env), `${platform}: closed for reading as soon as it exists`);
      assert.ok(rules(platform).denyRead.includes(join(root, '**/.env')));
    }
    writeFileSync(env, 'SECRET=x');
    assert.ok(rules('linux').denyWrite.includes(env), 'an existing .env is write-protected');
    assert.ok(rules('darwin').denyWrite.includes(env));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// "Protect home content": with the switch on, commands read the project, the
// user's tools and what the user grants, not the rest of the home folder.
test('with home content protected, commands lose the home folder except the project, tools and grants', { skip: noClosedHome() },
  inHome(home => {
    const project = join(home, 'Projects', 'app');
    for (const dir of ['Documents', 'Projects/app', 'Projects/other/sub', '.cargo', 'go']) mkdirSync(join(home, dir), { recursive: true });
    for (const file of ['Documents/letter.txt', '.gitconfig', 'notes.txt', 'Projects/other/.env']) writeFileSync(join(home, file), 'x');
    const none = { domains: [], readPaths: /** @type {string[]} */ ([]), writePaths: [] };
    const reads = (allowances = none, protectHome = true) =>
      buildRuntimeConfig({ ...effectivePolicy(project), protectHome }, allowances, project).filesystem;

    assert.equal(effectivePolicy(project).protectHome, protectsHome(loadOrgConfig(), {}));
    for (const org of [{}, { protectHome: true }, { protectHome: 'false' }, { protectHome: 0 }, { protectHome: null }]) assert.equal(protectsHome(org, {}), true, 'on, unless plainly switched off');
    assert.equal(protectsHome({ protectHome: false }, {}), false);
    assert.equal(protectsHome({ protectHome: false }, { protectHome: true }), true);
    assert.equal(reads(none, false).denyRead.some(path => path.startsWith(join(home, 'Documents'))), false);
    const on = reads().denyRead;
    for (const path of ['Documents', 'notes.txt', 'Projects/other']) assert.ok(on.includes(join(home, path)), `${path} is hidden`);
    for (const path of ['.gitconfig', '.cargo', 'go', 'Projects/app', 'Projects']) assert.ok(!on.includes(join(home, path)), `${path} stays readable`);

    // A read grant opens that folder for commands; its .env files stay closed.
    const other = join(home, 'Projects', 'other');
    const granted = reads({ ...none, readPaths: [other] });
    assert.ok(!granted.denyRead.includes(other));
    for (const rule of ['.env', '**/.env', '**/.env.*']) assert.ok(granted.denyRead.includes(join(other, rule)), rule);
    assert.ok(granted.allowRead.includes(join(other, '**/.env.example')), 'its environment templates stay readable');
    assert.ok(granted.denyRead.includes(join(home, 'Documents')), 'the rest stays hidden');

    // A rule with a wildcard stands for what it matches now.
    const matching = reads({ ...none, readPaths: [join(home, 'Doc*')] }).denyRead;
    assert.ok(!matching.includes(join(home, 'Documents')) && matching.includes(join(home, 'notes.txt')));
    // Too many, and every command would be slow: then nothing, with a notice.
    mkdirSync(join(home, 'many'));
    for (let i = 0; i < 21; i++) mkdirSync(join(home, 'many', `m${i}`));
    /** @type {string[]} */ const tooMany = [];
    const wide = homeContentRules({ ...effectivePolicy(project), protectHome: true }, { ...none, readPaths: [join(home, 'many', 'm*')] }, project, { path: '', onNotice: m => tooMany.push(m) });
    assert.ok(wide.denies.includes(join(home, 'many')) && wide.secretDenies.length === 0);
    assert.equal(tooMany.length, 1);
    rmSync(join(home, 'many'), { recursive: true });

    // The trash is closed too. Neighbours become shared rules on macOS only.
    mkdirSync(join(home, '.Trash'));
    mkdirSync(join(home, '.local/share/Trash'), { recursive: true });
    for (const name of ['n1', 'n2', 'n3']) mkdirSync(join(home, 'Projects', name));
    const on2 = (/** @type {NodeJS.Platform} */ platform) => homeContentRules({ ...effectivePolicy(project), protectHome: true }, none, project, { path: '', platform }).rules;
    for (const trash of ['.Trash', '.local/share/Trash']) assert.ok(on2('linux').includes(join(home, trash)) && on2('darwin').includes(join(home, trash)), trash);
    const restored = homeContentRules({ ...effectivePolicy(project), protectHome: true }, { ...none, readPaths: [join(home, '.local/share/Trash')] }, project, { path: '' }).denies;
    assert.ok(!restored.includes(join(home, '.local/share/Trash')), 'the user may allow it');
    assert.ok(on2('darwin').includes(join(home, 'Projects', 'n*')));
    assert.ok(!on2('linux').some(path => path.includes('*')) && on2('linux').includes(join(home, 'Projects', 'n2')));

    // A name that macOS cannot close is reported.
    /** @type {string[]} */ const notices = [];
    writeFileSync(join(home, 'a\x01b'), 'x');
    homeContentRules({ ...effectivePolicy(project), protectHome: true }, none, project, { path: '', platform: 'darwin', onNotice: m => notices.push(m) });
    assert.equal(notices.length, 1);
    rmSync(join(home, 'a\x01b'));

    // A tool on PATH stays readable, with the installation around its bin folder.
    for (const dir of ['dev/flutter/bin', 'dev/notes', 'Apps/Support/other']) mkdirSync(join(home, dir), { recursive: true });
    const rules = (/** @type {string[]} */ homeToolFolders = []) =>
      homeContentRules({ ...effectivePolicy(project), protectHome: true, homeToolFolders }, none, project,
        { path: `/usr/bin:${join(home, 'dev/flutter/bin')}:${join(home, 'gone/bin')}` }).denies;
    assert.ok(rules().includes(join(home, 'dev/notes')));
    assert.ok(!rules().some(path => path.startsWith(join(home, 'dev/flutter'))));
    // A tool folder counts only where it exists: a missing one would have its
    // parent listed entry by entry, and every entry costs time on each command.
    assert.ok(rules(['~/Apps/Support/tool']).includes(join(home, 'Apps')), 'hidden whole');
    mkdirSync(join(home, 'Apps/Support/tool'));
    assert.deepEqual(rules(['~/Apps/Support/tool']).filter(path => path.startsWith(join(home, 'Apps'))), [join(home, 'Apps/Support/other')]);

    // A granted folder that a rule denies stays closed whole, templates included.
    const closed = { ...effectivePolicy(project), protectHome: true };
    closed.filesystem.denyRead.push(other);
    assert.deepEqual(buildRuntimeConfig(closed, { ...none, readPaths: [other] }, project).filesystem.allowRead
      .filter(path => path.startsWith(other)), []);

    // A policy file switches it on for the project.
    mkdirSync(join(project, '.pi'));
    writeFileSync(join(project, '.pi', 'policy.json'), '{"protectHome": true}');
    assert.equal(effectivePolicy(project).protectHome, true);
  }));

// A command may write the project's `.git` file. It opens nothing outside the
// project unless the git directory it names belongs to this checkout.
test('a .git file cannot make a folder of the user readable; real worktrees and submodules keep working', { skip: noClosedHome() },
  inHome(home => {
    const project = join(home, 'Projects', 'app');
    for (const dir of ['Documents/worktrees/x', 'Projects/app/fake', 'Projects/other']) mkdirSync(join(home, dir), { recursive: true });
    const none = { domains: [], readPaths: [], writePaths: [] };
    const denied = (/** @type {string} */ cwd) => homeContentRules({ ...effectivePolicy(cwd), protectHome: true }, none, cwd, { path: '' }).denies;
    const dotGit = join(project, '.git');
    writeFileSync(join(project, 'fake', 'commondir'), `${home}/Documents\n`);
    for (const target of [`${home}/Documents`, home, '/', '../..', 'fake', `${home}/Documents/worktrees/x`]) {
      writeFileSync(dotGit, `gitdir: ${target}\n`);
      for (const path of ['Documents', 'Projects/other']) assert.ok(denied(project).includes(join(home, path)), `${path} stays closed with gitdir: ${target}`);
    }
    rmSync(dotGit);

    const isAbove = (/** @type {string} */ root, /** @type {string} */ path) => path === root || path.startsWith(root + '/');
    const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...args) => {
      const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
    };
    const main = join(home, 'Projects', 'main'), lib = join(home, 'Projects', 'lib');
    for (const repo of [main, lib]) { mkdirSync(repo); git(repo, 'init', '-q'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'x'); }
    git(main, 'worktree', 'add', '-q', join(home, 'Projects', 'tree'));
    git(main, 'submodule', 'add', '-q', lib, 'sub');
    const tree = denied(join(home, 'Projects', 'tree'));
    assert.ok(!tree.some(path => isAbove(path, join(main, '.git')) || isAbove(join(main, '.git'), path)), 'the main git directory of a worktree');
    assert.ok(tree.includes(join(main, 'sub')), 'but not the main checkout');
    const gitdir = join(main, '.git', 'modules', 'sub');
    assert.ok(!denied(join(main, 'sub')).some(path => isAbove(path, gitdir) || isAbove(gitdir, path)), 'the git directory of a submodule');

    // Nor does a `.git` file, or a link to one, that names the git directory of
    // somebody else's checkout.
    rmSync(dotGit, { recursive: true, force: true });
    const closedGit = (/** @type {string} */ how) => assert.ok(denied(project).some(path => isAbove(path, join(main, '.git'))), how);
    for (const target of [join(main, '.git', 'worktrees', 'tree'), gitdir, join(main, '.git')]) {
      writeFileSync(dotGit, `gitdir: ${target}\n`);
      closedGit(target);
      rmSync(dotGit);
    }
    for (const other of [join(home, 'Projects', 'tree', '.git'), join(main, 'sub', '.git')]) {
      symlinkSync(other, dotGit);
      closedGit(`a link to ${other}`);
      rmSync(dotGit);
    }
    // The folders around it must be a repository, also when it names this checkout.
    for (const [path, text] of [['worktrees/y/gitdir', `${dotGit}\n`], ['worktrees/y/config', `[core]\n\tworktree = ${project}\n`]]) {
      mkdirSync(join(home, 'Documents/worktrees/y'), { recursive: true });
      writeFileSync(join(home, 'Documents', path), text);
    }
    writeFileSync(dotGit, `gitdir: ${home}/Documents/worktrees/y\n`);
    assert.ok(denied(project).includes(join(home, 'Documents')));
    rmSync(dotGit);
    // Nor a link in a writable place that carries the name of a checkout that is gone.
    const gone = join(home, 'Projects', 'gone');
    git(main, 'worktree', 'add', '-q', gone);
    rmSync(gone, { recursive: true });
    mkdirSync(gone);
    symlinkSync(dotGit, join(gone, '.git'));
    writeFileSync(dotGit, `gitdir: ${join(main, '.git', 'worktrees', 'gone')}\n`);
    closedGit('a link that leads to this checkout');
    rmSync(dotGit);
    // Nor a git directory inside the checkout itself, whatever the folders are called.
    const named = join(home, 'Documents', 'worktrees');
    mkdirSync(join(named, 'z'));
    mkdirSync(join(home, 'Documents', 'objects'));
    for (const [path, text] of [['HEAD', 'x'], ['worktrees/.git', 'gitdir: z\n'], ['worktrees/z/gitdir', join(named, '.git')]]) writeFileSync(join(home, 'Documents', path), text);
    assert.ok(denied(named).includes(join(home, 'Documents', 'objects')));
    rmSync(join(named, '.git'));
    // A submodule may have a name that looks like a worktree's.
    git(main, 'submodule', 'add', '-q', '--name', 'worktrees/odd', lib, 'odd');
    const odd = join(main, '.git/modules/worktrees/odd');
    assert.ok(!denied(join(main, 'odd')).some(path => isAbove(path, odd) || isAbove(odd, path)));
    // A pipe where git keeps a file does not keep Pion waiting.
    for (const name of ['commondir', 'gitdir']) {
      const pipe = join(home, 'Documents/worktrees/x', name);
      assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
    }
    writeFileSync(dotGit, `gitdir: ${home}/Documents/worktrees/x\n`);
    assert.ok(denied(project).includes(join(home, 'Documents')));
    assert.ok(gitProtections(project, 'linux').includes(dotGit));
    rmSync(dotGit);

    // Dotfiles kept in a repository over the whole home folder open nothing.
    git(home, 'init', '-q');
    assert.ok(denied(project).includes(join(home, 'Documents')));
  }));

// A command may replace a folder in a place it may write to by a link.
test('a write rule inside another one that was replaced by a link opens nothing', { skip: noClosedHome() },
  inHome(home => {
    const project = join(home, 'Projects', 'app'), cache = join(home, '.cache'), documents = join(home, 'Documents');
    for (const dir of ['Documents/x', 'Projects/app', '.cache/uv', '.cache/pip']) mkdirSync(join(home, dir), { recursive: true });
    const allowances = { domains: [], readPaths: [join(cache, 'uv')], writePaths: [join(cache, 'uv'), cache, join(cache, 'pip')] };
    /** @type {string[]} */ let notices = [];
    const config = { ...effectivePolicy(project), protectHome: true };
    const open = (/** @type {NodeJS.Platform} */ platform = process.platform) => {
      notices = [];
      const { filesystem } = buildRuntimeConfig(config, allowances, project, { platform, onNotice: m => notices.push(m) });
      return { writes: filesystem.allowWrite, closed: homeContentRules(config, allowances, project, { path: '' }).denies.includes(documents) };
    };
    assert.deepEqual(open().writes.filter(path => path.startsWith(home)).sort(), [cache, project], 'one rule for what another covers');
    assert.ok(writeRoots(config, allowances, project).roots.includes(join(cache, 'uv')));
    const write = (/** @type {string} */ path) => authorizeFile('write', path, project, config, allowances).verdict;
    assert.equal(write(join(cache, 'uv', 'a')), 'allow');

    const replace = (/** @type {string} */ name, /** @type {string} */ target) => { rmSync(join(cache, name), { recursive: true }); symlinkSync(target, join(cache, name)); };
    for (const [uv, pip] of [[documents, join(documents, 'x')], [home, documents], [join(home, 'Projects'), home], ['/', documents], [join(home, 'nowhere'), documents]]) {
      replace('uv', uv); replace('pip', pip);
      assert.deepEqual(open().writes.filter(path => path.startsWith(home) || path === '/').sort(), [cache, project], `${uv} ${pip}`);
      assert.equal(open('linux').closed, true);
      assert.equal(notices.length, 2, notices.join('\n'));
      assert.notEqual(write(join(documents, 'a')), 'allow');
    }
    // The roots are compared as they are, not looked up again.
    assert.equal(insideRoots(join(documents, 'a'), [join(cache, 'uv')]), false);
    assert.equal(insideRoots(join(cache, 'uv', 'a'), [join(cache, 'uv')]), true);
    assert.equal(insideRoots(join(cache, 'uvx'), [join(cache, 'uv')]), false);
    assert.equal(insideRoots(join(cache, 'uvx'), [join(cache, 'u*')]), true);
    // The profile is saved as it was granted.
    replace('uv', documents);
    const profile = { ...baseProfile('closed'), filesystem: { ...baseProfile('closed').filesystem, allowWrite: [join(cache, 'uv')], allowRead: [join(cache, 'pip')] } };
    assert.deepEqual(resolveProfileSymlinks(profile, { platform: 'linux' }).filesystem.allowWrite, [join(cache, 'uv')]);
    assert.deepEqual(resolveProfileSymlinks(profile, { platform: 'linux' }).filesystem.allowRead, [join(cache, 'pip')]);

    // A rule with a wildcard covers what it matches, not the folder it starts in.
    for (const wildcard of [join(home, '.ca*'), join(home, '.c*e/**'), join(home, '**/uv'), join(home, '*/uv')]) {
      rmSync(join(cache, 'uv'), { recursive: true, force: true });
      mkdirSync(join(cache, 'uv'));
      allowances.writePaths = [wildcard, join(cache, 'uv')];
      assert.ok(writeRoots(config, allowances, project).roots.includes(join(cache, 'uv')), `${wildcard}: in its own place`);
      for (const target of [documents, home]) {
        replace('uv', target);
        assert.ok(!open().writes.some(path => path === target), `${wildcard} ${target}`);
        assert.equal(open('linux').closed, true, `${wildcard} ${target}`);
        assert.notEqual(write(join(documents, 'a')), 'allow', `${wildcard} ${target}`);
      }
    }

    // The allowed folder itself (macOS): pinned while it exists; a link in its place opens nothing.
    const pins = (/** @type {NodeJS.Platform} */ platform) => buildRuntimeConfig(config, allowances, project, { platform }).filesystem.denyWrite.filter(path => path.endsWith('.pion-pin') && path.startsWith(cache));
    rmSync(join(cache, 'uv'));
    allowances.writePaths = [join(cache, 'uv')];
    assert.deepEqual(pins('darwin'), [], 'a folder that is not there can still be made');
    mkdirSync(join(cache, 'uv'));
    assert.deepEqual(pins('darwin'), [join(cache, 'uv', '.pion-pin')]);
    assert.deepEqual(pins('linux'), []);
    for (const target of [documents, home, '/', join(home, 'nowhere'), join(cache, 'pip')]) {
      replace('uv', target);
      rmSync(join(cache, 'pip'), { recursive: true });
      symlinkSync(documents, join(cache, 'pip'));
      // A read rule for the same folder is not the user's word either, nor is a write rule behind it.
      allowances.writePaths = [join(cache, 'uv'), join(cache, 'uv', 'x')];
      assert.deepEqual(open().writes.filter(path => path.startsWith(home) || path === '/'), [project], target);
      assert.ok(notices.length >= 1 && notices.every(notice => notice.includes('may not write')), notices.join('\n'));
      assert.equal(open('linux').closed, true, target);
      for (const path of [documents, join(documents, 'x'), join(cache, 'uv', 'x')]) assert.notEqual(write(join(path, 'a')), 'allow', target);
    }
    replace('uv', join(home, 'nowhere'));
    assert.ok(writeRoots(config, allowances, project).places.includes(join(cache, 'uv')), 'also one that leads nowhere now');
    allowances.writePaths = [join(home, '.c*/**'), cache];
    assert.ok(writeRoots(config, allowances, project).roots.includes(cache), 'called by its own name');
    // The way to it may be the user's link; the system's own is followed (macOS: /tmp).
    symlinkSync(cache, join(home, '.linked'));
    rmSync(join(cache, 'uv'));
    mkdirSync(join(cache, 'uv'));
    allowances.writePaths = [join(home, '.linked', 'uv'), '/tmp'];
    const { roots } = writeRoots(config, allowances, project);
    for (const path of [join(cache, 'uv'), realpathSync('/tmp')]) assert.ok(roots.includes(path), path);

    // The project itself, in a folder that commands may write.
    allowances.writePaths = [join(home, 'Projects')];
    open();
    rmSync(project, { recursive: true });
    symlinkSync(documents, project);
    assert.throws(() => open(), /replaced by a link/);
    assert.throws(() => homeContentRules(config, allowances, project), /replaced by a link/);
  }));

// What the user linked themselves keeps working; what a command could have
// linked opens nothing.
test('linked dotfiles and tools stay readable; a link in a writable place opens nothing', { skip: noClosedHome() },
  inHome(home => {
    delete process.env.VIRTUAL_ENV;
    const project = join(home, 'Projects', 'app');
    for (const dir of ['Documents', 'dotfiles/git', 'Projects/app', 'Projects/tool', '.config', '.local/bin', 'envs/py/bin']) mkdirSync(join(home, dir), { recursive: true });
    for (const file of ['dotfiles/gitconfig', 'dotfiles/private.txt', 'Projects/tool/run', 'Projects/tool/data.txt']) writeFileSync(join(home, file), 'x');
    const link = (/** @type {string} */ from, /** @type {string} */ to) => symlinkSync(join(home, to), join(home, from));
    link('.gitconfig', 'dotfiles/gitconfig');
    link('.config/git', 'dotfiles/git');
    link('.local/bin/run', 'Projects/tool/run');
    link('.everything', '.');
    const denied = (/** @type {string[]} */ path, writePaths = /** @type {string[]} */ ([])) =>
      homeContentRules({ ...effectivePolicy(project), protectHome: true }, { domains: [], readPaths: [], writePaths }, project, { path: path.map(dir => join(home, dir)).join(':') }).denies;
    const on = denied(['.local/bin']);
    for (const path of ['dotfiles/gitconfig', 'dotfiles/git', 'dotfiles', 'Projects/tool/run', 'Projects/tool']) assert.ok(!on.includes(join(home, path)), `${path} stays readable`);
    for (const path of ['Documents', 'dotfiles/private.txt', 'Projects/tool/data.txt']) assert.ok(on.includes(join(home, path)), `${path} stays closed`);
    assert.ok(denied([]).includes(join(home, 'Projects/tool')), 'a tool link counts only in a folder on PATH');

    // The project is writable: a PATH folder there, a link in it, or a link
    // that passes through it is not the user's word.
    mkdirSync(join(project, 'bin'));
    link('Projects/app/bin/docs', 'Documents');
    link('Projects/app/more', 'Documents');
    link('.hop', 'Projects/app/more');
    assert.ok(denied(['Projects/app/bin', 'Projects/app/more']).includes(join(home, 'Documents')));
    if (process.platform === 'darwin') for (const spelled of [join(project, 'more').toUpperCase(), '/System/Volumes/Data' + join(project, 'more')]) {
      assert.equal(leadsOut(spelled, join(home, 'Documents'), [project], project), true, spelled);
    }
    assert.equal(leadsOut(join(project, 'bin'), join(project, 'bin'), [project], project), false);
    // What was resolved counts, not what the path leads to by now: a command
    // that keeps running can swap a folder for a link between two looks.
    assert.equal(leadsOut(join(project, 'bin'), join(home, 'Documents'), [project], project), true);
    let loop = project;
    for (let i = 0; i < 50; i++) { symlinkSync(loop, join(project, `hop${i}`)); loop = join(project, `hop${i}`); }
    assert.equal(leadsOut(loop, project, [project], project), true, 'more links than anyone needs');
    // The same for a folder the user allowed writing to.
    link('.local/bin/docs', 'Documents');
    assert.ok(denied(['.local/bin'], [join(home, '.local')]).includes(join(home, 'Documents')));
    assert.ok(denied(['.local/bin'], [join(home, '.local/bin/**/docs')]).includes(join(home, 'Documents')), 'a `**/` may stand for nothing');
    assert.ok(!denied(['.local/bin']).includes(join(home, 'Documents')), 'the user linked it');
    // A rule with a wildcard opens what it matches, and the user's own links keep working.
    link('Projects/app/.wild', 'Documents');
    process.env.VIRTUAL_ENV = join(project, '.wild');
    for (const wildcard of ['x*', '*x/**', '.local/b*', '**/bin', 'Docu*/**', 'Docu*/*']) {
      const closed = denied(['.local/bin'], [join(home, wildcard), join(home, '.local/bin')]);
      assert.ok(closed.includes(join(home, 'Documents')), wildcard);
      assert.ok(!closed.includes(join(home, 'dotfiles/git')), wildcard);
    }
    delete process.env.VIRTUAL_ENV;
    rmSync(join(project, '.wild'));
    rmSync(join(home, '.local/bin/docs'));
    // Only the writable folder itself, not what is around one called `bin`.
    for (const dir of ['deep/own/bin', 'Projects/app/.venv']) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, 'deep/own/private'), 'x');
    link('Projects/app/.venv/bin', 'deep/own/bin');
    assert.ok(denied(['Projects/app/.venv/bin'], [join(home, 'deep/own/bin')]).includes(join(home, 'deep/own/private')));
    assert.ok(!denied(['deep/own/bin']).includes(join(home, 'deep/own/private')), 'the user put it on PATH');
    // A folder on PATH inside the project: its links are not the user's word.
    rmSync(join(project, 'more'));
    link('Projects/app/bin/outside', '.local/hop');
    link('.local/hop', 'Documents');
    assert.ok(denied(['Projects/app/bin']).includes(join(home, 'Documents')));

    // A grant typed in another case opens the folder that is there (macOS).
    if (existsSync(join(home, 'DOCUMENTS'))) {
      mkdirSync(join(home, 'Documents/Work'));
      const granted = homeContentRules({ ...effectivePolicy(project), protectHome: true }, { domains: [], readPaths: [join(home, 'documents/work')], writePaths: [] }, project, { path: '' }).denies;
      assert.ok(!granted.some(path => path === join(home, 'Documents') || path === join(home, 'Documents/Work')));
    }

    process.env.VIRTUAL_ENV = join(home, 'envs/py');
    assert.ok(!denied([]).some(path => path.startsWith(join(home, 'envs'))), 'an active environment');
    process.env.VIRTUAL_ENV = home;
    assert.ok(denied([]).includes(join(home, 'Documents')), 'never the home folder');
  }));

test('a folder holds itself and what lies in it; `/` holds everything, and a longer name is another folder', () => {
  const lies = [['/a/b', '/a'], ['/a', '/a'], ['/a', '/'], ['/', '/'], ['/ab', '/a'], ['/', '/a'], ['/a', '/a/b']];
  assert.deepEqual(lies.map(([path, root]) => isWithin(path, root)), [true, true, true, true, false, false, false]);
});

test("closed mode suspends the session's domain exceptions; the other modes add them, each once", () => {
  const network = { allowedDomains: ['llm.internal', 'a.example'] }, session = { domains: ['a.example', 'b.example'] };
  assert.deepEqual(allowedDomains({ mode: 'closed', network }, session), ['llm.internal', 'a.example']);
  for (const mode of ['restricted', 'open']) assert.deepEqual(allowedDomains({ mode, network }, session), ['llm.internal', 'a.example', 'b.example']);
});

test('a host named in a command needs a domain grant, local ports or nothing, or is refused', async () => {
  const config = (/** @type {string} */ mode, /** @type {string[]} */ allowedDomains) => ({ mode, network: { allowedDomains, deniedDomains: ['bad.example'] } });
  const needs = async (/** @type {string} */ host, /** @type {ReturnType<typeof config>} */ policy, /** @type {NodeJS.Platform} */ platform = 'linux', /** @type {string[]} */ domains = []) =>
    (await commandHostNeeds(host, policy, { domains }, platform, lookup)).need;
  const lookup = async (/** @type {string} */ host) => /** @type {Record<string, string[]>} */ ({ 'public.example': ['93.184.216.34'], 'wiki.corp.example': ['10.0.0.5'] })[host] ?? [];
  const restricted = config('restricted', ['ok.example']), open = config('open', ['ok.example', '*']);
  assert.equal(await needs('bad.example', restricted), 'refusal');
  assert.equal(await needs('bad.example', open), 'refusal', 'a deny holds in open mode');
  assert.equal(await needs('ok.example', restricted), 'nothing');
  assert.equal(await needs('new.example', restricted), 'domain');
  assert.equal(await needs('new.example', restricted, 'linux', ['new.example']), 'nothing', 'allowed for the session');
  assert.equal(await needs('new.example', config('closed', ['ok.example']), 'linux', ['new.example']), 'domain', 'closed mode suspends that');
  // This machine: not through the proxy, so no domain rule opens it.
  assert.deepEqual([await needs('localhost', restricted, 'darwin'), await needs('localhost', restricted, 'linux')], ['local-ports', 'nothing']);
  // Open mode's `*` is for public hosts. A name on a private network is asked
  // about; an address there is not: the sandbox refuses it whatever is granted.
  assert.equal(await needs('public.example', open), 'nothing');
  assert.deepEqual(await commandHostNeeds('wiki.corp.example', open, { domains: [] }, 'linux', lookup), { need: 'domain', reason: LOCAL_ADDRESS_REASON });
  assert.equal(await needs('wiki.corp.example', open, 'linux', ['*.corp.example']), 'nothing', 'a specific grant still counts alongside *');
  assert.deepEqual([await needs('10.0.0.5', open), await needs('169.254.169.254', open)], ['nothing', 'refusal']);
});

test('the rules take the home folder and the held folders from the look they are given', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-look-')));
  try {
    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'app/.env'), 'x');
    const none = { domains: [], readPaths: [], writePaths: [] }, config = effectivePolicy(root);
    for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
      const observed = observe(config, none, root, platform);
      assert.deepEqual(buildRuntimeConfig(config, none, root, { platform, observed }), buildRuntimeConfig(config, none, root, { platform }), platform);
      // What the look says is what the rules say, and its messages are passed on.
      /** @type {string[]} */ const notices = [];
      /** @type {typeof observed} */
      const marked = { ...observed, home: { ...observed.home, rules: ['/marked/home'] }, held: { ...observed.held, folders: ['/marked/held'] }, notices: [['seen at the look'], ['left open', true]] };
      const { denyRead, denyWrite } = buildRuntimeConfig(config, none, root, { platform, observed: marked, onNotice: (message, staysOpen) => notices.push(`${message}: ${Boolean(staysOpen)}`) }).filesystem;
      assert.ok(denyRead.includes('/marked/home'), platform);
      assert.equal(denyWrite.includes('/marked/held/.pion-pin'), platform === 'darwin', platform);
      assert.deepEqual(notices.slice(0, 2), ['seen at the look: false', 'left open: true'], `${platform}: with what they say about staying open`);
      // A later look is the same until something a command can change has changed.
      assert.ok(sameLook(observe(config, none, root, platform), observed), platform);
      assert.ok(!sameLook({ home: marked.home }, observed) && sameLook({ home: observed.home }, observed), platform);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
