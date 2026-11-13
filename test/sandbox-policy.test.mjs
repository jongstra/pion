import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchesPattern, buildRuntimeConfig, expandWriteDenies, gitProtections, gitSafeDirectories, extractDomainsFromCommand, homeContentRules } from '../lib/sandbox-policy.mjs';
import { effectivePolicy } from '../lib/policy.mjs';
import { loadOrgConfig } from '../lib/profiles.mjs';
import { projectStatePath } from '../lib/paths.mjs';
import { promptPermission } from '../lib/permissions.mjs';
import { searchExclusions } from '../lib/search.mjs';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

// Nobody's own grants or policy file: several checks below compare whole lists.
process.env.PION_AGENT_DIR = mkdtempSync(join(tmpdir(), 'pion-policy-agent-'));
process.on('exit', () => rmSync(String(process.env.PION_AGENT_DIR), { recursive: true, force: true }));

const TEMPLATES = (/** @type {string} */ root) => ['.env.example', '.env.sample', '.env.template'].map(name => `${root}/**/${name}`);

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
    assert.ok(runtime.filesystem.allowWrite.includes(join(root, 'real')));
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
    assert.ok(runtime.filesystem.allowWrite.includes(root), 'the writable parent remains usable');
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
    for (const key of /** @type {const} */ (['denyRead', 'denyWrite', 'allowWrite'])) {
      const config = effectivePolicy(cwd);
      config.filesystem[key].push('name[1]?', join(root, 'alias/new[?]'));
      const runtime = buildRuntimeConfig(config, { domains: [], readPaths: [], writePaths: [] }, cwd);
      assert.ok(runtime.filesystem[key].includes(join(cwd, 'name[1]?')));
      assert.ok(runtime.filesystem[key].includes(join(cwd, 'new[?]')));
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
    assert.deepEqual(relative(mac.filesystem.denyWrite).filter(p => !p.includes('*')), ['.agents', '.env', '.git/config', '.git/hooks', '.pi'], 'no expansion off Linux');

    /** @type {string[]} */ const notices = [];
    const linux = buildRuntimeConfig(effectivePolicy(root), allowances, root, { platform: 'linux', onNotice: m => notices.push(m) });
    const concrete = relative(linux.filesystem.denyWrite).filter(p => !p.includes('*') || p === 'weird[1]?.key');
    assert.deepEqual(concrete, ['a.pem', 'apps/web/.env', 'apps/web/.env.local', 'deep/x/b.key', 'weird[1]?.key'],
      'existing nested matches are protected by path; node_modules/.git are skipped; a symlink resolves to its target; a missing .pi, .agents or .env gets no placeholder');
    assert.deepEqual(notices, []);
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
    assert.deepEqual(expandWriteDenies(['/*.pem']), [], 'a pattern rooted at / is too broad to expand');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Hooks and config of the project's repository run outside the sandbox the
// next time the user runs git. The real-sandbox suite proves enforcement; this
// pins the per-platform policy, including layouts CI does not exercise.
test('git protections cover hooks and config of the project repository on both platforms', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pion-git-')));
  try {
    assert.deepEqual(gitProtections(root, 'darwin'), [join(root, '.git/hooks'), join(root, '.git/config')],
      'macOS denies them before a repository exists');
    assert.deepEqual(gitProtections(root, 'linux'), [], 'Linux: no repository, nothing to mount');

    for (const dir of ['.git/hooks', '.git/modules/sub/hooks', '.git/worktrees/wt']) mkdirSync(join(root, dir), { recursive: true });
    for (const file of ['.git/config', '.git/modules/sub/config', '.git/worktrees/wt/config.worktree']) writeFileSync(join(root, file), '');
    const expected = ['.git/config', '.git/hooks', '.git/modules/sub/config', '.git/modules/sub/hooks',
      '.git/worktrees/wt/config.worktree'].map(p => join(root, p)).sort();
    assert.deepEqual([...gitProtections(root, 'linux')].sort(), expected);
    assert.deepEqual([...gitProtections(root, 'darwin')].sort(), expected);

    // A linked worktree: .git is a pointer file into the main repository.
    const main = join(root, 'main.git'), wt = join(root, 'checkout'), gitdir = join(main, 'worktrees', 'checkout');
    mkdirSync(join(main, 'hooks'), { recursive: true }); mkdirSync(gitdir, { recursive: true }); mkdirSync(wt);
    writeFileSync(join(main, 'config'), ''); writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
    assert.deepEqual([...gitProtections(wt, 'linux')].sort(), [join(wt, '.git'), join(main, 'config'), join(main, 'hooks')].sort());

    const runtime = buildRuntimeConfig(effectivePolicy(root), { domains: [], readPaths: [], writePaths: [] }, root, { platform: 'linux' });
    assert.ok(runtime.filesystem.denyWrite.includes(join(root, '.git/hooks')));
    // Linux: the repository looks foreign-owned inside the sandbox; git needs it marked safe.
    assert.deepEqual(runtime.git?.safeDirectories, [root]);
    mkdirSync(join(root, 'sub/dir'), { recursive: true });
    assert.deepEqual(gitSafeDirectories(join(root, 'sub/dir')), [join(root, 'sub/dir'), root], 'a subfolder launch also marks the repository root');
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
test('with home content protected, commands lose the home folder except the project, tools and grants', { skip: noClosedHome() }, () => {
  const priorHome = process.env.HOME;
  // Not in /tmp: commands may write there, and a home folder inside a folder
  // that is open anyway has no content to protect.
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-home-')));
  try {
    process.env.HOME = home;
    const project = join(home, 'Projects', 'app');
    for (const dir of ['Documents', 'Projects/app', 'Projects/other/sub', '.cargo', 'go']) mkdirSync(join(home, dir), { recursive: true });
    for (const file of ['Documents/letter.txt', '.gitconfig', 'notes.txt', 'Projects/other/.env']) writeFileSync(join(home, file), 'x');
    const none = { domains: [], readPaths: /** @type {string[]} */ ([]), writePaths: [] };
    const reads = (allowances = none, protectHome = true) =>
      buildRuntimeConfig({ ...effectivePolicy(project), protectHome }, allowances, project).filesystem;

    assert.equal(effectivePolicy(project).protectHome, loadOrgConfig().protectHome === true, 'off unless the organization or a policy file asks for it');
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
  } finally { process.env.HOME = priorHome; rmSync(home, { recursive: true, force: true }); }
});
