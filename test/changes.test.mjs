// @ts-nocheck -- real extension commands with a fake sandbox and session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { commandFixture } from './command-fixture.mjs';

const { cwd, docs, ctx, run, loaded, extension, skip } = await commandFixture('closed');
const { changeSummary } = await import('../lib/changes.mjs');

test('a session outside Git can review file tools and respects revoked grants', { skip }, async () => {
  const entries = [];
  loaded.runtime.getActiveTools = () => ['read', 'edit', 'write'];
  loaded.runtime.appendEntry = (customType, data) => entries.push({ type: 'custom', customType, data });
  ctx.mode = 'tui';
  ctx.sessionManager = { getSessionId: () => 'notes', getEntries: () => entries };
  ctx.ui.select = async (_title, choices) => choices.find(choice => choice === 'Allow for this session');
  await run('allow', 'write "' + docs + '"');
  const path = join(docs, 'notes.txt');
  for (const type of ['tool_call', 'tool_result']) {
    for (const handler of extension.handlers.get(type)) {
      const result = await handler({ toolName: 'write', input: { path }, content: [], isError: false }, ctx);
      assert.ok(!result?.block, result?.reason);
    }
  }
  assert.match(await run('changes'), /Git status unavailable.*Pion wrote or edited.*notes.txt/s);
  assert.match(await run('revoke', 'write "' + docs + '"'), /Removed write/);
  const hidden = await run('changes');
  assert.match(hidden, /hidden/);
  assert.doesNotMatch(hidden, /notes.txt/);
  assert.match(await run('changes', path), /Read access is required/);
  assert.equal(entries.length, 2);
});

test('older sessions cannot silently start a new baseline partway through work', { skip }, async () => {
  let recorded = false;
  loaded.runtime.appendEntry = () => { recorded = true; };
  const entries = [{ type: 'message', message: { role: 'toolResult', toolName: 'bash' } }];
  ctx.mode = 'tui';
  ctx.sessionManager = { getSessionId: () => 'legacy', getEntries: () => entries };
  for (const handler of extension.handlers.get('tool_call')) {
    const result = await handler({ toolName: 'edit', input: { path: 'example' } }, ctx);
    assert.ok(!result?.block, result?.reason);
  }
  assert.match(await run('changes'), /No file changes to show/);
  assert.ok(!recorded, 'no new snapshot in an old session');
});

test('summaries separate recorded files from current status and abandon stale baselines', () => {
  const files = new Map([['index', 'M '], ['mixed', 'MM'], ['merge', 'UU'], ['new', '??']]);
  const touched = new Set([join(cwd, 'reverted'), join(cwd, 'mixed')]);
  const summary = changeSummary(cwd, touched, { head: 'old', dirty: [] }, { head: 'new', files }, () => true);
  assert.match(summary, /HEAD changed/);
  assert.match(summary, /reverted · no listed change/);
  assert.match(summary, /mixed · modified · partly staged/);
  assert.match(summary, /index · modified · staged/);
  assert.match(summary, /merge · conflict/);
  assert.match(summary, /new · untracked/);
  assert.doesNotMatch(summary, /pre-existing|before work began/);
});
