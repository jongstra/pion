// The write guard compares a file with what the model saw of it. That read
// happens on the host, for a path the model chose: it may never wait, follow a
// link, or take in more than the model supplied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import guard from '../extensions/write-guard.ts';
import { inspectWriteTarget, onDisk, present, readRealFile, resolveToolPath } from '../lib/paths.mjs';
import { tempFolder } from './home-fixture.mjs';

test('a missing suffix follows the current parent, including a link that later becomes valid', () => {
  const cwd = realpathSync(tempFolder('pion-path-'));
  const link = join(cwd, 'alias'), target = join(cwd, 'parent');
  const file = join(link, 'new/file.txt');
  assert.equal(present(link), false);
  assert.equal(resolveToolPath(file, cwd), file);
  symlinkSync('parent', link);
  assert.equal(present(link), true);
  assert.throws(() => resolveToolPath(file, cwd), /Dangling symlink/);
  mkdirSync(target);
  assert.equal(resolveToolPath(file, cwd), join(target, 'new/file.txt'));
  assert.equal(onDisk(file), join(realpathSync.native(target), 'new/file.txt'));
  writeFileSync(join(target, 'new'), 'ordinary file');
  assert.throws(() => resolveToolPath(file, cwd), { code: 'ENOTDIR' });
  assert.equal(present(file), false);
});

test('a symlink loop is present and cannot be resolved as a missing folder', () => {
  const cwd = realpathSync(tempFolder('pion-loop-'));
  const link = join(cwd, 'loop');
  symlinkSync('loop', link);
  assert.equal(present(join(link, 'child')), true);
  assert.throws(() => resolveToolPath(join(link, 'child'), cwd), { code: 'ELOOP' });
});

const cwd = realpathSync(tempFolder('pion-write-guard-'));
/** The guard as a new process has it: it keeps nothing.
 * @returns {Record<string, (event: any, ctx: any) => Promise<any>>} */
const fresh = () => {
  /** @type {Record<string, (event: any, ctx: any) => Promise<any>>} */ const on = {};
  guard(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {any} */ handler) => { on[name] = handler; } }));
  return on;
};
let on = fresh();
// What the model gets of the conversation. pi keeps a tool call in a message
// of the assistant, and its result in a message after it.
/** @type {any[]} */ const messages = [];
const ctx = { cwd, sessionManager: { buildSessionProjection: () => ({ messages }) } };
let calls = 0;
const did = (/** @type {string} */ toolName, /** @type {object} */ input, text = '', isError = false) => {
  const id = `call-${++calls}`;
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', id, name: toolName, arguments: input }] },
    { role: 'toolResult', toolCallId: id, toolName, isError, content: [{ type: 'text', text }] });
};
// A first try, of which the conversation keeps nothing.
const blocked = async (/** @type {string} */ path) => (await on.tool_call({ toolName: 'write', input: { path } }, ctx))?.block === true;
/** A write as pi handles it: the call is in the conversation before the guard
 * is asked, and a refusal is kept as the error that the call ended in.
 * @param {string} path @returns {Promise<string>} the refusal, or nothing */
const attempt = async (path) => {
  const id = `call-${++calls}`;
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'write', arguments: { path } }] });
  const answer = await on.tool_call({ toolName: 'write', toolCallId: id, input: { path } }, ctx);
  messages.push({ role: 'toolResult', toolCallId: id, toolName: 'write', isError: Boolean(answer?.block), content: [{ type: 'text', text: answer?.reason ?? 'done' }] });
  return answer?.reason ?? '';
};

test('a file may be replaced when the model has seen what is in it now: by a full read, or by a write of its own', async () => {
  const path = join(cwd, 'a.txt');
  assert.equal(await blocked(path), false, 'a new file');
  writeFileSync(path, 'één\n');
  assert.equal(await blocked(path), true, 'unseen');
  did('read', { path }, 'één\n');
  assert.equal(await blocked(path), false);
  writeFileSync(path, 'een!\n');
  assert.equal(await blocked(path), true, 'changed since');
  writeFileSync(path, 'mine');
  did('write', { path, content: 'mine' });
  assert.equal(await blocked(path), false);
  writeFileSync(path, 'MINE');
  assert.equal(await blocked(path), true, 'same size, other content');
  writeFileSync(path, 'shown in part');
  did('read', { path }, 'shown');
  assert.equal(await blocked(path), true);
  // A part of a file, or a call that failed, shows nothing that counts.
  did('read', { path, offset: 1, limit: 1 }, 'shown in part');
  did('read', { path }, 'shown in part', true);
  did('write', { path, content: 'shown in part' }, 'refused', true);
  assert.equal(await blocked(path), true);
  // Nor does it take anything away: back at what the model wrote itself, it may go on.
  writeFileSync(path, 'mine');
  assert.equal(await blocked(path), false);
  // What it saw of one file says nothing about another.
  writeFileSync(join(cwd, 'b.txt'), 'mine');
  assert.equal(await blocked(join(cwd, 'b.txt')), true);
});

test('a replacement with the same size and timestamp needs its own warning', async () => {
  const path = join(cwd, 'replaced.txt'), other = join(cwd, 'replacement.txt');
  const time = new Date('2026-01-01T00:00:00Z');
  writeFileSync(path, 'old');
  utimesSync(path, time, time);
  const first = await attempt(path);
  writeFileSync(other, 'new');
  utimesSync(other, time, time);
  renameSync(other, path);
  const second = await attempt(path);
  assert.match(first, /file of 3 bytes, last changed 2026-01-01T00:00:00.000Z/);
  assert.match(second, /file of 3 bytes, last changed 2026-01-01T00:00:00.000Z/);
  assert.notEqual(second, first);
  assert.equal(await attempt(path), '', 'an unchanged retry goes through');
});

test('a write that would replace unseen content is refused once, with the reason; the same write again goes through', async () => {
  const path = join(cwd, 'theirs.txt');
  writeFileSync(path, "not the model's\n");
  const first = await attempt(path);
  assert.match(first, /^Pion: write refused \(file of 16 bytes, last changed \d{4}-\d\d-\d\dT[\d:.]+Z, version [\w-]{16}\): /);
  assert.match(first, /already exists, and you have not seen in full what is in it now/);
  assert.match(first, /send another write for this file/);
  assert.equal(await attempt(path), '', 'told once: it knows what it replaces');
  assert.equal(await attempt(path), '');
  // Changed since it was told: another version of the file, told of again.
  writeFileSync(path, 'changed by the user\n');
  assert.match(await attempt(path), /you have not seen in full/);
  assert.equal(await attempt(path), '');
  // Also when only its time says so: the same size, written later.
  writeFileSync(path, 'CHANGED BY THE USER\n');
  utimesSync(path, new Date(), new Date(Date.now() + 60_000));
  assert.match(await attempt(path), /you have not seen in full/);
  assert.equal(await attempt(path), '');
  // A file it has seen and that something else changed: the same, and the reason names both ways it can be.
  did('read', { path }, 'CHANGED BY THE USER\n');
  writeFileSync(path, 'and once more\n');
  assert.match(await attempt(path), /you did not read all of it in this conversation, or it changed since you did/);
  assert.equal(await attempt(path), '');
  // Two writes in one message: the second was sent before the answer to the first could be read.
  const twice = join(cwd, 'twice.txt');
  writeFileSync(twice, 'x');
  messages.push({ role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'toolCall', id: `twice-${id}`, name: 'write', arguments: { path: twice } })) });
  const one = await on.tool_call({ toolName: 'write', toolCallId: 'twice-a', input: { path: twice } }, ctx);
  messages.push({ role: 'toolResult', toolCallId: 'twice-a', toolName: 'write', isError: true, content: [{ type: 'text', text: one.reason }] });
  const two = await on.tool_call({ toolName: 'write', toolCallId: 'twice-b', input: { path: twice } }, ctx);
  assert.equal(two?.block, true);
  messages.push({ role: 'toolResult', toolCallId: 'twice-b', toolName: 'write', isError: true, content: [{ type: 'text', text: two.reason }] });
  assert.equal(await attempt(twice), '', 'in its next message it has read the answer');
  // A new process on the same conversation was told as well.
  on = fresh();
  assert.equal(await attempt(path), '');
  // What another file was told does not count, nor what another rule said about this one.
  const other = join(cwd, 'other.txt');
  writeFileSync(other, 'x');
  did('write', { path: other }, 'Pion: write access to "other.txt" is blocked: Pion: write refused (file of 1 bytes, last changed 2026-01-01T00:00:00.000Z): no', true);
  assert.match(await attempt(other), /^Pion: write refused \(file of 1 bytes/);
  assert.equal(await attempt(other), '');
  // A conversation that was summed up no longer says it: told again.
  const all = messages.splice(0);
  assert.match(await attempt(path), /you have not seen in full/);
  messages.splice(0, messages.length, ...all);
});

test('a link put on the way after the check shows nothing of what lies behind it', async () => {
  const dir = join(cwd, 'd'), path = join(dir, 'key'), elsewhere = join(cwd, 'elsewhere');
  mkdirSync(dir);
  mkdirSync(elsewhere);
  writeFileSync(path, 'own\n');
  writeFileSync(join(elsewhere, 'key'), 'the file of someone else, never checked\n');
  did('read', { path }, 'own\n');
  assert.equal(await blocked(path), false);
  // A command that keeps running swaps the folder for a link, between the file check and this guard.
  rmSync(dir, { recursive: true });
  symlinkSync(elsewhere, dir);
  const answer = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
  assert.match(answer?.reason, /^Pion: write refused: "[^"]+" is no longer where it was checked\. Try again\.$/);
  assert.doesNotMatch(answer.reason, /bytes|last changed/, 'not its size, not its time');
  // Nor is that file compared with what the model has: the same content there changes nothing.
  writeFileSync(join(elsewhere, 'key'), 'own\n');
  assert.equal(await blocked(path), true);
  // Asking again does not get past it.
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'swapped', name: 'write', arguments: { path } }] },
    { role: 'toolResult', toolCallId: 'swapped', toolName: 'write', isError: true, content: [{ type: 'text', text: answer.reason }] });
  assert.equal(await blocked(path), true);
});

test('an empty file that was read may be replaced', async () => {
  const path = join(cwd, 'empty.txt');
  writeFileSync(path, '');
  did('read', { path }, '');
  assert.equal(await blocked(path), false);
});

test('a full read counts however the model spelled it', async () => {
  // A strict tool schema has the model name every field: no offset and no limit are null then.
  const nulls = join(cwd, 'nulls.txt');
  writeFileSync(nulls, 'all of it\n');
  did('read', { path: nulls, offset: null, limit: null }, 'all of it\n');
  assert.equal(await blocked(nulls), false);
  // The conversation keeps the path as the model wrote it: from the project, or with dots in it.
  mkdirSync(join(cwd, 'sub'));
  writeFileSync(join(cwd, 'sub/rel.txt'), 'relative\n');
  did('read', { path: 'sub/../sub/rel.txt' }, 'relative\n');
  assert.equal(await blocked(join(cwd, 'sub/rel.txt')), false);
  // The write itself comes with the real path: the file check hands that over,
  // and the guard does not look a path up a second time.
  const loose = await on.tool_call({ toolName: 'write', input: { path: './sub/rel.txt' } }, ctx);
  assert.match(loose?.reason, /^Pion: write refused: "\.\/sub\/rel\.txt" is no longer where it was checked/);
  // An extension put a note after the file (a warning of Pion about a nested repository): the file was still shown in full.
  const noted = join(cwd, 'noted.txt');
  writeFileSync(noted, 'the file\n');
  messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'noted', name: 'read', arguments: { path: noted } }] },
    { role: 'toolResult', toolCallId: 'noted', toolName: 'read', isError: false, content: [{ type: 'text', text: 'the file\n' }, { type: 'text', text: '\n[Pion: a note]' }] });
  assert.equal(await blocked(noted), false);
  writeFileSync(noted, 'the file\n\n[Pion: a note]');
  assert.equal(await blocked(noted), false, 'and so was all of that text');
  // An edit after such a read is made to the file, not to the note.
  writeFileSync(noted, 'that file\n');
  did('edit', { path: noted, edits: [{ oldText: 'the', newText: 'that' }] }, 'done');
  assert.equal(await blocked(noted), false);
});

test('what the model has seen is read from the conversation: still there after a restart, gone with what a compaction summed up', async () => {
  const path = join(cwd, 'kept.txt');
  writeFileSync(path, 'kept\n');
  did('read', { path }, 'kept\n');
  // A reinstall and a start with --resume: a new process on the same conversation.
  on = fresh();
  assert.equal(await blocked(path), false);
  const all = messages.splice(0);
  assert.equal(await blocked(path), true, 'the model no longer has it');
  messages.push(...all);
  assert.equal(await blocked(path), false);
});

test('the edits of the model count: a file it has seen and then edited may be replaced', async () => {
  const path = join(cwd, 'edited.txt');
  writeFileSync(path, 'one\ntwo\nthree\n');
  did('read', { path }, 'one\ntwo\nthree\n');
  // pi makes the edits, each looked for in the file as it was; the conversation keeps the call.
  writeFileSync(path, 'ONE\ntwo\n3\n');
  did('edit', { path, edits: [{ oldText: 'three', newText: '3' }, { oldText: 'one', newText: 'ONE' }] }, 'done');
  assert.equal(await blocked(path), false);
  // One more, in the old form with a pair of fields.
  writeFileSync(path, 'ONE\n2\n3\n');
  did('edit', { path, oldText: 'two', newText: '2' }, 'done');
  assert.equal(await blocked(path), false);
  // An edit that failed changed nothing.
  did('edit', { path, edits: [{ oldText: 'nine', newText: '9' }] }, 'not found', true);
  assert.equal(await blocked(path), false);
  // Changed by something else since: not what the model knows.
  writeFileSync(path, 'ONE\n2\n3\nfour\n');
  assert.equal(await blocked(path), true);
  // An edit that pi matched loosely cannot be followed to the letter: read it again.
  writeFileSync(path, 'ONE\n2\nthree\n');
  did('edit', { path, edits: [{ oldText: '3 ', newText: 'three' }] }, 'done');
  assert.equal(await blocked(path), true);
  did('read', { path }, 'ONE\n2\nthree\n');
  assert.equal(await blocked(path), false);
  // An edit of a file that was never seen in full does not make it seen.
  const blind = join(cwd, 'blind.txt');
  writeFileSync(blind, 'b b\n');
  did('edit', { path: blind, edits: [{ oldText: 'a', newText: 'b' }] }, 'done');
  assert.equal(await blocked(blind), true);
});

test('a pipe put in the place of a seen file blocks the write, not Pion', () => {
  // In a process of its own: a hang here cannot be timed out from within.
  const script = `const { default: guard } = await import(${JSON.stringify(fileURLToPath(new URL('../extensions/write-guard.ts', import.meta.url)))});
    const { writeFileSync, rmSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const on = {}; guard({ on: (n, f) => { on[n] = f; } });
    const path = process.argv[1] + '/pipe', messages = [];
    const ctx = { cwd: process.argv[1], sessionManager: { buildSessionProjection: () => ({ messages }) } };
    let calls = 0;
    const did = (name, input, text) => { const id = String(++calls); messages.push({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: input }] }, { role: 'toolResult', toolCallId: id, content: [{ type: 'text', text }] }); };
    writeFileSync(path, 'x'); did('read', { path }, 'x'); rmSync(path); execFileSync('mkfifo', [path]);
    const first = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
    did('write', { path, content: 'x' }, '');
    const second = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
    did('write', { path }, second.reason); messages.at(-1).isError = true;
    const third = await on.tool_call({ toolName: 'write', input: { path } }, ctx);
    console.log(first?.block, second?.block, third?.block, /^Pion: write refused: /.test(third?.reason));`;
  const dir = join(cwd, 'own'); mkdirSync(dir);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 20000 });
  // Not to be passed by asking again either: what is not a file has no version to be told of.
  assert.equal(run.stdout.trim(), 'true true true true', run.stderr);
});

test('host reads check exact content or a size limit, regular files only, no links', () => {
  const path = join(cwd, 'file');
  writeFileSync(path, 'abc');
  assert.ok(inspectWriteTarget(path, ['other', 'bad', 'abc']).seen);
  assert.ok(!inspectWriteTarget(path, ['abcd', 'bad']).seen);
  assert.equal(readRealFile(path, { max: 3 }).toString(), 'abc');
  assert.throws(() => readRealFile(path, { max: 2 }), /larger than/);
  truncateSync(path, 200 * 1024 * 1024);
  assert.ok(!inspectWriteTarget(path, ['abc']).seen);
  rmSync(path);
  symlinkSync('nowhere', path);
  assert.throws(() => readRealFile(path, { max: 10 }));
  rmSync(path);
  execFileSync('mkfifo', [path]);
  assert.throws(() => readRealFile(path, { max: 10 }), /not a regular file/);
  assert.throws(() => readRealFile('/dev/zero', { max: 10 }), /not a regular file/);
});
