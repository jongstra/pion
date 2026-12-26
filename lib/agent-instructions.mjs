// Keep the global agent instructions current without overwriting user edits.
// ~/.pion/agent/AGENTS.md is copied once (seedConfig); later installs replace
// it only when it is byte-for-byte a default Pion shipped before.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

/** SHA-256 of every templates/agent/AGENTS.md that install.sh has seeded.
 * When changing the template, add the outgoing version's hash here. */
export const PREVIOUS_DEFAULTS = new Set([
  '2d32e0adfa49b4489be24ca1aff8eae2ee9e7658e0e47ee311892a921b1a26b2',
  '64631955791144ef97d1b2c1f6f95ecdf8d25a812aa4733e79881e9f5acabddb',
  '32f36f784d23df66eeccc62d4cf2de337372155f9117907b3db6e226f8b505f9',
  '6a74656ea1456a0f2306c839394a0f2f9528f692e02de770af0055eb505964b2',
  'cc97931a65494dc7b5f088b4c205806b2b67c935c7386ef864651114c9fea53a',
  '69149521fc7fa52c7cea3cbd56ac5adfb933a7506c9154c8260de71892cb032a',
  'c930a139d1eccdb81ebe7328a90f661762a8e46a0977288249dc5af698fc774a',
]);

const hash = (/** @type {string | Buffer} */ data) => createHash('sha256').update(data).digest('hex');

/**
 * @param {string} installed path of the user's AGENTS.md
 * @param {string} template path of the shipped default
 * @returns {'current' | 'updated' | 'customized'}
 */
export function refreshAgentInstructions(installed, template) {
  const next = readFileSync(template);
  const current = hash(readFileSync(installed));
  if (current === hash(next)) return 'current';
  if (!PREVIOUS_DEFAULTS.has(current)) return 'customized';
  writeFileSync(installed, next);
  return 'updated';
}
