// @ts-nocheck -- real extension commands with a fake sandbox and session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandFixture } from './command-fixture.mjs';

const { cwd, docs, ctx, run, loaded, extension, skip } = await commandFixture('closed');
const { baseline, changeReview, filePair, gitStatus } = await import('../lib/changes.mjs');
const { sandboxManager } = await import('../lib/sandbox-state.mjs');

test('named comparisons overlap the reads and join both sandboxes on either failure', async t => {
  const name = 'tracked [1]?.txt', path = join(cwd, name);
  const status = { files: new Map([[name, ' M']]), head: 'a'.repeat(40) };
  writeFileSync(path, 'work tree\n');
  let failure, started, cleaned, cancelled;
  t.mock.method(sandboxManager, 'cleanupAfterCommand', () => { cleaned++; });
  t.mock.method(sandboxManager, 'wrapWithSandboxArgv', async (command, _shell, _config, signal) => {
    const side = command.includes('git cat-file') ? 'git' : 'file';
    started.push(side);
    if (failure && side !== failure.side) {
      signal.addEventListener('abort', () => { cancelled = signal.reason.name; }, { once: true });
      command = 'exec sleep 10';
    } else if (failure) command = failure.command;
    else if (side === 'git') command = 'printf "HEAD\\n"';
    return { argv: ['/bin/bash', '-c', command], env: {} };
  });
  for (failure of [undefined,
    { side: 'file', command: 'printf incomplete', error: /stopped before its end/ },
    { side: 'git', command: 'exit 1', error: /Git comparison unavailable/ },
    { side: 'git', command: 'printf "binary\\0data"', error: /Not a small text file/ },
  ]) {
    started = []; cleaned = 0; cancelled = undefined;
    const pair = filePair(cwd, path, status);
    // Both wrappers must start before either child can finish.
    assert.deepEqual(started.sort(), ['file', 'git']);
    if (failure) {
      await assert.rejects(pair, failure.error);
      assert.equal(cancelled, 'AbortError');
    } else assert.deepEqual(await pair, { current: 'work tree\n', previous: 'HEAD\n' });
    assert.equal(cleaned, 2);
  }
});

test('merge conflicts compare against our HEAD, including add/add and delete conflicts', async t => {
  const name = 'conflict.txt', path = join(cwd, name);
  writeFileSync(path, 'work tree\n');
  t.mock.method(sandboxManager, 'cleanupAfterCommand', () => {});
  t.mock.method(sandboxManager, 'wrapWithSandboxArgv', async command => ({
    argv: ['/bin/bash', '-c', command.includes('git cat-file') ? 'printf ours' : command], env: {},
  }));
  for (const code of ['AA', 'AU', 'UD', 'UU', 'DD', 'DU', 'UA', ' A', 'A ', 'AM', '??', 'DM']) {
    const status = { files: new Map([[name, code]]), head: 'a'.repeat(40) };
    const previous = ['AA', 'AU', 'UD', 'UU', 'DM'].includes(code) ? 'ours' : '';
    assert.deepEqual(await filePair(cwd, path, status), { current: 'work tree\n', previous }, code);
  }
});

test('a session outside Git can review file tools and respects revoked grants', { skip }, async () => {
  const entries = [];
  loaded.runtime.getActiveTools = () => ['read', 'edit', 'write'];
  loaded.runtime.appendEntry = (customType, data) => entries.push({ type: 'custom', customType, data });
  ctx.mode = 'tui';
  ctx.sessionManager = { getSessionId: () => 'notes', getEntries: () => entries };
  ctx.ui.select = async (_title, choices) => choices.find(choice => choice === 'Allow for this session');
  await run('allow', 'write "' + docs + '"');
  const path = join(docs, 'notes.txt');
  for (const type of ['tool_call', 'tool_result']) {
    for (const handler of extension.handlers.get(type)) {
      const result = await handler({ toolName: 'write', input: { path }, content: [], isError: false }, ctx);
      assert.ok(!result?.block, result?.reason);
    }
  }
  assert.match(await run('changes'), /Git status unavailable.*Pion wrote or edited.*notes.txt/s);
  assert.match(await run('revoke', 'write "' + docs + '"'), /Removed write/);
  const hidden = await run('changes');
  assert.match(hidden, /hidden/);
  assert.doesNotMatch(hidden, /notes.txt/);
  assert.match(await run('changes', path), /Read access is required/);
  assert.equal(entries.length, 2);
});

test('the picker reaches the last recorded edit without exposing hidden paths or trusting labels', { skip }, async () => {
  const entries = Array.from({ length: 250 }, (_, i) => ({
    type: 'custom', customType: 'pion-changes',
    data: { id: 'many', cwd, path: join(cwd, 'file-' + String(i).padStart(3, '0')) },
  }));
  ctx.mode = 'tui';
  ctx.sessionManager = { getSessionId: () => 'many', getEntries: () => entries };
  loaded.runtime.getActiveTools = () => ['read'];
  let choices;
  ctx.ui.select = async (_title, options) => { choices = options; };
  assert.match(await run('changes'), /file-019.*230 more.*\/changes --all.*first 250/s);
  assert.equal(choices, undefined, 'the summary does not open a picker');
  assert.equal(await run('changes', '--all'), '', 'cancel closes the picker quietly');
  assert.equal(choices.length, 250);
  assert.match(choices.at(-1), /file-249 · Git state unknown/);
  ctx.ui.select = async () => 'unlisted path';
  assert.equal(await run('changes', '--all'), '');
  const hidden = changeReview(cwd, new Set([join(cwd, 'ok'), join(cwd, 'hidden'), join(cwd, 'line\nbreak')]),
    undefined, undefined, path => !path.endsWith('hidden'));
  assert.deepEqual(hidden.files.map(file => file.path), [join(cwd, 'ok')]);
});

test('older sessions cannot silently start a new baseline partway through work', { skip }, async () => {
  let recorded = false;
  loaded.runtime.appendEntry = () => { recorded = true; };
  const entries = [{ type: 'message', message: { role: 'toolResult', toolName: 'bash' } }];
  ctx.mode = 'tui';
  ctx.sessionManager = { getSessionId: () => 'legacy', getEntries: () => entries };
  for (const handler of extension.handlers.get('tool_call')) {
    const result = await handler({ toolName: 'edit', input: { path: 'example' } }, ctx);
    assert.ok(!result?.block, result?.reason);
  }
  const summary = await run('changes');
  assert.match(summary, /Git status unavailable/);
  assert.doesNotMatch(summary, /No file changes to show/);
  assert.ok(!recorded, 'no new snapshot in an old session');
});

test('excessive Git output never becomes a partial baseline', async t => {
  const dir = join(cwd, 'big');
  mkdirSync(join(dir, '.git'), { recursive: true });
  t.mock.method(sandboxManager, 'wrapWithSandboxArgv', async () => ({
    argv: ['/bin/bash', '-c', 'head -c 131073 /dev/zero'], env: {},
  }));
  assert.equal(await gitStatus(dir), 'too-large');
  assert.equal(await baseline(dir), undefined);
});

test('only a complete empty Git result can claim a clean tree', () => {
  const show = status => changeReview(cwd, new Set(), undefined, status, () => true).summary;
  assert.match(show({ head: '', files: new Map() }), /No file changes to show/);
  for (const status of [undefined, 'too-large']) assert.doesNotMatch(show(status), /No file changes to show/);
  assert.match(show('too-large'), /250 paths or 128 KiB.*\/changes <path>/s);
});

test('summaries separate recorded files from current status and abandon stale baselines', () => {
  const files = new Map([['index', 'M '], ['mixed', 'MM'], ['merge', 'UU'], ['new', '??']]);
  const touched = new Set([join(cwd, 'reverted'), join(cwd, 'mixed')]);
  const { summary } = changeReview(cwd, touched, { head: 'old', dirty: [] }, { head: 'new', files }, () => true);
  assert.match(summary, /HEAD changed/);
  assert.match(summary, /reverted · no listed change/);
  assert.match(summary, /mixed · modified · partly staged/);
  assert.match(summary, /index · modified · staged/);
  assert.match(summary, /merge · conflict/);
  assert.match(summary, /new · untracked/);
  assert.doesNotMatch(summary, /pre-existing|before work began/);
});
