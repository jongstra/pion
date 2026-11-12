// Narrow, reviewed patch for @carderne/sandbox-runtime 0.0.79.
// Treats ? and brackets in policy paths literally and cleans Linux mount points
// children-first. (0.0.79 dropped the automatic project-dotfile denies upstream,
// which earlier pins removed here.)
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
        "    for (const mountPoint of bwrapMountPoints) {",
        "    // Pion: overlapping commands can create children of an earlier mount point.\n    for (const mountPoint of [...bwrapMountPoints].sort((a, b) => b.length - a.length)) {"
      ]
    ],
    "originalHash": "697d670d52b76d1234102230642d3c96ccbf61072b5995abd61c10e91dd4746f",
    "patchedHash": "45e2ad9e695d7e37774151dd43cad20db4fea1af5acc684264207987b3a7cd9f"
  },
  {
    "file": "dist/sandbox/macos-sandbox-utils.js",
    "edits": [
      [
        "/[*?[\\]]/",
        "/[*]/"
      ]
    ],
    "originalHash": "840b3bf131f995bfa7c38b86a5891044194f515bfebc4a6bae7717511cce1975",
    "patchedHash": "ee29bba9a384891e0486ed4778070f0867a8420273e14ecaa939ba1539621c0c"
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
    "originalHash": "4a6826399ab1b20dd02bba0af3843ff64ae0e6ebefd9f928e6ce3f7a85284387",
    "patchedHash": "fb57458e62928501ff8b9613bfc7c0ea77e56425a92f0739d3fc1754e9421eed"
  }
];
const hash = (/** @type {string} */ source) => createHash('sha256').update(source).digest('hex');

/** Verify on startup; apply during npm install. Validate all files before changing any.
 * @param {{root?: string, apply?: boolean}} options */
export function checkSandboxPatch(options = {}) {
  const directory = join(options.root ?? root, 'node_modules/@carderne/sandbox-runtime');
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.version !== '0.0.79') throw new Error('Pion: review the sandbox policy patch before changing the runtime pin.');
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
