// The write guard compares a file with what the model saw of it. That read
// happens on the host, for a path the model chose: it may never wait, follow a
// link, or take in more than the model supplied.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRealFile } from '../lib/paths.mjs';

const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pion-write-guard-')));
after(() => rmSync(cwd, { recursive: true, force: true }));
const { default: guard } = await import('../extensions/write-guard.ts');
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
const blocked = async (/** @type {string} */ path) => (await on.tool_call({ toolName: 'write', input: { path } }, ctx))?.block === true;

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
  assert.equal(await blocked('./sub/rel.txt'), false);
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
    console.log(first?.block, second?.block);`;
  const dir = join(cwd, 'own'); mkdirSync(dir);
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.stdout.trim(), 'true true', run.stderr);
});

test('readRealFile: exact size or limit, regular files only, no links', () => {
  const path = join(cwd, 'file');
  writeFileSync(path, 'abc');
  assert.equal(readRealFile(path, { size: 3 })?.toString(), 'abc');
  assert.equal(readRealFile(path, { size: 4 }), undefined);
  assert.equal(readRealFile(path, { max: 3 })?.toString(), 'abc');
  assert.throws(() => readRealFile(path, { max: 2 }), /larger than/);
  truncateSync(path, 200 * 1024 * 1024);
  assert.equal(readRealFile(path, { size: 3 }), undefined);
  rmSync(path);
  symlinkSync('nowhere', path);
  assert.throws(() => readRealFile(path, { max: 10 }));
  rmSync(path);
  execFileSync('mkfifo', [path]);
  assert.throws(() => readRealFile(path, { max: 10 }), /not a regular file/);
  assert.throws(() => readRealFile('/dev/zero', { max: 10 }), /not a regular file/);
});
