// Narrow, reviewed patch for @carderne/sandbox-runtime 0.0.72.
// Only automatic project-dotfile denies are removed; explicit policy is untouched.
// Remove this patch when upstream offers a supported equivalent.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const patches = [
  {
    "file": "dist/sandbox/linux-sandbox-utils.js",
    "before": "        ...(await linuxGetMandatoryDenyPaths(ripgrepConfig, mandatoryDenySearchDepth, abortSignal)),\n",
    "after": "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n",
    "originalHash": "690531686a71b9748a6087c25f7c3f9f86b3ef54906bfb80837d14bc4db9b929",
    "patchedHash": "70f416cab42649d61cdcf5fa348821f4bd468d48b4309471acd2ac911f182368"
  },
  {
    "file": "dist/sandbox/macos-sandbox-utils.js",
    "before": "        ...macGetMandatoryDenyPatterns(),\n",
    "after": "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n",
    "originalHash": "769e4cda044646bb9f773dafb65094864375aca97a960ff5830b421bbd53cc12",
    "patchedHash": "1fd5a022d6f8193072128feb2aa12d7b903560d578739c13dfd3bdacc622f672"
  }
];
const hash = (/** @type {string} */ source) => createHash('sha256').update(source).digest('hex');

/** Verify on startup; apply during npm install. Validate all files before changing any.
 * @param {{root?: string, apply?: boolean}} options */
export function checkSandboxPatch(options = {}) {
  const directory = join(options.root ?? root, 'node_modules/@carderne/sandbox-runtime');
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.version !== '0.0.72') throw new Error('Pion: review the sandbox policy patch before changing the runtime pin.');
  const updates = patches.map(patch => {
    const path = join(directory, patch.file);
    const source = readFileSync(path, 'utf8');
    if (hash(source) === patch.patchedHash) return null;
    if (hash(source) !== patch.originalHash) throw new Error(`Pion: unexpected sandbox source in ${patch.file}; review the policy patch.`);
    if (!options.apply) throw new Error('Pion: sandbox policy patch missing. Run npm ci without --ignore-scripts, or reinstall Pion.');
    const updated = source.replace(patch.before, patch.after);
    if (hash(updated) !== patch.patchedHash) throw new Error('Pion: sandbox patch verification failed.');
    return { path, updated };
  });
  for (const update of updates) if (update) writeFileSync(update.path, update.updated);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkSandboxPatch({ apply: !process.argv.includes('--check') });
  console.log('Pion sandbox policy patch verified');
}
