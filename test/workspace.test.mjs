// @ts-nocheck -- real pinned extension loading with fake OS initialization.
// A project folder that holds several repositories: each has hooks and config
// that run outside the sandbox when the user next uses git there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspaceFixture } from './command-fixture.mjs';

const { home, cwd: ws, sandboxState, startSandbox, stopSandbox, runtime, loadCommands, skip } = await workspaceFixture();
const { buildRuntimeConfig } = await import('../lib/sandbox-policy.mjs');
const { projectRepositories } = await import('../lib/git-protections.mjs');
const { effectivePolicy } = await import('../lib/policy.mjs');
const { saveGrant } = await import('../lib/exceptions.mjs');
const { authorizeFile } = await import('../lib/authorize.mjs');
const { writeInSandbox } = await import('../lib/sandbox-files.mjs');
const { projectStatePath } = await import('../lib/paths.mjs');
const cannotHide = process.getuid?.() === 0 && 'root reads every folder';
const none = () => ({ domains: [], readPaths: [], writePaths: [] });
const repository = dir => { mkdirSync(join(dir, '.git/hooks'), { recursive: true }); writeFileSync(join(dir, '.git/config'), ''); return dir; };
const build = (platform, options = {}) => buildRuntimeConfig(effectivePolicy(ws), none(), ws, { platform, ...options });
/** Whether a rule closes a path. A `*` in a rule for a git folder stands for nothing (macOS: it makes the rule a fast one). */
const closed = (rules, path) => rules.filter(rule => !rule.includes('/**')).map(rule => rule.includes('/.git/') ? rule.replace('*', '') : rule)
  .some(rule => path === rule || path.startsWith(rule + '/'));
// Never the folder itself: it is the working folder of this process.
const empty = () => { for (const name of readdirSync(ws)) rmSync(join(ws, name), { recursive: true, force: true }); };

test('the repositories in the project folder are protected like the project itself', { skip }, () => {
  const api = repository(join(ws, 'api')), deep = repository(join(ws, 'group/team/web')), deeper = repository(join(ws, 'group/team/x/four'));
  const inModules = repository(join(ws, 'node_modules/pkg')), hidden = repository(join(ws, '.tools/one'));
  mkdirSync(join(ws, 'tree')); writeFileSync(join(ws, 'tree/.git'), `gitdir: ${join(api, '.git/worktrees/tree')}\n`);
  symlinkSync(api, join(ws, 'linked'));
  for (const platform of ['darwin', 'linux']) {
    const { filesystem, git } = build(platform);
    for (const repo of [api, deep]) {
      for (const name of ['hooks', 'hooks/pre-commit', 'config']) assert.ok(closed(filesystem.denyWrite, join(repo, '.git', name)), `${platform}: ${repo} ${name}`);
      // macOS closes what is not there yet; bubblewrap cannot.
      for (const name of ['config.worktree', 'commondir', 'modules/sub/config']) assert.equal(closed(filesystem.denyWrite, join(repo, '.git', name)), platform === 'darwin', `${platform}: ${name}`);
      for (const name of ['.git/HEAD', '.git/objects/aa', '.git/COMMIT_EDITMSG', '.git/config.lock', '.git/index', 'src/a.txt']) assert.ok(!closed(filesystem.denyWrite, join(repo, name)), `${platform}: ${name} stays open`);
      assert.ok(git.safeDirectories.includes(repo), `${platform}: git runs there`);
    }
    // As the runtime reads them, too: git makes these.
    for (const rule of filesystem.denyWrite.filter(rule => rule.startsWith(join(api, '.git')))) {
      for (const name of ['config.lock', 'COMMIT_EDITMSG', 'HEAD', 'logs', 'index']) assert.ok(!new RegExp(`^${rule.replace(/[.]/g, '\\.').replaceAll('*', '[^/]*')}$`, 'i').test(join(api, '.git', name)), `${rule} and ${name}`);
    }
    assert.ok(closed(filesystem.denyWrite, join(ws, 'tree/.git')), `${platform}: a .git file`);
    for (const repo of [deeper, inModules, hidden + '/two']) assert.ok(!closed(filesystem.denyWrite, join(repo, '.git/config')), `${platform}: not ${repo}`);
    assert.ok(!git.safeDirectories.includes(join(ws, 'linked')));
    assert.ok(filesystem.allowWrite.includes(ws));
    assert.ok(!filesystem.denyWrite.some(rule => rule === ws || rule === api));
  }
});

// A command may break a repository (it must be able to write HEAD). Git then
// looks for one in the folders above, which a command must not supply.
test('no repository can be made in a folder around a protected one (macOS)', { skip }, () => {
  empty();
  const web = repository(join(ws, 'group/team/web')); mkdirSync(join(ws, 'other'));
  const inner = repository(join(ws, 'outer')), nested = repository(join(ws, 'outer/sub'));
  const allowed = join(home, 'Projects/many'); repository(join(allowed, 'set/lib'));
  const { denyWrite } = build('darwin').filesystem;
  for (const dir of ['group', 'group/team']) assert.ok(denyWrite.includes(join(ws, dir, '.git')), dir);
  assert.ok(!denyWrite.includes(join(inner, '.git')) && closed(denyWrite, join(inner, '.git/config')) && closed(denyWrite, join(nested, '.git/config')), 'one that is a repository stays usable');
  assert.ok(!closed(denyWrite, join(ws, 'other/.git/config')), 'elsewhere a clone still works');
  assert.ok(!closed(denyWrite, join(web, 'src/.git/config')));
  const added = buildRuntimeConfig(effectivePolicy(ws), { ...none(), writePaths: [allowed] }, ws, { platform: 'darwin' }).filesystem.denyWrite;
  for (const dir of [allowed, join(allowed, 'set')]) assert.ok(added.includes(join(dir, '.git')), dir);
  assert.ok(!closed(added, join(home, 'Projects/.git')));
  // bubblewrap cannot close what is not there; the write tool is kept out all the same.
  assert.ok(!build('linux').filesystem.denyWrite.some(rule => rule.startsWith(join(ws, 'group/.git'))));
  assert.ok(!buildRuntimeConfig(effectivePolicy(ws), { ...none(), writePaths: [allowed] }, ws, { platform: 'linux' }).filesystem.denyWrite.includes(join(allowed, '.git')));
  sandboxState.repositories = projectRepositories(ws);
  try {
    const decide = path => authorizeFile('write', join(ws, path), ws, effectivePolicy(ws), none()).verdict;
    assert.deepEqual(['group/.git/config', 'group/team/.git/hooks/x', 'other/.git/config'].map(decide), ['deny', 'deny', 'allow']);
  } finally { sandboxState.repositories = undefined; }
  rmSync(allowed, { recursive: true });
});

test('a repository made after the session started stays open, until the next session', { skip }, async () => {
  empty();
  const api = repository(join(ws, 'api'));
  const { start, run } = await loadCommands();
  const tool = path => authorizeFile('write', path, ws, effectivePolicy(ws), none()).verdict;
  await start();
  const clone = repository(join(ws, 'clone'));
  await run('sandbox-enable'); // builds the rules again
  assert.ok(closed(runtime().filesystem.denyWrite, join(api, '.git/config')) && !closed(runtime().filesystem.denyWrite, join(clone, '.git/config')));
  for (const name of ['.git/hooks/pre-commit', '.git/config', '.git', '.GIT/Config', '.git/modules/x/config']) {
    assert.equal(tool(join(api, name)), 'deny', name);
    if (name === '.git/config') assert.equal(tool(join(clone, name)), 'allow');
  }
  for (const name of ['.git/info/exclude', 'src/hooks/use.ts', '.gitignore']) assert.equal(tool(join(api, name)), 'allow', name);
  // The folder is gone for the moment of a rebuild: the protection is not.
  rmSync(api, { recursive: true });
  await run('sandbox-enable');
  if (process.platform === 'darwin') assert.ok(closed(runtime().filesystem.denyWrite, join(api, '.git/config')));
  await start();
  assert.ok(closed(runtime().filesystem.denyWrite, join(clone, '.git/config')), 'found by the next session');
  assert.equal(tool(join(clone, '.git/config')), 'deny');
  await stopSandbox();
});

test('more than 200 repositories: the first 200 as usual, in the others all of .git is closed', { skip }, () => {
  empty();
  const all = Array.from({ length: 203 }, (_, n) => repository(join(ws, `r${String(n).padStart(3, '0')}`)));
  for (const platform of ['darwin', 'linux']) {
    const notices = [];
    const { filesystem, git } = build(platform, { onNotice: m => notices.push(m) });
    for (const [n, repo] of all.entries()) {
      assert.ok(closed(filesystem.denyWrite, join(repo, '.git/config')), `${platform}: ${repo}`);
      assert.equal(filesystem.denyWrite.includes(join(repo, '.git')), n >= 200, `${platform}: ${repo}`);
    }
    assert.ok(git.safeDirectories.includes(all[0]));
    assert.equal(notices.filter(m => /203 git repositories/.test(m)).length, 1, notices.join('\n'));
  }
});

test('a project folder too large to look through stops the sandbox, rather than leaving repositories open', { skip }, () => {
  empty();
  for (let n = 0; n < 30; n++) mkdirSync(join(ws, `d${n}`));
  assert.throws(() => projectRepositories(ws, { folders: 20 }), /too many folders.*smaller folder/s);
  assert.deepEqual(projectRepositories(ws, { folders: 40 }), { found: [], around: [], unread: [] });
});

test('a folder that cannot be looked into is closed whole: when the list is made, and later', { skip: cannotHide || skip }, () => {
  empty();
  const repo = repository(join(ws, 'group/team/api')), group = join(ws, 'group'), team = join(ws, 'group/team');
  for (const platform of ['darwin', 'linux']) {
    for (const folder of [group, team, repo]) {
      const before = projectRepositories(ws);
      assert.deepEqual(before.found, [repo]);
      chmodSync(folder, 0);
      try {
        const notices = [];
        const atStart = build(platform, { onNotice: m => notices.push(m) }).filesystem;
        assert.ok(atStart.denyWrite.includes(folder), `${platform}: ${folder} when the list is made`);
        assert.ok(notices.some(m => m.includes(folder)), 'and it is named');
        assert.ok(atStart.allowWrite.includes(ws));
        const later = build(platform, { repositories: before }).filesystem;
        assert.ok(later.denyWrite.includes(folder), `${platform}: ${folder} later`);
      } finally { chmodSync(folder, 0o755); }
    }
    // Readable only when the list was made is not enough to be skipped later.
    const unread = { found: [], around: [], unread: [{ dir: team, error: Object.assign(new Error('x'), { code: 'EACCES' }) }] };
    assert.ok(build(platform, { repositories: unread }).filesystem.denyWrite.includes(team));
  }
});

test('a template file is not written into a folder the sandbox closed whole', { skip }, async () => {
  empty();
  const shut = join(ws, 'shut'), open = join(ws, 'open');
  for (const dir of [shut, open]) mkdirSync(dir);
  const unread = { found: [], around: [], unread: [{ dir: shut, error: new Error('x') }] };
  await startSandbox(buildRuntimeConfig(effectivePolicy(ws), none(), ws, { repositories: unread }), ws);
  try {
    await assert.rejects(() => writeInSandbox(join(shut, '.env.example'), 'OUTSIDE\n', ws), /closed/);
    assert.equal(existsSync(join(shut, '.env.example')), false);
    if (process.platform === 'darwin') await assert.rejects(() => writeInSandbox(join(ws, 'SHUT/.env.example'), 'OUTSIDE\n', ws), /closed/);
    await writeInSandbox(join(open, '.env.example'), 'KEY=\n', ws);
    await writeInSandbox(join(open, '.env.example'), 'KEY=2\n', ws);
    assert.equal(readFileSync(join(open, '.env.example'), 'utf8'), 'KEY=2\n');
  } finally { await stopSandbox(); }
});

test('/revoke finds a saved domain in another spelling', { skip }, async () => {
  empty();
  const { start, run, notices } = await loadCommands();
  await start();
  const file = projectStatePath(ws, 'sandbox.json');
  saveGrant(ws, 'project', 'domain', 'kept.example');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.network.allowedDomains.push('Docs.Example.', 'Bücher.example');
  writeFileSync(file, JSON.stringify(saved));
  await run('revoke', 'docs.example');
  await run('revoke', 'bücher.example');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).network.allowedDomains, ['kept.example'], notices.join('\n'));
  await stopSandbox();
});
