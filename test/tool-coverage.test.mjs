import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXCLUDED_TOOLS, GUARDED_TOOLS, REVIEW_TOOLS, SANDBOXED_TOOLS, WORK_TOOLS, WRITE_TOOLS } from '../lib/guard.mjs';
import { allToolNames } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js';

test('every pi tool has exactly one Pion verdict', () => {
  // Sorting arrays preserves duplicates, so a tool in two groups also fails.
  const classified = [...GUARDED_TOOLS, ...SANDBOXED_TOOLS, ...EXCLUDED_TOOLS];
  assert.deepEqual(classified.sort(), [...allToolNames].sort(),
    'Review new, stale or duplicate tool names in lib/guard.mjs before changing the pi pin.');
});

test('reviewers and workers get only their intended capabilities', () => {
  assert.deepEqual(REVIEW_TOOLS, ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(WRITE_TOOLS, ['edit', 'write']);
  assert.deepEqual(WORK_TOOLS, ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
  assert.deepEqual(EXCLUDED_TOOLS, ['powershell']);
});
