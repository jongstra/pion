import { readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// "Protect home content": commands may read the project, the user's tools and
// what the user grants, but not the user's own content. In the home folder
// that content is everything that is not hidden: documents, downloads, the
// desktop, other projects. Hidden entries are where tools and their settings
// live; the credential list (guard.mjs) covers the secrets among them.
//
// The denies are plain paths, listed when the sandbox (re)starts. No read
// exception is involved, so a secret-file deny inside a folder that stays
// readable keeps working. An entry created later is covered from the next
// refresh. Every path costs a little on each command (macOS: about 35 ms for
// 150 of them), so a folder is listed entry by entry only where something
// inside it has to stay readable.

/** Folders that are not hidden and that tools need. On macOS most of
 * ~/Library is the user's content (mail, messages, browser profiles, app
 * data); these parts of it are not. */
export const HOME_TOOL_FOLDERS = [
  '~/go', '~/sdk', '~/bin', '~/perl5', '~/R', '~/texmf', '~/Android', '~/snap',
  '~/miniconda3', '~/anaconda3', '~/miniforge3', '~/mambaforge', '~/micromamba',
  '~/Library/Caches', '~/Library/Developer', '~/Library/Python', '~/Library/pnpm',
  '~/Library/Android', '~/Library/Java', '~/Library/Fonts', '~/Library/R',
  '~/Library/Jupyter', '~/Library/texmf', '~/Library/texlive', '~/Library/org.swift.swiftpm',
];

/** The folders on PATH that lie in the home folder: tools, by the user's own
 * choice. A folder named `bin` stands for the installation around it (an SDK,
 * a language version), so the folder it lies in is kept, unless that one sits
 * directly in the home folder: `~/Projects/bin` must not open every project.
 * @param {string[]} entries real, absolute PATH entries @param {string} home real path
 * @returns {string[]} */
export function pathToolFolders(entries, home) {
  /** @type {Set<string>} */
  const folders = new Set();
  for (const entry of entries) {
    if (!entry.startsWith(home + '/')) continue;
    const around = dirname(entry);
    folders.add(basename(entry) === 'bin' && dirname(around) !== home && around !== home ? around : entry);
  }
  return [...folders];
}

const MAX_HOME_DENIES = 2000;

/** @param {string} dir @returns {{name: string, link: boolean}[]} */
function listEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).map(entry => ({ name: entry.name, link: entry.isSymbolicLink() }));
}

/**
 * The paths in the home folder that commands may not read.
 * @param {{ home: string, keep: string[], list?: (dir: string) => {name: string, link: boolean}[],
 *   limit?: number, onNotice?: (message: string) => void }} options
 *   `home` and `keep` are real, absolute paths. `keep` is what must stay
 *   readable: the project, grants, tool folders. A kept folder need not exist.
 * @returns {string[]}
 */
export function homeContentDenies({ home, keep, list = listEntries, limit = MAX_HOME_DENIES, onNotice = () => {} }) {
  const within = (/** @type {string} */ path, /** @type {string} */ root) => path === root || path.startsWith(root + '/');
  // The project is the home folder, or contains it: there is no content to tell apart.
  if (keep.some(root => within(home, root))) return [];
  /** @type {string[]} */
  const denies = [];
  let full = false;
  const walk = (/** @type {string} */ dir, /** @type {boolean} */ top) => {
    /** @type {{name: string, link: boolean}[]} */
    let entries;
    // A folder on the way to something kept that cannot be listed: its other
    // entries cannot be named, and denying it whole would hide what is kept.
    try { entries = list(dir); } catch { return; }
    for (const { name, link } of entries) {
      if (full) return;
      // Hidden, at the top: the user's tools and their settings.
      if (top && name.startsWith('.')) continue;
      // A link is judged where it points.
      if (link) continue;
      const path = join(dir, name);
      // A rule cannot name a `*`: it would be read as a wildcard and close
      // the neighbours it matches, the way to the project included.
      if (name.includes('*')) {
        onNotice(`Pion: ${path} stays readable for commands: a name with "*" in it cannot be written as a rule.`);
        continue;
      }
      if (keep.some(root => within(path, root))) continue;
      if (keep.some(root => within(root, path))) { walk(path, false); continue; }
      if (denies.length >= limit) {
        full = true;
        onNotice(`Pion: more than ${limit} entries in the home folder would have to be hidden; only the first ${limit} are. Start Pion from a folder with fewer neighbours, or grant less.`);
        return;
      }
      denies.push(path);
    }
  };
  walk(home, true);
  return denies;
}

/** The paths a shell command names in a form that can leave the project:
 * absolute, `~/…`, `$HOME/…`, or with `..`. Best effort, like the check of
 * URLs: it finds what is written, not what a program opens by itself.
 * @param {string} command @param {string} home @param {string} cwd
 * @returns {string[]} absolute paths, as written (links not followed) */
export function pathsInCommand(command, home, cwd) {
  /** @type {Set<string>} */
  const found = new Set();
  const named = /(?:^|[\s"'`=(,:])((?:~|\$HOME|\$\{HOME\}|\.\.)?\/[^\s"'`;|&<>()]*|\.\.(?=$|[\s"'`;|&<>()]))/g;
  for (const match of command.matchAll(named)) {
    found.add(resolve(cwd, match[1].replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home)));
  }
  return [...found];
}

/** The folder to ask a read grant for when a command names `path`: the path
 * itself when it is a folder or one of the hidden entries, else the folder it
 * lies in. Undefined when the path is readable.
 * @param {string} path a real, absolute path @param {string[]} denies from homeContentDenies
 * @param {(path: string) => boolean} isDirectory */
export function protectedTarget(path, denies, isDirectory) {
  const hidden = denies.find(denied => path === denied || path.startsWith(denied + '/'));
  if (!hidden) return undefined;
  if (path === hidden || isDirectory(path)) return path;
  return dirname(path);
}
