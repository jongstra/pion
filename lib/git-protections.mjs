// Split from sandbox-policy.mjs, which was adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { gone, isWithin, onDisk, present, readRealFile, resolveToolPath, sameSpelling, UNSPELLED, why } from './paths.mjs';

// Git runs code outside the sandbox the next time the user uses it: hooks,
// and what its config names. So what decides that code is closed for commands
// and for the write tools, in the project's own repository, in the
// repositories that lie in the project folder, and in every added folder.
// Here: which repositories there are, and which paths in them to close.

const unique = (/** @type {string[]} */ values) => [...new Set(values)];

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

export const MAX_REPOSITORIES = 200;
const MAX_LISTED_FOLDERS = 50000;
export const REPOSITORY_DEPTH = 3;

/** @typedef {{ found: string[], around: string[], unread: {dir: string, error: unknown}[] }} Repositories */

/** The folders around repositories, up to and with `root`, that are none
 * themselves. A command may break a repository (it must be able to write HEAD);
 * git then looks for one in these, so a command may not make one there.
 * @param {string} root @param {string[]} found */
export function foldersAround(root, found) {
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
export function repositoriesIn(root, depth, { repositories = MAX_REPOSITORIES, folders = MAX_LISTED_FOLDERS } = {}) {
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
 * @param {NodeJS.Platform} platform @param {import('./display.mjs').Notice} [onNotice] */
export function repositoryDenies({ found, around, unread }, platform, onNotice = () => {}) {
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
    if (UNSPELLED.test(dir)) onNotice(`Pion: the git repository ${dir} is not protected, because no rule can spell its name. Check its hooks and config before you use git there.`, true);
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

/** Folders git reads for this project besides the project itself: the
 * repository root when Pion runs in a subfolder, and for a linked worktree or
 * submodule the git directory its `.git` file points to. A command may write
 * that file, so its word is not enough: the git directory must name this
 * checkout in return, from a place outside it. Git writes both sides.
 * @param {string} cwd @param {string} home real path */
export function gitReadRoots(cwd, home) {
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
