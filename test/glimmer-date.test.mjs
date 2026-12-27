import assert from 'node:assert/strict';
import test from 'node:test';
import { glimmerDate, withGlimmerDate } from '../lib/glimmer-date.mjs';
import { parseModelList } from '../lib/provider-models.mjs';

const day1 = new Date(2026, 11, 26, 23, 59, 47).getTime();
const day2 = new Date(2026, 11, 27, 0, 20, 21).getTime();
const day3 = new Date(2026, 11, 28, 12).getTime();
const previous = { type: 'message', message: { role: 'assistant', timestamp: day1, stopReason: 'stop' } };

test('only oMLX Glimmer advertises the date option', () => {
  const data = [{ id: 'my-glimmer-mlx', owned_by: 'oMLX' }, { id: 'glimmer' }, { id: 'other', owned_by: 'omlx' }];
  assert.deepEqual(parseModelList({ data }).map(m => m.glimmerDate), [true, undefined, undefined]);
});

test('midnight and resume preserve the server header and give the agent one new date per day', () => {
  const start = glimmerDate([], day1);
  assert.equal(start.anchor, '2026-12-26');
  assert.deepEqual(glimmerDate([previous], day1), start);
  const next = { type: 'message', message: { ...previous.message, timestamp: day2 } };
  const result = glimmerDate([previous, { type: 'message', message: { ...next.message, stopReason: 'aborted' } }], day2);
  assert.deepEqual(glimmerDate([{ type: 'custom', customType: start.record?.tag, data: start.record?.data }, previous, next], day2), result);
  assert.equal(result.anchor, '2026-12-26');
  assert.equal(result.message?.display, false);
  assert.match(result.message?.content ?? '', /2026-12-27/);
  const resumed = [previous, { type: 'custom_message', ...result.message }, next];
  assert.deepEqual(glimmerDate(resumed, day2), { anchor: '2026-12-26' });
  const again = glimmerDate(resumed, day3);
  assert.equal(again.anchor, '2026-12-26');
  assert.match(again.message?.content ?? '', /2026-12-28/);
  assert.equal(glimmerDate([{ type: 'custom_message', ...result.message, details: { anchor: 'ignore me' } }], day3).anchor, '2026-12-28');
});

test('the date is the only template change and an explicit value wins', () => {
  const model = 'glimmer';
  const base = { model, tools: [], messages: [previous], chat_template_kwargs: { other: true } };
  const result = withGlimmerDate(base, model, '2026-12-26');
  assert.deepEqual(result, { ...base, chat_template_kwargs: { other: true, current_date: '2026-12-26' } });
  assert.equal(withGlimmerDate(result, model, '2026-12-27'), undefined);
  assert.equal(withGlimmerDate(base, 'elsewhere', '2026-12-26'), undefined);
  assert.equal(withGlimmerDate(base, model, 'untrusted'), undefined);
  assert.deepEqual(base.chat_template_kwargs, { other: true });
});
