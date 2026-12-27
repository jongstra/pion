import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampMaxTokensToContext } from '../node_modules/@earendil-works/pi-ai/dist/api/simple-options.js';
import { estimateTextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';
import { normalizeContext } from '../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import { budgetedExcerpt, outputBudget, readBudget } from '../lib/read-guard.mjs';

const ui = { notify() {} };
const text = (/** @type {string} */ text) => [{ type: /** @type {const} */ ('text'), text }];

test('a second cut for the context budget keeps whole characters and a complete notice', () => {
  const excerpt = budgetedExcerpt('x'.repeat(500), 100);
  const length = excerpt.indexOf('\n') - 1;
  const text = budgetedExcerpt('x'.repeat(length) + '😺' + 'y'.repeat(500), 100);
  assert.equal(text, excerpt.slice(1));
  assert.match(text, /\[Pion: output trimmed.*\]$/);
});

test('the largest untrimmed result leaves pi room for the reply', () => {
  const contextWindow = 32768, tokens = 20000;
  const budget = readBudget(tokens, contextWindow);
  assert.equal(budget, 6624);
  const fit = 'x'.repeat(23184);
  const fresh = () => outputBudget({ tokens, contextWindow }, ui);
  assert.equal(fresh()(text(fit)), undefined);
  assert.match(fresh()(text(fit + 'x'))?.[0].text ?? '', /trimmed/);

  // Exercise the pinned request clamp independently of Pion's calculation.
  const model = /** @type {import('@earendil-works/pi-ai').Model<any>} */ ({ contextWindow });
  const conversation = (/** @type {string} */ result) => normalizeContext({ messages: [
    { role: 'user', content: 'a'.repeat(70000), timestamp: 1 },
    { role: 'toolResult', toolCallId: '1', toolName: 'read', content: text(result), isError: false, timestamp: 2 },
  ] });
  assert.equal(clampMaxTokensToContext(model, conversation(fit), 250000), 2048);
  const large = 'x'.repeat(35000);
  assert.equal(clampMaxTokensToContext(model, conversation(large), 250000), 1);
  const excerpt = fresh()(text(large));
  assert.ok(excerpt);
  assert.ok(clampMaxTokensToContext(model, conversation(excerpt[0].text), 250000) >= 2048);
});

test('unknown usage shares half the usable window and an unknown window leaves results alone', () => {
  const guard = outputBudget({ tokens: null, contextWindow: 8192 }, ui);
  assert.equal(guard(text('a'.repeat(7168))), undefined);
  assert.equal(guard(text('b'))?.[0].text, '[text omitted]');
  assert.equal(outputBudget({ tokens: 0, contextWindow: 0 }, ui)(text('x'.repeat(50000))), undefined);
  assert.equal(readBudget(1000, 4096), 0);
  assert.equal(readBudget(500, 6096), 1000);
  assert.equal(readBudget(32768, 32768), 0);
});

test('a trimmed result costs only the returned excerpt, including the notice', () => {
  const guard = outputBudget({ tokens: 0, contextWindow: 8192 }, ui);
  const lines = guard(text('abc\n'.repeat(4000)));
  assert.equal(lines?.[0].text.split('\n').length, 31);
  assert.equal(guard(text('short')), undefined);
  for (const remaining of [4, 10, 100, 500]) {
    assert.ok(estimateTextTokens(budgetedExcerpt('x'.repeat(50000), remaining)) <= remaining);
  }
});

test('a large result leaves room for later failures, even with no space for their details', () => {
  const usage = { tokens: 20000, contextWindow: 32768 };
  const guard = outputBudget(usage, ui, 2);
  const large = guard(text('x'.repeat(25000)))?.[0].text ?? '';
  const failed = guard(text('Command exited with code 1'), true)?.[0].text ?? '';
  assert.equal(failed, '[tool failed]');
  assert.equal(estimateTextTokens(large) + estimateTextTokens(failed), readBudget(usage.tokens, usage.contextWindow));
  assert.equal(outputBudget(usage, ui)([], true)?.[0].text, '[tool failed]');
  for (const remaining of [0, 1, 3]) {
    assert.equal(budgetedExcerpt('diagnostic', remaining, true), '[tool failed]');
  }
});

test('images keep their content and still count toward the batch', () => {
  const guard = outputBudget({ tokens: 20000, contextWindow: 32768 }, ui);
  const image = { type: /** @type {const} */ ('image'), mimeType: 'image/png', data: 'test' };
  assert.equal(guard([image]), undefined);
  assert.match(guard(text('a'.repeat(21000)), true)?.[0].text ?? '', /tool failed, output trimmed/);
  assert.equal(guard(text('next result'))?.[0].text, '[text omitted]');
});

test('oversized image reads leave space for the reply, later results and failure status', () => {
  const image = { type: /** @type {const} */ ('image'), mimeType: 'image/png', data: 'pixels' };
  const content = [...text('Read image file [image/png]'), image];
  let notices = 0;
  const guard = outputBudget({ tokens: 26524, contextWindow: 32768 }, { notify(message) {
    assert.match(message, /image data.*\/compact/);
    notices++;
  } }, 3); // 100 tokens
  for (let i = 0; i < 2; i++) {
    const result = guard(content, false, 'read');
    assert.deepEqual(result, text('Read image file [image/png]\nImage omitted for space. Retry with a shorter context.'));
  }
  assert.equal(notices, 1);
  assert.equal(guard(text('later result'), false, 'read'), undefined);
  for (const available of [0, 4, 20, 100]) {
    const budget = () => outputBudget({ tokens: 26624 - available, contextWindow: 32768 }, ui);
    const failed = budget()([...text('bad data'), image], true, 'read')?.[0].text ?? '';
    assert.match(failed, /tool failed/);
    if (available >= 20) assert.match(failed, /bad data/);
    const omitted = budget()([image, image, ...text('x'.repeat(5000))])?.[0].text ?? '';
    assert.match(omitted, /Image omitted/);
    for (const value of [failed, omitted]) assert.ok(estimateTextTokens(value) <= Math.max(4, available));
  }
  assert.equal(outputBudget({ tokens: 20000, contextWindow: 32768 }, ui)(content), undefined);
});

test('shell progress bars collapse before budgeting, preserving warnings and Pion notes', () => {
  const bar = Array.from({ length: 101 }, (_, n) => 'Build [===] ' + n + '%').join('\r');
  const warning = '\r\nwarning: file missing\rchecking\n';
  const notice = text('[Pion: access denied]');
  const content = [...text(bar + warning), ...notice];
  const budget = outputBudget({ contextWindow: 8192, tokens: 2972 }, ui); // 100 tokens
  assert.deepEqual(budget(content, true, 'bash'), [...text('Build [===] 100%' + warning), ...notice]);
  const keep = outputBudget(undefined, ui);
  assert.equal(keep(content, false, 'read'), undefined);
  for (const other of ['\rError: stopped', '\rLink [===] 100%', '\rBuild [===] 0%']) {
    assert.equal(keep(text(bar + other), false, 'bash'), undefined);
  }
});

test('shell repeats keep exact counts on either side of a diagnostic and fit the shared budget', () => {
  const line = 'warning: waiting for worker';
  const output = (line + '\r\n').repeat(40) + 'worker failed\r\n' + Array(17).fill(line).join('\n');
  const note = text('\n[Pion: access denied]'.repeat(12));
  const content = [...text(output), ...note];
  const budget = outputBudget({ contextWindow: 8192, tokens: 2872 }, ui, 2);
  assert.deepEqual(budget(content, true, 'bash'), [
    ...text(line + '\r\n[Pion: 40 identical lines total, including the one above]\r\nworker failed\r\n' +
      line + '\n[Pion: 17 identical lines total, including the one above]'), ...note,
  ]);
  assert.equal(budget(text('subsequent result')), undefined);
  assert.equal(outputBudget(undefined, ui)(content, false, 'read'), undefined);
});

test('keep short runs, controls, blank lines and lines that differ in spacing or line endings', () => {
  const keep = outputBudget(undefined, ui);
  for (const raw of ['ok\n'.repeat(12), ('x'.repeat(200) + '\n').repeat(2),
    ...['\n', '   \r\n', '\x1b[31mred\n', 'a\rb\n', 'line\nline \n', 'line\nline\r\n'].map(s => s.repeat(200))]) {
    assert.equal(keep(text(raw), false, 'bash'), undefined);
  }
});

test('oversized failed commands keep the diagnostic, exit code and permission note within the shared budget', () => {
  const usage = { contextWindow: 8192, tokens: 2072 }; // 1,000 tokens
  const batch = outputBudget(usage, ui, 2);
  const log = Array.from({ length: 500 }, (_, i) => 'Setup step ' + i + '\n').join('') +
    'FAIL src/app.ts:37\nCommand exited with code 7';
  const note = '\n[Pion: check /permissions]';
  const [trimmed, decision] = batch([...text(log), ...text(note)], true, 'bash') ?? [];
  const result = trimmed.text;
  assert.match(result, /^Setup step 0.*tool failed, output trimmed.*FAIL src\/app\.ts:37/s);
  assert.ok(result.endsWith('Command exited with code 7'));
  assert.equal(decision.text, note);
  assert.doesNotMatch(result, /Setup step 50\b/);
  const next = batch(text('y'.repeat(10000)), true, 'bash')?.[0].text ?? '';
  assert.ok(next.includes('tool failed'));
  assert.ok(estimateTextTokens(result) + estimateTextTokens(note) + estimateTextTokens(next) <= 1000);
});

test('a very long last line, a long permission note and a tiny budget still report failure', () => {
  const content = [...text('x'.repeat(6000) + ' END'), ...text('note'.repeat(2000))];
  for (const tokens of [0, 4, 10, 23, 100, 1000]) {
    const guard = outputBudget({ contextWindow: 8192, tokens: 3072 - tokens }, ui);
    const result = guard(content, true, 'bash')?.[0].text ?? '';
    assert.match(result, /tool failed/);
    if (tokens >= 10) assert.ok(result.endsWith(' END'));
    assert.ok(estimateTextTokens(result) <= Math.max(4, tokens));
  }
});

test('a short note cannot displace the exit code or split Unicode near the context limit', () => {
  const note = '\n[Pion: check /permissions]';
  const log = '😺'.repeat(500) + '\nCommand exited with code 127';
  for (let tokens = 15; tokens <= 100; tokens++) {
    const guard = outputBudget({ contextWindow: 8192, tokens: 3072 - tokens }, ui);
    const result = guard([...text(log), ...text(note)], true, 'bash');
    assert.ok(result);
    assert.match(result[0].text, /Command exited with code 127$/);
    assert.doesNotMatch(result[0].text, /[\ud800-\udfff]/u);
    if (result[1]) assert.equal(result[1].text, note);
    assert.ok(result.reduce((sum, item) => sum + estimateTextTokens(item.text), 0) <= tokens);
  }
});

test('a command prefix never displaces the original tail or a later result', () => {
  const usage = { contextWindow: 8192, tokens: 2972 }; // 100 tokens
  const details = { commandStart: 'x'.repeat(200) };
  const last = text('x'.repeat(180) + ' LAST FAILURE');
  assert.equal(outputBudget(usage, ui)(last, true, 'bash', details), undefined);
  const batch = outputBudget(usage, ui, 2);
  assert.equal(batch(text('end'), true, 'bash', details), undefined);
  assert.equal(batch(last, true, 'bash'), undefined);
});

test('only identical, complete results of the same tool refer to an earlier result in the batch', () => {
  const log = text('x'.repeat(1024));
  for (const tool of ['bash', 'grep', 'find', 'ls']) {
    const guard = outputBudget(undefined, ui, 5);
    assert.equal(guard(log, false, 'read'), undefined);
    assert.equal(guard(log, false, tool), undefined);
    assert.equal(guard(text(log[0].text + ' '), false, tool), undefined);
    assert.equal(guard(log, true, tool), undefined);
    assert.deepEqual(guard(log, false, tool), text(`[Pion: same ${tool} output as tool result 2 in this batch.]`));
    assert.equal(outputBudget(undefined, ui, 2)(log, false, tool), undefined);
  }
  for (const tool of ['read', 'edit', 'write', 'subagent']) {
    const guard = outputBudget(undefined, ui, 2);
    assert.equal(guard(log, false, tool), undefined);
    assert.equal(guard(log, false, tool), undefined);
  }
});

test('short, failed, truncated and annotated results never become references', () => {
  const log = text('x'.repeat(1024));
  const guard = outputBudget(undefined, ui, 12);
  for (let i = 0; i < 2; i++) {
    assert.equal(guard(text('short'), false, 'bash'), undefined);
    assert.equal(guard(log, true, 'bash'), undefined);
    assert.equal(guard(log, false, 'bash', { truncation: { truncated: true } }), undefined);
    assert.equal(guard([...log, ...text('permission note')], false, 'bash'), undefined);
    assert.equal(guard(text(log[0].text + '\n[Pion: results truncated.]'), false, 'grep'), undefined);
  }
  assert.equal(guard(log, false, 'bash'), undefined);
  assert.equal(guard(log, false, 'grep'), undefined);
  const small = outputBudget({ contextWindow: 8192, tokens: 2972 }, ui, 2);
  assert.match(small(log, false, 'bash')?.[0].text ?? '', /trimmed/);
  assert.deepEqual(small(log, false, 'bash'), text('[text omitted]'));
});

test('charging only the reference leaves room for a later diagnostic', () => {
  const log = text('x'.repeat(1024));
  const guard = outputBudget({ contextWindow: 8192, tokens: 2742 }, ui, 3); // 330 tokens
  assert.equal(guard(log, false, 'bash'), undefined);
  assert.match(guard(log, false, 'bash')?.[0].text ?? '', /same bash output/);
  assert.equal(guard(text('CHECK_FAILURE\nCommand exited with code 1'), true, 'bash'), undefined);
});
