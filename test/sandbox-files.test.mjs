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
const { readInSandbox, readOperations, writeInSandbox, editOperations, prepareGrantedTarget, writeTemplate } = await import('../lib/sandbox-files.mjs');
const { default: files } = await import('../extensions/files.ts');
const { searchResults } = await import('../lib/search.mjs');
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

test('text streams from one open, including the sniffed header, before the producer finishes', async () => {
  const path = join(cwd, 'stream.txt'), release = join(cwd, 'release');
  const bytes = Buffer.from('º'.repeat(4095) + '😀' + 'x'.repeat(256 * 1024));
  writeFileSync(path, bytes);
  commands = [];
  // The producer pauses halfway through the emoji. The end marker arrives later.
  rewrite = command => command.replace(`/bin/cat -- '${path}'`,
    `head -c 8192 '${path}'; for ((i=0;i<200;i++)); do [ -f release ] && break; sleep 0.02; done; [ -f release ] || exit 1; tail -c +8193 '${path}'`);
  try {
    const file = readOperations(cwd, path);
    await file.access(path);
    assert.equal(await file.detectImageMimeType?.(path), null);
    const chunks = [];
    assert.ok(file.createReadStream);
    for await (const chunk of file.createReadStream(path, {})) {
      if (!chunks.length) {
        assert.ok(chunk.length >= 4100 && chunk.length <= 8192);
        writeFileSync(release, '');
      }
      chunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(chunks), bytes);
    assert.equal(commands.length, 1);
  } finally { rewrite = command => command; }
});

test('streamed ranges match Pi for BOM, UTF-8, long lines, truncation and the last empty line', async () => {
  const path = join(cwd, 'ranges.txt');
  const { createReadToolDefinition } = await import('@earendil-works/pi-coding-agent');
  const reference = /** @type {any} */ (createReadToolDefinition(cwd, { operations: {
    access: async () => {}, readFile: async () => readFileSync(path),
  } }));
  writeFileSync(path, '\uFEFFfirst\r\n' + 'é'.repeat(32000) + '\n' + '中文😀\n'.repeat(2001) + 'last\n');
  for (const range of [{}, { offset: 1, limit: 1 }, { offset: 2, limit: 1 }, { offset: 3 },
    { offset: 2003, limit: 3 }, { offset: 2005 }, { offset: 3.5, limit: 2 }, { limit: -1 }, { limit: 0 }]) {
    const params = { path, ...range };
    commands = [];
    const result = await run('read', params);
    assert.deepEqual(result, await reference.execute('id', params, undefined, undefined, { cwd }), JSON.stringify(range));
    assert.equal(commands.length, 1);
  }
  writeFileSync(path, '');
  assert.deepEqual(await run('read', { path }), await reference.execute('id', { path }, undefined, undefined, { cwd }));
});

test('early stop and cancellation both stop the producer and clean up once', async () => {
  const path = join(cwd, 'unfinished.txt');
  const cleanup = sandboxManager.cleanupAfterCommand;
  let cleaned = 0;
  sandboxManager.cleanupAfterCommand = () => { cleaned++; };
  rewrite = () => 'head -c 8192 /dev/zero; sleep 5; exit 1';
  try {
    const first = readOperations(cwd, path);
    assert.ok(first.createReadStream);
    for await (const chunk of first.createReadStream(path, {})) {
      assert.ok(chunk.length > 0);
      break;
    }
    assert.equal(cleaned, 1);
    const cancel = new AbortController();
    const file = readOperations(cwd, path, cancel.signal);
    await file.access(path);
    cancel.abort();
    await assert.rejects(file.readFile(path), /abort/i);
    assert.equal(cleaned, 2);
  } finally { rewrite = command => command; sandboxManager.cleanupAfterCommand = cleanup; }
});

test('a late read failure cannot return even a requested first line', async () => {
  const path = join(cwd, 'late.txt');
  writeFileSync(path, 'first\n' + 'a'.repeat(250000));
  try {
    rewrite = () => `cat '${path}'`;
    await assert.rejects(run('read', { path, limit: 1 }), /stopped before its end/);
    rewrite = () => `cat '${path}'; echo "cat: Permission denied" >&2; exit 1`;
    await assert.rejects(run('read', { path, limit: 1 }), /EACCES/);
  } finally { rewrite = command => command; }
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
  await assert.rejects(() => run('read', { path: join(cwd, 'missing') }), /ENOENT.*parent directory/);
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

test('search preserves split UTF-8, filenames with punctuation and the exact boundary', () => {
  const result = searchResults('grep', 1, 1);
  const bytes = Buffer.from('a:2-🌳\x001-before\na:2-🌳\x002:hit\na:2-🌳\x003-after\n');
  for (const byte of bytes) assert.equal(result.push(Buffer.from([byte])), false);
  assert.deepEqual(result.finish(), { text: 'a:2-🌳-1-before\na:2-🌳:2:hit\na:2-🌳-3-after', truncated: false });
  const paths = searchResults('find', 1, 0);
  assert.equal(paths.push(Buffer.from('é\n😀\0')), false);
  assert.equal(paths.push(Buffer.from('next\0')), true);
  assert.deepEqual(paths.finish(), { text: 'é\n😀', truncated: true });

  const long = searchResults('grep', 2, 0);
  const prefix = 'x'.repeat(49999);
  assert.equal(long.push(Buffer.from(prefix + '😀')), true);
  assert.deepEqual(long.finish(), { text: prefix, truncated: true });
});

test('newlines in grep paths do not count as matches and a dash is a real file', async () => {
  const dir = join(cwd, 'unusual-names');
  mkdirSync(dir);
  for (const name of ['-', '--\nfile', 'line\nbreak']) {
    const path = join(dir, name);
    writeFileSync(path, 'before\nhit\nafter\n');
    const found = (await run('grep', { path, pattern: 'hit', limit: 1, context: 1 })).content[0].text;
    assert.ok(found.includes(name + ':2:hit'), found);
    assert.ok(found.endsWith(name + '-3-after'), found);
  }
});

test('grep limits matches while keeping surrounding context and ignoring hidden credentials', async () => {
  const path = join(cwd, 'grep-fixture');
  mkdirSync(path);
  const name = 'code:1-test.txt';
  writeFileSync(join(path, name), 'first\n✓ hit\nthird\nfourth\nfifth\n✓ hit 2\nseventh\n');
  writeFileSync(join(path, '.env'), 'secret hit\n');
  const grep = async (/** @type {number} */ limit) =>
    (await run('grep', { path, pattern: 'hit', limit, context: 1 })).content[0].text;
  const limited = await grep(1);
  assert.match(limited, /code:1-test.txt-1-first\n.*:2:✓ hit\n.*-3-third\n\[Pion: results truncated/);
  assert.doesNotMatch(limited, /fifth|hit 2|secret|\x00/);
  const both = await grep(2);
  assert.match(both, /:6:✓ hit 2\n.*-7-seventh/);
  assert.doesNotMatch(both, /truncated|secret|\x00/);
  const one = (await run('find', { path, pattern: '*', limit: 1 })).content[0].text;
  assert.ok(one.endsWith(name), one);
  await assert.rejects(run('grep', { path, pattern: '[' }), /Search failed.*regex/s);
});

test('search stops the producer at overflow without masking cancellation or failures', async () => {
  // The marker is written only if Pion lets the command finish.
  const slow = 'sleep 2; touch UNNECESSARY';
  try {
    for (const kind of ['find', 'grep']) {
      const emit = kind === 'find' ? 'first\\000second\\000' : 'first\\0001:hit\\nsecond\\0001:hit\\n';
      rewrite = () => `printf '${emit}'; ${slow}`;
      const output = (await run(kind, { path: cwd, pattern: 'hit', limit: 1 })).content[0].text;
      assert.match(output, /^first.*\n\[Pion: results truncated/);
      assert.doesNotMatch(output, /second/);
      assert.ok(!existsSync(join(cwd, 'UNNECESSARY')));
    }
    rewrite = () => 'exit 2';
    assert.match((await run('grep', { pattern: 'none' })).content[0].text, /No matches found.*search incomplete/s);
    rewrite = () => 'printf "error" >&2; exit 2';
    await assert.rejects(run('grep', { pattern: 'bad' }), /Search failed.*error/);
    const cancel = new AbortController();
    rewrite = () => { cancel.abort(); return slow; };
    await assert.rejects(tools.find.execute('id', { pattern: '*' }, cancel.signal, undefined, { cwd }), /abort/i);
  } finally { rewrite = command => command; }
});
