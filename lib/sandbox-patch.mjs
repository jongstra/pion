// Narrow, reviewed patch for @anthropic-ai/sandbox-runtime 0.0.83.
// 1. ? and brackets in policy paths are literal characters (only * is a
//    wildcard): parser, "is this a pattern" check and static-prefix splits.
// 2. No built-in project-dotfile / .vscode / .idea / any-depth git denies:
//    Pion supplies explicit policy (lib/profiles.mjs, gitProtections), and the
//    built-in any-depth .git/hooks rule breaks git init/clone into subfolders.
// 3. macOS: no information about processes outside the sandbox, their
//    environment included, and no clone of a folder: one call copied it with
//    all that is closed in it. Without an explicit deny the kernel allows both.
// Remove this patch when upstream offers a supported equivalent.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const sandboxPatches = [
  {
    "file": "dist/sandbox/sandbox-utils.js",
    "edits": [
      [
        "    return (pathPattern.includes('*') ||\n        pathPattern.includes('?') ||\n        pathPattern.includes('[') ||\n        pathPattern.includes(']'));",
        "    return pathPattern.includes('*'); // Pion: ? and brackets are literal."
      ],
      [
        "const splitRe = getPlatform() === 'windows' ? /[*?]/ : /[*?[\\]]/;",
        "const splitRe = getPlatform() === 'windows' ? /[*?]/ : /[*]/; // Pion: ? and brackets are literal."
      ],
      [
        "const staticPrefix = normalizedPattern.split(/[*?[\\]]/)[0];",
        "const staticPrefix = normalizedPattern.split(/[*]/)[0]; // Pion: ? and brackets are literal."
      ]
    ],
    "originalHash": "67a127f5f165e221d6d62e574503ce864e51ecd485c8747d20a702241b9cfd8e",
    "patchedHash": "fdea952551a546883d2ee670d3fe1199fce146ed2dbe35291c8ab744ed941e0b"
  },
  {
    "file": "dist/sandbox/glob-pattern.js",
    "edits": [
      [
        "            case '?':\n",
        "            case 'Pion: ? is literal':\n"
      ],
      [
        "            case '[': {\n",
        "            case 'Pion: [ is literal': {\n"
      ]
    ],
    "originalHash": "ce368f52df1b6dc782cfe504a08ebf06af19594a98adaed388e0940367cb7010",
    "patchedHash": "0ce58f37d71c111aea0ec8c52f4e76a92d4ade0977248f8d11b72d148b550578"
  },
  {
    "file": "dist/sandbox/macos-sandbox-utils.js",
    "edits": [
      [
        "const staticPrefix = normalizedGlob.split(/[*?[\\]]/)[0];",
        "const staticPrefix = normalizedGlob.split(/[*]/)[0]; // Pion: ? and brackets are literal."
      ],
      [
        "        ...macGetMandatoryDenyEntries(allowGitConfig),\n",
        "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ],
      [
        "        '(allow process-info* (target same-sandbox))',\n",
        "        // Pion: without this rule of its own, macOS hands out the environment of any process of the user.\n        '(deny process-info*)',\n        '(allow process-info* (target same-sandbox))',\n        // Pion: nor does the default stop one call that clones a folder with all that is closed in it.\n        '(deny file-clone (vnode-type DIRECTORY))',\n"
      ]
    ],
    "originalHash": "7f297d6acb08a44adc9198876a38ce49ffa59e3a7aa09692933b3e008b446a32",
    "patchedHash": "cf08ef363129c9db39f1e43f48ac8557621e70439b9f1a9af82b125d3fd72301"
  },
  {
    "file": "dist/sandbox/linux-sandbox-utils.js",
    "edits": [
      [
        "            ...(await linuxGetMandatoryDenyPaths(ripgrepConfig, mandatoryDenySearchDepth, allowGitConfig, abortSignal)),\n",
        "            // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ]
    ],
    "originalHash": "3880ba176ec09e5fdda364b1135fbccd291df5dcd9dd1c3c70da02e15f4f6621",
    "patchedHash": "9bfca607ee8073460ebbf0947b078a175e1a64f53015b76587a16c19dffa4192"
  },
  {
    "file": "dist/sandbox/sandbox-manager.js",
    "edits": [
      [
        "                    : linuxGetCwdMandatoryDenyPaths(getAllowGitConfig())),",
        "                    : []), // Pion supplies explicit deny paths; no generic project-dotfile rules."
      ]
    ],
    "originalHash": "fb7a24e0f531ca594553568e4bed7765e16d10088103fc8698b4775932246c70",
    "patchedHash": "c1b062799f1b231117c825bc15b6667ef068f5ad8c95dad1524f146e580e8af2"
  }
];
const hash = (/** @type {string} */ source) => createHash('sha256').update(source).digest('hex');

/** Verify on startup; apply during npm install. Validate all files before changing any.
 * @param {{root?: string, apply?: boolean}} options */
export function checkSandboxPatch(options = {}) {
  const directory = join(options.root ?? root, 'node_modules/@anthropic-ai/sandbox-runtime');
  const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  if (pkg.version !== '0.0.83') throw new Error('Pion: review the sandbox policy patch before changing the runtime pin.');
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

// Compare real paths: a symlinked launch path (macOS /tmp) must still run.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  checkSandboxPatch({ apply: !process.argv.includes('--check') });
  console.log('Pion sandbox policy patch verified');
}
