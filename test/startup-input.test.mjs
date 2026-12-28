import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { Editor } from '@earendil-works/pi-tui';
import { editorPreview } from '../lib/pi-input.mjs';
import { resolveEscapeTimeoutMs } from '../node_modules/@earendil-works/pi-tui/dist/terminal.js';

/** Drive the real editor with recorded arrival times. No sleeps or model.
 * @param {import('node:test').TestContext} t @param {string} [initial] */
function preview(t, initial = '') {
  /** @type {number[]} */
  const exits = [];
  /** @type {number[]} */
  const escapes = [];
  const view = editorPreview(initial, code => exits.push(code), index => escapes.push(index));
  t.after(() => view.dispose());
  let index = 0;
  return {
    exits, escapes,
    send(/** @type {string | Buffer} */ data, time = 0) {
      view.read(Buffer.from(data), index++, time);
      return stripVTControlCharacters(view.render(90));
    },
    expire: view.expire,
  };
}

test('only a standalone Esc gains a replay boundary, even during the lazy import', t => {
  const { send, escapes, expire } = preview(t, 'Use ');
  const gap = resolveEscapeTimeoutMs() + 1;
  send('\x1b');
  assert.match(send('notebook', gap), /Use notebook/);
  send('\x1b', gap);
  assert.match(send('\x7f', gap), /Use $/, 'immediate Alt+Backspace edits a word');
  send('AC\x1b', gap);
  send('[D', gap);
  assert.match(send('B', gap), /Use ABC/);
  send('\x1b', gap);
  expire(gap * 2);
  expire(gap * 3);
  assert.deepEqual(escapes, [0, 7], 'handoff flushes a timed-out Esc exactly once');
});

test('split Unicode and partial paste markers remain data, including control bytes', t => {
  const { send, exits, escapes } = preview(t);
  const pi = Buffer.from('π');
  send(pi.subarray(0, 1));
  assert.match(send(pi.subarray(1)), /π/);
  send('\x1b[20');
  send('0~a\x03\x1b');
  const gap = resolveEscapeTimeoutMs() + 1;
  send('b\x1b[20', gap);
  const line = send('1~', gap);
  assert.match(line, /πab/);
  assert.doesNotMatch(line, /queued|\ufffd/);
  assert.deepEqual([escapes, exits], [[], []]);
});

test('newlines keep a draft and only a real submission shows queued', t => {
  const { send } = preview(t);
  assert.equal(send('one\n'), '\r› ');
  assert.equal(send('two\\\r'), '\r› ');
  assert.match(send('three\r'), /queued/);
  assert.match(send('another draft\x03'), /cancelled.*another draft/);
  assert.match(send('\r'), /queued/);
});

test('lazy preview preserves word undo, even when typing crosses the handoff to the key parser', t => {
  for (const prefix of ['', 'old', 'old ', 'old dra', 'old draft']) {
    const { send } = preview(t, prefix);
    assert.match(send('old draft'.slice(prefix.length) + '\x1f'), /› old$/);
    assert.match(send('\r'), /queued/);
    assert.match(send('\x03'), /cancelled/);
  }
  const { send } = preview(t, 'one two three');
  assert.match(send('\x1f'), /› one two$/);
  assert.match(send('\x1f'), /› one$/);
  assert.match(send('\x1f'), /› $/);
  assert.doesNotMatch(send('\r'), /queued/);
});

test('cancellation is independent of paste size and leaves exit keys available', t => {
  const draft = preview(t, 'x'.repeat(8193));
  assert.match(draft.send('a'), /…/);
  assert.match(draft.send('\r\x03'), /cancelled/);
  for (const size of [8177, 8178, 8192, 65520]) {
    const { send, exits } = preview(t);
    send('\x1b[200~' + 'x'.repeat(size) + '\x1b[201~\r');
    assert.match(send('\x03'), /cancelled/);
    assert.deepEqual(exits, []);
    send('\x03');
    assert.deepEqual(exits, [130]);
  }
});

test('long raw input keeps Undo and cancellation without scanning for unavailable completions', t => {
  const editor = /** @type {{isInTriggerContext: () => boolean}} */ (/** @type {unknown} */ (Editor.prototype));
  const scans = t.mock.method(editor, 'isInTriggerContext');
  const { send, exits, escapes, expire } = preview(t, 'id 07 '.repeat(10499) + 'finish');
  assert.match(send(' remove\x1f\r'), /queued/);
  send('\x1b');
  expire(resolveEscapeTimeoutMs() + 1);
  assert.deepEqual(escapes, [1]);
  assert.match(send('kept draft\x1f'), /› kept$/);
  assert.deepEqual(exits, []);
  assert.equal(scans.mock.callCount(), 0);
});
