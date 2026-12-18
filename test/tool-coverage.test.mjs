import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXCLUDED_TOOLS, FORWARD_LISTED, GUARDED_TOOLS, SANDBOXED_TOOLS } from '../lib/guard.mjs';
import { allToolNames } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/index.js';

test('every pi tool has exactly one Pion verdict, including anticipated tools', () => {
  for (const name of allToolNames) {
    assert.ok(!FORWARD_LISTED.includes(name), `pi now ships "${name}". Remove it from FORWARD_LISTED.`);
  }
  // Sorting arrays preserves duplicates, so a tool in two groups also fails.
  const classified = [...GUARDED_TOOLS, ...SANDBOXED_TOOLS, ...EXCLUDED_TOOLS];
  assert.deepEqual(classified.sort(), [...allToolNames, ...FORWARD_LISTED].sort(),
    'Review new, stale or duplicate tool names in lib/guard.mjs before changing the pi pin.');
});
