// The file operations behind read, write and edit, with the sandbox wrapper
// replaced by a plain shell. What the real sandbox refuses: test/adversarial.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pion-files-')));
const cwd = join(temp, 'repo'), agent = join(temp, 'agent');
mkdirSync(cwd); mkdirSync(agent);
process.env.PI_CODING_AGENT_DIR = agent;
const { sandboxManager, sandboxState } = await import('../lib/sandbox-state.mjs');
const { readInSandbox, writeInSandbox, editOperations, prepareGrantedTarget, writeTemplate } = await import('../lib/sandbox-files.mjs');
const { default: files } = await import('../extensions/files.ts');
const { default: searchTools } = await import('../extensions/search.ts');
const original = { wrapWithSandboxArgv: sandboxManager.wrapWithSandboxArgv, cleanupAfterCommand: sandboxManager.cleanupAfterCommand };
after(() => { Object.assign(sandboxManager, original); sandboxState.ready = false; rmSync(temp, { recursive: true, force: true }); });
/** @type {string[]} */
let commands = [];
/** Changes what the sandbox runs, for one test. */
let rewrite = (/** @type {string} */ command) => command;
sandboxManager.wrapWithSandboxArgv = async (/** @type {string} */ command) => { commands.push(command); return { argv: ['/bin/bash', '-c', rewrite(command)], env: {} }; };
sandboxManager.cleanupAfterCommand = () => {};
sandboxState.ready = true;

/** @type {Record<string, any>} */
const tools = {};
for (const extension of [files, searchTools]) extension(/** @type {any} */ ({ on() {}, registerTool: (/** @type {any} */ tool) => { tools[tool.name] = tool; } }));
const run = (/** @type {string} */ name, /** @type {object} */ params) => tools[name].execute('id', params, undefined, undefined, { cwd });

test('ambiguous edits report only match lines from the existing sandbox read', async () => {
  const path = join(cwd, 'duplicate.ts');
  const source = '\uFEFF// PRIVATE\r\n“ready”\r\nstart\r\n// PRIVATE\r\n"ready"\r\nstart\r\n';
  writeFileSync(path, source);
  commands = [];
  const repeated = { oldText: '"ready"\nstart', newText: 'change' };
  const unique = { oldText: 'start\n// PRIVATE', newText: 'other' };
  await assert.rejects(run('edit', { path, edits: [repeated] }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Found 2 occurrences of the text .*Match lines: 2, 5\.$/);
    assert.doesNotMatch(error.message, /PRIVATE/);
    return true;
  });
  await assert.rejects(run('edit', { path, edits: [unique, repeated] }), /edits\[1\].*Match lines: 2, 5\.$/);
  assert.equal(commands.length, 2, 'one sandbox read per failed edit');
  assert.equal(readFileSync(path, 'utf8'), source);

  for (const text of ['duplicate\n'.repeat(9), 'duplicate\nduplicate\n' + 'x'.repeat(1024 * 1024)]) {
    writeFileSync(path, text);
    await assert.rejects(run('edit', { path, edits: [{ oldText: 'duplicate', newText: 'change' }] }), /^Error: Found \d+ occurrences .*unique\.$/);
  }
});

test('a missing approved path never redirects a read or edit to another spelling', async () => {
  const path = join(cwd, 'a\u3000b.txt'), other = join(cwd, 'a b.txt');
  writeFileSync(other, 'different file');
  for (const tool of ['read', 'edit']) {
    commands = [];
    await assert.rejects(run(tool, { path, edits: [{ oldText: 'different', newText: 'changed' }] }), /path changed after authorization/);
    assert.equal(commands.length, 1);
    assert.ok(commands[0].includes(path));
  }
  await assert.rejects(editOperations(cwd, path).writeFile(other, 'changed'), /path changed after authorization/);
  assert.equal(readFileSync(other, 'utf8'), 'different file');
});

test('read, edit and write do their file work in the sandbox, and not at all without it', async () => {
  const path = join(cwd, 'deep', 'er', 'a.txt');
  commands = [];
  await run('write', { path, content: 'one\ntwo\n' });
  assert.equal(readFileSync(path, 'utf8'), 'one\ntwo\n');
  const read = await run('read', { path });
  assert.match(read.content[0].text, /one\ntwo/);
  await run('edit', { path, edits: [{ oldText: 'two', newText: 'three' }] });
  assert.equal(readFileSync(path, 'utf8'), 'one\nthree\n');
  assert.equal(commands.length, 4, 'one each for write and read, two for an edit');
  sandboxState.ready = false;
  try {
    for (const [tool, params] of /** @type {const} */ ([['read', { path }], ['write', { path, content: 'x' }], ['edit', { path, edits: [{ oldText: 'one', newText: 'x' }] }]])) {
      await assert.rejects(async () => run(tool, params), /tools and model requests are blocked/);
    }
  } finally { sandboxState.ready = true; }
  assert.equal(readFileSync(path, 'utf8'), 'one\nthree\n');
});

test('any file name and any bytes come through unchanged, an empty file included', async () => {
  const bytes = Buffer.from(Array.from({ length: 500000 }, (_, i) => (i * 7) % 256));
  for (const [name, content] of /** @type {[string, Buffer][]} */ ([["it's $(touch pwned) `x` \"q\" ; & *.bin", bytes], ['-n', Buffer.from('dash')], ['line\nbreak', Buffer.from('x')], ['empty', Buffer.alloc(0)]])) {
    await writeInSandbox(join(cwd, name), content, cwd);
    assert.ok(readFileSync(join(cwd, name)).equals(content), name);
    assert.ok((await readInSandbox(join(cwd, name), cwd)).equals(content), name);
  }
  assert.ok(!existsSync(join(cwd, 'pwned')));
});

test('an image is recognised from the same read', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(join(cwd, 'dot.png'), png);
  commands = [];
  const result = await run('read', { path: join(cwd, 'dot.png') });
  assert.ok(result.content.some((/** @type {any} */ part) => part.type === 'image'));
  assert.equal(commands.length, 1);
});

test('an .env template is written without following a link, in the file or on the way to it', () => {
  // The sandbox wrapper is not involved: macOS and Linux each use their own check.
  const real = join(cwd, 'tpl'), other = join(temp, 'elsewhere');
  mkdirSync(real); mkdirSync(other);
  writeTemplate(join(real, '.env.example'), 'long content\n');
  writeTemplate(join(real, '.env.example'), 'A=1\n');
  assert.equal(readFileSync(join(real, '.env.example'), 'utf8'), 'A=1\n');
  rmSync(real, { recursive: true });
  symlinkSync(other, real);
  assert.throws(() => writeTemplate(join(real, '.env.example'), 'ESCAPED'));
  rmSync(real);
  mkdirSync(real);
  writeFileSync(join(other, 'target'), 'kept');
  symlinkSync(join(other, 'target'), join(real, '.env.example'));
  assert.throws(() => writeTemplate(join(real, '.env.example'), 'ESCAPED'));
  assert.equal(readFileSync(join(other, 'target'), 'utf8'), 'kept');
});

test('an .env template is only written where commands may write by now', { skip: noClosedHome() }, async () => {
  const granted = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-tpl-'))), path = join(granted, '.env.example');
  try {
    sandboxState.allowances.writePaths.push(granted);
    await writeInSandbox(path, 'A=1\n', cwd);
    assert.equal(readFileSync(path, 'utf8'), 'A=1\n');
    // The grant is gone, or its folder leads elsewhere, when the file is opened.
    const { writePaths } = sandboxState.allowances;
    rewrite = command => { writePaths.length = 0; return command; };
    await assert.rejects(() => writeInSandbox(path, 'ESCAPED', cwd), /no longer/);
    assert.equal(readFileSync(path, 'utf8'), 'A=1\n');
  } finally {
    rewrite = command => command;
    sandboxState.allowances.writePaths.length = 0;
    rmSync(granted, { recursive: true, force: true });
  }
});

test('failures carry the usual codes', async () => {
  await assert.rejects(() => readInSandbox(join(cwd, 'missing'), cwd), { code: 'ENOENT' });
  await assert.rejects(() => readInSandbox(cwd, cwd), { code: 'EISDIR' });
  await assert.rejects(() => writeInSandbox(cwd, 'x', cwd), { code: 'EISDIR' });
  await assert.rejects(() => run('edit', { path: join(cwd, 'missing'), edits: [{ oldText: 'a', newText: 'b' }] }), /Could not edit file.*ENOENT/);
});

test('a read that stops before the end is an error, so an edit never cuts a file', async () => {
  const path = join(cwd, 'cut.txt');
  writeFileSync(path, 'keep me\n'.repeat(1000));
  rewrite = command => command.startsWith('export LC_ALL=C; /bin/cat --') ? `head -c 100 '${path}'` : command;
  try {
    await assert.rejects(() => readInSandbox(path, cwd), /stopped before its end/);
    await assert.rejects(() => run('edit', { path, edits: [{ oldText: 'x', newText: 'y' }] }));
  } finally { rewrite = command => command; }
  assert.equal(statSync(path).size, 8000);
});

test('a file over the limit is refused with the way out', async () => {
  writeFileSync(join(cwd, 'large'), Buffer.alloc(3 * 1024 * 1024));
  await assert.rejects(() => readInSandbox(join(cwd, 'large'), cwd, undefined, 2 * 1024 * 1024), /larger than 2 MB. Use bash/);
});

test('Linux: a granted path that does not exist yet is made, and only such a path', { skip: noClosedHome() }, () => {
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-granted-')));
  const file = join(home, 'granted', 'new.txt'), folder = join(home, 'granted-folder');
  sandboxState.allowances.writePaths.push(file, folder);
  try {
    prepareGrantedTarget(file, cwd, 'darwin');
    assert.ok(!existsSync(file), 'macOS needs nothing');
    prepareGrantedTarget(join(home, 'not-granted', 'x'), cwd, 'linux');
    assert.ok(!existsSync(join(home, 'not-granted')));
    prepareGrantedTarget(file, cwd, 'linux');
    assert.equal(readFileSync(file, 'utf8'), '');
    prepareGrantedTarget(join(folder, 'a', 'b.txt'), cwd, 'linux');
    assert.ok(statSync(folder).isDirectory());
    assert.ok(!existsSync(join(folder, 'a')), 'the rest is made in the sandbox');
    writeFileSync(file, 'kept');
    prepareGrantedTarget(file, cwd, 'linux');
    assert.equal(readFileSync(file, 'utf8'), 'kept');
  } finally { sandboxState.allowances.writePaths.length = 0; rmSync(home, { recursive: true, force: true }); }
});

test('ls lists in the sandbox: any name, folders marked, dangling links and secrets left out', async () => {
  const dir = join(cwd, "it's a $(listing)");
  mkdirSync(join(dir, 'folder'), { recursive: true });
  for (const name of ['line\nbreak', '-n', '.hidden', 'é', 'a*b', '.env', 'x.pem']) writeFileSync(join(dir, name), '');
  symlinkSync('folder', join(dir, 'to-folder'));
  symlinkSync('nowhere', join(dir, 'dangling'));
  commands = [];
  const text = (await run('ls', { path: dir })).content[0].text;
  assert.equal(commands.length, 1);
  assert.deepEqual(text.split('\n').sort(), ['line', 'break', '-n', '.hidden', 'é', 'a*b', 'folder/', 'to-folder/'].sort());
  mkdirSync(join(dir, 'nothing'));
  assert.equal((await run('ls', { path: join(dir, 'nothing') })).content[0].text, '(empty)');
  await assert.rejects(() => run('ls', { path: join(dir, 'é') }), /ENOTDIR/);
  await assert.rejects(() => run('ls', { path: join(dir, 'missing') }), /ENOENT/);
  rewrite = command => command.replace(/&& printf %s '[^']*'$/, '');
  try { await assert.rejects(() => run('ls', { path: dir }), /stopped before its end/); } finally { rewrite = command => command; }
  sandboxState.ready = false;
  try { await assert.rejects(() => run('ls', { path: dir }), /tools and model requests are blocked/); } finally { sandboxState.ready = true; }
});
