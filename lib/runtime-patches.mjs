// Pion modifications to @anthropic-ai/sandbox-runtime 0.0.84 (Apache-2.0, see NOTICE).
// 1. ? and brackets in policy paths are literal characters (only * is a
//    wildcard): parser, "is this a pattern" check, sample paths and static-prefix splits.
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
const sandboxFiles = [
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
    "installedHash": "fdea952551a546883d2ee670d3fe1199fce146ed2dbe35291c8ab744ed941e0b"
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
    "installedHash": "0ce58f37d71c111aea0ec8c52f4e76a92d4ade0977248f8d11b72d148b550578"
  },
  {
    "file": "dist/sandbox/macos-sandbox-utils.js",
    "edits": [
      [
        String.raw`entry.path.slice(anchor.length).replace(/\[[^\]]*\]|[*?]+/g, 'x')`,
        String.raw`entry.path.slice(anchor.length).replace(/\*+/g, 'x') /* Pion: sample only wildcards */`
      ],
      [
        "const staticPrefix = normalizedGlob.split(/[*?[\\]]/)[0];",
        "const staticPrefix = normalizedGlob.split(/[*]/)[0]; // Pion: ? and brackets are literal."
      ],
      [
        "        ...(config.allowByDefault\n            ? []\n            : macGetMandatoryDenyEntries(allowGitConfig)),\n",
        "        // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ],
      [
        "        '(allow process-info* (target same-sandbox))',\n",
        "        // Pion: without this rule of its own, macOS hands out the environment of any process of the user.\n        '(deny process-info*)',\n        '(allow process-info* (target same-sandbox))',\n        // Pion: nor does the default stop one call that clones a folder with all that is closed in it.\n        '(deny file-clone (vnode-type DIRECTORY))',\n"
      ]
    ],
    "originalHash": "a2f50e5f13629e88e96ce3dac36187ed03dbfa9d29c9cd434aaadc6f83b68032",
    "installedHash": "71a81414ade953f12ba0c6823c51b95e187275ba7b2f3b473bb0b84a39fa9a7c"
  },
  {
    "file": "dist/sandbox/linux-sandbox-utils.js",
    "edits": [
      [
        "            ...(writeConfig.allowByDefault\n                ? []\n                : await linuxGetMandatoryDenyPaths(ripgrepConfig, mandatoryDenySearchDepth, allowGitConfig, abortSignal)),\n",
        "            // Pion supplies explicit deny paths; no generic project-dotfile rules.\n"
      ]
    ],
    "originalHash": "2dcda586370c798072bc3b8d4b0880c9a29ab120dfc0b272a5bfa876c4b7b4d5",
    "installedHash": "27d50edc6f31a05d5e643620c9a115c361864a6c9e6cb9d2a6dae807e12fb7e8"
  },
  // No edit needed. The built-in Linux denies here only feed the optional log monitor.
  {
    "file": "dist/sandbox/sandbox-manager.js",
    "edits": [],
    "installedHash": "c7a5833b7f8d6bfbc19a22e7732e478483a46c3cf280d272e767e5b27a94494a"
  }
];

// The installed pi and Pion commands share the modular CLI. Only Pion
// sets this flag on the class, so plain pi keeps its original hint.
const piFiles = [{
  file: 'dist/modes/interactive/interactive-mode.js',
  originalHash: '8122e534ea881666df0c9f4451fb9c5bf65c7455f5c4ec6b0fe3c937fcbd100a',
  installedHash: '2ef563c45bc58519368b677f588e17454e546849ef8a4b48fbe5716c7d58df86',
  edits: [[
    '    return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");',
    String.raw`    if (!InteractiveMode.pionLauncher)
        return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");
    if (!getResumeArgs(sessionManager))
        return undefined;
    // Pion: resume the exact transcript through the launcher, even after switching projects.
    const args = [...InteractiveMode.pionLauncher, "--session", path.resolve(sessionManager.getSessionFile())];
    if (args.some(arg => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg)))
        return undefined;
    return args.map(quoteIfNeeded).join(" ");`,
  ]],
}];

export const runtimePatches = [
  { name: '@anthropic-ai/sandbox-runtime', version: '0.0.84', files: sandboxFiles },
  { name: '@earendil-works/pi-coding-agent', version: '1.11.0', files: piFiles },
];
const hash = (/** @type {string} */ source) => createHash('sha256').update(source).digest('hex');

/** Verify on startup; apply during npm install. Validate all files before changing any.
 * @param {{root?: string, apply?: boolean}} options */
export function checkRuntimePatches(options = {}) {
  const updates = [];
  for (const { name, version, files } of runtimePatches) {
    const directory = join(options.root ?? root, 'node_modules', name);
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    if (pkg.version !== version) throw new Error(`Pion: review the patch before changing the ${name} runtime pin.`);
    for (const patch of files) {
      const path = join(directory, patch.file);
      const source = readFileSync(path, 'utf8');
      const digest = hash(source);
      if (digest === patch.installedHash) continue;
      if (digest !== patch.originalHash) throw new Error(`Pion: unexpected source in ${name}/${patch.file}; review the patch.`);
      if (!options.apply) throw new Error(`Pion: ${name} patch missing. Run npm ci without --ignore-scripts, or reinstall Pion.`);
      const updated = patch.edits.reduce((text, [before, after]) => text.replaceAll(before, () => after), source);
      if (hash(updated) !== patch.installedHash) throw new Error(`Pion: patch verification failed for ${name}/${patch.file}.`);
      updates.push({ path, updated });
    }
  }
  for (const { path, updated } of updates) writeFileSync(path, updated);
}

// Compare real paths: a symlinked launch path (macOS /tmp) must still run.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  checkRuntimePatches({ apply: !process.argv.includes('--check') });
  console.log('Pion runtime patches verified');
}
