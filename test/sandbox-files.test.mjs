// The file operations behind read, write and edit, with the sandbox wrapper
// replaced by a plain shell. What the real sandbox refuses: test/adversarial.mjs.
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
const { default: guardWrites } = await import('../extensions/write-guard.ts');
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

/** Drive the real approval hook with the same validated input Pi gives the tool.
 * @param {string} path @param {string} [known] */
async function approve(path, known) {
  const input = { path, content: 'replacement' };
  const messages = known === undefined ? [] : [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path } }] },
    { role: 'toolResult', toolCallId: 'read', content: [{ type: 'text', text: known }] },
  ];
  /** @type {Record<string, any>} */
  const handlers = {};
  guardWrites(/** @type {any} */ ({ on(/** @type {string} */ name, /** @type {any} */ fn) { handlers[name] = fn; } }));
  const decision = await handlers.tool_call({ toolName: 'write', toolCallId: 'id', input },
    { cwd, sessionManager: { buildSessionProjection: () => ({ messages }) } });
  assert.ok(!decision?.block, decision?.reason);
  return input;
}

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
  const input = await approve(path);
  input.content = 'one\ntwo\n';
  await run('write', input);
  assert.equal(readFileSync(path, 'utf8'), 'one\ntwo\n');
  const read = await run('read', { path });
  assert.match(read.content[0].text, /one\ntwo/);
  await run('edit', { path, edits: [{ oldText: 'two', newText: 'three' }] });
  assert.equal(readFileSync(path, 'utf8'), 'one\nthree\n');
  assert.equal(commands.length, 3, 'one sandbox each for write, read and edit');
  sandboxState.ready = false;
  try {
    for (const [tool, params] of /** @type {const} */ ([['read', { path }], ['write', { path, content: 'x' }], ['edit', { path, edits: [{ oldText: 'one', newText: 'x' }] }]])) {
      await assert.rejects(async () => run(tool, params), /tools and model requests are blocked/);
    }
  } finally { sandboxState.ready = true; }
  assert.equal(readFileSync(path, 'utf8'), 'one\nthree\n');
});

test('a write uses its own approval once, even for overlapping calls with the same ID', async () => {
  const path = join(cwd, 'concurrent-write');
  const first = await approve(path), second = await approve(path);
  await assert.rejects(run('write', { ...first }), /approval missing/);
  await run('write', first);
  await assert.rejects(run('write', second), /changed before write/);
  await assert.rejects(run('write', first), /approval missing/);
  const changed = await approve(path, first.content);
  changed.path = path + '.other';
  await assert.rejects(run('write', changed), /path changed/);
  assert.ok(!existsSync(changed.path));
});

test('an intervening save, creation or removal survives whole-file writes, including templates', async () => {
  for (const name of ['file.txt', '.env.example']) {
    const dir = join(cwd, 'racing-' + name);
    mkdirSync(dir);
    const path = join(dir, name);
    const missing = await approve(path);
    writeFileSync(path, 'editor');
    await assert.rejects(run('write', missing), /changed before write\. Read it again\./);
    assert.equal(readFileSync(path, 'utf8'), 'editor');
    const sameSize = await approve(path, 'editor');
    writeFileSync(join(dir, 'temp'), 'newest');
    renameSync(join(dir, 'temp'), path);
    await assert.rejects(run('write', sameSize), /changed before write/);
    assert.equal(readFileSync(path, 'utf8'), 'newest');
    const removed = await approve(path, 'newest');
    rmSync(path);
    await assert.rejects(run('write', removed), /changed before write\. Read it again\./);
    assert.deepEqual(readdirSync(dir), []);
    await run('write', await approve(path));
    const allowed = await approve(path, 'replacement');
    allowed.content = 'final';
    await run('write', allowed);
    assert.equal(readFileSync(path, 'utf8'), 'final');
  }
});

test('template edits keep intervening changes, replacements and deletions', async () => {
  const dir = join(cwd, 'template-edits');
  mkdirSync(dir);
  for (const name of ['.env.example', '.env.sample', '.env.template']) {
    const path = join(dir, name);
    for (const change of ['changed', 'replaced', 'deleted']) {
      writeFileSync(path, 'PORT=4000');
      const edit = editOperations(cwd, path);
      try {
        await edit.access(path);
        if (change === 'deleted') rmSync(path);
        else if (change === 'replaced') {
          writeFileSync(join(dir, 'temp'), 'PORT=5000');
          renameSync(join(dir, 'temp'), path);
        } else writeFileSync(path, 'PORT=5000');
        assert.equal((await edit.readFile(path)).toString(), 'PORT=4000');
        await assert.rejects(edit.writeFile(path, 'PORT=6000'), /changed before write/);
      } finally { await edit.close(); }
      if (change === 'deleted') assert.ok(!existsSync(path));
      else {
        assert.equal(readFileSync(path, 'utf8'), 'PORT=5000');
        await run('edit', { path, edits: [{ oldText: '5000', newText: '6000' }] });
        assert.equal(readFileSync(path, 'utf8'), 'PORT=6000');
      }
    }
  }
});

test('individual write cancellation before spawn leaves the destination absent', async () => {
  const cancel = new AbortController();
  const path = join(cwd, 'cancel-write.txt'), input = await approve(path);
  rewrite = command => { cancel.abort(); return command; };
  try {
    await assert.rejects(tools.write.execute('id', input, cancel.signal, undefined, { cwd }), /abort/i);
    assert.ok(!existsSync(path));
  } finally { rewrite = command => command; }
});

test('individual cancellation interrupts a stalled write and cannot undo a completed rename', async t => {
  const path = join(cwd, 'interrupted');
  const during = new AbortController(), after = new AbortController();
  try {
    rewrite = command => '(head -c 1; sleep 10) | (' + command + ')';
    const timer = setTimeout(() => during.abort(), 150);
    t.after(() => clearTimeout(timer));
    await assert.rejects(writeInSandbox(path, 'contents', cwd, during.signal, 'absent'), /abort/i);
    assert.ok(!existsSync(path));
  } finally { rewrite = command => command; }
  t.mock.method(sandboxManager, 'cleanupAfterCommand', () => after.abort());
  await writeInSandbox(path, 'saved', cwd, after.signal, 'absent');
  assert.ok(after.signal.aborted);
  assert.equal(readFileSync(path, 'utf8'), 'saved');
});

test('a stalled reader is stopped and cleaned up', async t => {
  const schedule = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (/** @type {() => void} */ fn, /** @type {number} */ ms) =>
    schedule(fn, ms === 30_000 ? 150 : ms));
  const cleanup = t.mock.method(sandboxManager, 'cleanupAfterCommand');
  rewrite = () => 'exec sleep 10';
  try { await assert.rejects(readInSandbox(join(cwd, 'stalled'), cwd), /stalled for 30 seconds/); }
  finally { rewrite = command => command; }
  assert.equal(cleanup.mock.callCount(), 1);
});

test('read and edit refuse a named pipe without waiting for a writer', async () => {
  const path = join(cwd, 'unconnected.pipe');
  execFileSync('mkfifo', [path]);
  try {
    const signal = AbortSignal.timeout(3000);
    await assert.rejects(readInSandbox(path, cwd, signal), /Only regular files/);
    const edit = editOperations(cwd, path, signal);
    try { await assert.rejects(edit.readFile(path), /Only regular files/); }
    finally { await edit.close(); }
    assert.equal(signal.aborted, false);
  } finally { rmSync(path); }
});

test('one sandbox preserves the edit snapshot, executable bits and literal arguments', async () => {
  const path = join(cwd, "it's $(touch escaped) [a]?\n雪.js");
  const prefix = '\uFEFF' + 'x'.repeat(256 * 1024) + '\r\n';
  const replacement = 'π🌲'.repeat(40000);
  writeFileSync(path, prefix + 'old\r\n', { mode: 0o751 });
  const before = statSync(path);
  commands = [];
  await run('edit', { path, edits: [{ oldText: 'old', newText: replacement }] });
  assert.equal(commands.length, 1);
  assert.doesNotMatch(commands[0], /π|🌲/);
  assert.equal(readFileSync(path, 'utf8'), prefix + replacement + '\r\n');
  assert.notEqual(statSync(path).ino, before.ino);
  assert.equal(statSync(path).mode, before.mode);
  assert.ok(!existsSync(join(cwd, 'escaped')));
  const empty = join(cwd, 'empty-edit');
  writeFileSync(empty, 'remove');
  await run('edit', { path: empty, edits: [{ oldText: 'remove', newText: '' }] });
  assert.equal(statSync(empty).size, 0);
});

test('a late link cannot supply the edit snapshot and a closed edit cannot save', async () => {
  const file = join(cwd, 'real'), alias = join(cwd, 'late-link');
  writeFileSync(file, 'original');
  const swapped = editOperations(cwd, alias);
  symlinkSync(file, alias);
  try { await assert.rejects(swapped.readFile(alias), /Only regular files/); }
  finally { await swapped.close(); }
  const edit = editOperations(cwd, file);
  try { await edit.access(file); } finally { await edit.close(); }
  await assert.rejects(edit.writeFile(file, 'changed'), /already closed/);
  assert.equal(readFileSync(file, 'utf8'), 'original');
});

test('a stale edit never replaces changed bytes, a new file, a link or a moved folder', async () => {
  for (const change of ['same length', 'new inode', 'removed', 'symlink', 'hard link', 'moved folder']) {
    const dir = join(cwd, change), path = join(dir, 'target'), other = join(dir, 'other');
    mkdirSync(dir);
    writeFileSync(path, 'original');
    const edit = editOperations(cwd, path);
    try {
      assert.equal((await edit.readFile(path)).toString(), 'original');
      if (change === 'same length') writeFileSync(path, 'external');
      if (change === 'new inode') { renameSync(path, other); writeFileSync(path, 'original'); }
      if (change === 'removed') renameSync(path, other);
      if (change === 'symlink') { renameSync(path, other); symlinkSync(other, path); }
      if (change === 'hard link') linkSync(path, other);
      if (change === 'moved folder') { renameSync(dir, dir + '-old'); mkdirSync(dir); writeFileSync(path, 'new'); }
      await assert.rejects(edit.writeFile(path, 'overwrite'), /changed|hard links/, change);
    } finally { await edit.close(); }
    if (change === 'removed') assert.ok(!existsSync(path));
    else assert.equal(readFileSync(path, 'utf8'), change === 'same length' ? 'external' : change === 'moved folder' ? 'new' : 'original');
    if (existsSync(other)) assert.equal(readFileSync(other, 'utf8'), 'original');
    if (change === 'moved folder') assert.equal(readFileSync(join(dir + '-old', 'target'), 'utf8'), 'original');
    assert.ok(!readdirSync(dir).some(name => name.startsWith('.pion-')));
  }
});

test('non-matches, cancellation and revoked access release the pending command exactly once', async () => {
  const path = join(cwd, 'waiting');
  const { projectStatePath } = await import('../lib/paths.mjs');
  const { writeJson } = await import('../lib/settings.mjs');
  const profile = projectStatePath(cwd, 'sandbox.json');
  const cleanup = sandboxManager.cleanupAfterCommand;
  let cleaned = 0;
  sandboxManager.cleanupAfterCommand = () => { cleaned++; };
  writeFileSync(path, 'original');
  const pendingWrite = await approve(path, 'original');
  try {
    await assert.rejects(run('edit', { path, edits: [{ oldText: 'missing', newText: 'no' }] }), /Could not find/i);
    assert.equal(cleaned, 1);
    for (const change of ['cancel', 'revoke']) {
      const cancel = new AbortController();
      const edit = editOperations(cwd, path, cancel.signal);
      try {
        await edit.access(path);
        assert.equal((await edit.readFile(path)).toString(), 'original');
        if (change === 'cancel') cancel.abort();
        else writeJson(profile, { filesystem: { denyWrite: [path] } });
        await assert.rejects(edit.writeFile(path, 'no'), change === 'cancel' ? /abort/i : /access or path changed/);
      } finally { await edit.close(); }
      assert.equal(readFileSync(path, 'utf8'), 'original');
      assert.equal(cleaned, change === 'cancel' ? 2 : 3);
    }
    await assert.rejects(run('write', pendingWrite), /access or path changed/);
    assert.equal(readFileSync(path, 'utf8'), 'original');
    assert.equal(cleaned, 3, 'revocation blocks the write before launch');
  } finally {
    sandboxManager.cleanupAfterCommand = cleanup;
    rmSync(profile, { force: true });
  }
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
  rewrite = command => command.replace('/bin/cat -- "$file"',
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
  try {
    rewrite = () => 'echo "Read-only file system" >&2; exit 1';
    await assert.rejects(writeInSandbox(join(cwd, 'locked'), 'x', cwd), /EROFS.*writable parent folder/);
  } finally { rewrite = command => command; }
  await assert.rejects(() => run('edit', { path: join(cwd, 'missing'), edits: [{ oldText: 'a', newText: 'b' }] }), /Could not edit file.*ENOENT/);
});

test('a read that stops before the end is an error, so an edit never cuts a file', async () => {
  const path = join(cwd, 'cut.txt');
  writeFileSync(path, 'keep me\n'.repeat(1000));
  rewrite = command => command.includes('/bin/cat') ? `head -c 100 '${path}'` : command;
  try {
    await assert.rejects(() => readInSandbox(path, cwd), /stopped before its end/);
    const edit = editOperations(cwd, path);
    try { await assert.rejects(edit.access(path), /stopped before its end/); }
    finally { await edit.close(); }
  } finally { rewrite = command => command; }
  assert.equal(statSync(path).size, 8000);
});

test('writes replace complete files and retain executable bits, including zero-length replacements', async () => {
  const path = join(cwd, 'file with spaces');
  writeFileSync(path, 'old');
  chmodSync(path, 0o751);
  const old = statSync(path, { bigint: true });
  const bytes = Buffer.from('字🌳\0'.repeat(50000));
  await writeInSandbox(path, bytes, cwd);
  assert.notEqual(statSync(path, { bigint: true }).ino, old.ino);
  assert.deepEqual(readFileSync(path), bytes);
  await writeInSandbox(path, '', cwd);
  assert.equal(statSync(path).mode & 0o777, 0o751);
  assert.equal(statSync(path).size, 0);
});

test('a short pipe, a file-size limit and a cancelled run keep the original file intact', async () => {
  const dir = join(cwd, 'interrupt');
  mkdirSync(dir);
  const path = join(dir, 'saved'), old = 'Original contents\n', next = 'Updated contents\n'.repeat(1024);
  writeFileSync(path, old);
  const inode = statSync(path, { bigint: true }).ino;
  for (const kind of ['write', 'edit']) {
    const save = () => kind === 'edit' ? run('edit', { path, edits: [{ oldText: old, newText: next }] }) : writeInSandbox(path, next, cwd);
    const intact = () => {
      assert.equal(readFileSync(path, 'utf8'), old);
      assert.equal(statSync(path, { bigint: true }).ino, inode);
      assert.deepEqual(readdirSync(dir), ['saved']);
    };
    const cancel = new AbortController();
    let timer;
    try {
      rewrite = command => 'head -c 10 | (' + command + ')';
      await assert.rejects(save(), /Incomplete file contents/);
      intact();
      rewrite = command => 'ulimit -c 0; ulimit -f 1 || exit 3; ' + command;
      await assert.rejects(save(), /File too large/i);
      intact();
      sandboxState.runSignal = cancel.signal;
      rewrite = command => '(head -c 1; sleep 10) | (' + command + ')';
      timer = setTimeout(() => cancel.abort(), 150);
      await assert.rejects(save(), /abort/i);
      intact();
    } finally {
      clearTimeout(timer);
      sandboxState.runSignal = undefined;
      rewrite = command => command;
    }
  }
});

test('a save never breaks a hard link or follows a replacement link', async () => {
  const path = join(cwd, 'linked'), alias = join(cwd, 'second-name'), soft = join(cwd, 'soft');
  writeFileSync(path, 'original');
  linkSync(path, alias);
  symlinkSync(path, soft);
  await assert.rejects(writeInSandbox(path, 'new', cwd), /multiple hard links/);
  await assert.rejects(writeInSandbox(soft, 'new', cwd), /regular file/);
  assert.throws(() => writeTemplate(path, 'new'), /multiple hard links/);
  for (const file of [path, alias]) assert.equal(readFileSync(file, 'utf8'), 'original');
});

test('a file over the limit is refused with the way out', async () => {
  writeFileSync(join(cwd, 'large'), Buffer.alloc(3 * 1024 * 1024));
  await assert.rejects(() => readInSandbox(join(cwd, 'large'), cwd, undefined, 2 * 1024 * 1024), /larger than 2 MB. Use bash/);
});

test('Linux: make only granted folders, never empty placeholders for file-only grants', { skip: noClosedHome() }, () => {
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-granted-')));
  const file = join(home, 'granted', 'new.txt'), folder = join(home, 'granted-folder');
  sandboxState.allowances.writePaths.push(file, folder);
  try {
    prepareGrantedTarget(file, cwd, 'darwin');
    assert.ok(!existsSync(file), 'macOS needs nothing');
    prepareGrantedTarget(join(home, 'not-granted', 'x'), cwd, 'linux');
    assert.ok(!existsSync(join(home, 'not-granted')));
    assert.throws(() => prepareGrantedTarget(file, cwd, 'linux'), /writable parent/);
    assert.ok(!existsSync(file));
    prepareGrantedTarget(join(folder, 'a', 'b.txt'), cwd, 'linux');
    assert.ok(statSync(folder).isDirectory());
    assert.ok(!existsSync(join(folder, 'a')), 'the rest is made in the sandbox');
    mkdirSync(join(home, 'granted'));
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
  const limited = await run('ls', { path: dir, limit: 1 });
  assert.deepEqual(limited.details.pion.search, { truncated: true });
  assert.match(limited.content[0].text, /listing truncated/);
  for (const name of ['ls', 'grep', 'find']) {
    await assert.rejects(run(name, { path: join(dir, 'x.pem'), pattern: 'x' }), /denied by policy/);
  }
  assert.equal(commands.length, 2, 'protected explicit paths never reach the shell');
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

test('grep never borrows context from an omitted group or file after the last hit', () => {
  const first = 'src/a\x001:hit\n';
  for (const tail of ['--\nsrc/b\x001-before\nsrc/b\x002:hit\n', 'src/aa\x001-before\nsrc/aa\x002:hit\n',
    '--\nsrc/a\x005-before\nsrc/a\x006:hit\n']) {
    const bytes = Buffer.from(first + tail);
    for (const size of [1, 3, 7, bytes.length]) {
      const result = searchResults('grep', 1, 1);
      for (let i = 0; i < bytes.length; i += size) if (result.push(bytes.subarray(i, i + size))) break;
      assert.deepEqual(result.finish(), { text: 'src/a:1:hit', truncated: true });
    }
  }
  const filtered = searchResults('grep', 1, 2, name => name === 'src/a');
  assert.equal(filtered.push(Buffer.from(first + 'src/a\x002-after\n--\nother\x001-before\nother\x002:hit\n')), false);
  assert.deepEqual(filtered.finish(), { text: 'src/a:1:hit\nsrc/a-2-after', truncated: false });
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

test('recursive searches skip Git internals but keep dotfiles and explicit approved roots', async () => {
  const path = join(cwd, 'git-project');
  for (const dir of ['.git/objects', 'src/.git', 'worktree', '.github/workflows']) mkdirSync(join(path, dir), { recursive: true });
  for (const name of ['.git/objects/obj', '.git/config', 'src/.git/log', 'worktree/.git', '.github/workflows/build.yml', '.gitignore', 'app.ts']) {
    writeFileSync(join(path, name), '# source-marker\n');
  }
  for (const tool of ['find', 'grep']) {
    const params = tool === 'find' ? { pattern: '*' } : { pattern: 'source-marker' };
    const all = (await run(tool, { path, ...params })).content[0].text;
    assert.match(all, /\.github\/workflows\/build\.yml/);
    assert.match(all, /\.gitignore/);
    assert.match(all, /app\.ts/);
    assert.doesNotMatch(all, /\.git\/|worktree\//);
    const git = (await run(tool, { path: join(path, '.git'), ...params })).content[0].text;
    assert.match(git, /objects\/obj/);
    assert.match(git, /config/);
  }
});

test('filename and path filters narrow the Git-aware search for find and grep', async () => {
  const path = join(cwd, 'ignored');
  for (const dir of ['.git', 'src/nested', 'out', 'node_modules/lib']) mkdirSync(join(path, dir), { recursive: true });
  writeFileSync(join(path, '.gitignore'), 'local.js\nout/\nnode_modules/\n*.built.js\n!keep.built.js\n');
  writeFileSync(join(path, 'src/.gitignore'), 'compiled.js\n');
  const visible = ['src/keep.built.js', 'src/main.js', 'src/nested/part.js', 'src/nested/text:1.ts', 'top.js'];
  for (const name of [...visible, 'local.js', 'src/compiled.js', 'src/nested/other.built.js', 'out/out.js',
    'node_modules/lib/ignored.js', 'src/.env']) writeFileSync(join(path, name), 'hit\n');
  for (const [glob, expected] of /** @type {[string, string[]][]} */ ([
    ['*.js', [visible[0], visible[1], visible[2], visible[4]]],
    ['**/*.{js,ts}', visible], ['src/*.js', visible.slice(0, 2)], ['./src/**/*.js', visible.slice(0, 3)],
    ['**/text:1.ts', [visible[3]]], ['./top.js', [visible[4]]], ['{src/main.js,top.js}', [visible[1], visible[4]]],
  ])) {
    for (const kind of ['find', 'grep']) {
      const filter = kind === 'find' ? { pattern: glob } : { pattern: 'hit', glob };
      const out = (await run(kind, { path, ...filter, limit: expected.length })).content[0].text;
      assert.deepEqual(out.split('\n').map((/** @type {string} */ name) => name.replace(/^\.\//, '').replace(/:1:hit$/, '')).sort(),
        expected, kind + ' ' + glob);
    }
  }
  const all = (await run('find', { path, pattern: '*' })).content[0].text;
  assert.doesNotMatch(all, /local\.js|compiled\.js|node_modules|out\.js|\.env|other\.built/);
  assert.match((await run('grep', { path: join(path, 'local.js'), pattern: 'hit' })).content[0].text, /local\.js:1:hit/);
  const negative = (await run('grep', { path, pattern: 'hit', glob: '!*.ts' })).content[0].text;
  assert.match(negative, /main\.js/);
  assert.doesNotMatch(negative, /\.ts|local\.js|compiled\.js|ignored\.js/);
});

test('rejected paths, long lines and their context separators cost no result space', () => {
  const output = searchResults('grep', 1, 1, path => path.startsWith('./src/'));
  const file = './src/line\n🌳.js\0';
  const before = Buffer.from('./other.js\0' + '1:' + 'a'.repeat(80000));
  assert.equal(output.push(before), false);
  const body = '\n--\n' + file + '1-before\n' + file + '2:hit\n' + file + '3-after\n--\n./skip.js\0' + '4:more\n';
  for (const byte of Buffer.from(body)) assert.equal(output.push(Buffer.from([byte])), false);
  assert.deepEqual(output.finish(), { text: './src/line\n🌳.js-1-before\n./src/line\n🌳.js:2:hit\n./src/line\n🌳.js-3-after', truncated: false });
  const names = searchResults('find', 1, 0, path => path === 'keep');
  assert.equal(names.push(Buffer.from('skip\0'.repeat(20000) + 'keep\0')), false);
  assert.deepEqual(names.finish(), { text: 'keep', truncated: false });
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
      const { content, details } = await run(kind, { path: cwd, pattern: 'hit', limit: 1 });
      assert.deepEqual(details.pion.search, { truncated: true, incomplete: false });
      const output = content[0].text;
      assert.match(output, /^first.*\n\[Pion: results truncated/);
      assert.doesNotMatch(output, /second/);
      assert.ok(!existsSync(join(cwd, 'UNNECESSARY')));
    }
    rewrite = () => 'exit 2';
    const partial = await run('grep', { pattern: 'none' });
    assert.match(partial.content[0].text, /No matches found.*search incomplete/s);
    assert.deepEqual(partial.details.pion.search, { incomplete: true, truncated: false });
    rewrite = () => 'exit 1';
    assert.deepEqual((await run('grep', { pattern: 'none' })).details.pion.search, { incomplete: false, truncated: false });
    rewrite = () => 'printf "error" >&2; exit 2';
    await assert.rejects(run('grep', { pattern: 'bad' }), /Search failed.*error/);
    const cancel = new AbortController();
    rewrite = () => { cancel.abort(); return slow; };
    await assert.rejects(tools.find.execute('id', { pattern: '*' }, cancel.signal, undefined, { cwd }), /abort/i);
  } finally { rewrite = command => command; }
});
