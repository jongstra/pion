// Exercise real Pi rows, including replay, render width and mouse hit testing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters as strip } from 'node:util';
import { setKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import { outputBudget } from '../lib/read-guard.mjs';
import { LISTING_TRUNCATED, SEARCH_INCOMPLETE, SEARCH_TRUNCATED } from '../lib/tool-notices.mjs';
import { cwd, ext, piImport, tui } from './extension-fixture.mjs';

const { ToolExecutionComponent } = await piImport('dist/modes/interactive/components/tool-execution.js');
const { KeybindingsManager } = await piImport('dist/core/keybindings.js');
const { theme, initTheme } = await piImport('dist/modes/interactive/theme/theme.js');
initTheme('dark');
setKeybindings(new KeybindingsManager());

const extensions = new Map([
  ['read', 'files'], ['write', 'files'], ['edit', 'files'], ['bash', 'sandbox'],
  ['find', 'search'], ['ls', 'search'], ['grep', 'search'], ['subagent', 'subagent'],
  ['web_search', 'web'], ['web_fetch', 'web'], ['git_remote', 'mode'],
]);

/** @param {string} name @param {object} args */
function row(name, args) {
  const definition = ext(extensions.get(name) + '.ts').tools.get(name).definition;
  const tool = new ToolExecutionComponent(name, 'fixture', args, {}, definition, tui, cwd);
  /** @param {string | string[]} output */
  function result(output, details = {}, isError = false, partial = false) {
    const content = (Array.isArray(output) ? output : [output]).map(text => Object.freeze({ type: 'text', text }));
    tool.updateResult(Object.freeze({ content: Object.freeze(content), details: Object.freeze(details), isError, durationMs: 412 }), partial);
  }
  function render(width = 95) {
    const lines = tool.render(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, name + ' exceeds ' + width + ' columns');
    return lines.map(strip).map((/** @type {string} */ line) => line.trim()).filter(Boolean);
  }
  function click(y = 1, width = 95) {
    assert.equal(tool.handleMouse({ type: 'click', button: 'left', x: 4, y, width, height: tool.render(width).length })?.handled, true);
    return render(width);
  }
  return { tool, result, render, click };
}

const many = Array.from({ length: 60 }, (_, i) => 'example ' + (i + 1)).join('\n');
const changes = ['  1 context', '- 2 old', ...Array.from({ length: 50 }, (_, i) => '+ ' + (i + 2) + ' new ' + i)].join('\n');

test('a long edit uses two rows and a spacer, with the original diff one click away', () => {
  const view = row('edit', { path: 'README.md', edits: [{ oldText: 'old', newText: 'new' }] });
  view.tool.setArgsComplete();
  view.result('Edit applied.', { diff: changes, firstChangedLine: 2 });
  const compact = view.render();
  assert.equal(view.tool.render(95).length, 3);
  assert.match(compact[0], /edit.*README\.md.*\+50.*−1/);
  assert.match(compact[1], /\+ 2 new 0/);
  assert.match(view.click().at(-1), /new 49/);
  assert.deepEqual(view.click(), compact);
  view.tool.setExpanded(true);
  assert.match(view.render().at(-1), /new 49/);
  view.tool.setExpanded(false);
  assert.deepEqual(view.render(), compact);
});

test('a tiny diff stays visible, but even a single long line folds at terminal width', () => {
  const view = row('edit', { path: 'name.txt' });
  view.result('Done', { diff: '-1 old name\n+1 new name' });
  assert.match(view.render().join(' '), /old name.*new name/);
  view.result('Done', { diff: '+1 ' + '漢字 '.repeat(60) + 'END' });
  assert.equal(view.render(24).length, 2);
  assert.match(view.click(1, 24).at(-1), /END/);
  view.click();
  view.result('Done', { diff: '+1 ' + 'word '.repeat(32) });
  assert.equal(view.render(20).length, 2);
  assert.ok(view.render(100).length > 2);
});

test('shell output stays bounded through streaming, completion, resize and replay', () => {
  const command = 'printf ' + 'very-long-command '.repeat(50) + 'COMMAND_END';
  const view = row('bash', { command });
  view.tool.markExecutionStarted();
  view.result('waiting\nworking', {}, false, true);
  assert.match(view.render().join(' '), /working/);
  assert.doesNotMatch(view.render().join(' '), /✓/);
  view.result(many);
  const compact = view.render();
  assert.match(compact[0], /\$ printf.*60 lines.*0\.4s.*✓/);
  assert.equal(compact.length, 2);
  for (const width of [18, 44, 95, 160]) assert.equal(view.render(width).length, 2);
  const full = view.click(2).join(' ');
  assert.match(full, /COMMAND_END.*example 1 .*example 60/);
  assert.deepEqual(view.click(), compact);
  view.result('(no output)');
  assert.match(view.render()[0], /No output/);
});

test('failed commands keep a useful diagnostic and status, including a failure between long logs', () => {
  const view = row('bash', { command: 'npm test' });
  view.result(many + '\nAssertionError: expected 2 items\n' + many + '\nCommand exited with code 7', {}, true);
  assert.equal(view.render().length, 2);
  assert.match(view.render()[1], /Exit 7.*AssertionError.*2 items/);
  assert.match(view.click().join(' '), /example 1 .*expected 2 items.*example 60.*code 7/);
  view.click();
  view.result(many + '\nCommand timed out after 30 seconds', {}, true);
  assert.match(view.render()[1], /timed out after 30 seconds/);
});

test('native read, write and search results still open in full with no change to the stored output', () => {
  for (const name of ['read', 'write', 'grep', 'find', 'ls', 'subagent']) {
    const view = row(name, { file_path: 'file.txt', content: many, tasks: ['Find names.', 'List changes.'], pattern: 'example' });
    view.result(name === 'write' ? 'Wrote 2 KiB' : many);
    const compact = view.render();
    assert.ok(compact.length <= 2, name);
    assert.doesNotMatch(compact.join(' '), /example 60/);
    const expanded = view.click().join(' ');
    assert.match(expanded, /example 60/, name);
    if (name === 'subagent') assert.match(expanded, /Find names.*List changes/);
    assert.deepEqual(view.click(), compact);
  }
  const listing = row('ls', {});
  listing.result('alpha\nbeta');
  assert.match(listing.render()[0], /2 entries/);
  const read = row('read', { path: 'example.txt', offset: 3, limit: 6 });
  read.result('example\nmore');
  assert.match(read.render()[0], /example\.txt:3–8/);
});

test('theme backgrounds follow pending, success and failure for every tool, without padding rows', () => {
  for (const style of ['dark', 'light']) {
    initTheme(style);
    for (const name of extensions.keys()) {
      const view = row(name, { path: 'test.txt', url: 'https://docs.example/', command: 'pwd', query: 'docs' });
      /** @param {string} key */
      function check(key) {
        const color = theme.bg(key, 'X').split('X')[0];
        const rows = view.tool.render(95);
        assert.equal(rows[0], '');
        assert.ok(rows.length > 1 && rows.length <= 3, name + ' height');
        for (const line of rows.slice(1)) assert.ok(line.includes(color), name + ' missing ' + key);
      }
      check('toolPendingBg');
      view.result('file.txt');
      check('toolSuccessBg');
      view.result('Something went wrong', {}, true);
      check('toolErrorBg');
    }
  }
  initTheme('dark');
});

test('notices, denied actions and real truncation warnings remain visible while folded', () => {
  const view = row('bash', { command: 'make' });
  view.result([many, '\n[Pion: the command was denied by policy. Check /permissions before retrying.]'], {}, true);
  assert.match(view.render(45).join(' '), /Check \/permissions before retrying/);
  assert.ok(view.render(45).length < 8);
  view.result([many, '\n[Pion: this path is still open to commands.\nChoose a narrower folder.]']);
  assert.match(view.render().join(' '), /still open.*narrower folder/);
  view.result(many, { truncation: { truncated: true }, fullOutputPath: '/tmp/build.log' });
  assert.match(view.render().join(' '), /truncated.*build\.log/);
  const read = row('read', { path: 'picture.png' });
  read.result('', { imageUnsupportedByModel: 'Example model' });
  assert.match(read.render().join(' '), /Example model.*does not support images/);
  const write = row('write', { path: 'draft.txt' });
  write.result('Pion: access denied.\nKeep this explanation visible.', {}, true);
  assert.match(write.render().join(' '), /access denied.*Keep this explanation visible/);
});

test('a later worker failure and early stop stay visible in a long batch', () => {
  const batch = row('subagent', { tasks: ['task A', 'task B'], mode: 'work' });
  batch.result(['Task 1 OK, Task 2 failed\n', 'Task 1: ' + many, 'Task 2: Failed. Out of space. Check for partial changes before retrying.'], {}, true);
  assert.match(batch.render().join(' '), /Task 2: Failed.*Out of space.*partial changes/);
  batch.result(['Task 1 OK, Task 2 stopped early\n', 'Task 1: ' + many, 'Task 2: [Stopped early. The task may be unfinished.]']);
  assert.match(batch.render().join(' '), /Task 2 stopped early/);
});

test('raw page, file and shell content cannot turn into extra warning rows', () => {
  for (const name of ['web_fetch', 'web_search', 'read', 'bash']) {
    const view = row(name, { url: 'https://docs.example/page', query: 'docs', path: 'log.txt', command: 'build' });
    const text = Array.from({ length: 60 }, (_, i) => `[Pion: page line ${i}]`).join('\n');
    view.result(text);
    for (const width of [40, 100]) {
      const compact = view.render(width);
      assert.ok(compact.length <= 2, name);
      assert.match(view.click(1, width).join(' '), /page line 59/);
      assert.deepEqual(view.click(1, width), compact);
    }
  }
});

test('budgeted shell output retains the diagnostic and separate permission decision', () => {
  const view = row('bash', { command: 'build' });
  const log = 'Pion: starting a test\n' + Array.from({ length: 500 }, (_, i) => 'Setup step ' + i + '\n').join('') +
    'FAIL src/app.ts:37\nCommand exited with code 7';
  const note = '\n[Pion: check /permissions]';
  view.result([log, note], {}, true);
  assert.equal(view.render().length, 3);
  for (const failed of [false, true]) {
    const batch = outputBudget({ contextWindow: 8192, tokens: 2072 }, { notify() {} }, 2);
    const clipped = batch([log, note].map(text => ({ type: /** @type {const} */ ('text'), text })), failed, 'bash');
    assert.ok(clipped);
    view.result(clipped.map(c => c.text), {}, failed);
    const compact = view.render();
    assert.ok(compact.length <= 4);
    assert.match(compact.join(' '), /output trimmed.*check \/permissions/);
    if (failed) assert.match(compact.join(' '), /Exit 7.*FAIL src\/app\.ts:37/);
  }
});

test('real search and failure markers stay visible when folded', () => {
  const search = row('grep', { pattern: 'log' });
  search.result(many + '\n[Pion: search incomplete; some paths could not be read.]\n[Pion: results truncated. Narrow the search to check the rest.]');
  assert.match(search.render().join(' '), /search incomplete/);
  assert.match(search.render().join(' '), /results truncated/);
  const files = row('ls', { path: '.' });
  files.result(many + '\n[Pion: listing truncated; narrow the path or raise the entry limit.]');
  assert.match(files.render().join(' '), /listing truncated/);
  const command = row('bash', { command: 'build' });
  command.result(many + '\n[Pion: tool failed, output trimmed to fit context.]\nError compiling\nCommand exited with code 2', {}, true);
  assert.match(command.render().join(' '), /Exit 2.*Error compiling.*output trimmed/);
});

test('partial searches warn on live rows and replay without treating filenames as notices', () => {
  for (const [name, note] of [['grep', SEARCH_INCOMPLETE], ['find', SEARCH_TRUNCATED],
    ['ls', LISTING_TRUNCATED], ['grep', SEARCH_INCOMPLETE + SEARCH_TRUNCATED]]) {
    const view = row(name, { path: '.', pattern: 'x' });
    const search = { truncated: note.includes('truncated'), incomplete: note.includes('incomplete') };
    for (const details of [{ pion: { search } }, {}]) {
      view.result('file.txt' + note, details);
      const compact = view.render();
      assert.match(compact[0], /⚠/);
      assert.doesNotMatch(compact[0], /✓/);
      const expanded = view.click().join(' ');
      for (const marker of note.trim().split('\n')) assert.equal(expanded.split(marker).length, 2);
      assert.deepEqual(view.click(), compact);
    }
    view.result('file.txt', { pion: { search } });
    assert.match(view.render()[0], /⚠/, 'the context budget may have removed the inline marker');
    view.result('file.txt' + note, { pion: { search: { incomplete: false, truncated: false } } });
    assert.match(view.render()[0], /✓/, 'complete results may end with marker-like file content');
    view.result('Pion: access denied', { pion: { search } }, true);
    assert.match(view.render()[0], /×/);
  }
});

test('partial web responses have a two-line warning and one notice on expansion', () => {
  for (const name of ['web_fetch', 'web_search']) {
    const web = row(name, { url: 'https://docs.example/page', query: 'docs' });
    web.result('Title\nhttps://docs.example/page\n[Pion: page truncated.]', { pion: { pageTruncated: true } });
    for (const width of [40, 80, 120]) {
      const compact = web.render(width);
      assert.equal(compact.length, 2);
      assert.match(compact[0], /⚠/);
      assert.match(compact[1], name === 'web_fetch' ? /^Partial · \d+ chars/ : /^Partial · 1 result/);
      assert.equal(web.click(1, width).join(' ').split('page truncated').length, 2);
      assert.deepEqual(web.click(1, width), compact);
    }
    web.result('[Pion: page truncated.]', { pion: { pageTruncated: true } });
    assert.match(web.render(40)[1], /^Partial/);
    web.result('Title');
    assert.match(web.render()[0], /✓/);
    assert.doesNotMatch(web.render().join(' '), /Partial|⚠/);
  }
});

test('stopped, skipped and failed workers are visible ahead of completed ones on replay', () => {
  const view = row('subagent', { tasks: Array(8).fill('Inspect the files') });
  const tasks = [...Array(7).fill('OK'), 'stopped early'];
  const header = tasks.map((state, index) => `Task ${index + 1} ${state}`).join(', ') + '\n';
  const stopped = 'Task 8: [Stopped early. The task may be unfinished.]\nLast worker report';
  for (const details of [{ pion: { tasks } }, {}]) {
    view.result([header, 'Task 1: Fine', stopped], details);
    for (const width of [40, 80, 120]) {
      const compact = view.render(width);
      assert.equal(compact.length, 2);
      assert.match(compact[0], /⚠/);
      assert.match(compact[1], /^Task 8 stopped early · 7 completed/);
      assert.match(view.click(1, width).join(' '), /Last worker report/);
      assert.deepEqual(view.click(1, width), compact);
    }
  }
  view.result('[text omitted]', { pion: { tasks } });
  assert.match(view.render(40)[1], /Task 8 stopped early/);
  view.result('Task 1: [Stopped early. The task may be unfinished.]\nSome work');
  assert.match(view.render(40)[1], /^Task 1 stopped early/);
  view.result('Task 1 stopped early, Task 2 skipped\n', {}, true);
  assert.match(view.render(40).join(' '), /×.*Task 1 stopped early.*1 skipped/);
  view.result(header.replace('stopped early', 'failed'), {}, true);
  assert.match(view.render(40).join(' '), /×.*Task 8 failed/);
  view.result('Task 1: Everything OK\nTask 8 stopped early');
  assert.match(view.render(40)[0], /✓/);
  assert.doesNotMatch(view.render(40)[1], /stopped/);
});

test('a budgeted image changes the live row and stays omitted on both new and old transcripts', async () => {
  const handlers = ext('read-guard.ts').handlers;
  const [start] = handlers.get('turn_start'), [guard] = handlers.get('message_end');
  const ctx = { getContextUsage: () => ({ tokens: 26524, contextWindow: 32768 }), ui: { notify() {} } };
  const args = { path: 'example.png' };
  const view = row('read', args);
  const original = Object.freeze({ role: 'toolResult', toolName: 'read', isError: false, details: Object.freeze({ keep: true }),
    content: Object.freeze([{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', data: 'pixels', mimeType: 'image/png' }]) });
  view.tool.setShowImages(false);
  view.tool.updateResult(original);
  assert.match(view.render()[0], /1 image.*✓/);
  await start({}, ctx);
  const { message } = await guard({ message: original }, ctx);
  assert.deepEqual(message.details, { keep: true, pion: { imageOmitted: true } });
  assert.equal(original.content.length, 2);
  assert.equal(message.content.length, 1);
  const replay = row('read', args), older = row('read', args);
  replay.tool.updateResult(JSON.parse(JSON.stringify(message)));
  older.result(message.content[0].text);
  for (const item of [view, replay, older]) {
    for (const width of [40, 80, 120]) {
      const compact = item.render(width);
      assert.match(compact[0], /⚠/);
      assert.doesNotMatch(compact[0], /✓|lines/);
      assert.match(compact[1], /Image omitted · context limit/);
      assert.match(item.click(1, width).join(' '), /Image omitted/);
      assert.deepEqual(item.click(1, width), compact);
    }
  }
  older.result('Image omitted by the author.\nAnother line');
  assert.match(older.render()[0], /2 lines.*✓/);
});

test('paged reads count file lines without the native continuation footer', async () => {
  const { createReadToolDefinition } = await piImport('dist/core/tools/read.js');
  const file = (/** @type {string} */ text) => createReadToolDefinition(cwd, { operations: {
    access: async () => {}, readFile: async () => Buffer.from(text), detectImageMimeType: async () => undefined,
  } });
  const input = file('one\ntwo\nthree\nfour\nfive');
  for (const offset of [1, 2, 3]) {
    const args = { path: 'doc.txt', offset, limit: 2 };
    const view = row('read', args);
    view.tool.updateResult(await input.execute('test', args, undefined, undefined, { cwd }));
    for (const width of [40, 80, 120]) {
      const compact = view.render(width);
      assert.equal(compact.length, 1);
      assert.ok(compact[0].includes(`2 lines · ${4 - offset} more`), compact[0]);
      assert.ok(view.click(1, width).join(' ').includes('offset=' + (2 + offset)));
      assert.deepEqual(view.click(1, width), compact);
    }
  }
  const args = { path: 'large.txt' };
  const cap = row('read', args);
  cap.tool.updateResult(await file('line\n'.repeat(2001) + 'last').execute('test', args, undefined, undefined, { cwd }));
  assert.match(cap.render()[0], /2.?000 lines · 2 more/);
  cap.result('one\ntwo\n\n[3 more lines in file. Use offset=3 to continue.]');
  assert.match(cap.render()[0], /4 lines/, 'a file that quotes a footer is still ordinary content');
});

test('malformed or partial arguments and control characters stay inside the row', () => {
  for (const name of extensions.keys()) {
    const view = row(name, {});
    view.tool.updateArgs({ path: 3, file_path: {}, command: 55, tasks: null });
    view.result('abc');
    assert.ok(view.render(34).length <= 2);
    view.tool.updateArgs({ command: 'echo \x1b[2J\x07', path: 'x\n\x1b[2J', tasks: ['hidden\x1b[2J'] });
    view.result('test\x1b[2J\n' + '👋🏽'.repeat(300));
    for (const width of [18, 33, 99]) {
      assert.ok(view.render(width).length <= 2);
      assert.ok(!view.tool.render(width).join('').includes('\x1b[2J'), name);
    }
  }
});

test('small changes deep in a file show both sides without unrelated context', () => {
  const view = row('edit', { path: 'example.md' });
  view.result('Done', { diff: ' 1 context\n 2 more\n 3 before\n-4 old\n+4 new\n 5 after\n 6 end' });
  assert.equal(view.render().length, 3);
  assert.match(view.render().join(' '), /−1.*-4 old.*\+4 new/);
  assert.match(view.click().join(' '), /context.*old.*new.*after/);
  const expanded = view.render();
  // Leave native text selection and wheel scrolling to Pi.
  for (const type of ['drag', 'wheel']) {
    assert.ok(!view.tool.handleMouse({ type, button: 'left', x: 5, y: 3, width: 95, height: view.tool.render(95).length })?.handled);
    assert.deepEqual(view.render(), expanded);
  }
  view.click();
  view.result('Done', { diff: '-1 removed\n-2 deleted\n-3 gone\n-4 old\n-5 missing\n-6 more' });
  assert.match(view.render().join(' '), /\+0.*−6.*-1 removed/);
});

test('shell permissions, web truncation, omitted output and image warnings survive collapse', () => {
  const web = row('web_fetch', { url: 'https://docs.example/page' });
  web.result(many + '\n[Pion: output trimmed to fit context. Read a smaller range, or compact the session.]');
  assert.match(web.render().join(' '), /output trimmed.*compact the session/);
  assert.doesNotMatch(web.render().join(' '), /example 60/);
  const bash = row('bash', { command: 'build' });
  bash.result('warning: check disk space\n'.repeat(60) + 'Build completed.');
  assert.equal(bash.render().filter((/** @type {string} */ s) => s.includes('check disk space')).length, 1);
  assert.ok(bash.render().length <= 3);
  const file = row('read', { path: 'README.md' });
  file.result('[text omitted]');
  assert.match(file.render().join(' '), /text omitted/);
  const git = row('git_remote', { action: 'push' });
  git.result('Pion: Git access changed.\nCheck the remote before retrying.', {}, true);
  assert.match(git.render().join(' '), /git_remote.*push.*access changed.*Check the remote/);
});

test('metadata stays with its own call through repeated updates, wide characters, padding and theme changes', () => {
  const edited = row('edit', { path: 'a  b.txt' }), read = row('read', { path: '漢字'.repeat(300) });
  edited.result('Done', { diff: changes });
  read.result(many);
  for (const padding of [0, 1, 3]) {
    edited.tool.setOutputPad(padding);
    read.tool.setOutputPad(padding);
    for (const width of [18, 30, 95, 160, 30]) {
      assert.equal(read.render(width).length, 1);
      assert.equal(edited.render(width).length, 2);
    }
    assert.match(edited.render()[0], /a  b\.txt.*\+50.*−1/);
    assert.match(read.render()[0], /60 lines/);
  }
  edited.tool.invalidate();
  assert.match(edited.render()[0], /\+50.*−1/);
  edited.result('No unique match', {}, true);
  assert.doesNotMatch(edited.render().join(' '), /\+50/);
  assert.match(edited.render().join(' '), /No unique match/);
});

test('compiler warnings and OS errors cannot bury Pion decisions, even on a narrow screen', () => {
  const cmd = row('bash', { command: 'build' });
  const warnings = Array.from({ length: 250 }, (_, i) => 'warning: variable ' + i + ' unused').join('\n');
  const notice = '\n[Pion: permission denied. Check the directory before proceeding.]';
  cmd.result([warnings + '\nBuild finished.', notice]);
  assert.match(cmd.render(50).join(' '), /Build finished.*250 warnings.*variable 0.*permission denied.*before proceeding/);
  assert.ok(cmd.render(50).length <= 5);
  assert.match(cmd.click().join(' '), /variable 249.*permission denied/);
  cmd.click();
  cmd.result([many + '\n' + Array.from({ length: 50 }, (_, i) => 'dir' + i + ': Permission denied').join('\n') + '\nCommand exited with code 1', notice], {}, true);
  assert.match(cmd.render().join(' '), /Exit 1.*dir0.*Permission denied.*before proceeding/);
  assert.equal(cmd.render().length, 3);
});

test('edit expansion keeps the recorded indentation and the accompanying warning', () => {
  const edit = row('edit', { path: 'Makefile' });
  edit.result(['Done', '\n[Pion: nested repository.\nCheck the project before proceeding.]'], { diff: '+2 \tmake check' });
  for (const lines of [edit.render(), edit.click(), edit.click()]) {
    assert.match(lines.join(' '), /\+2    make check.*nested repository.*before proceeding/);
  }
});
