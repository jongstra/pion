import assert from 'node:assert/strict';
import test from 'node:test';
import { review } from '../lib/git-review.mjs';

const head = 'a'.repeat(40), old = 'b'.repeat(40);
const target = { host: 'github.com', path: 'example/demo', branch: 'main', head, old, repo: 'test', url: 'test' };
/** @type {import('../lib/git-remote.mjs').Review} */
const push = {
  action: 'push', target, commits: [head + ' remove draft', 'c'.repeat(40) + ' add draft\u202e\u001b'],
  async commit(id, patch) {
    assert.equal(id, 'c'.repeat(40));
    return patch ? '+early text\n+Allow once\n' : 'A\tdraft\n';
  },
  async diff() { return ''; },
};

/** @param {string[]} answers */
function dialog(answers) {
  /** @type {{title: string, choices: string[]}[]} */
  const calls = [];
  const ctx = /** @type {import('@earendil-works/pi-coding-agent').ExtensionContext} */ (/** @type {unknown} */ ({
    ui: {
      /** @param {string} title @param {string[]} choices */
      async select(title, choices) {
        calls.push({ title, choices });
        const answer = answers.shift();
        if (answer) assert.ok(choices.includes(answer), answer);
        return answer;
      },
    },
  }));
  return { calls, ctx };
}

test('push review separates commits and endpoint changes and never turns repository text into a button', async () => {
  const { ctx, calls } = dialog(['Review net diff', 'Back to approval', 'Review commits', 'Commit 2 · cccccccccccc',
    'Show commit diff', 'Back to commits', 'Back to approval', 'Cancel']);
  assert.equal(await review(ctx, push, AbortSignal.timeout(2000)), 'cancel');
  assert.equal(calls[0].choices[0], 'Cancel');
  assert.match(calls[0].title, /example\/demo.*origin\/main/);
  assert.match(calls[1].title, /No net changes.*earlier changes/);
  assert.match(calls[3].title, /add draft\\u\{202e\}\\u\{1b\}/);
  assert.match(calls[4].title, /Changed paths.*draft/s);
  assert.match(calls[5].title, /\+early text\n│ \+Allow once/);
  for (const { choices } of calls) assert.doesNotMatch(choices.join('\n'), /draft|early text|[\u001b\u202e]/);
  assert.match(calls[7].choices.at(-1) ?? '', /this branch in this chat/);
});

test('no remembered approvals for fetch or branch creation, and cancellation never accepts', async () => {
  const signal = AbortSignal.timeout(2000);
  const a = dialog(['Allow once']);
  assert.equal(await review(a.ctx, { ...push, action: 'fetch' }, signal), 'once');
  assert.deepEqual(a.calls[0].choices, ['Cancel', 'Allow once']);
  const b = dialog([]);
  assert.equal(await review(b.ctx, { ...push, target: { ...target, old: '' } }, signal), 'cancel');
  assert.equal(b.calls[0].choices.at(-1), 'Allow once');
  const c = dialog(['Review net diff', 'Back to approval']);
  assert.equal(await review(c.ctx, { ...push, diff: async () => { throw new Error('test'); } }, signal), 'cancel');
  assert.match(c.calls[1].title, /too large/);
  assert.equal(await review(a.ctx, push, AbortSignal.abort()), 'cancel');
});
