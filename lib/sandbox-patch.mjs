// Narrow, reviewed patch for @carderne/sandbox-runtime 0.0.72.
// Removes generic project-dotfile denies and treats ? and brackets literally.
// Remove this patch when upstream offers a supported equivalent.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const sandboxPatches = [
  {
    "file": "dist/sandbox/linux-sandbox-utils.js",
    "edits": [
      [
        "        ...(await linuxGetMandatoryDenyPaths(ripgrepConfig, mandatoryDenySearchDepth, abortSignal)),\n",
        "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ],
      [
        "    for (const mountPoint of bwrapMountPoints) {",
        "    // Pion: overlapping commands can create children of an earlier mount point.\n    for (const mountPoint of [...bwrapMountPoints].sort((a, b) => b.length - a.length)) {"
      ]
    ],
    "originalHash": "690531686a71b9748a6087c25f7c3f9f86b3ef54906bfb80837d14bc4db9b929",
    "patchedHash": "225fa47662b6e15c09c03a629e27cabe53fc291343943d5f2bece2cff3ccf2a5"
  },
  {
    "file": "dist/sandbox/macos-sandbox-utils.js",
    "edits": [
      [
        "        ...macGetMandatoryDenyPatterns(),\n",
        "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ],
      [
        "/[*?[\\]]/",
        "/[*]/"
      ]
    ],
    "originalHash": "769e4cda044646bb9f773dafb65094864375aca97a960ff5830b421bbd53cc12",
    "patchedHash": "5f37c8b16474b5082ba67b3b0683c1b3e4bf64c14dc613fab7d649a124aaf40e"
  },
  {
    "file": "dist/sandbox/sandbox-utils.js",
    "edits": [
      [
        "    return (pathPattern.includes('*') ||\n        pathPattern.includes('?') ||\n        pathPattern.includes('[') ||\n        pathPattern.includes(']'));",
        "    return pathPattern.includes('*'); // Pion: ? and brackets are literal."
      ],
      [
        " * - ? matches any single character except / (e.g., file?.txt matches file1.txt)\n * - [abc] matches any character in the set (e.g., file[0-9].txt matches file3.txt)",
        " * - Pion: ? and brackets are literal characters, including alongside * or **."
      ],
      [
        "            // Escape regex special characters (except glob chars * ? [ ])\n            .replace(/[.^$+{}()|\\\\]/g, '\\\\$&')\n            // Escape unclosed brackets (no matching ])\n            .replace(/\\[([^\\]]*?)$/g, '\\\\[$1')",
        "            // Pion: escape every regex metacharacter except the wildcard *.\n            .replace(/[.+?^${}()|[\\]\\\\]/g, '\\\\$&')"
      ],
      [
        "            .replace(/\\*/g, '[^/]*') // * matches anything except /\n            .replace(/\\?/g, '[^/]') // ? matches single character except /\n",
        "            .replace(/\\*/g, '[^/]*') // * matches anything except /\n"
      ],
      [
        "/[*?[\\]]/",
        "/[*]/"
      ]
    ],
    "originalHash": "593361702f2a0c7f981f12485bedadecb60c0eaa4a52e6bf31ef22fabfb53fd4",
    "patchedHash": "0f2c711c2f2d24e174e69b276da63d468d4805c6c4f1a8032b8d3cec314b80bb"
  }
];
const hash = (/** @type {string} */ source) => createHash('sha256').update(source).digest('hex');

/** Verify on startup; apply during npm install. Validate all files before changing any.
 * @param {{root?: string, apply?: boolean}} options */
export function checkSandboxPatch(options = {}) {
  const directory = join(options.root ?? root, 'node_modules/@carderne/sandbox-runtime');
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.version !== '0.0.72') throw new Error('Pion: review the sandbox policy patch before changing the runtime pin.');
  const updates = sandboxPatches.map(patch => {
    const path = join(directory, patch.file);
    const source = readFileSync(path, 'utf8');
    if (hash(source) === patch.patchedHash) return null;
    if (hash(source) !== patch.originalHash) throw new Error(`Pion: unexpected sandbox source in ${patch.file}; review the policy patch.`);
    if (!options.apply) throw new Error('Pion: sandbox policy patch missing. Run npm ci without --ignore-scripts, or reinstall Pion.');
    const updated = patch.edits.reduce((text, [before, after]) => text.replaceAll(before, () => after), source);
    if (hash(updated) !== patch.patchedHash) throw new Error('Pion: sandbox patch verification failed.');
    return { path, updated };
  });
  for (const update of updates) if (update) writeFileSync(update.path, update.updated);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkSandboxPatch({ apply: !process.argv.includes('--check') });
  console.log('Pion sandbox policy patch verified');
}
