// A value in a question cannot look like part of the question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { cannotBeShown, fewNotices, isHostSyntax, shown, visible } from '../lib/display.mjs';
import { ExtensionSelectorComponent } from '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-selector.js';
import { initTheme } from '@earendil-works/pi-coding-agent';

test('ordinary paths read as themselves; what cannot be seen becomes visible', () => {
  for (const path of ['/Users/u/proj/notes.txt', '/tmp/é漢字👍', '/a/cafe\u0301', '/b/_-+@#%.~']) { assert.equal(shown(path), path); assert.equal(cannotBeShown(path), false); }
  assert.equal(shown('/Library/Application Support'), '/Library/Application\u2423Support');
  assert.equal(shown('a\nb\tc\x1b[1A\u202e\u200b\u00a0\u2028'), 'a\\u{a}b\\u{9}c\\u{1b}[1A\\u{202e}\\u{200b}\\u{a0}\\u{2028}');
  for (const blank of ['\u2800', '\u3164', '\u115f', '\uffa0', '\u034f', '\u00ad', '\ufe0f', '\u0338', '/\u0301']) assert.ok(/\\u\{/.test(shown(`/p/x${blank}Allow`)), JSON.stringify(blank));
  assert.notEqual(shown('a\\u{a}'), shown('a\n'));
  assert.notEqual(shown('a\u2423b'), shown('a b'));
  assert.equal(visible('two lines\nof text \x07'), 'two lines\nof text \\u{7}');
  for (const bad of ['a\nb', 'a\x1b[1A', 'a\u202eb', 'a\u2066', 'a\u200fb', 'a\u2028b', 'a\x9b', 'a\x7f']) assert.equal(cannotBeShown(bad), true, JSON.stringify(bad));
  for (const fine of ['/a/👩‍💻', '/a/می\u200cخواهم', '/a/\ue0b0']) assert.equal(cannotBeShown(fine), false);
});

test('a long value never starts a screen line that reads like the question', () => {
  initTheme('dark');
  for (let pad = 0; pad < 90; pad++) for (const separator of [' ', '\n', '\u00a0', '\u2028', '  ']) {
    const path = `/proj/${'x'.repeat(pad)}${separator}Allow write: /proj/notes.txt`;
    const lines = new ExtensionSelectorComponent(`Allow write: ${shown(path)}\nreason`, ['Abort'], () => {}, () => {}).render(80).map(line => stripVTControlCharacters(line).trim());
    assert.deepEqual(lines.slice(3).filter(line => line.startsWith('Allow write: ')), [], JSON.stringify(lines));
  }
});

test('host names: DNS names, addresses and wildcard rules only', () => {
  for (const host of ['example.org', 'a.b-c.example', 'xn--bcher-kva.example', 'localhost', '127.0.0.1', '::1', '[fe80::1]', '*.example.org', '*', 'my_host.local', 'a']) assert.equal(isHostSyntax(host), true, host);
  for (const host of ['', 'a b', 'a\nb', 'ex\u0430mple.org', 'a\x1b[1A', '-a.example', 'a-', '*.', 'a*b', 'a/b', 'a@b', 'a?b', `${'a'.repeat(254)}`, 'a..\u202e', 'a.example\n']) assert.equal(isHostSyntax(host), false, JSON.stringify(host));
});

test('of many messages a few are shown: what stays open first, and the last line says the truth about the rest', () => {
  const closed = Array.from({ length: 10 }, (_, at) => `closed ${at}`), open = ['open a', 'open b'];
  // Few enough: all of them, what stays open first, the others in their order.
  assert.deepEqual(fewNotices(['closed 0', 'open a', 'closed 1'], new Set(open), 8), ['open a', 'closed 0', 'closed 1']);
  // Too many: what stays open is never the one left out for a closed folder.
  const some = fewNotices([...closed, ...open], new Set(open), 8);
  assert.deepEqual(some.slice(0, 3), ['open a', 'open b', 'closed 0']);
  assert.equal(some.length, 9);
  assert.equal(some.at(-1), 'Pion: 4 more messages like these. Every folder they are about is closed to commands.');
  // More that stay open than fit: the last line does not say that all is closed.
  const many = Array.from({ length: 10 }, (_, at) => `open ${at}`);
  assert.equal(fewNotices([...closed, ...many], new Set(many), 8).at(-1), 'Pion: 12 more messages like these. 2 of them say that something is not closed to commands.');
});
