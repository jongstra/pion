// @ts-nocheck -- real Git, sandbox and extension hooks with an in-memory Pi session.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, env: {
  HOME: process.env.HOME, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
} });

async function reviewSha256(base, gitStatus, filePair) {
  const sha256 = join(base, 'sha256');
  mkdirSync(sha256);
  gitIn(sha256, 'init', '-q', '--object-format=sha256');
  const file = join(sha256, 'file.txt');
  writeFileSync(file, 'original\n');
  gitIn(sha256, 'add', '.');
  const initial = await gitStatus(sha256);
  assert.equal(initial?.head, '');
  assert.equal(initial.files.get('file.txt'), 'A ');
  gitIn(sha256, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  gitIn(sha256, 'config', 'core.fsmonitor', 'touch CALLED');
  writeFileSync(file, 'changed\n');
  const modified = await gitStatus(sha256, file);
  assert.equal(modified?.head.length, 64);
  assert.equal(modified.files.get('file.txt'), ' M');
  assert.deepEqual(await filePair(sha256, file, modified), { previous: 'original\n', current: 'changed\n' });
  assert.ok(!existsSync(join(sha256, 'CALLED')));
}

async function reviewSubmodules(base, { gitStatus, filePair, changeReview }) {
  const root = join(base, 'parent'), cwd = join(root, 'src'), name = 'module [1]', sub = join(cwd, name);
  mkdirSync(sub, { recursive: true });
  const commit = dir => gitIn(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'sample');
  for (const dir of [root, sub]) gitIn(dir, 'init', '-q');
  writeFileSync(join(root, '.gitmodules'), `[submodule "demo"]\n path = src/${name}\n url = ../example\n`);
  gitIn(root, 'add', '.gitmodules');
  const update = text => {
    writeFileSync(join(sub, 'inner'), text);
    gitIn(sub, 'add', 'inner');
    commit(sub);
    const id = gitIn(sub, 'rev-parse', 'HEAD').toString().trim();
    gitIn(root, 'update-index', '--add', '--cacheinfo', '160000', id, 'src/' + name);
    return 'Subproject commit ' + id + '\n';
  };
  const show = (now, allow = true) => changeReview(cwd, new Set(), undefined, now, () => allow).summary;
  const previous = update('first');
  const added = await gitStatus(cwd);
  assert.match(show(added), /submodule · added · staged/);
  assert.deepEqual(await filePair(cwd, sub, added), { previous: '', current: previous });
  commit(root);
  writeFileSync(join(sub, 'inner'), 'uncommitted');
  const dirty = await gitStatus(cwd);
  assert.equal(dirty.files.size, 0);
  assert.match(show(dirty), /Inner files are excluded/);
  const current = update('second');
  const staged = await gitStatus(cwd);
  assert.deepEqual([...staged.files], [[name, 'M ']]);
  assert.match(show(staged), /submodule · modified · staged/);
  assert.doesNotMatch(show(staged), /No file changes|inner|uncommitted/);
  assert.doesNotMatch(show(staged, false), /module \[1\]/);
  assert.deepEqual(await filePair(cwd, sub, await gitStatus(cwd, sub)), { previous, current });
  assert.equal((await gitStatus(cwd, join(cwd, 'module *'))).files.size, 0);
  commit(root);
  gitIn(root, 'update-index', '--force-remove', 'src/' + name);
  const kept = await gitStatus(cwd);
  assert.deepEqual([...kept.files], [[name, 'D ']]);
  assert.match(show(kept), /submodule · deleted · staged/);
  assert.deepEqual(await filePair(cwd, sub, kept), { previous: current, current: '' });
  renameSync(sub, join(base, 'moved submodule'));
  const deleted = await gitStatus(cwd);
  assert.match(show(deleted), /submodule · deleted · staged/);
  assert.deepEqual(await filePair(cwd, sub, deleted), { previous: current, current: '' });
}

export async function reviewChanges({ base, loaded, extension, ctx, load }) {
  const { applyMode } = await load('lib/mode.mjs');
  const changes = await load('lib/changes.mjs');
  const { filePair, gitStatus } = changes;
  const root = join(realpathSync(base), 'review'), cwd = join(root, 'src');
  mkdirSync(cwd, { recursive: true });
  await reviewSha256(base, gitStatus, filePair);
  await reviewSubmodules(base, changes);
  const git = (...args) => gitIn(root, ...args);
  git('init', '-q');
  const put = (path, text) => writeFileSync(join(cwd, path), text);
  const odd = "it's [1] $(touch INJECTED).txt";
  put(odd, 'initial\n');
  put('old', 'old\n');
  put('both', 'base\n');
  put('.gitattributes', '*.txt filter=custom\n');
  const unborn = await gitStatus(root);
  assert.equal(unborn?.head, '', 'an empty prefix and an unborn HEAD are valid');
  assert.equal(unborn.files.get('src/old'), '??');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  const linked = join(base, "linked tree's files");
  git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
  mkdirSync(join(root, '.git/info'), { recursive: true });
  writeFileSync(join(root, '.git/info/exclude'), '/src/cache/\n');
  mkdirSync(join(linked, 'src/cache'));
  writeFileSync(join(linked, 'src/cache/local'), 'generated');
  const tracked = join(linked, 'src/old');
  writeFileSync(tracked, 'linked\n');
  const linkedStatus = await gitStatus(linked);
  assert.equal(linkedStatus?.files.get('src/old'), ' M');
  assert.equal(linkedStatus.files.size, 1, 'linked worktrees share repository-local ignores');
  assert.deepEqual(await filePair(linked, tracked, linkedStatus), { previous: 'old\n', current: 'linked\n' });
  const ambiguous = join(root, 'newline\nfolder');
  mkdirSync(ambiguous);
  assert.equal(await gitStatus(ambiguous), undefined, 'a multiline prefix must not shift Git locations');
  put(odd, 'earlier\n');
  put('both', 'staged\n');
  git('add', 'src/both');
  put('unrelated', 'private notes');
  mkdirSync(join(cwd, 'cache'));
  for (let i = 0; i < 256; i++) put('cache/' + i, 'generated');
  assert.equal((await gitStatus(cwd, join(cwd, 'cache/1')))?.files.size, 0);
  writeFileSync(join(root, 'outside'), 'outside');
  git('config', 'filter.custom.clean', 'touch CALLED; cat');
  git('config', 'core.fsmonitor', 'touch MONITOR; exit 1');
  const index = readFileSync(join(root, '.git/index'));
  applyMode(cwd, 'closed');
  const entries = [];
  let id = 'a', message = '', active = ['read'];
  loaded.runtime.getActiveTools = () => active;
  loaded.runtime.appendEntry = (customType, data) => entries.push({ type: 'custom', customType, data });
  const session = { ...ctx, cwd, mode: 'tui', hasUI: true,
    sessionManager: { getSessionId: () => id, getEntries: () => entries, getSessionFile: () => undefined },
    ui: { ...ctx.ui, notify(text) { message = text; } } };
  async function emit(type, toolName, path, isError = false) {
    for (const handler of extension.handlers.get(type) ?? []) {
      const result = await handler({ toolName, input: { path, command: 'true' }, content: [], isError }, session);
      assert.ok(!result?.block, result?.reason);
    }
  }
  async function show(path = '') {
    message = '';
    await extension.commands.get('changes').handler(path, session);
    return message;
  }
  await emit('session_start');
  await emit('tool_call', 'read', odd);
  assert.equal(entries.length, 0, 'reads need no baseline');
  const initial = await gitStatus(cwd);
  assert.ok(initial, 'sandbox can query a nested work tree');
  assert.deepEqual([...initial.files.keys()].sort(), ['both', odd, 'unrelated']);
  await Promise.all([emit('tool_call', 'bash'), emit('tool_call', 'edit', odd)]);
  assert.equal(entries.length, 1, 'one snapshot even when tools race');
  assert.doesNotMatch(JSON.stringify(entries), /unrelated|earlier|private notes/);
  put(odd, 'earlier\nupdated\n');
  await emit('tool_result', 'edit', odd);
  await emit('tool_result', 'write', 'failed', true);
  renameSync(join(cwd, 'old'), join(cwd, 'new'));
  put('external', 'external\n');
  put('both', 'staged\nunstaged\n');
  put('.env', 'SECRET');
  put('control\nname', 'malformed');
  const summary = await show();
  assert.match(summary, /Pion wrote or edited.*modified · pre-existing/s);
  assert.match(summary, /Already changed.*unrelated/s);
  assert.match(summary, /shell or external.*external · untracked.*new · untracked.*old · deleted/s);
  assert.doesNotMatch(summary, /outside|failed|\.env|control/);
  assert.match(await show(odd), /-initial\n\+earlier\n\+updated/);
  assert.match(await show('new'), /\+old/);
  assert.match(await show('old'), /-old/);
  assert.match(await show('both'), /-base\n\+staged\n\+unstaged/);
  assert.match(await show('.env'), /Read access is required/);
  active = [];
  assert.match(await show(odd), /Read access is required/);
  active = ['read'];
  let checks = 0;
  loaded.runtime.getActiveTools = () => ++checks === 3 ? [] : active;
  assert.match(await show(odd), /^Read access changed/);
  assert.doesNotMatch(message, /initial|earlier|updated/);
  loaded.runtime.getActiveTools = () => active;
  id = 'b';
  assert.match(await show(), /No starting snapshot/);
  id = 'a';
  assert.equal(await show(), summary, 'restore metadata on resume');
  put('--all', 'literal flag\n');
  assert.match(await show('./--all'), /\+literal flag/);
  let choices;
  session.ui.select = async (_title, options) => {
    choices = options;
    return options.find(option => option.includes(odd));
  };
  assert.match(await show('--all'), /-initial\n\+earlier\n\+updated/);
  assert.ok(choices.some(row => row.includes('Pion · ' + odd)));
  assert.ok(choices.some(row => row.includes('Earlier · unrelated')));
  assert.ok(choices.some(row => row.includes('Other · external')));
  assert.doesNotMatch(choices.join('\n'), /outside|failed|\.env|control/);
  session.ui.select = async (_title, options) => {
    active = [];
    return options.find(option => option.includes(odd));
  };
  assert.match(await show('--all'), /^Read access is required/);
  assert.doesNotMatch(message, /initial|earlier|updated/);
  active = ['read'];
  put('binary', 'PRIVATE\0DATA');
  put('large', 'x'.repeat(128 * 1024 + 1));
  for (const path of ['large', 'binary']) assert.match(await show(path), /^Cannot show this comparison/);
  for (let i = 0; i < 251; i++) put('extra' + i, '');
  assert.match(await show(), /Git summary too large.*Pion wrote or edited.*\/changes <path>/s);
  id = 'no-tool-history';
  const overflow = await show();
  assert.match(overflow, /Git summary too large.*\/changes <path>/s);
  assert.doesNotMatch(overflow, /No file changes to show|extra250/);
  assert.match(await show(odd), /-initial\n\+earlier\n\+updated/);
  assert.match(await show('old'), /-old/);
  assert.match(await show('both'), /-base\n\+staged\n\+unstaged/);
  assert.match(await show('.env'), /Read access is required/);
  put('extra*', 'literal\n');
  assert.match(await show('extra*'), /\+literal/);
  assert.match(await show('extra?'), /No listed Git change/);
  assert.equal(await gitStatus(cwd, join(root, 'outside')), undefined);
  assert.deepEqual(readFileSync(join(root, '.git/index')), index);
  for (const dir of [root, cwd]) for (const name of ['INJECTED', 'CALLED', 'MONITOR']) {
    assert.ok(!existsSync(join(dir, name)), name);
  }
  console.log('PION SESSION CHANGES: ALL PASS');
}
