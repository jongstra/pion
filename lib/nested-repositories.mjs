// A repository inside another one, listed there as a submodule: `git status`
// and `git diff` in the outer one also run git in the inner one, with its own
// config, filters and hooks. A command can make and add such a repository, and
// the user's git (or their editor's) then runs what it names, outside the
// sandbox. No rule stops that while cloning must work: a folder prepared
// elsewhere can be moved in. So Pion looks after each tool call and says so.
// It never runs git here: it reads the index itself, which a command can write.
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readRealFile } from './paths.mjs';
import { shown } from './display.mjs';

const GITLINK = 0o160000;
/** More than the index of the largest known repositories. */
const MAX_INDEX_BYTES = 128 * 1024 * 1024;
const MAX_SUBMODULES = 10_000;

/** The paths of the submodule entries in a git index, as bytes. Throws for one
 * it does not understand in full: an entry could be missed.
 * @param {Buffer} index @param {number} [hash] bytes of an object name
 * @returns {Buffer[]} */
export function gitlinks(index, hash = 20) {
  const unknown = (/** @type {string} */ what) => new Error(`not an index Pion can read: ${what}`);
  const end = index.length - hash;
  if (end < 12 || index.toString('latin1', 0, 4) !== 'DIRC') throw unknown('no header');
  const version = index.readUInt32BE(4);
  if (version < 2 || version > 4) throw unknown(`version ${version}`);
  /** @type {Buffer[]} */
  const links = [];
  let at = 12;
  /** @type {Buffer} */
  let path = Buffer.alloc(0);
  for (let left = index.readUInt32BE(8); left > 0; left--) {
    const start = at;
    const flags = start + 40 + hash;
    at = flags + (version > 2 && index[flags] & 0x40 ? 4 : 2);
    let strip = 0;
    if (version === 4) {
      // The name is what stays of the last one, and its own end.
      let byte = index[at++];
      strip = byte & 127;
      while (byte & 128) { byte = index[at++]; strip = (strip + 1) * 128 + (byte & 127); }
      if (strip > path.length) throw unknown('a name');
    }
    const stop = index.indexOf(0, at);
    if (stop < 0 || stop >= end) throw unknown('cut off');
    const rest = index.subarray(at, stop);
    path = version === 4 ? Buffer.concat([path.subarray(0, path.length - strip), rest]) : rest;
    if (!path.length) throw unknown('an entry without a name');
    if ((index.readUInt32BE(start + 24) & 0o170000) === GITLINK && links.push(path) > MAX_SUBMODULES) throw unknown('too many submodules');
    at = version === 4 ? stop + 1 : start + ((stop - start + 8) & ~7);
  }
  // What git must understand is in small letters: entries in another file
  // (split index), or folders in the place of their entries (sparse index).
  while (at < end) {
    if (at + 8 > end) throw unknown('cut off');
    if (index[at] < 0x41 || index[at] > 0x5a) throw unknown('an extension');
    at += 8 + index.readUInt32BE(at + 4);
  }
  if (at !== end) throw unknown('cut off');
  return links;
}

/** Whether a path is there, a link to nowhere included. @param {import('node:fs').PathLike} path */
const there = path => {
  try { lstatSync(path); return true; }
  catch (error) { return !['ENOENT', 'ENOTDIR'].includes(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? ''); }
};
/** @param {string} path @param {string} root */
const isWithin = (path, root) => path.startsWith(root + '/');

/** The git folder a checkout uses, and the one it shares with its worktrees.
 * @param {string} dir @returns {{ git: string, common: string }} */
function gitFolders(dir) {
  let git = join(realpathSync(dir), '.git');
  if (!statSync(git).isDirectory()) {
    const match = /^gitdir:\s*(.+)$/m.exec(/** @type {Buffer} */ (readRealFile(git, { max: 1024 * 1024 })).toString('utf8'));
    if (!match) throw new Error('no git folder');
    git = resolve(dirname(git), match[1].trim());
  }
  git = realpathSync(git);
  // By its place, not by a `commondir` file, which a command may have made.
  return { git, common: basename(dirname(git)) === 'worktrees' ? dirname(dirname(git)) : git };
}

/** @typedef {{ repository: string, nested?: string }} Nested `nested` is missing where the index of the repository cannot be read */

/** Looks for repositories that others list as a submodule. Not the user's own
 * submodules: their git folders lie in `modules` of the outer repository, which
 * commands cannot change. On Linux that holds only for a `modules` that was
 * there at the first look, when the session started.
 * @param {NodeJS.Platform} platform
 * @returns {(repositories: string[]) => Nested[]} */
export function nestedRepositoryWatch(platform) {
  /** @type {Map<string, { state: string, links: Buffer[] }>} */
  const read = new Map();
  /** @type {Map<string, boolean>} */
  const closed = new Map();
  /** The `modules` of a git folder, if commands cannot change it. @param {string} folder @returns {string[]} */
  const closedModules = folder => {
    const modules = join(folder, 'modules');
    if (!closed.has(modules)) closed.set(modules, platform !== 'linux' || there(modules));
    return closed.get(modules) ? [modules] : [];
  };
  /** @param {string} git @param {string} common */
  const submodules = (git, common) => {
    const index = join(git, 'index');
    // Not the size and the time alone: a command can set those.
    const { ino, size, ctimeNs } = lstatSync(index, { bigint: true });
    const state = `${ino} ${size} ${ctimeNs}`;
    const known = read.get(index);
    if (known?.state === state) return known.links;
    const sha256 = /^\s*objectformat\s*=\s*"?sha256/im.test(/** @type {Buffer} */ (readRealFile(join(common, 'config'), { max: 1024 * 1024 })).toString('utf8'));
    const links = gitlinks(/** @type {Buffer} */ (readRealFile(index, { max: MAX_INDEX_BYTES })), sha256 ? 32 : 20);
    read.set(index, { state, links });
    return links;
  };
  return repositories => {
    /** @type {Nested[]} */
    const found = [];
    const queue = repositories.map(dir => ({ dir, trusted: /** @type {string[]} */ ([]) }));
    /** @type {Set<string>} */
    const seen = new Set();
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { dir } = next;
      if (seen.has(dir) || !there(join(dir, '.git'))) continue;
      seen.add(dir);
      try {
        const { git, common } = gitFolders(dir);
        const trusted = [...next.trusted, ...[git, common].flatMap(closedModules)];
        if (!there(join(git, 'index'))) continue;
        for (const link of submodules(git, common)) {
          if (!there(Buffer.concat([Buffer.from(dir + '/'), link, Buffer.from('/.git')]))) continue;
          const nested = join(dir, link.toString());
          let own = false;
          try {
            const inner = gitFolders(nested).git;
            own = lstatSync(join(nested, '.git')).isFile() && trusted.some(modules => isWithin(inner, modules));
          } catch { /* not one of git's own */ }
          if (own) queue.push({ dir: nested, trusted });
          else found.push({ repository: dir, nested });
        }
      } catch { found.push({ repository: dir }); }
    }
    return found;
  };
}

/** What the user reads. @param {Nested} nested @param {string} cwd */
export function nestedRepositoryMessage({ repository, nested }, cwd) {
  const name = (/** @type {string} */ path) => {
    const inside = relative(cwd, path);
    return inside === '' ? 'this project' : shown(inside.startsWith('..') || isAbsolute(inside) ? path : inside);
  };
  return nested === undefined
    ? `Pion: cannot check ${name(repository)} for git repositories inside it, because git's list of its files cannot be read. Look for folders with a .git in it before you use git there.`
    : `Pion: using git in ${name(repository)} may run programs from ${name(nested)}, a git repository inside it. Delete ${name(nested)} unless you trust it.`;
}
