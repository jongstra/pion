// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { leadsOut, normalizeToolPath, onDisk, ownPlace, readRealFile, resolvePolicyPattern, resolveToolPath, sameSpelling, wildcardRegExp } from './paths.mjs';
import { ENV_TEMPLATES, matchesDeniedPath } from './guard.mjs';
import { groupDenies, HOME_TOOL_FOLDERS, homeContentDenies, linkedTools, MAX_GROUPED_DENIES, NOT_IN_A_PROFILE, pathToolFolders, TOOL_VARIABLES, TRASH_FOLDERS } from './home-content.mjs';

/** Session exceptions, memory only. secretPaths holds `tool:path` keys for ask-first files the user allowed.
 * @typedef {{ domains: string[], readPaths: string[], writePaths: string[], secretPaths?: string[], localPorts?: boolean }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    if (pattern.includes('*')) return wildcardRegExp(resolvePolicyPattern(pattern, cwd)).test(target);
    const root = resolveToolPath(pattern, cwd);
    return target === root || target.startsWith(root.endsWith('/') ? root : root + '/');
  });
}

/** Whether the local-ports grant is in force: a project or session grant, outside closed mode.
 * @param {{mode: string, network: {allowLocalBinding?: boolean}}} config @param {SessionAllowances} allowances */
export function localPortsAllowed(config, allowances) {
  return config.mode !== 'closed' && (config.network.allowLocalBinding === true || allowances.localPorts === true);
}

/** Best-effort permission preflight; the runtime enforces actual network access.
 * @param {string} command */
export function extractDomainsFromCommand(command) {
  const domains = new Set();
  for (const match of command.matchAll(/https?:\/\/[^\s'"<>]+/gi)) {
    try { domains.add(new URL(match[0]).hostname.toLowerCase()); } catch { /* Not a URL. */ }
  }
  return [...domains];
}

/** A bare wildcard name (`*.pem`, `.env.*`) means "a file with this name anywhere
 * in the project" — the tool guards already read it that way. The runtime would
 * resolve it to `<cwd>/*.pem`, top level only, so spell out the depth.
 * @param {string} pattern @param {string} cwd */
function denyPattern(pattern, cwd) {
  const bare = pattern.includes('*') && !pattern.includes('/') && !pattern.startsWith('~');
  return resolvePolicyPattern(bare ? `**/${pattern}` : pattern, cwd);
}

/** `.env` is a secret at any depth too. It keeps its concrete top-level entry
 * as well: on Linux that closes the project's own `.env` at every command
 * start, without a search. A missing one gets no write deny there
 * (withoutLinuxPlaceholders): that would put a placeholder in the project.
 * @param {string[]} patterns @param {string} cwd */
function denyPatterns(patterns, cwd) {
  return unique(patterns.flatMap(pattern => pattern === '.env'
    ? [denyPattern(pattern, cwd), resolvePolicyPattern('**/.env', cwd)] : [denyPattern(pattern, cwd)]));
}

/** NOT Pion's wildcard rule (paths.mjs wildcardRegExp): this mirrors the
 * sandbox runtime's glob semantics (glob-pattern.js parseGlob, as patched), so
 * Pion protects exactly the files the runtime would. There `*` stops at a `/`
 * and `**\/` spans zero or more directories.
 * @param {string} pattern */
function runtimeGlobRegExp(pattern) {
  return new RegExp('^' + pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0GS\0').replace(/\*\*/g, '\0G\0').replace(/\*/g, '[^/]*')
    .replace(/\0GS\0/g, '(.*/)?').replace(/\0G\0/g, '.*') + '$');
}

const MAX_EXPANDED_DENIES = 1000;

/**
 * bwrap can only protect concrete paths, and the runtime silently drops
 * wildcard write-denies on Linux. Protect each EXISTING match instead: list
 * files once (ripgrep, hidden and ignored files included, node_modules and
 * .git skipped) and keep those the runtime's own pattern semantics match.
 * Point in time: files created later are covered from the next refresh.
 * @param {string[]} patterns resolved deny patterns
 * @param {{ limit?: number, timeoutMs?: number, rg?: string, onNotice?: (message: string) => void }} [options]
 * @returns {string[]}
 */
export function expandWriteDenies(patterns, options = {}) {
  return unique(existingMatches(patterns, options).files.flatMap(path => {
    // bwrap cannot mount over a symlink final component (it would fail every command).
    try { return [lstatSync(path).isSymbolicLink() ? realpathSync(path) : path]; }
    catch { return []; /* vanished or dangling: nothing to protect */ }
  }));
}

/** The files that match now, and whether the search came to its end.
 * @param {string[]} patterns @param {{ limit?: number, timeoutMs?: number, rg?: string, onNotice?: (message: string) => void }} [options]
 * @returns {{ files: string[], complete: boolean }} */
function existingMatches(patterns, options = {}) {
  const { limit = MAX_EXPANDED_DENIES, timeoutMs = 5000, rg = 'rg', onNotice = () => {} } = options;
  let complete = true;
  /** @type {Map<string, RegExp[]>} */
  const byBase = new Map();
  for (const pattern of patterns.filter(p => p.includes('*'))) {
    const prefix = pattern.slice(0, pattern.indexOf('*'));
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : dirname(prefix);
    if (!base || base === '/' || !existsSync(base)) continue; // too broad, or nothing to protect
    byBase.set(base, [...(byBase.get(base) ?? []), runtimeGlobRegExp(pattern)]);
  }
  /** @type {string[]} */
  const found = [];
  for (const [base, regexes] of byBase) {
    const run = spawnSync(rg, ['--files', '--hidden', '--no-ignore', '--no-messages', '--null',
      '--glob', '!**/node_modules/**', '--glob', '!**/.git/**'],
    { cwd: base, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
    if (run.error && /** @type {NodeJS.ErrnoException} */ (run.error).code !== 'ETIMEDOUT') {
      onNotice(`Pion: could not search ${base} for protected key/secret files (${run.error.message}); on Linux, existing files matching wildcard write-denies are not OS-protected this session.`);
      complete = false;
      continue;
    }
    if (run.signal || /** @type {NodeJS.ErrnoException | undefined} */ (run.error)?.code === 'ETIMEDOUT') {
      onNotice(`Pion: searching ${base} for protected key/secret files timed out; only matches found so far are OS-protected this session.`);
      complete = false;
    }
    for (const relative of (run.stdout ?? '').split('\0')) {
      if (!relative) continue;
      const path = join(base, relative);
      if (!regexes.some(regex => regex.test(path))) continue;
      if (found.length >= limit) {
        onNotice(`Pion: more than ${limit} files match wildcard write-denies; only the first ${limit} are OS-protected on Linux this session.`);
        return { files: found, complete: false };
      }
      found.push(path);
    }
  }
  return { files: found, complete };
}

const MAX_PINNED_FOLDERS = 300;

/** macOS: a rule with a wildcard closes a file where it lies. Moved along with
 * its folder, to a temp folder for one, it would be open. So every folder that
 * holds such a file is pinned: neither it nor one above it can be moved. Point
 * in time; before each command the list is made again. When it cannot be
 * complete, `.env` files are closed in all other folders that can be written.
 * @param {string[]} patterns resolved rules of the form `root/**\/name`
 * @param {{ timeoutMs?: number, rg?: string }} [options] @returns {{ folders: string[], complete: boolean }} */
export function foldersWithSecrets(patterns, options = {}) {
  const { files, complete } = existingMatches(patterns, { timeoutMs: 2000, limit: 20000, ...options });
  const folders = unique(files.filter(path => !ENV_TEMPLATES.includes(basename(path)))
    .flatMap(path => { try { return [onDisk(dirname(path))]; } catch { return []; } })).sort();
  return { folders: folders.slice(0, MAX_PINNED_FOLDERS), complete: complete && folders.length <= MAX_PINNED_FOLDERS };
}

/** A small file that a command may have made: never a pipe that keeps Pion
 * waiting, never through a link. @param {string} path real path */
const smallFile = path => /** @type {Buffer} */ (readRealFile(path, { max: 1024 * 1024 })).toString('utf8');

/** What decides which code git runs, in a git folder. `config.worktree` counts
 * with extensions.worktreeConfig on, and `commondir` sends git to another
 * folder for the rest. */
const GIT_CONTROL = ['hooks', 'config', 'config.worktree', 'commondir'];

/**
 * The project's own repository runs code OUTSIDE the sandbox: hooks and
 * config (core.hooksPath, core.fsmonitor, aliases, filters) execute the next
 * time the user runs git there. Pion's runtime patch drops the runtime's
 * built-in git denies (their any-depth form breaks git init/clone into
 * subfolders), so protect the project's own repository here. The runtime pins
 * every parent folder of a deny (macOS move rules, Linux self-binds), so `.git`
 * cannot be renamed or replaced to escape them. Nested clones the agent makes
 * itself stay writable. A `commondir` file sends git to another folder for its
 * hooks and config, so it counts as one of them.
 * @param {string} cwd @param {NodeJS.Platform} platform
 * @returns {string[]} write-deny paths
 */
export function gitProtections(cwd, platform) {
  const git = join(cwd, '.git');
  /** @type {import('node:fs').Stats | undefined} */
  let entry;
  try { entry = lstatSync(git); } catch { /* no repository (yet) */ }
  // macOS denies paths that do not exist yet (this also leaves `git init` at
  // the project root to the user). bwrap protects existing paths only.
  if (!entry) return platform === 'linux' ? [] : GIT_CONTROL.map(name => join(git, name));
  if (entry.isFile()) {
    // Worktree or submodule checkout: `.git` points at the real git dir.
    /** @type {RegExpExecArray | null} */
    let match = null;
    try { match = /^gitdir:\s*(.+)$/m.exec(smallFile(join(realpathSync(cwd), '.git'))); } catch { /* no longer a file: git cannot use it either */ }
    if (!match) return [git];
    const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(cwd, match[1].trim());
    let common = gitdir;
    try { common = resolve(gitdir, smallFile(join(realpathSync(gitdir), 'commondir')).trim()); } catch { /* not a worktree */ }
    return [git, ...unique([common, gitdir].flatMap(dir => GIT_CONTROL.map(name => join(dir, name)))).filter(path => existsSync(path))];
  }
  if (!entry.isDirectory()) return [];
  /** @type {string[]} */
  const denies = GIT_CONTROL.map(name => join(git, name));
  // Submodule and worktree git dirs keep their own hooks and config.
  for (const sub of ['modules', 'worktrees']) {
    try {
      for (const found of readdirSync(join(git, sub), { recursive: true, withFileTypes: true })) {
        if (GIT_CONTROL.includes(found.name)) denies.push(join(found.parentPath, found.name));
        // A submodule's own git folder; a worktree's always has one.
        if (found.name === 'config' && sub === 'modules') denies.push(join(found.parentPath, 'commondir'), join(found.parentPath, 'config.worktree'));
      }
    } catch { /* none */ }
  }
  return unique(platform === 'linux' ? denies.filter(path => existsSync(path)) : denies);
}

const MAX_REPOSITORIES = 200;
const MAX_LISTED_FOLDERS = 50000;
const REPOSITORY_DEPTH = 3;

/** The repositories in a folder the user allowed for writing: itself and up to
 * three levels down, without node_modules and what lies in hidden folders. A
 * command may make a `.git` anywhere there, so one never ends the search.
 * Undefined when there are too many to protect one by one.
 * @param {string} root real path @param {number} depth @returns {string[] | undefined} */
function repositoriesIn(root, depth) {
  /** @type {string[]} */
  const found = [];
  let listed = 0;
  let level = [{ dir: root, leaf: false }];
  for (let at = 0; at <= depth && level.length; at++) {
    /** @type {typeof level} */
    const next = [];
    for (const { dir, leaf } of level) {
      if (++listed > MAX_LISTED_FOLDERS) return undefined;
      /** @type {import('node:fs').Dirent[]} */
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; /* a file, or not ours to list */ }
      if (entries.some(entry => entry.name.toLowerCase() === '.git') && found.push(dir) > MAX_REPOSITORIES) return undefined;
      if (leaf) continue;
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name.toLowerCase() !== '.git') next.push({ dir: join(dir, entry.name), leaf: entry.name.startsWith('.') });
      }
    }
    level = next;
  }
  return found;
}

/** Folders git may use despite "dubious ownership": inside the Linux sandbox
 * the repository's owner is an unmapped user, so git refuses to run there
 * (exit 128) unless it is marked safe. The project folder, plus the
 * repository root when Pion runs in a subfolder of it. Marking does not grant
 * write access; this is the user's own repository.
 * @param {string} cwd */
export function gitSafeDirectories(cwd) {
  const dirs = [cwd];
  for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) { if (dir !== cwd) dirs.push(dir); break; }
  }
  return dirs;
}

/** Tool-layer twin of gitProtections for the write and edit tools, so that a
 * refusal comes with a reason: the `.git` entry itself, any hooks directory and any
 * config file inside the project's `.git`, and outside the project inside any
 * `.git`. Case-insensitive, as on macOS.
 * @param {string} target absolute path @param {string} cwd */
export function isGitProtectedPath(target, cwd) {
  const path = target.toLowerCase();
  /** @param {string} git */
  const within = git => {
    if (path === git) return true;
    if (!path.startsWith(git + '/')) return false;
    const parts = path.slice(git.length + 1).split('/');
    return parts.includes('hooks') || ['config', 'config.worktree', 'commondir'].includes(parts[parts.length - 1]);
  };
  const roots = unique([cwd, resolveToolPath(cwd, cwd)]).map(root => root.toLowerCase());
  if (roots.some(root => isWithin(path, root))) return roots.some(root => within(join(root, '.git')));
  const parts = path.split('/');
  return parts.some((part, at) => part === '.git' && within(parts.slice(0, at + 1).join('/')));
}

/** Linux can only keep a missing path from being created by leaving a
 * placeholder in the project while a command runs. Commands then see a file
 * that is not there, and a model takes it for real. So three project paths
 * get no write deny on Linux while they are missing:
 * - `.pi` and `.agents`: Pion takes nothing from a project's `.pi` but
 *   policy.json, which can only tighten, and nothing from its `.agents`,
 *   because pi is told to ignore the project's own files. A folder the agent
 *   creates gains it nothing.
 * - `.env`: a new one holds only what the command wrote, and the read deny
 *   closes every `.env` that exists when a command starts. Linux has the same
 *   gap for `.env.local` and for a `.env` in a subfolder anyway: wildcard
 *   write denies cover existing files only.
 * An existing one stays protected (a policy, skills that other tools load or
 * a secret must not be edited), and macOS denies the paths without leaving
 * anything behind.
 * @param {string[]} denies resolved write denies @param {string[]} roots the project and the folders the user added
 * @param {NodeJS.Platform} platform */
function withoutLinuxPlaceholders(denies, roots, platform) {
  if (platform !== 'linux') return denies;
  const missing = roots.flatMap(root => ['.pi', '.agents', '.env'].map(name => resolvePolicyPattern(name, root))).filter(path => !existsSync(path));
  return denies.filter(path => !missing.some(gone => path === gone || path.startsWith(gone + '/')));
}

/** The effective policy; the three home-content fields are optional so that
 * a bare profile (the real-sandbox suites) is one too.
 * @typedef {Omit<ReturnType<import('./policy.mjs').effectivePolicy>, 'protectHome'|'homeToolFolders'|'readGrants'> &
 *   { protectHome?: boolean, homeToolFolders?: string[], readGrants?: string[] }} PolicyConfig */

/** Folders git reads for this project besides the project itself: the
 * repository root when Pion runs in a subfolder, and for a linked worktree or
 * submodule the git directory its `.git` file points to. A command may write
 * that file, so its word is not enough: the git directory must name this
 * checkout in return, from a place outside it. Git writes both sides.
 * @param {string} cwd @param {string} home real path */
function gitReadRoots(cwd, home) {
  // A home folder that is itself a repository (dotfiles) does not open it.
  const roots = gitSafeDirectories(cwd).filter(root => root === cwd || !isWithin(home, root));
  for (const root of [...roots]) {
    try {
      const checkout = realpathSync(root);
      // By that name, never through a link: another checkout's `.git` file names itself.
      const git = join(checkout, '.git');
      const match = /^gitdir:\s*(.+)$/m.exec(smallFile(git));
      if (!match) continue;
      const gitdir = realpathSync(resolve(checkout, match[1].trim()));
      if (isWithin(gitdir, checkout)) continue;
      // As written: git writes real paths, and through a link in a temp folder
      // the name of somebody else's checkout would lead to this one.
      const names = (/** @type {string} */ path) => sameSpelling(resolve(gitdir, path.trim()));
      const common = dirname(dirname(gitdir));
      // A submodule may be called worktrees/…, so the file decides, not the name.
      if (basename(dirname(gitdir)) === 'worktrees' && existsSync(join(gitdir, 'gitdir'))) {
        if (names(smallFile(join(gitdir, 'gitdir'))) !== sameSpelling(git)) continue;
        if (existsSync(join(common, 'HEAD')) && existsSync(join(common, 'objects'))) roots.push(common);
      } else {
        const worktree = /^\s*worktree\s*=\s*(.+)$/m.exec(smallFile(join(gitdir, 'config')));
        if (worktree && existsSync(join(gitdir, 'HEAD')) && names(worktree[1]) === sameSpelling(checkout)) roots.push(gitdir);
      }
    } catch { /* no repository here, or not one that names this checkout */ }
  }
  return roots;
}

/** @param {string} path @param {string} root */
const isWithin = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : root + '/');

/** The place a rule starts from: the path itself, or what comes before its `*`.
 * @param {string} path */
const fixedPart = path => path.includes('*') ? dirname(path.slice(0, path.indexOf('*')) + 'x') : path;

/** Where commands may write: the project (real path) and the resolved rules,
 * each resolved once. A command may replace an allowed folder by a link to
 * anywhere: the folder itself (macOS), or one inside another allowed folder. A
 * rule that is a link by now, or leads out of another rule, is left out; for
 * the project itself that is an error. `places` is where every rule was, also
 * the ones left out: what passes there is not the user's word.
 * @param {{filesystem: {allowWrite: string[]}}} config @param {{writePaths: string[]}} allowances @param {string} cwd
 * @param {(message: string) => void} [onNotice] */
export function writeRoots(config, allowances, cwd, onNotice = () => {}) {
  /** Every spelling that goes on to be used: as it is called, and as on disk (macOS). @param {string} path */
  const look = (path) => {
    const called = resolvePolicyPattern(path, cwd);
    return { path, place: placeOf(path), ends: path.includes('*') ? [called] : unique([onDisk(called), called]) };
  };
  /** @param {string} path */
  const placeOf = (path) => {
    const rule = normalizeToolPath(path, cwd), start = fixedPart(rule);
    return join(ownPlace(start, cwd), rule.slice(start.length));
  };
  const rules = [look(cwd)];
  /** @type {string[]} */
  const lost = [];
  const project = rules[0].ends[0];
  for (const path of unique([...config.filesystem.allowWrite, ...allowances.writePaths])) {
    try { rules.push(look(path)); }
    catch {
      try { lost.push(placeOf(path)); } catch { /* not even the way there */ }
      onNotice(`Pion: commands may not write to ${path} now: it leads nowhere.`);
    }
  }
  // Each against all, itself too.
  const kept = rules.filter(rule => rules.every(other => rule.ends.every(end =>
    !leadsOut(fixedPart(rule.path), fixedPart(end), [other.place], cwd))));
  if (!kept.includes(rules[0])) throw new Error(`The project folder ${cwd} was replaced by a link to ${project}. Restart Pion in the folder you want to work in.`);
  for (const { path, ends } of rules.filter(rule => !kept.includes(rule))) {
    onNotice(`Pion: commands may not write to ${path} now: it is, or lies behind, a link to ${ends[0]}. If you made that link, allow the folder it leads to; if not, remove it.`);
  }
  return { project, roots: unique(kept.slice(1).flatMap(rule => rule.ends)), places: unique([...rules.map(rule => rule.place), ...lost]) };
}

/** Whether a path lies in one of these roots. Both sides are real paths and are
 * compared as they are: looked up again, they could lead elsewhere by now.
 * @param {string} path @param {string[]} roots from writeRoots */
export function insideRoots(path, roots) {
  return roots.some(root => root.includes('*') ? wildcardRegExp(root).test(path) : isWithin(path, root));
}

/** More than these, and every command is slow: each costs several rules. */
const MAX_WILDCARD_ENTRIES = 20;

/** A rule with a wildcard in the last part of its path, as the entries that
 * match it now; commands have no read exceptions, so a pattern opens nothing.
 * @param {string} path @param {string} cwd @param {(message: string) => void} [onNotice] @returns {string[]} */
function withWildcard(path, cwd, onNotice = () => {}) {
  if (!path.includes('*')) return [path];
  try {
    const rule = resolvePolicyPattern(path, cwd), dir = fixedPart(rule);
    const entries = readdirSync(dir).map(name => join(dir, name)).filter(entry => !basename(entry).includes('*') && wildcardRegExp(rule).test(entry));
    if (entries.length <= MAX_WILDCARD_ENTRIES) return entries;
    onNotice(`Pion: ${path} matches more than ${MAX_WILDCARD_ENTRIES} entries, so it opens nothing. Allow ${dir} instead, or fewer of them.`);
    return [];
  } catch { return []; }
}

/**
 * "Protect home content" (home-content.mjs) for this project: the home entries
 * commands may not read, and the secret-file rules that keep holding inside
 * folders the user granted. Empty when the switch is off.
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ onNotice?: (message: string) => void, path?: string, platform?: NodeJS.Platform }} [options] `path`: PATH, for tests
 * @returns {{ denies: string[], rules: string[], secretDenies: string[], templates: string[] }}
 */
export function homeContentRules(config, allowances, cwd, options = {}) {
  if (!config.protectHome) return { denies: [], rules: [], secretDenies: [], templates: [] };
  const home = onDisk(resolveToolPath('~', cwd));
  const { project, roots, places } = writeRoots(config, allowances, cwd);
  const writable = unique([project, ...roots.filter(root => !root.includes('*'))]);
  const resolved = (/** @type {string} */ path) => { try { return [onDisk(resolveToolPath(path, cwd))]; } catch { return []; } };
  /** Real paths; a rule with a wildcard, or one that cannot be resolved, keeps
   * nothing readable. Nor does a path that leads out of a place commands may
   * write: the link on the way may be the agent's. @param {string[]} paths */
  const real = (paths) => paths.filter(path => !path.includes('*'))
    .flatMap(path => resolved(path).filter(end => !leadsOut(path, end, [project, ...places], cwd)));
  const grants = real([...(config.readGrants ?? []), ...allowances.readPaths].flatMap(path => withWildcard(path, cwd, options.onNotice)));
  const path = (options.path ?? process.env.PATH ?? '').split(':').filter(isAbsolute);
  const pathFolders = real(path);
  const variables = TOOL_VARIABLES.map(name => process.env[name] ?? '').filter(isAbsolute);
  const links = linkedTools({ home, path: pathFolders.filter(folder => isWithin(folder, home) && !writable.some(root => isWithin(folder, root))) });
  // Tool folders count only where they exist: one that is missing has nothing
  // to read, and would have its parent listed entry by entry for nothing.
  const tools = [...real([...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? []), ...variables]), ...real(links).filter(target => !isWithin(project, target)), ...pathToolFolders(pathFolders.filter(folder => !writable.some(root => isWithin(folder, root))), home)]
    .filter(folder => existsSync(folder) && !isWithin(home, folder));
  const keep = unique([...writable, ...real(gitReadRoots(project, home)), ...real(config.filesystem.allowRead), ...grants, ...tools]);
  // A granted folder is another place where `.env` files live. The project's
  // own are covered by the profile; a grant of the home folder or wider is too
  // broad to search on every Linux command. A folder that a rule denies gets
  // no template exception: it stays closed whole.
  const elsewhere = grants.filter(root => !isWithin(root, project) && !isWithin(home, root) &&
    !matchesDeniedPath(root, cwd, config.filesystem.denyRead));
  const grouped = (options.platform ?? process.platform) === 'darwin';
  const denies = homeContentDenies({ home, keep, onNotice: options.onNotice, ...(grouped ? { limit: MAX_GROUPED_DENIES, unwritable: NOT_IN_A_PROFILE } : {}),
    // Hidden, but content.
    also: TRASH_FOLDERS.flatMap(resolved).filter(trash => existsSync(trash)), alsoKeep: [...writable, ...grants] });
  return {
    denies, rules: grouped ? groupDenies(denies, keep) : denies,
    secretDenies: elsewhere.flatMap(root => [join(root, '.env'), join(root, '**/.env'), join(root, '**/.env.*')]),
    templates: elsewhere.flatMap(root => ENV_TEMPLATES.map(name => join(root, '**', name))),
  };
}

/**
 * A folder the user allowed for writing is a second place to work, so what
 * Pion protects in the project holds there too: git hooks and config, `.env`
 * files, `.pi` and `.agents`. In cache and tool folders, and for a grant of
 * the home folder or wider, only what can be named: a search for `.env` files
 * would run on every Linux command. Point in time, like the project's own.
 * @param {string[]} writes real paths and wildcard rules, from writeRoots
 * @param {PolicyConfig} config @param {string} cwd
 * @param {{ platform: NodeJS.Platform, onNotice?: (message: string) => void }} options
 */
function addedFolders(writes, config, cwd, { platform, onNotice = () => {} }) {
  const real = (/** @type {string} */ path) => onDisk(resolveToolPath(path, cwd));
  const home = real('~'), project = real(cwd);
  const temp = ['/tmp', '/private/tmp'];
  const tools = [...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? [])].flatMap(path => { try { return [real(path)]; } catch { return []; } });
  /** @type {string[]} */ const bases = [];
  /** Searched whole, so a grant inside it needs no rules of its own. @type {string[]} */ const searched = [];
  /** @type {string[]} */ const repositories = [];
  /** @type {string[]} */ const secrets = [];
  /** @type {string[]} */ const templates = [];
  /** @type {Set<string>} */ const tooMany = new Set();
  for (const root of [...writes].sort((a, b) => a.length - b.length)) {
    const base = fixedPart(root);
    if (temp.includes(root) || isWithin(base, project)) continue;
    const tool = (isWithin(base, home) && base.slice(home.length + 1).startsWith('.')) || tools.some(folder => isWithin(base, folder));
    const below = repositoriesIn(base, tool ? 1 : REPOSITORY_DEPTH);
    if (!below) {
      tooMany.add(root);
      onNotice(`Pion: commands may not write to ${root} now: it holds too many folders or git repositories to protect (more than ${MAX_REPOSITORIES} repositories). Allow the ones you work on instead.`);
    }
    // The folder may lie in a `.git` itself.
    const inside = base.toLowerCase().split('/').indexOf('.git');
    repositories.push(...(below ?? []).filter(dir => root === base || insideRoots(join(dir, '.git/config'), [root])),
      ...(inside > 0 ? [base.split('/').slice(0, inside).join('/')] : []));
    if (root !== base && platform === 'linux') continue; // commands cannot write by a wildcard there
    if (searched.some(outer => isWithin(base, outer))) continue;
    bases.push(base);
    secrets.push(join(base, '.env'));
    if (tool || isWithin(home, base)) continue;
    if (below) searched.push(base);
    secrets.push(join(base, '**/.env'), join(base, '**/.env.*'));
    templates.push(...envTemplates(config).map(name => join(base, '**', name)));
  }
  return {
    bases, secrets, templates, tooMany, repositories: unique(repositories),
    writeDenies: [...secrets, ...bases.flatMap(base => [join(base, '.pi'), join(base, '.agents')]), ...unique(repositories).flatMap(dir => gitProtections(dir, platform))],
  };
}

/** macOS: the user's terminals. To read one is to read what is typed there. */
const TERMINALS = ['/dev/tty*', '/dev/pty*', '/dev/cu.*'];

/** @param {PolicyConfig} config @param {string} cwd @param {string[]} added secrets of added folders, from addedFolders */
const heldFolders = (config, cwd, added) => foldersWithSecrets(unique([
  ...denyPatterns([...config.filesystem.denyRead, ...config.filesystem.denyWrite], cwd), ...added].filter(rule => rule.includes('/**/'))));

/** What heldFolders depends on, as one string: when it changes, the rules are
 * built again. Empty where nothing is held (Linux).
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd @param {NodeJS.Platform} [platform] */
export function heldState(config, allowances, cwd, platform = process.platform) {
  if (platform !== 'darwin') return '';
  const { folders, complete } = heldFolders(config, cwd, addedFolders(writeRoots(config, allowances, cwd).roots, config, cwd, { platform }).secrets);
  return [String(complete), ...folders].join('\0');
}

/** The environment templates commands may read: not one that a rule names.
 * @param {{ filesystem: { denyRead: string[] } }} config */
const envTemplates = config => ENV_TEMPLATES.filter(name => !config.filesystem.denyRead.some(deny => deny.toLowerCase() === name));

/** @param {PolicyConfig} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ platform?: NodeJS.Platform, onNotice?: (message: string) => void }} [options]
 * @returns {Omit<import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig, 'filesystem'> & { filesystem: { denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[] } }} */
export function buildRuntimeConfig(config, allowances, cwd, options = {}) {
  const { platform = process.platform, onNotice } = options;
  // Linux restores write mounts inside read-denied directories. Such a grant
  // would expose their contents, so it cannot survive a read deny.
  const writes = writeRoots(config, allowances, cwd, onNotice).roots.filter(path => {
    try { return !matchesDeniedPath(path, cwd, config.filesystem.denyRead); }
    catch { return false; /* a link to nowhere by now */ }
  });
  const added = addedFolders(writes, config, cwd, { platform, onNotice });
  // One that lies in another adds nothing, and a command could replace it while
  // the next one starts.
  const allowWrite = writes.filter(root => !added.tooMany.has(root)).filter((root, _, writes) => !writes.some(other => other !== root && !other.includes('*') && isWithin(fixedPart(root), other)));
  // macOS lets a command replace a folder it may write by a link, unless a deny
  // lies in it; Linux never does. Only where there is something: a pinned
  // place cannot be made either.
  const held = platform === 'darwin' ? heldFolders(config, cwd, added.secrets) : { folders: [], complete: true };
  const pins = platform === 'darwin' ? [...allowWrite.map(fixedPart).filter(root => existsSync(root)), ...held.folders].map(root => join(root, '.pion-pin')) : [];
  const elsewhere = held.complete ? [] : allowWrite.map(fixedPart).flatMap(root => [join(root, '**/.env'), join(root, '**/.env.*')]);
  if (!held.complete) onNotice?.('Pion: too many folders with .env or key files to hold each in place, so commands cannot use .env files in temporary and other allowed folders either.');
  // By its real path: macOS holds a deny of something missing to the letter.
  const writeDenies = withoutLinuxPlaceholders(unique([...denyPatterns(config.filesystem.denyWrite, cwd), ...gitProtections(onDisk(resolveToolPath(cwd, cwd)), platform), ...added.writeDenies, ...elsewhere, ...pins]), [cwd, ...added.bases], platform);
  const denies = platform === 'linux'
    ? unique([...writeDenies, ...expandWriteDenies(writeDenies, { onNotice })])
    : writeDenies;
  const homeContent = homeContentRules(config, allowances, cwd, { onNotice, platform });
  return {
    network: { ...config.network, allowedDomains: unique([...config.network.allowedDomains,
      ...(config.mode === 'closed' ? [] : allowances.domains)]),
    // macOS: lets commands listen on and connect to every local port, which
    // includes any local proxy or forwarder. Only by an explicit grant, and
    // suspended in closed mode. Linux ignores it (the sandbox has its own loopback).
    allowLocalBinding: localPortsAllowed(config, allowances) },
    filesystem: {
      // Linux: the runtime itself expands wildcard read-denies on every command.
      denyRead: unique([...denyPatterns(config.filesystem.denyRead, cwd), ...added.secrets, ...elsewhere,
        ...(platform === 'darwin' ? TERMINALS : []), ...homeContent.secretDenies, ...homeContent.rules]),
      // OS reads are default-allow. Runtime allowRead means an exception to
      // denyRead, unlike our tool-layer prompt grants, and can expose secrets.
      // No grant goes here: only the environment templates `.env.*` would hide,
      // unless a rule names one of them.
      allowRead: unique([...envTemplates(config).map(name => resolvePolicyPattern(`**/${name}`, cwd)), ...added.templates, ...homeContent.templates]),
      allowWrite,
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: denies.filter(path => !denies.some(parent => parent !== path &&
        !parent.includes('*') && path.startsWith(parent.endsWith('/') ? parent : parent + '/'))),
    },
    // macOS: lets sandboxed programs reach the system certificate service.
    // Go tools (gh, terraform, kubectl) cannot verify TLS without it, even
    // against organization hosts. The runtime documents that service as a
    // possible exfiltration route; Pion accepts that in every mode.
    enableWeakerNetworkIsolation: true,
    git: { safeDirectories: unique([...gitSafeDirectories(cwd), ...added.repositories]) },
  };
}
