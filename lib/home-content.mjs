import { readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isWithin } from './paths.mjs';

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
  '~/google-cloud-sdk', '~/flutter', '~/miniconda3', '~/anaconda3', '~/miniforge3', '~/mambaforge', '~/micromamba',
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
    if (entry === home || !isWithin(entry, home)) continue;
    const around = dirname(entry);
    folders.add(basename(entry) === 'bin' && dirname(around) !== home && around !== home ? around : entry);
  }
  return [...folders];
}

/** The user's own links that tools follow: dotfiles kept in another folder
 * (`~/.gitconfig -> ~/dotfiles/gitconfig`, `~/.config/git -> …`) and tools
 * linked into a folder on PATH. What they point to stays readable: git, for
 * one, refuses every command when its linked config cannot be read. The target
 * itself, never the folder around it.
 * @param {{ home: string, path: string[], list?: (dir: string) => {name: string, link: boolean}[] }} options
 *   `path`: folders on PATH, without any that a command may write in
 * @returns {string[]} the links, as they are called */
export function linkedTools({ home, path, list = listEntries }) {
  const links = (/** @type {string} */ dir, /** @type {boolean} */ hiddenOnly) => {
    try { return list(dir).filter(({ name, link }) => link && (!hiddenOnly || name.startsWith('.'))).map(({ name }) => join(dir, name)); }
    catch { return []; }
  };
  return [...links(home, true), ...[join(home, '.config'), join(home, '.config', 'git'), ...path].flatMap(dir => links(dir, false))];
}

/** Variables that name a tool's folder and that commands get (sandbox-exec.mjs). */
export const TOOL_VARIABLES = ['VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME', 'SDKROOT', 'DEVELOPER_DIR'];

/** Where deleted content goes, among the hidden entries. */
export const TRASH_FOLDERS = ['~/.Trash', '~/.local/share/Trash'];

const MAX_HOME_DENIES = 2000;
/** With groupDenies the number of entries no longer sets the time per command. */
export const MAX_GROUPED_DENIES = 20000;

// A rule cannot name a `*`: it would be read as a wildcard and close the
// neighbours it matches, the way to the project included. Nor a name that is
// not valid text (Linux), which arrives here as something else.
const NOT_IN_A_RULE = /[*\ufffd]/;
/** The same on macOS, where a sandbox profile cannot spell most control characters either. */
export const NOT_IN_A_PROFILE = /[*\ufffd\x01-\x08\x0b\x0c\x0e-\x1f]/;

/** @param {string} dir @returns {{name: string, link: boolean}[]} */
function listEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).map(entry => ({ name: entry.name, link: entry.isSymbolicLink() }));
}

/** Share one successful home listing between the steps of one rules evaluation.
 * Don't retain PATH listings, resolved paths or failures.
 * @param {string} home @param {typeof listEntries} [list] @returns {typeof listEntries} */
export function homeListing(home, list = listEntries) {
  /** @type {ReturnType<typeof listEntries> | undefined} */
  let entries;
  return dir => dir === home ? (entries ??= list(dir)) : list(dir);
}

/** Whether a root includes the whole home, even when it has no other entries.
 * @param {string} home @param {string[]} roots */
export const coversHome = (home, roots) => roots.some(root => isWithin(home, root));

/**
 * The paths in the home folder that commands may not read.
 * @param {{ home: string, keep: string[], list?: (dir: string) => {name: string, link: boolean}[],
 *   also?: string[], alsoKeep?: string[], limit?: number, unwritable?: RegExp, onNotice?: import('./display.mjs').Notice }} options
 *   `home`, `keep` and `also` are real, absolute paths. `keep` is what must stay
 *   readable: the project, grants, tool folders. A kept folder need not exist.
 *   `also` is closed besides what lies in the home folder unhidden, except `alsoKeep`.
 * @returns {string[]}
 */
export function homeContentDenies({ home, keep, list = listEntries, also = [], alsoKeep = keep, limit = MAX_HOME_DENIES, unwritable = NOT_IN_A_RULE, onNotice = () => {} }) {
  // A container that has no home folder: everything there is the system.
  if (home === '/') { onNotice('Pion: the home folder is /, so Pion does not hide files of yours from commands.', true); return []; }
  if (coversHome(home, keep)) return [];
  /** @type {string[]} */
  const denies = [];
  let full = false;
  const walk = (/** @type {string} */ dir, /** @type {boolean} */ top, kept = keep) => {
    /** @type {{name: string, link: boolean}[]} */
    let entries;
    try { entries = list(dir); }
    catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'ENOENT') return;
      // A folder on the way to something kept that the user may not list: its
      // other entries cannot be named, and denying it whole would hide what is kept.
      if (!top && (code === 'EACCES' || code === 'EPERM')) { onNotice(`Pion: ${dir} cannot be listed, so what else is in it stays readable for commands.`, true); return; }
      throw new Error(`${dir} cannot be listed (${code}), so Pion cannot hide what is in it from commands.`);
    }
    for (const { name, link } of entries) {
      if (full) return;
      // Hidden, at the top: the user's tools and their settings.
      if (top && name.startsWith('.')) continue;
      // A link is judged where it points.
      if (link) continue;
      close(join(dir, name), name, kept);
    }
  };
  const close = (/** @type {string} */ path, name = '', kept = keep) => {
    if (kept.some(root => isWithin(path, root))) return;
    if (unwritable.test(name)) {
      onNotice(`Pion: ${path} stays readable for commands: a name with "*" or a control character in it cannot be written as a rule.`, true);
      return;
    }
    if (kept.some(root => isWithin(root, path))) return walk(path, false, kept);
    if (denies.length >= limit) {
      full = true;
      onNotice(`Pion: more than ${limit} entries in the home folder would have to be hidden; only the first ${limit} are. Start Pion from a folder with fewer neighbours, or grant less.`, true);
      return;
    }
    denies.push(path);
  };
  // Reserve space for explicit entries such as Trash even near the rule limit.
  for (const path of also) if (!full) close(path, '', alsoKeep);
  if (!full) walk(home, true);
  return denies;
}

/** @param {Map<string, string[]>} lists @param {string} key @param {string} value */
const add = (lists, key, value) => { const list = lists.get(key); if (list) list.push(value); else lists.set(key, [value]); };

/** The same denies in fewer rules, for macOS, where the time to start a command
 * grows with the square of the number of rules (1,900 neighbours of a project:
 * ten seconds per command). Entries of one folder that share a beginning no
 * other entry there has become one rule, `~/Projects/a*`. Such a rule also
 * closes what appears under that beginning later. Never on Linux: there every
 * wildcard is searched for on disk at each command.
 * @param {string[]} denies from homeContentDenies @param {string[]} keep real paths that stay readable
 * @param {(dir: string) => {name: string, link: boolean}[]} [list] @returns {string[]} */
export function groupDenies(denies, keep, list = listEntries) {
  /** @type {Map<string, string[]>} */
  const folders = new Map();
  for (const path of denies) add(folders, dirname(path), basename(path));
  /** @type {string[]} */
  const rules = [];
  for (const [dir, names] of folders) {
    const closed = new Set(names);
    // What a shared rule must not touch: the other entries on disk, and the
    // way to everything kept, which need not exist yet.
    /** @type {string[]} */
    let others;
    try { others = list(dir).map(entry => entry.name).filter(name => !closed.has(name)); }
    catch { rules.push(...names.map(name => join(dir, name))); continue; }
    for (const path of keep) if (path !== dir && isWithin(path, dir)) others.push(relative(dir, path).split('/')[0]);
    const open = others.map(name => name.normalize('NFD').toLowerCase());
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    for (const name of names) {
      let length = 1;
      while (length <= name.length) {
        const candidate = name.slice(0, length).normalize('NFD').toLowerCase();
        if (!open.some(other => other.startsWith(candidate))) break;
        length++;
      }
      // Never half a character, nor one that a letter could be made of.
      while (length < name.length && /^[\p{M}\ud800-\udfff\u200d]/u.test(name.slice(length))) length++;
      const start = length <= name.length && !/[\x00-\x1f\x7f]/.test(name.slice(0, length)) ? name.slice(0, length) : '';
      add(groups, start, name);
    }
    for (const [start, group] of groups) {
      rules.push(...(start && group.length > 1 ? [join(dir, start + '*')] : group.map(name => join(dir, name))));
    }
  }
  return rules;
}

/** The paths a shell command names in a form that can leave the project:
 * absolute, `~/…`, `$HOME/…`, or with `..`. Best effort, like the check of
 * URLs: it finds what is written, not what a program opens by itself.
 * @param {string} command @param {string} home @param {string} cwd
 * @returns {string[]} absolute paths, as written (links not followed) */
export function pathsInCommand(command, home, cwd) {
  /** @type {Set<string>} */
  const found = new Set();
  // Read a whole word before inferring a grant. Never evaluate shell syntax
  // or use the prefix of a word that needs expansion.
  const boundary = /[\s;|&<>()]/;
  for (let i = 0; i < command.length;) {
    if (boundary.test(command[i])) { i++; continue; }
    let word = '', quote = '', uncertain = false;
    while (i < command.length && (quote || !boundary.test(command[i]))) {
      const c = command[i++];
      if (c === quote) { quote = ''; continue; }
      if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
      if (quote !== "'" && c === '\\') {
        if (command[i] === '$' || command[i] === '~') uncertain = true;
        if (i === command.length || command[i] === '\n') uncertain = true;
        else if (quote && !/["$\x60\\]/.test(command[i])) word += c;
        else word += command[i++];
        continue;
      }
      if (c === '`' || (!quote && /[*?\[]/.test(c))) uncertain = true;
      if (!quote && c === '{' && !word.endsWith('$')) uncertain = true;
      if (c === '$' && quote === "'") uncertain = true;
      if (c === '~' && quote && !word) uncertain = true;
      word += c;
    }
    if (quote || uncertain) continue;
    const path = word.replace(/^[\w.-]+=/, '').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => home);
    if (/^(?:\/|\.\.(?:\/|$))/.test(path) && !path.includes('$')) found.add(resolve(cwd, path));
  }
  return [...found];
}

/** The folder to ask a read grant for when a command names `path`: the path
 * itself when it is a folder or one of the hidden entries, else the folder it
 * lies in. Undefined when the path is readable.
 * @param {string} path a real, absolute path @param {string[]} denies from homeContentDenies
 * @param {(path: string) => boolean} isDirectory */
export function protectedTarget(path, denies, isDirectory) {
  const hidden = denies.find(denied => isWithin(path, denied));
  if (!hidden) return undefined;
  if (path === hidden || isDirectory(path)) return path;
  return dirname(path);
}

const FAILED = /not permitted|denied|no such file|not found|cannot (?:find|open|read|access)|can't open|could not (?:find|open|read)|unable to (?:find|open|read|access)|ENOENT|EPERM|EACCES/i;

const OUTPUT_TAIL = 20000;

/** Skip policy resolution and home enumeration for normal command output.
 * @param {string} output */
export function mayHaveBlockedRead(output) {
  return FAILED.test(output.slice(-OUTPUT_TAIL));
}

/** The folder to ask a read grant for when a command's output reports that a
 * path below a closed entry could not be opened. A command cannot ask while it
 * runs, and a program opens more than its command line names: a library in a
 * neighbouring project, a data folder. macOS says "not permitted"; on Linux a
 * closed folder looks empty. The output is the agent's to write, so this is
 * no more than naming the path in a command: the user's answer is the control.
 * Whether the path exists plays no part.
 * @param {string} output @param {string} home @param {string} cwd @param {string[]} denies from homeContentDenies
 * @param {(path: string) => string | undefined} resolvePath real path @param {(path: string) => boolean} isDirectory
 * @returns {string[]} */
export function blockedHomeReads(output, home, cwd, denies, resolvePath, isDirectory) {
  /** @type {Set<string>} */
  const targets = new Set();
  for (const line of output.slice(-OUTPUT_TAIL).split('\n')) {
    if (!FAILED.test(line)) continue;
    // Error messages often delimit a path with quotes or a colon instead
    // of escaping spaces. Don't offer a broader grant for its first word.
    const candidates = [...line.matchAll(/(["'`])((?:~|\.\.)?\/.*?|\.\.)\1/g)].map(match => match[2]);
    const plain = line.match(/(?:^|\s)((?:~|\.\.)?\/[^:"'`]+?)(?=(?::\d+)*:\s|$)/)?.[1];
    // A trailing failure without a delimiter may be part of the name.
    if (plain && !FAILED.test(plain)) candidates.push(plain);
    for (const raw of candidates) {
      const named = resolve(cwd, raw.replace(/^~(?=\/)/, () => home).replace(/(?::\d+)*[:.,]*$/, ''));
      const path = resolvePath(named);
      const target = path && protectedTarget(path, denies, isDirectory);
      if (target) { targets.add(target); break; }
    }
  }
  return [...targets];
}
