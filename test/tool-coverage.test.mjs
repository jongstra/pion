import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXCLUDED_TOOLS, GUARDED_TOOLS, SANDBOXED_TOOLS } from '../lib/guard.mjs';
import { allToolNames } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js';

test('every pi tool has exactly one Pion verdict', () => {
  // Sorting arrays preserves duplicates, so a tool in two groups also fails.
  const classified = [...GUARDED_TOOLS, ...SANDBOXED_TOOLS, ...EXCLUDED_TOOLS];
  assert.deepEqual(classified.sort(), [...allToolNames].sort(),
    'Review new, stale or duplicate tool names in lib/guard.mjs before changing the pi pin.');
});
