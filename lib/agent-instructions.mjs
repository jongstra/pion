// Keep the global agent instructions current without overwriting user edits.
// install.sh seeds ~/.pion/agent/AGENTS.md once; later installs replace it only
// when it is byte-for-byte a default Pion shipped before.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** SHA-256 of every templates/agent/AGENTS.md that install.sh has seeded.
 * When changing the template, add the outgoing version's hash here. */
export const PREVIOUS_DEFAULTS = new Set([
  '64631955791144ef97d1b2c1f6f95ecdf8d25a812aa4733e79881e9f5acabddb',
  '32f36f784d23df66eeccc62d4cf2de337372155f9117907b3db6e226f8b505f9',
  '6a74656ea1456a0f2306c839394a0f2f9528f692e02de770af0055eb505964b2',
  'cc97931a65494dc7b5f088b4c205806b2b67c935c7386ef864651114c9fea53a',
  '69149521fc7fa52c7cea3cbd56ac5adfb933a7506c9154c8260de71892cb032a',
]);

const hash = (/** @type {string | Buffer} */ data) => createHash('sha256').update(data).digest('hex');

/**
 * @param {string} installed path of the user's AGENTS.md
 * @param {string} template path of the shipped default
 * @returns {'seeded' | 'current' | 'updated' | 'customized'}
 */
export function refreshAgentInstructions(installed, template) {
  const next = readFileSync(template);
  if (!existsSync(installed)) { writeFileSync(installed, next); return 'seeded'; }
  const current = hash(readFileSync(installed));
  if (current === hash(next)) return 'current';
  if (!PREVIOUS_DEFAULTS.has(current)) return 'customized';
  writeFileSync(installed, next);
  return 'updated';
}

// Compare real paths: a symlinked launch path (macOS /tmp) must still run.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const [installed, template] = process.argv.slice(2);
  const outcome = refreshAgentInstructions(installed, template);
  const messages = {
    seeded: `    ${installed}`,
    current: `    ${installed} is up to date`,
    updated: `    ${installed} updated to the new default (it was an unchanged older default)`,
    customized: `    ${installed} has your own edits, leaving untouched.\n` +
      `      Compare with ${template} and merge anything you want by hand.`,
  };
  console.log(messages[outcome]);
}
