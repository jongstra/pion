// @ts-nocheck -- real pinned extension loading with fake OS initialization.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { commandFixture } from './command-fixture.mjs';

const { home, cwd, other, docs, agent, sandboxState, runtime, extension, loaded, projectStatePath,
  ctx, notices, asked, run, saved, skip, start: restart } = await commandFixture();
const { saveGrant } = await import('../lib/exceptions.mjs');
const { projectFolders, folderNote } = await import('../lib/project-folders.mjs');
const { buildSystemPrompt, normalizeBuildSystemPromptOptions } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js');

let answer = true, meanwhile = () => {};
ctx.ui.confirm = async (title, message) => { asked.push(`${title}\n${message}`); meanwhile(); return answer; };
ctx.sessionManager = { buildContextEntries: () => conversation };
// What the model still gets of the conversation: pi keeps a message of the extension there.
const conversation = [], sentWith = [];
beforeEach(() => { conversation.length = sentWith.length = 0; });
loaded.runtime.sendMessage = (message, options) => { sentWith.push(options); conversation.push({ type: 'custom_message', ...message }); };
const list = () => projectFolders(cwd, sandboxState.allowances);
// The agent starts on a prompt of the user: the system prompt it gets, and what Pion tells it in a message.
const start = async () => {
  const systemPromptOptions = normalizeBuildSystemPromptOptions({ cwd });
  let told = '';
  for (const handler of extension.handlers.get('before_agent_start') ?? []) {
    const message = (await handler({ type: 'before_agent_start', systemPromptOptions }, ctx))?.message;
    if (message) { conversation.push({ type: 'custom_message', ...message }); told += message.content; }
  }
  return { told, prompt: buildSystemPrompt(systemPromptOptions) };
};
const told = async () => (await start()).told;

test('/project-add asks once, saves for this project only and /project-remove takes it back', { skip }, async () => {
  const before = await start();
  assert.equal(before.told, '', 'nothing to tell');
  assert.match(await run('project-add'), /No folders added/);
  answer = false;
  assert.match(await run('project-add', '~/Projects/other'), /Nothing was changed/);
  assert.equal(asked.length, 1);
  assert.ok(!saved().allowWrite.includes(other) && list().length === 0);

  answer = true;
  assert.match(await run('project-add', '../other/'), /Added/);
  assert.equal(asked.length, 1, 'one question');
  assert.match(asked[0], /read and change/);
  assert.ok(asked[0].includes(other), 'the question names the real folder');
  assert.ok(saved().allowWrite.includes(other));
  assert.ok(!JSON.parse(readFileSync(join(agent, 'sandbox.json'), 'utf8')).filesystem.allowWrite.includes(other), 'not for other projects');
  assert.ok(runtime().filesystem.allowWrite.includes(other), 'in force at once');
  assert.deepEqual(list(), [{ path: other, access: 'write' }]);
  assert.match(await run('project-add'), /other.*read and change/);
  assert.equal(asked.length, 0, 'without a folder it only lists');
  assert.match(await run('sandbox'), /Added folders:.*\n.*other \(read and change\)/);
  assert.equal(extension.commands.has('projects'), false);
  assert.ok(!existsSync(join(cwd, '.pi')), 'nothing in the repository');

  // The agent hears of it, and of the folder's own instructions without getting them.
  writeFileSync(join(other, 'AGENTS.md'), 'CANARY_INSTRUCTIONS');
  const added = await start();
  assert.ok(added.told.includes(JSON.stringify(other)));
  assert.match(added.told, /read its AGENTS\.md or CLAUDE\.md/);
  assert.match(added.told, /that folder only/);
  assert.doesNotMatch(added.told, /CANARY_INSTRUCTIONS/);
  // In a message, and the system prompt stays as it was, to the letter: a
  // change there makes a model server read the whole conversation again.
  assert.equal(added.prompt, before.prompt);
  assert.doesNotMatch(added.prompt, /Projects\/other/);

  assert.match(await run('project-add', '~/Projects/other'), /already/);
  assert.equal(asked.length, 0);
  assert.deepEqual(extension.commands.get('project-remove').getArgumentCompletions('').map(item => item.value), [other]);
  assert.match(await run('project-remove', '~/Projects/other'), /Removed/);
  assert.ok(!saved().allowWrite.includes(other) && !runtime().filesystem.allowWrite.includes(other));
  const removed = await start();
  assert.match(removed.told, /took back the folders/);
  assert.doesNotMatch(removed.told, /Projects\/other/);
  assert.equal(removed.prompt, before.prompt);
  assert.match(await run('project-remove', '~/Projects/other'), /not an added folder/);
  assert.match(await run('project-add', '--write ../other'), /Added/, '--write is the default, spelled out');
  assert.deepEqual(list(), [{ path: other, access: 'write' }]);
  await run('project-remove', other);
  // Allowed again later, for another reason: removed stays removed.
  saveGrant(cwd, 'project', 'read', other);
  assert.deepEqual(list(), []);
  await run('sandbox-revoke', `project read ${other}`);
});

test('/project-add --read gives reading only, and changes between the two', { skip }, async () => {
  assert.match(await run('project-add', `--read "${docs}"`), /Added/);
  assert.match(asked[0], /read everything/);
  assert.ok(saved().allowRead.includes(docs) && !saved().allowWrite.includes(docs));
  assert.deepEqual(list(), [{ path: docs, access: 'read' }]);
  assert.match(await told(), /read only/);
  const permissions = await run('permissions');
  assert.match(permissions, /my docs \(read only\)/);
  assert.equal(permissions.split(docs).length, 2, 'added folders are listed once');
  assert.equal(asked.length, 0);
  await run('project-add', docs);
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);
  assert.ok(!saved().allowRead.includes(docs), 'one grant per folder');
  await run('project-add', `--read ${docs}`);
  assert.deepEqual(list(), [{ path: docs, access: 'read' }]);
  assert.ok(!saved().allowWrite.includes(docs));

  // Another rule still allows it: that is said, not hidden.
  sandboxState.allowances.writePaths.push(docs);
  // A grant always comes with a restart of the sandbox, and only then counts for writing.
  await run('sandbox-enable');
  assert.match(await run('project-add', `--read ${docs}`), /another rule/);
  assert.match(await run('project-remove', docs), /another rule/);
  sandboxState.allowances.writePaths.length = 0;
  assert.deepEqual(list(), []);

  // Revoked by hand: no longer an added folder.
  await run('project-add', docs);
  await run('sandbox-revoke', `project write ${docs}`);
  assert.deepEqual(list(), []);
  assert.doesNotMatch(await told(), /my docs/);
  assert.deepEqual(extension.commands.get('project-remove').getArgumentCompletions(''), []);
  // Allowed again later, for another reason: that does not make it one.
  saveGrant(cwd, 'project', 'read', docs);
  assert.deepEqual(list(), []);
  assert.doesNotMatch(await told(), /my docs/);
  await run('sandbox-revoke', `project read ${docs}`);

  // The other grant is still there: it stays an added folder.
  await run('project-add', docs);
  await run('sandbox-revoke', `project read ${docs}`);
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);
  await run('sandbox-revoke', `global write ${docs}`);
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);

  // Denied since: listed, not told to the agent.
  const file = projectStatePath(cwd, 'sandbox.json'), before = readFileSync(file, 'utf8'), config = JSON.parse(before);
  config.filesystem.denyRead.push(docs);
  writeFileSync(file, JSON.stringify(config));
  assert.doesNotMatch(await told(), /my docs/);
  assert.match(await run('project-add'), /my docs \(closed by a rule now\)/);
  assert.match(await run('permissions'), /my docs \(closed by a rule now\)/);
  writeFileSync(file, before);
  await run('project-remove', docs);
});

test('/project-add upgrades the saved grant even when this session already allows writes', { skip }, async () => {
  await run('project-add', `--read ${docs}`);
  sandboxState.allowances.writePaths.push(docs);
  await run('sandbox-enable');
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);
  assert.match(await run('project-add', docs), /Added/);
  assert.equal(asked.length, 1);
  assert.ok(saved().allowWrite.includes(docs) && !saved().allowRead.includes(docs));
  sandboxState.allowances.writePaths.length = 0;
  await restart();
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);
  await run('project-remove', docs);
});

test('/project-remove prefers the named folder when a link leads to a folder listed first', { skip }, async () => {
  const replaced = join(home, 'Projects/replaced');
  mkdirSync(replaced);
  await run('project-add', docs);
  await run('project-add', replaced);
  assert.deepEqual(list().map(folder => folder.path), [docs, replaced]);
  rmSync(replaced, { recursive: true });
  symlinkSync(docs, replaced);
  await run('project-remove', replaced);
  assert.ok(saved().allowWrite.includes(docs) && !saved().allowWrite.includes(replaced));
  assert.deepEqual(list(), [{ path: docs, access: 'write' }]);
  await run('project-remove', docs);
});

test('the agent hears of added folders once, of a change, and again where what it heard is gone', { skip }, async () => {
  assert.equal(await told(), '');
  answer = true;
  await run('project-add', other);
  const first = await told();
  assert.match(first, /^<added_folders>\nBesides the project, the user added these folders/);
  assert.match(first, /<\/added_folders>$/);
  // What it heard is read from the conversation: not said at every start, nor
  // again in a new process on the same conversation (a restart for /mode, a resume).
  assert.equal(await told(), '');
  await run('project-add', `--read ${docs}`);
  assert.deepEqual(list(), [{ path: other, access: 'write' }, { path: docs, access: 'read' }]);
  const second = await told();
  assert.match(second, /^<added_folders>\nThis replaces what you were told about added folders before\.\nBesides the project/);
  assert.ok(second.includes(JSON.stringify(other)) && second.includes(JSON.stringify(docs)));

  // A compaction that sums up what it heard: said again, and not once more at
  // its next start. (Here pi keeps the message at once, as when the agent is
  // not at work. In the middle of a run pi keeps it at the end of the turn.)
  conversation.length = 0;
  for (const handler of extension.handlers.get('session_compact') ?? []) await handler({ type: 'session_compact' }, ctx);
  assert.equal(conversation.length, 1);
  assert.match(conversation[0].content, /^<added_folders>\nBesides the project/);
  // Never as a turn of its own: at the end of a run the model would answer the note.
  assert.deepEqual(sentWith, [{ triggerTurn: false }]);
  assert.equal(await told(), '');
  // One that kept it says nothing.
  for (const handler of extension.handlers.get('session_compact') ?? []) await handler({ type: 'session_compact' }, ctx);
  assert.equal(conversation.length, 1);
  // Another branch of the conversation, where it never heard of them: as the first time.
  conversation.length = 0;
  assert.match(await told(), /^<added_folders>\nBesides the project/);

  // Taken back while the agent was not at work, whatever happened in between
  // (a restart, another session of this project): the conversation still says otherwise.
  await run('project-remove', other);
  await run('project-remove', docs);
  assert.equal(await told(), '<added_folders>\nThe user took back the folders they had added: only the project is left to work in.\n</added_folders>');
  assert.equal(await told(), '');
});

test('each folder listing follows the current targets of the deny rules', { skip }, async () => {
  await run('project-add', other);
  await run('project-add', docs);
  const file = projectStatePath(cwd, 'sandbox.json'), before = readFileSync(file, 'utf8');
  const config = JSON.parse(before);
  const link = join(home, 'denied');
  config.filesystem.denyRead.push(link);
  config.filesystem.denyWrite.push(other);
  try {
    symlinkSync(docs, link);
    writeFileSync(file, JSON.stringify(config));
    assert.deepEqual(list(), [{ path: other, access: 'read' }, { path: docs, access: 'closed' }]);
    rmSync(link);
    symlinkSync(other, link);
    assert.deepEqual(list(), [{ path: other, access: 'closed' }, { path: docs, access: 'write' }]);
  } finally {
    writeFileSync(file, before);
    await run('project-remove', other);
    await run('project-remove', docs);
  }
});

test('/project-add refuses what cannot be a project folder, without a question', { skip }, async () => {
  symlinkSync(join(home, '.ssh'), join(home, 'Projects/link'));
  mkdirSync(join(home, 'Projects/sta*r'));
  for (const [args, why] of [
    ['--read', /Usage/], ['--write', /Usage/], ['--readonly ../other', /Usage/], ['--read --write ../other', /Usage/], ['..', /around this project/], ['--read ..', /around this project/], ['~', /home folder/], [join(home, '..'), /home folder/], ['/', /home folder/],
    ['.', /already part/], ['sub', /already part/], ['~/Projects/missing', /no folder/], ['~/notes.txt', /no folder/],
    ['~/.ssh', /denied by policy/], ['--read ~/.ssh', /denied by policy/], ['~/Projects/link', /denied by policy/], [agent, /denied by policy/],
    ['~/Projects/sta*r', /\*/], ['/tmp', /already/],
  ]) {
    assert.match(await run('project-add', args), why, `/project-add ${args}`);
    assert.equal(asked.length, 0, args);
  }
  mkdirSync(join(home, 'Projects/bell\x07'));
  assert.match(await run('project-add', join(home, 'Projects/bell\x07')), /control/);
  assert.equal(asked.length, 0);
  // A command that keeps running puts a link there while the question stands.
  const swapped = join(home, 'Projects/swapped');
  mkdirSync(swapped);
  meanwhile = () => { rmSync(swapped, { recursive: true }); symlinkSync(docs, swapped); };
  assert.match(await run('project-add', swapped), /no longer the folder/);
  meanwhile = () => {};
  assert.ok(!saved().allowWrite.includes(swapped) && !saved().allowWrite.includes(docs));
  ctx.hasUI = false;
  assert.match(await run('project-add', other), /interactive/);
  ctx.hasUI = true;
  assert.deepEqual(list(), []);
});

test('a changed path at lock acquisition cannot redirect a grant or erase the old one', { skip }, async () => {
  const pending = join(home, 'Projects/pending');
  mkdirSync(pending);
  saveGrant(cwd, 'project', 'read', pending);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to.endsWith('/.pion-state.lock')) {
      rmSync(pending, { recursive: true });
      symlinkSync(docs, pending);
    }
  };
  syncBuiltinESMExports();
  try {
    assert.match(await run('project-add', pending), /no longer the folder/);
    assert.ok(saved().allowRead.includes(pending));
    assert.ok(!saved().allowWrite.includes(docs) && !saved().allowWrite.includes(pending));
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    rmSync(pending);
    await run('sandbox-revoke', 'project read ' + pending);
  }
});

test('the list of added folders is only a list: it grants nothing', { skip }, async () => {
  const file = projectStatePath(cwd, 'folders.json');
  for (const content of [JSON.stringify({ folders: [other, 7, null] }), JSON.stringify({ folders: 'x' }), '[]', 'null', '{']) {
    writeFileSync(file, content);
    assert.deepEqual(list(), []);
    assert.equal(folderNote(cwd, sandboxState.allowances), undefined);
    assert.match(await run('project-add'), /No folders added/);
  }
  // A folder that is gone, or is a link by now, is not told to the agent.
  rmSync(file);
  const gone = join(home, 'Projects/gone');
  mkdirSync(gone);
  await run('project-add', gone);
  rmSync(gone, { recursive: true });
  assert.equal(folderNote(cwd, sandboxState.allowances), undefined);
  symlinkSync(docs, gone);
  assert.equal(folderNote(cwd, sandboxState.allowances), undefined);
  assert.match(await run('project-add'), /gone.*not there/);
  assert.match(await run('project-remove', gone + '/'), /Removed/, 'and can still be removed');
  assert.ok(!saved().allowWrite.includes(gone));
});

// A command can make any number of folders unreadable, and each is closed whole
// with a message. Before every next command they would bury the one that matters.
test('one count for blocked paths and a bounded sample in /doctor, even after a refresh', { skip: skip || (process.getuid?.() === 0 && 'root can list every folder') }, async () => {
  await run('sandbox-enable');
  const prior = [...sandboxState.limitations];
  const odd = Array.from({ length: 40 }, (_, i) => join(cwd, `odd-${i}`));
  for (const dir of odd) { mkdirSync(dir); chmodSync(dir, 0); }
  try {
    await run('sandbox-enable');
    const about = () => notices.filter(notice => /odd-\d+|Writes blocked/.test(notice));
    assert.equal(about().length, 1);
    assert.match(about()[0], /Writes blocked in 40 paths.*\/doctor/);
    assert.doesNotMatch(about()[0], /odd-/);
    for (const dir of odd) assert.ok(runtime().filesystem.denyWrite.includes(dir));
    await run('sandbox-enable');
    assert.equal(about().length, 0, 'not again');
    const { diagnostics, formatDiagnostics } = await import('../lib/doctor.mjs');
    const report = await diagnostics(cwd);
    assert.equal(report.sandboxScan.blockedCount, 40);
    assert.equal(report.sandboxScan.examples.length, 3);
    assert.equal(formatDiagnostics(report).match(/odd-\d+/g).length, 3);
    assert.deepEqual(report.sandboxLimitations, prior, 'blocked writes do not reduce protection');
    const { observe, sameLook } = await import('../lib/sandbox-policy.mjs'), { effectivePolicy } = await import('../lib/policy.mjs');
    const looks = Array.from({ length: 6 }, () => observe(effectivePolicy(cwd), sandboxState.allowances, cwd, 'darwin'));
    assert.ok(looks.every(look => sameLook(look, looks[0])), 'the same folders are the same look');
  } finally { for (const dir of odd) { chmodSync(dir, 0o755); rmSync(dir, { recursive: true }); } }
});

test('/project-add saves nothing into a profile that does not parse, and says so', { skip }, async () => {
  const file = projectStatePath(cwd, 'sandbox.json'), before = readFileSync(file, 'utf8'), broken = before.replace(/\}\s*$/, ',}');
  const folder = join(home, 'Projects/unsaved');
  mkdirSync(folder);
  writeFileSync(file, broken);
  try {
    answer = true;
    assert.match(await run('project-add', folder), /sandbox\.json does not parse, so nothing was saved to it/);
    assert.equal(asked.length, 1, 'the question was put');
    assert.equal(readFileSync(file, 'utf8'), broken, 'as it was left');
  } finally { writeFileSync(file, before); }
  assert.ok(!list().some(({ path }) => path === folder), 'not on the list either');
});
