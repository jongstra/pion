// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fixedPart, gone, insideRoots, isWithin, leadsOut, normalizeToolPath, onDisk, ownPlace, present, readRealFile, resolvePolicyPattern, resolveToolPath, sameSpelling, wildcardRegExp } from './paths.mjs';
import { ENV_TEMPLATES, matchesDeniedPath } from './guard.mjs';
import { TEMP_FOLDERS } from './profiles.mjs';
import { groupDenies, HOME_TOOL_FOLDERS, homeContentDenies, linkedTools, MAX_GROUPED_DENIES, NOT_IN_A_PROFILE, pathToolFolders, TOOL_VARIABLES, TRASH_FOLDERS } from './home-content.mjs';

/** Session exceptions, memory only. secretPaths holds `tool:path` keys for ask-first files the user allowed.
 * @typedef {{ domains: string[], readPaths: string[], writePaths: string[], secretPaths?: string[], localPorts?: boolean }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** @param {unknown} error */
const why = error => /** @type {NodeJS.ErrnoException} */ (error)?.code ?? (error instanceof Error ? error.message : String(error));

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    if (pattern.includes('*')) return wildcardRegExp(resolvePolicyPattern(pattern, cwd)).test(target);
    return isWithin(target, resolveToolPath(pattern, cwd));
  });
}

/** Whether the local-ports grant is in force: a project or session grant, outside closed mode.
 * @param {{mode: string, network: {allowLocalBinding?: boolean}}} config @param {SessionAllowances} allowances */
export function localPortsAllowed(config, allowances) {
  return config.mode !== 'closed' && (config.network.allowLocalBinding === true || allowances.localPorts === true);
}

/** The domains in force: the policy's own, and the session's exceptions outside
 * closed mode, which suspends them. For the shell, the web tools and what the
 * user is shown alike: the one place the two are put together (test/pin-invariants).
 * @param {{mode: string, network: {allowedDomains: string[]}}} config @param {{domains: string[]}} allowances */
export function allowedDomains(config, allowances) {
  return unique([...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)]);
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
 * @param {string} pattern @param {string} cwd @param {Dangling} [dangling] where a rule that is a link to nowhere is noted */
function denyPattern(pattern, cwd, dangling = new Map()) {
  const bare = pattern.includes('*') && !pattern.includes('/') && !pattern.startsWith('~');
  try { return resolvePolicyPattern(bare ? `**/${pattern}` : pattern, cwd); }
  catch {
    // A link that leads nowhere (`~/.kube` on a disk that is not mounted, a
    // `.pi` link a repository ships): one such rule must not stop the sandbox
    // and with it every command. The rule keeps the link's own name.
    const named = normalizeToolPath(pattern, cwd);
    let place = named;
    try { place = join(resolveToolPath(dirname(named), cwd), basename(named)); } catch { /* as it is called */ }
    dangling.set(place, danglingEnd(place));
    return place;
  }
}

/** The denied paths that are links to nowhere, with where each one leads: made
 * later, that is what lies behind it. Noted while the rules are made.
 * @typedef {Map<string, string | undefined>} Dangling */

/** @param {string} place a link that leads nowhere @returns {string | undefined} undefined for one that leads in a circle */
function danglingEnd(place) {
  let at = place;
  for (let links = 0; links < 40; links++) {
    let target;
    try { target = readlinkSync(at); } catch { return at; }
    const next = resolve(dirname(at), target);
    try { at = join(resolveToolPath(dirname(next), '/'), basename(next)); } catch { at = next; }
  }
  return undefined;
}

/** `.env` is a secret at any depth too. It keeps its concrete top-level entry
 * as well: on Linux that closes the project's own `.env` at every command
 * start, without a search. A missing one gets no write deny there
 * (withoutLinuxPlaceholders): that would put a placeholder in the project.
 * @param {string[]} patterns @param {string} cwd @param {Dangling} [dangling] */
function denyPatterns(patterns, cwd, dangling = new Map()) {
  return unique(patterns.flatMap(pattern => {
    const rule = denyPattern(pattern, cwd, dangling), end = dangling.get(rule);
    return [rule, ...(end === undefined ? [] : [end]), ...(pattern === '.env' ? [resolvePolicyPattern('**/.env', cwd)] : [])];
  }));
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
    .replace(/\0GS\0/g, '(.*/)?').replace(/\0G\0/g, '.*') + '$', 's'); // a name may hold a line break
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
  const { files, unread } = existingMatches(patterns, options);
  return unique([...files.flatMap(path => {
    // bwrap cannot mount over a symlink final component (it would fail every command).
    try { return [lstatSync(path).isSymbolicLink() ? realpathSync(path) : path]; }
    catch (error) { return gone(error) ? [] /* vanished or dangling: nothing to protect */ : [path]; }
  }), ...unread]);
}

/** The files that match now, the folders that could not be searched, and
 * whether the search came to its end otherwise. ripgrep names each folder it
 * may not list and goes on; its exit code 2 says that it left something out.
 * `everywhere`: node_modules and folders called `.git` too, for the names only.
 * @param {string[]} patterns @param {{ limit?: number, timeoutMs?: number, rg?: string, everywhere?: boolean, onNotice?: (message: string) => void }} [options]
 * @returns {{ files: string[], complete: boolean, unread: string[] }} */
function existingMatches(patterns, options = {}) {
  const { limit = MAX_EXPANDED_DENIES, timeoutMs = 5000, rg = 'rg', everywhere = false, onNotice = () => {} } = options;
  let complete = true;
  /** @type {Map<string, RegExp[]>} */
  const byBase = new Map();
  /** What ripgrep is to list. With `everywhere` that is ten times as much, so
   * it is asked for the names alone, where each rule is `**\/name` and ripgrep
   * reads the name as Pion does. @type {Map<string, string[]>} */
  const listed = new Map();
  for (const pattern of patterns.filter(p => p.includes('*'))) {
    const base = fixedPart(pattern);
    if (base === '/' || !present(base)) continue; // too broad, or nothing to protect
    byBase.set(base, [...(byBase.get(base) ?? []), runtimeGlobRegExp(pattern)]);
    const name = pattern.slice(base.length + 1).replace(/^\*\*\//, '');
    listed.set(base, [...(listed.get(base) ?? []), /[/?[\]{}\\!]/.test(name) ? '' : name]);
  }
  /** @type {string[]} */
  const found = [];
  /** @type {string[]} */
  const unread = [];
  for (const [base, regexes] of byBase) {
    const names = /** @type {string[]} */ (listed.get(base));
    const run = spawnSync(rg, ['--no-config', '--files', '--hidden', '--no-ignore', '--null', ...(!everywhere ? ['--glob', '!**/node_modules/**', '--glob', '!**/.git/**']
      : names.every(Boolean) ? names.flatMap(name => ['--glob', name]) : [])],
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
    // `rg: ./apps: Permission denied (os error 13)`. The text is a hint only: a
    // name may hold a line of its own. One that names no folder in here that is
    // there, or an exit code without a line: not complete.
    const lines = (run.stderr ?? '').split('\n').filter(Boolean);
    if (run.status !== 0 && run.status !== 1 && !lines.length) complete = false;
    for (const line of lines) {
      const [, named, reason] = /^(?:rg: )?(.+?): ([^:]*\(os error \d+\))$/.exec(line) ?? [];
      if (/\(os error 2\)$/.test(reason ?? '')) continue; // gone while it was searched
      const dir = named === undefined ? '' : resolve(base, named);
      if (!dir || !isWithin(dir, base) || !present(dir) || UNSPELLED.test(dir)) { complete = false; continue; }
      if (unread.includes(dir)) continue;
      unread.push(dir);
      onNotice(`Pion: commands may not change anything in ${dir} now: it cannot be searched (${reason}), so Pion cannot tell which files in it to protect. Make it readable for yourself to change that.`);
    }
    for (const relative of (run.stdout ?? '').split('\0')) {
      if (!relative) continue;
      const path = join(base, relative);
      if (!regexes.some(regex => regex.test(path))) continue;
      if (found.length >= limit) {
        onNotice(`Pion: more than ${limit} files match wildcard write-denies; only the first ${limit} are OS-protected on Linux this session.`);
        return { files: found, complete: false, unread };
      }
      found.push(path);
    }
  }
  return { files: found, complete, unread };
}

const MAX_PINNED_FOLDERS = 300;
/** A sandbox rule cannot name these: a line break, or another control
 * character but the tab (measured on macOS: such a rule holds nothing). */
const UNSPELLED = /[\x00-\x08\x0a-\x1f\ufffd]/;

/** macOS: a rule with a wildcard closes a file where it lies. Moved along with
 * its folder, to a temp folder for one, it would be open. So every folder that
 * holds such a file is pinned: neither it nor one above it can be moved. Point
 * in time; before each command the list is made again. When it cannot be
 * complete (too many, a search that failed, a folder whose name no rule can
 * spell), such files are closed in all other folders that can be written.
 * node_modules and folders called `.git` are searched too: a `.env` or a key
 * file in a package moves along with the folder around it like any other.
 * `unread`: folders that could not be searched, to be closed whole. A command
 * can then not make one readable again and move what is in it.
 * @param {string[]} patterns resolved rules of the form `root/**\/name`
 * @param {{ timeoutMs?: number, rg?: string, onNotice?: (message: string) => void }} [options] @returns {{ folders: string[], complete: boolean, unread: string[] }} */
export function foldersWithSecrets(patterns, options = {}) {
  const { files, complete, unread } = existingMatches(patterns, { timeoutMs: 2000, limit: 20000, everywhere: true, ...options });
  const found = unique(files.filter(path => !ENV_TEMPLATES.includes(basename(path))).map(path => onDisk(dirname(path)))).sort();
  const folders = found.filter(folder => !UNSPELLED.test(folder));
  return { folders: folders.slice(0, MAX_PINNED_FOLDERS), complete: complete && folders.length === found.length && folders.length <= MAX_PINNED_FOLDERS, unread };
}

/** A small file that a command may have made: never a pipe that keeps Pion
 * waiting, never through a link. @param {string} path real path */
const smallFile = path => /** @type {Buffer} */ (readRealFile(path, { max: 1024 * 1024 })).toString('utf8');

/** What decides which code git runs, in a git folder. `config.worktree` counts
 * with extensions.worktreeConfig on, and `commondir` sends git to another
 * folder for the rest. `modules` holds the git folders of submodules, with
 * their own hooks and config: `git submodule update --init` takes over one
 * that lies ready there. Rules for the names in it do not help: a prepared
 * folder can be moved in whole, or linked. So it is closed whole.
 * Each name with its rule with a wildcard, for many repositories on macOS.
 * Plain paths there cost time with the square of their number: 3 s per command
 * for 200 repositories, against a few tenths in this form. They match the same
 * names: not `config.lock`, which git must be able to make, or it stops where
 * it would go on with a warning (`git checkout` of a remote branch). */
const GIT_CONTROL_RULES = { hooks: 'hook*s', config: 'c*onfig', 'config.worktree': 'config.w*orktree', commondir: 'commondi*r', modules: 'module*s' };
const GIT_CONTROL = Object.keys(GIT_CONTROL_RULES);
/** The folders among them: what lies in one is closed with it. */
const GIT_CONTROL_FOLDERS = ['hooks', 'modules'];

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
 * @param {string} cwd @param {NodeJS.Platform} platform @param {(message: string) => void} [onNotice]
 * @param {string[]} [names] how to close the control files on macOS
 * @returns {string[]} write denies
 */
export function gitProtections(cwd, platform, onNotice = () => {}, names = GIT_CONTROL) {
  const git = join(cwd, '.git');
  /** @param {string} path @param {unknown} error */
  const whole = (path, error) => {
    onNotice(`Pion: commands may not change anything in ${path} now: it cannot be read (${why(error)}), so Pion cannot tell what to protect in it. Make it readable for yourself to change that.`);
    return path;
  };
  /** The control files of one git folder. macOS denies a path that is not
   * there yet, so it needs no look. bwrap protects existing paths only.
   * @param {string} dir @returns {string[]} */
  const control = dir => {
    if (platform !== 'linux') return names.map(name => join(dir, name));
    try { const there = readdirSync(dir); return GIT_CONTROL.filter(name => there.includes(name)).map(name => join(dir, name)); }
    catch (error) { return gone(error) ? [] : [whole(dir, error)]; }
  };
  /** A git folder, with the git folders of its linked worktrees: git makes
   * those itself (`git worktree add`), so they are named one by one.
   * @param {string} dir @returns {string[]} */
  const folder = dir => {
    const denies = control(dir);
    if (denies[0] === dir) return denies;
    try { for (const name of readdirSync(join(dir, 'worktrees'))) denies.push(...control(join(dir, 'worktrees', name))); }
    catch (error) { if (!gone(error)) denies.push(whole(join(dir, 'worktrees'), error)); }
    return denies;
  };
  /** @type {import('node:fs').Stats | undefined} */
  let entry;
  try { entry = lstatSync(git); } catch (error) { if (!gone(error)) return [whole(git, error)]; /* else no repository (yet) */ }
  // macOS denies paths that do not exist yet (this also leaves `git init` at
  // the project root to the user). bwrap protects existing paths only.
  if (!entry) return control(git);
  if (entry.isDirectory()) return folder(git);
  if (entry.isSymbolicLink()) {
    // The repository is where the link leads. The link itself: bwrap cannot mount on one.
    try { return [...(platform === 'linux' ? [] : [git]), ...folder(realpathSync(git))]; } catch (error) { return [whole(git, error)]; }
  }
  // Not a file either (a pipe): nothing git can use, and nothing to put in its place.
  if (!entry.isFile()) return [git];
  // Worktree or submodule checkout: `.git` points at the real git dir.
  /** @type {RegExpExecArray | null} */
  let match = null;
  try { match = /^gitdir:\s*(.+)$/m.exec(smallFile(join(realpathSync(cwd), '.git'))); } catch { /* unreadable or no longer a file: closed as it is, like one that names nothing */ }
  if (!match) return [git];
  const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(cwd, match[1].trim());
  let common = gitdir;
  try { common = resolve(gitdir, smallFile(join(realpathSync(gitdir), 'commondir')).trim()); }
  catch (error) { if (!gone(error)) return [git, whole(gitdir, error)]; /* else not a worktree */ }
  return [git, ...unique([common, gitdir].flatMap(control))];
}

const MAX_REPOSITORIES = 200;
const MAX_LISTED_FOLDERS = 50000;
const REPOSITORY_DEPTH = 3;

/** @typedef {{ found: string[], around: string[], unread: {dir: string, error: unknown}[] }} Repositories */

/** The folders around repositories, up to and with `root`, that are none
 * themselves. A command may break a repository (it must be able to write HEAD);
 * git then looks for one in these, so a command may not make one there.
 * @param {string} root @param {string[]} found */
function foldersAround(root, found) {
  /** @type {Set<string>} */
  const around = new Set();
  for (const repository of found) {
    for (let dir = repository; dir !== root && isWithin(dir, root);) { dir = dirname(dir); around.add(dir); }
  }
  return [...around].filter(dir => !found.includes(dir));
}

/** The repositories in a folder the user works in: itself and up to
 * three levels down, without node_modules and what lies in hidden folders. A
 * command may make a `.git` anywhere there, so one never ends the search.
 * Undefined when there are too many to protect one by one. `unread`: folders
 * that cannot be listed, so that a repository in them would go unseen.
 * @param {string} root real path @param {number} depth @param {{ repositories?: number, folders?: number }} [limits] @returns {Omit<Repositories, 'around'> | undefined} */
function repositoriesIn(root, depth, { repositories = MAX_REPOSITORIES, folders = MAX_LISTED_FOLDERS } = {}) {
  /** @type {string[]} */
  const found = [];
  /** @type {{dir: string, error: unknown}[]} */
  const unread = [];
  let listed = 0;
  let level = [{ dir: root, leaf: false }];
  for (let at = 0; at <= depth && level.length; at++) {
    /** @type {typeof level} */
    const next = [];
    for (const { dir, leaf } of level) {
      if (++listed > folders) return undefined;
      /** @type {import('node:fs').Dirent[]} */
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); }
      catch (error) { if (!gone(error)) unread.push({ dir, error }); continue; /* else a file by now, or gone */ }
      if (entries.some(entry => entry.name.toLowerCase() === '.git') && found.push(dir) > repositories) return undefined;
      if (leaf) continue;
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name.toLowerCase() !== '.git') next.push({ dir: join(dir, entry.name), leaf: entry.name.startsWith('.') });
      }
    }
    level = next;
  }
  return { found, unread };
}

const MAX_PROJECT_FOLDERS = 200000;

/** The repositories in the project folder, besides its own: a folder with many
 * clones, submodules, linked worktrees. Listed once, when the session starts:
 * one the agent clones later stays open until the next session, or cloning
 * would fail. Sorted: the same ones come first every time.
 * @param {string} cwd @param {{ folders?: number }} [limits] @returns {Repositories} */
export function projectRepositories(cwd, { folders = MAX_PROJECT_FOLDERS } = {}) {
  const project = onDisk(resolveToolPath(cwd, cwd));
  const all = repositoriesIn(project, REPOSITORY_DEPTH, { repositories: Infinity, folders });
  // Not skipped: what is not looked into could hold a repository of the user,
  // and a command can make any number of folders.
  if (!all) throw new Error(`The project folder ${project} holds too many folders (more than ${folders} in three levels) to look for git repositories in, so Pion cannot protect them. Start Pion in a smaller folder.`);
  // The project's own `.git` is protected by itself, whether it is there or not.
  return { found: all.found.filter(dir => dir !== project).sort(), around: foldersAround(project, all.found).filter(dir => dir !== project), unread: all.unread };
}

/** Write denies for the repositories in the project folder.
 * @param {Repositories} repositories from projectRepositories
 * @param {NodeJS.Platform} platform @param {(message: string) => void} [onNotice] */
function repositoryDenies({ found, around, unread }, platform, onNotice = () => {}) {
  /** @type {string[]} */
  const denies = [];
  for (const { dir, error } of unread) {
    if (!present(dir)) continue;
    denies.push(dir);
    onNotice(`Pion: commands may not change anything in ${dir} in this session: it could not be looked into when the session started (${why(error)}), so Pion cannot tell whether it holds a git repository. Make it readable for yourself and restart Pion.`);
  }
  // bubblewrap cannot close what is not there (a known gap).
  if (platform !== 'linux') denies.push(...around.map(dir => join(dir, '.git')));
  if (found.length > MAX_REPOSITORIES) onNotice(`Pion: the project folder holds ${found.length} git repositories. Commands can use git in ${MAX_REPOSITORIES} of them; in the others they may not change anything in .git. Start Pion in a smaller folder to work there.`);
  for (const [at, dir] of found.entries()) {
    const git = join(dir, '.git');
    if (UNSPELLED.test(dir)) onNotice(`Pion: the git repository ${dir} is not protected, because no rule can spell its name. Check its hooks and config before you use git there.`);
    else if (at < MAX_REPOSITORIES) denies.push(...gitProtections(dir, platform, onNotice, Object.values(GIT_CONTROL_RULES)));
    else if (platform !== 'linux' || present(git)) denies.push(git);
  }
  return unique(denies);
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
 * refusal comes with a reason: the `.git` entry itself, any hooks or modules
 * directory and any config file inside the project's `.git`, inside that of a
 * repository in the project folder, and outside the project inside any `.git`.
 * Case-insensitive, as on macOS.
 * @param {string} target absolute path @param {string} cwd @param {string[]} [repositories] from projectRepositories, with the folders around them */
export function isGitProtectedPath(target, cwd, repositories = []) {
  const path = target.toLowerCase();
  /** @param {string} git */
  const closedIn = git => {
    if (path === git) return true;
    if (!isWithin(path, git)) return false;
    const parts = path.slice(git.length + 1).split('/');
    return parts.some(part => GIT_CONTROL_FOLDERS.includes(part)) || GIT_CONTROL.includes(parts[parts.length - 1]);
  };
  const roots = unique([cwd, resolveToolPath(cwd, cwd)]).map(root => root.toLowerCase());
  if (roots.some(root => isWithin(path, root))) return [...roots, ...repositories.map(root => root.toLowerCase())].some(root => closedIn(join(root, '.git')));
  const parts = path.split('/');
  return parts.some((part, at) => part === '.git' && closedIn(parts.slice(0, at + 1).join('/')));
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
 * @param {NodeJS.Platform} platform @param {Dangling} dangling one of them that is a link to nowhere is noted there */
function withoutLinuxPlaceholders(denies, roots, platform, dangling) {
  if (platform !== 'linux') return denies;
  const missing = roots.flatMap(root => ['.pi', '.agents', '.env'].map(name => denyPattern(name, root, dangling))).filter(path => !present(path));
  return denies.filter(path => !missing.some(absent => isWithin(path, absent)));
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
 * @param {{ onNotice?: (message: string) => void, path?: string, platform?: NodeJS.Platform, roots?: ReturnType<typeof writeRoots> }} [options]
 *   `path`: PATH, for tests. `roots`: the write roots, where they were worked out already
 * @returns {{ denies: string[], rules: string[], secretDenies: string[], templates: string[] }}
 */
export function homeContentRules(config, allowances, cwd, options = {}) {
  if (!config.protectHome) return { denies: [], rules: [], secretDenies: [], templates: [] };
  const home = onDisk(resolveToolPath('~', cwd));
  const { project, roots, places } = options.roots ?? writeRoots(config, allowances, cwd);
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
    also: TRASH_FOLDERS.flatMap(resolved).filter(present), alsoKeep: [...writable, ...grants] });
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
  const tools = [...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? [])].flatMap(path => { try { return [real(path)]; } catch { return []; } });
  /** @type {string[]} */ const bases = [];
  /** Searched whole, so a grant inside it needs no rules of its own. @type {string[]} */ const searched = [];
  /** @type {string[]} */ const repositories = [];
  /** @type {string[]} */ const secrets = [];
  /** @type {string[]} */ const templates = [];
  /** @type {Set<string>} */ const tooMany = new Set();
  /** Not to be listed, so closed whole. @type {string[]} */ const unread = [];
  /** @type {string[]} */ const around = [];
  for (const root of [...writes].sort((a, b) => a.length - b.length)) {
    const base = fixedPart(root);
    if (TEMP_FOLDERS.includes(root) || isWithin(base, project)) continue;
    const tool = (isWithin(base, home) && base.slice(home.length + 1).startsWith('.')) || tools.some(folder => isWithin(base, folder));
    const below = repositoriesIn(base, tool ? 1 : REPOSITORY_DEPTH);
    if (!below) {
      tooMany.add(root);
      onNotice(`Pion: commands may not write to ${root} now: it holds too many folders or git repositories to protect (more than ${MAX_REPOSITORIES} repositories). Allow the ones you work on instead.`);
    }
    // The folder may lie in a `.git` itself.
    const inside = base.toLowerCase().split('/').indexOf('.git');
    for (const { dir, error } of below?.unread ?? []) {
      unread.push(dir);
      onNotice(`Pion: commands may not change anything in ${dir} now: it cannot be listed (${why(error)}), so Pion cannot tell what to protect in it. Make it readable for yourself to change that.`);
    }
    repositories.push(...(below?.found ?? []).filter(dir => root === base || insideRoots(join(dir, '.git/config'), [root])),
      ...(inside > 0 ? [base.split('/').slice(0, inside).join('/')] : []));
    if (platform !== 'linux') around.push(...foldersAround(base, below?.found ?? []).map(dir => join(dir, '.git')));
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
    writeDenies: [...secrets, ...unread, ...around.filter(git => !repositories.includes(dirname(git))), ...bases.flatMap(base => [join(base, '.pi'), join(base, '.agents')]), ...unique(repositories).flatMap(dir => gitProtections(dir, platform, onNotice))],
  };
}

/** macOS: the user's terminals. To read one is to read what is typed there. */
const TERMINALS = ['/dev/tty*', '/dev/pty*', '/dev/cu.*', '/dev/console'];

/** @param {PolicyConfig} config @param {string} cwd @param {string[]} added secrets of added folders, from addedFolders
 * @param {(message: string) => void} [onNotice] @param {Dangling} [dangling] */
const heldFolders = (config, cwd, added, onNotice, dangling) => foldersWithSecrets(unique([
  ...denyPatterns([...config.filesystem.denyRead, ...config.filesystem.denyWrite], cwd, dangling), ...added].filter(rule => rule.includes('/**/'))), { onNotice });

/** @typedef {ReturnType<typeof observe>} Observed */

/** One look at what a command can change between two tool calls, and the rules
 * must follow at once: where commands may write, which folders hold a closed
 * file (macOS) and what lies in the home folder. buildRuntimeConfig makes the
 * rules from this look, and sameLook compares a later one with it: what is
 * compared is what the rules were made from, never a list kept beside it
 * (test/pin-invariants).
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd @param {NodeJS.Platform} [platform] */
export function observe(config, allowances, cwd, platform = process.platform) {
  /** @type {string[]} */ const notices = [];
  const onNotice = (/** @type {string} */ message) => { notices.push(message); };
  /** @type {Dangling} */ const dangling = new Map();
  const roots = writeRoots(config, allowances, cwd, onNotice);
  // Linux restores write mounts inside read-denied directories. Such a grant
  // would expose their contents, so it cannot survive a read deny.
  const writes = roots.roots.filter(path => {
    try { return !matchesDeniedPath(path, cwd, config.filesystem.denyRead); }
    catch { return false; /* a link to nowhere by now */ }
  });
  const added = addedFolders(writes, config, cwd, { platform, onNotice });
  // macOS lets a command replace a folder it may write by a link, unless a deny
  // lies in it; Linux never does. So there is nothing to hold there.
  const held = platform === 'darwin' ? heldFolders(config, cwd, added.secrets, onNotice, dangling) : { folders: [], complete: true, unread: [] };
  return { writes, added, held, home: homeContentRules(config, allowances, cwd, { onNotice, platform, roots }), dangling, notices };
}

/** The look to take before a tool call: all of it before a command, where
 * folders are held in place (macOS). Otherwise the home folder alone: a file
 * tool moves no folder, and nothing else is compared.
 * @param {boolean} command @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd @param {NodeJS.Platform} [platform]
 * @returns {{ home: Observed['home'], held?: Observed['held'] }} */
export function lookBefore(command, config, allowances, cwd, platform = process.platform) {
  return command && platform === 'darwin' ? observe(config, allowances, cwd, platform) : { home: homeContentRules(config, allowances, cwd, { platform }) };
}

/** Whether a later look shows what the rules were made from: all of it, or the
 * home folder alone (`{ home }`).
 * @param {{ home: Observed['home'], held?: Observed['held'] }} now @param {Observed} last */
export function sameLook(now, last) {
  // ripgrep reports in any order.
  const key = (/** @type {Observed['held']} */ { folders, complete, unread }) => [String(complete), ...folders, '', ...[...unread].sort()].join('\0');
  return now.home.rules.join('\0') === last.home.rules.join('\0') && (!now.held || key(now.held) === key(last.held));
}

/** The environment templates commands may read: not one that a rule names.
 * @param {{ filesystem: { denyRead: string[] } }} config */
const envTemplates = config => ENV_TEMPLATES.filter(name => !config.filesystem.denyRead.some(deny => deny.toLowerCase() === name));

/** @param {PolicyConfig} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ platform?: NodeJS.Platform, onNotice?: (message: string) => void, repositories?: Repositories, observed?: Observed }} [options]
 *   `repositories`: those in the project folder when the session started; without it, those that are there now.
 *   `observed`: the look to make the rules from; without it, one is taken now
 * @returns {Omit<import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig, 'filesystem'> & { filesystem: { denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[] } }} */
export function buildRuntimeConfig(config, allowances, cwd, options = {}) {
  const { platform = process.platform, onNotice } = options;
  const project = onDisk(resolveToolPath(cwd, cwd));
  const repositories = options.repositories ?? projectRepositories(cwd);
  const { writes, added, held, home: homeContent, notices, ...observed } = options.observed ?? observe(config, allowances, cwd, platform);
  for (const message of notices) onNotice?.(message);
  const dangling = new Map(observed.dangling);
  // One that lies in another adds nothing, and a command could replace it while
  // the next one starts.
  const allowWrite = writes.filter(root => !added.tooMany.has(root)).filter((root, _, writes) => !writes.some(other => other !== root && !other.includes('*') && isWithin(fixedPart(root), other)));
  // A pin holds a folder in place (macOS). Only where there is something: a
  // pinned place cannot be made either.
  const pins = platform === 'darwin' ? [...allowWrite.map(fixedPart).filter(present), ...held.folders].map(root => join(root, '.pion-pin')) : [];
  // Then what a rule closes by its name is closed by that name in every folder
  // commands may write: for reading where the rule is one for reading.
  const named = (/** @type {string[]} */ rules) => held.complete ? [] : allowWrite.map(fixedPart).flatMap(root =>
    unique(denyPatterns(rules, cwd, dangling).filter(rule => rule.includes('/**/')).map(rule => join(root, rule.slice(rule.indexOf('/**/') + 1)))));
  const elsewhere = named(config.filesystem.denyRead), elsewhereWrite = named(config.filesystem.denyWrite);
  if (!held.complete) onNotice?.('Pion: cannot hold every folder with .env or key files in place (too many, a search that did not finish, or a folder name with a line break or control character in it), so commands cannot use .env files in temporary and other allowed folders either, nor write key files there.');
  // By its real path: macOS holds a deny of something missing to the letter.
  const writeDenies = withoutLinuxPlaceholders(unique([...denyPatterns(config.filesystem.denyWrite, cwd, dangling), ...gitProtections(project, platform, onNotice), ...repositoryDenies(repositories, platform, onNotice), ...added.writeDenies, ...held.unread, ...elsewhere, ...elsewhereWrite, ...pins]), [cwd, ...added.bases], platform, dangling);
  const denies = platform === 'linux'
    ? unique([...writeDenies, ...expandWriteDenies(writeDenies, { onNotice })])
    : writeDenies;
  const readDenies = unique([...denyPatterns(config.filesystem.denyRead, cwd, dangling), ...added.secrets, ...elsewhere,
    ...(platform === 'darwin' ? TERMINALS : []), ...homeContent.secretDenies, ...homeContent.rules]);
  // macOS closes such a link by its name. bubblewrap cannot mount on a link and
  // would fail every command; nothing lies behind this one, and once something
  // does, the rule is resolved like any other.
  for (const path of dangling.keys()) onNotice?.(`Pion: ${path} is on the deny list and is a link that leads nowhere. ${platform === 'linux' ? 'There is nothing behind it to close' : 'It stays closed by its name'}; remove the link, or mount what it leads to and restart Pion.`);
  const closable = (/** @type {string[]} */ paths) => platform === 'linux' ? paths.filter(path => !dangling.has(path) && ![...dangling.values()].includes(path)) : paths;
  return {
    network: { ...config.network, allowedDomains: allowedDomains(config, allowances),
    // macOS: lets commands listen on and connect to every local port, which
    // includes any local proxy or forwarder. Only by an explicit grant, and
    // suspended in closed mode. Linux ignores it (the sandbox has its own loopback).
    allowLocalBinding: localPortsAllowed(config, allowances) },
    filesystem: {
      // Linux: the runtime itself expands wildcard read-denies on every command.
      denyRead: closable(readDenies),
      // OS reads are default-allow. Runtime allowRead means an exception to
      // denyRead, unlike our tool-layer prompt grants, and can expose secrets.
      // No grant goes here: only the environment templates `.env.*` would hide,
      // unless a rule names one of them.
      allowRead: unique([...envTemplates(config).map(name => resolvePolicyPattern(`**/${name}`, cwd)), ...added.templates, ...homeContent.templates]),
      allowWrite,
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: closable(denies.filter(path => !denies.some(parent => parent !== path &&
        !parent.includes('*') && isWithin(path, parent)))),
    },
    // macOS: lets sandboxed programs reach the system certificate service.
    // Go tools (gh, terraform, kubectl) cannot verify TLS without it, even
    // against organization hosts. The runtime documents that service as a
    // possible exfiltration route; Pion accepts that in every mode.
    enableWeakerNetworkIsolation: true,
    git: { safeDirectories: unique([...gitSafeDirectories(cwd), ...repositories.found.slice(0, MAX_REPOSITORIES), ...added.repositories]) },
  };
}
