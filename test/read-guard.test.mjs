import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampMaxTokensToContext } from '../node_modules/@earendil-works/pi-ai/dist/api/simple-options.js';
import { estimateTextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';
import { normalizeContext } from '../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import { budgetedExcerpt, outputBudget, readBudget } from '../lib/read-guard.mjs';

const ui = { notify() {} };
const text = (/** @type {string} */ text) => [{ type: /** @type {const} */ ('text'), text }];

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
