import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { homedir, type as osType } from 'node:os';
import { dirname, basename, isAbsolute, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Pi's two spellings, in the same order for live calls and replayed history.
 * @param {{ path?: unknown, file_path?: unknown }} input */
export function toolPath(input) {
  return typeof input?.path === 'string' ? input.path : typeof input?.file_path === 'string' ? input.file_path : undefined;
}

/** Match Pi's accepted input forms before resolving symlinks. @param {string} input @param {string} cwd */
export function normalizeToolPath(input, cwd) {
  const path = input.startsWith('file://') ? fileURLToPath(input) : input.replace(/^~(?=$|\/)/, homedir);
  if (path.includes('\0')) throw new Error('Invalid file path');
  return resolve(cwd, path);
}

class DanglingLinkError extends Error {}

/** Resolve even a new file through its nearest existing parent. Fail on dangling links. @param {string} input @param {string} cwd */
export function resolveToolPath(input, cwd) {
  let path = normalizeToolPath(input, cwd);
  const tail = [];
  for (;;) {
    // Most credential paths are absent. Walk up without throwing for each
    // missing component. A dangling link has an entry and must fail closed.
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info || path === '/') {
      try { return resolve(realpathSync(path), ...tail); }
      catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT' && info?.isSymbolicLink()) {
          throw new DanglingLinkError('Dangling symlink path is not permitted');
        }
        throw error;
      }
    }
    tail.unshift(basename(path));
    path = dirname(path);
  }
}

/** The path as it is spelled on disk, as far as it exists: macOS finds
 * `~/documents` where `~/Documents` is. @param {string} path absolute */
export function onDisk(path) {
  const tail = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      if (present(at)) return join(realpathSync.native(at), ...tail);
    } catch { /* look at the folder it is in */ }
    if (at === dirname(at)) return path;
    tail.unshift(basename(at));
  }
}

/** Match a grant by its original name even if the path is now a dangling link.
 * Project folders also use the spelling on disk.
 * @param {string} named @param {string} cwd @param {(path: string) => string} [spelling] */
export function removalPaths(named, cwd, spelling = path => path) {
  const paths = [];
  try {
    paths.push(normalizeToolPath(named, cwd));
    paths.push(spelling(resolveToolPath(named, cwd)));
  } catch { /* Keep any name we could resolve. */ }
  return paths;
}

/** @type {Map<string, RegExp>} */
const regexCache = new Map();

/**
 * Pion's own wildcard rule, for deny lists and grants alike: `*` matches any
 * run of characters, `/` included; every other character (including `?`) is
 * literal. Cached: patterns are static and this runs on every guarded tool
 * call. Deny lists compare case-insensitively (over-blocking on Linux is the
 * safe side); grants compare exactly.
 * @param {string} pattern
 * @param {{ignoreCase?: boolean}} [options]
 * @returns {RegExp}
 */
export function wildcardRegExp(pattern, { ignoreCase = false } = {}) {
  const key = `${ignoreCase ? 'i' : 's'}:${pattern}`;
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*')}$`, ignoreCase ? 'is' : 's');
    regexCache.set(key, re);
  }
  return re;
}

/** Whether a path is a folder or lies in it. The one place this is spelled out
 * (test/pin-invariants): `/` holds everything, `/a` does not hold `/ab`, and a
 * folder holds itself; where it must not, the caller says `path !== root` first.
 * Both are compared as they are written, so the caller spells both the same way.
 * @param {string} path @param {string} root */
export const isWithin = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : root + '/');

/** Keep rules in order, omitting children already covered by a literal folder.
 * A wildcard can be covered, but never covers another rule by itself.
 * @param {string[]} rules absolute paths and patterns */
export function outermostRules(rules) {
  const folders = new Set(rules.filter(rule => !rule.includes('*')));
  return rules.filter(rule => {
    for (let i = 0; i < rule.length && rule[i] !== '*'; i++) {
      if (rule[i] !== '/') continue;
      // Check both spellings of a parent, including / and gitdirs ending
      // in a slash. A rule never covers itself.
      if (folders.has(rule.slice(0, i))) return false;
      if (i + 1 < rule.length && folders.has(rule.slice(0, i + 1))) return false;
    }
    return true;
  });
}

/** Whether a path lies in one of these roots: folders, or rules with a `*`.
 * Both sides are real paths and are compared as they are: looked up again,
 * they could lead elsewhere by now.
 * @param {string} path @param {string[]} roots as from writeRoots */
export function insideRoots(path, roots) {
  return roots.some(root => root.includes('*') ? wildcardRegExp(root).test(path) : isWithin(path, root));
}

/** The place a rule starts from: the path itself, or what comes before its `*`.
 * @param {string} path */
export const fixedPart = path => path.includes('*') ? dirname(path.slice(0, path.indexOf('*')) + 'x') : path;

/** Whether an error says that nothing is there. Every other one (no permission,
 * a loop, a name too long) leaves that unknown, and a command can bring it about:
 * `chmod 000` on a folder. So what cannot be listed or read is protected whole,
 * never skipped. @param {unknown} error */
export const gone = error => ['ENOENT', 'ENOTDIR'].includes(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? '');
/** Whether something is at a path, or may be: a link to nowhere is something.
 * @param {import('node:fs').PathLike} path */
export const present = path => {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
  catch (error) { return !gone(error); }
};

/** What went wrong, in a word: the code of a file error, else its message. @param {unknown} error */
export const why = error => /** @type {NodeJS.ErrnoException} */ (error)?.code ?? (error instanceof Error ? error.message : String(error));

/** A sandbox rule cannot name these: a line break, or another control
 * character but the tab (measured on macOS: such a rule holds nothing). */
export const UNSPELLED = /[\x00-\x08\x0a-\x1f\ufffd]/;

/** macOS has several names for one place: upper and lower case, two spellings
 * of a letter, the volume it is on. @param {string} path */
export const sameSpelling = path => osType() === 'Darwin' ? path.normalize('NFD').toLowerCase().replace(/^\/system\/volumes\/data(?=\/)/, '') : path;

/** Where a path is, whatever lies there: a link at its end is followed only when
 * no process of the user could have put it there (macOS: /tmp).
 * @param {string} path absolute, or as a tool takes it @param {string} cwd */
export function ownPlace(path, cwd) {
  let at = normalizeToolPath(path, cwd);
  for (let links = 0; ; links++) {
    if (at === '/') return at;
    const dir = resolveToolPath(dirname(at), cwd), own = join(dir, basename(at));
    /** @type {string | undefined} */ let target;
    try { target = readlinkSync(own); } catch { /* not a link, or not there */ }
    if (target === undefined || links > 40) return own;
    try { accessSync(dir, constants.W_OK); return own; } catch { at = resolve(dir, target); }
  }
}

/** Whether a path is reached through one of `roots` (real paths, or rules with
 * a `*`) and ends outside them. Whoever may write there chose where it leads.
 * `end` is where the caller resolved the path to and what it goes on to use: a
 * command that keeps running can change the answer, so a path is never
 * resolved again. A rule with a `*` covers what it matches, not the folder it
 * starts in.
 * @param {string} input @param {string} end real path @param {string[]} roots @param {string} cwd */
export function leadsOut(input, end, roots, cwd) {
  // Called by its own name: nothing led it anywhere.
  if (sameSpelling(end) === sameSpelling(normalizeToolPath(input, cwd))) return false;
  // `x/*` and `x/**` hold x itself; a `**\/` in the middle may stand for nothing.
  const rules = roots.map(sameSpelling);
  const passes = rules.flatMap(root => root.includes('*') ? [root, root.replace(/(?:\/\*+)+$/, '') || '/', root.replaceAll('**/', '**')] : [root]);
  // Not so where that would leave a wildcard at the end: `x*/**` holds no file `xy`.
  const holds = rules.map(root => { const start = root.replace(/\/\*+$/, '') || '/'; return start.includes('*') ? root : start; });
  const parts = normalizeToolPath(input, cwd).split('/').filter(Boolean);
  let at = '/', passed = false;
  for (let links = 0; parts.length;) {
    const part = /** @type {string} */ (parts.shift());
    if (part === '..') { at = dirname(at); continue; }
    if (part === '.') continue;
    const next = join(at, part);
    passed ||= insideRoots(sameSpelling(next), passes);
    /** @type {string | undefined} */ let target;
    try { target = readlinkSync(next); } catch { /* not a link, or not there */ }
    if (target === undefined) { at = next; continue; }
    if (++links > 40) return true;
    parts.unshift(...target.split('/').filter(Boolean));
    if (isAbsolute(target)) at = '/';
  }
  return passed && !insideRoots(sameSpelling(end), holds);
}

/** Resolve a policy pattern's concrete parent while preserving its * wildcards.
 * @param {string} pattern @param {string} cwd */
export function resolvePolicyPattern(pattern, cwd) {
  const path = normalizeToolPath(pattern, cwd);
  if (!path.includes('*')) return resolveToolPath(path, cwd);
  const boundary = path.lastIndexOf('/', path.indexOf('*'));
  return join(resolveToolPath(path.slice(0, boundary) || '/', cwd), path.slice(boundary + 1));
}

// A missing link in a list of rules must not break unrelated lookups.
// Callers still resolve requested targets strictly and keep lexical denies.
/** @param {string} pattern @param {string} cwd */
export function availablePolicyPattern(pattern, cwd) {
  try { return resolvePolicyPattern(pattern, cwd); }
  catch (error) { if (error instanceof DanglingLinkError) return undefined; throw error; }
}

/** Where Pion keeps a project's mode and saved permissions: its own config
 * folder, never the repository. A clone can ship any file it likes, so nothing
 * inside the project may decide what the agent is allowed to do there. The
 * folder name is the project's name plus a hash of its real path.
 * @param {string} cwd @param {string} file @param {string} [agent] */
export function projectStatePath(cwd, file, agent = agentDirectory()) {
  let real = resolve(cwd);
  try { real = realpathSync(real); } catch { /* missing folder: key on the path as given */ }
  const name = basename(real).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'root';
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 16);
  return join(agent, 'projects', `${name}-${hash}`, file);
}

export function agentDirectory() {
  return resolve(process.env.PI_CODING_AGENT_DIR || process.env.PION_AGENT_DIR || `${homedir()}/.pion/agent`);
}

/** Docker and Podman each leave a file. */
export const inContainer = () => existsSync('/.dockerenv') || existsSync('/run/.containerenv');

// What the kernel offers, also where a test reports another platform.
const LINUX = osType() === 'Linux';

/** Open a file by its real path, and only there: no link is followed, at the
 * end or on the way. For the few files Pion opens outside the sandbox.
 * @param {string} path real and absolute @param {number} flags @returns {number} */
export function openRealPath(path, flags) {
  // The caller adds O_NONBLOCK where a command may have put a pipe: without it
  // the open itself waits for the other end, and Pion with it.
  // macOS: O_NOFOLLOW_ANY, which node does not name and which excludes O_NOFOLLOW. Linux: ask where the file really is.
  const fd = openSync(path, flags | (LINUX ? constants.O_NOFOLLOW : 0x20000000), 0o666);
  try {
    if (LINUX && readlinkSync(`/proc/self/fd/${fd}`) !== path) throw new Error(`'${path}' is no longer where it was approved. Try again.`);
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

/** Read a regular file by its real path. It never waits (a pipe) and never
 * reads more than asked: with `size`, only a file of exactly that size, else
 * undefined; with `max`, a larger file is an error.
 * @param {string} path real and absolute @param {{size: number} | {max: number}} bound
 * @returns {Buffer | undefined} */
export function readRealFile(path, bound) {
  return readOpened(openRealPath(path, constants.O_RDONLY | constants.O_NONBLOCK), path, bound);
}

/** The size and time of a regular file at its real path: opened as
 * readRealFile opens it, and nothing of it read.
 * @param {string} path real and absolute @returns {{ size: number, mtimeMs: number }} */
export function statRealFile(path) {
  const fd = openRealPath(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`'${path}' is not a regular file.`);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } finally { closeSync(fd); }
}

/** More than any settings file. */
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;

/** Read a settings file whose place a repository or a command may have filled
 * (`.pi/policy.json`, a file in the project's `.pi`). Links are followed: the
 * user may keep theirs elsewhere. A pipe or a device there must not make Pion
 * wait or read without end, so only a regular file of a sane size is read.
 * @param {string} path @returns {string} */
export function readSettingsFile(path) {
  return /** @type {Buffer} */ (readOpened(openSync(path, constants.O_RDONLY | constants.O_NONBLOCK), path, { max: MAX_SETTINGS_BYTES })).toString('utf8');
}

/** @param {number} fd closed here @param {string} path for messages @param {{size: number} | {max: number}} bound
 * @returns {Buffer | undefined} */
function readOpened(fd, path, bound) {
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`'${path}' is not a regular file.`);
    if ('size' in bound && stat.size !== bound.size) return undefined;
    if ('max' in bound && stat.size > bound.max) throw new Error(`'${path}' is larger than ${bound.max} bytes.`);
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    for (let n = 1; n && read < bytes.length; read += n) n = readSync(fd, bytes, read, bytes.length - read, read);
    return bytes.subarray(0, read);
  } finally { closeSync(fd); }
}
