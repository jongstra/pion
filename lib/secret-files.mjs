// Split from sandbox-policy.mjs, which was adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fixedPart, gone, isWithin, onDisk, present, UNSPELLED } from './paths.mjs';
import { ENV_TEMPLATES, SECRET_FILE_NAMES } from './guard.mjs';
import { blockedWrite } from './display.mjs';

// The files that a rule with a wildcard matches now (`**/.env`, `**/*.key`),
// found with ripgrep: for Linux, which can only protect a path that is there,
// and for macOS, where the folder around such a file must be held in place.
// The one module of the sandbox rules that starts a program (test/pin-invariants).

const unique = (/** @type {string[]} */ values) => [...new Set(values)];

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
// The macOS scan visits even ignored folders. More workers contend for
// directory listings on large trees and can exhaust the two-second budget.
const scanThreads = String(Math.min(4, availableParallelism()));

/**
 * bwrap can only protect concrete paths, and the runtime silently drops
 * wildcard write-denies on Linux. Protect each EXISTING match instead: list
 * files once (ripgrep, hidden and ignored files included, node_modules and
 * .git skipped) and keep those the runtime's own pattern semantics match.
 * Point in time: files created later are covered from the next refresh.
 * @param {string[]} patterns resolved deny patterns
 * @param {{ limit?: number, timeoutMs?: number, rg?: string, onNotice?: import('./display.mjs').Notice }} [options]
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
 * @param {string[]} patterns @param {{ limit?: number, timeoutMs?: number, rg?: string, everywhere?: boolean, onNotice?: import('./display.mjs').Notice }} [options]
 * @returns {{ files: string[], complete: boolean, unread: string[], timedOut?: boolean }} */
function existingMatches(patterns, options = {}) {
  const { limit = MAX_EXPANDED_DENIES, timeoutMs = 5000, rg = 'rg', everywhere = false, onNotice = () => {} } = options;
  let complete = true, timedOut = false;
  /** @type {Map<string, RegExp[]>} */
  const byBase = new Map();
  /** A blank name requires the full walk for this root. Linux relies on
   * concrete paths, so prefilter only the known recursive defaults. Always
   * recheck the complete path below. @type {Map<string, string[]>} */
  const listed = new Map();
  for (const pattern of patterns.filter(p => p.includes('*'))) {
    const base = fixedPart(pattern);
    if (base === '/' || !present(base)) continue; // too broad, or nothing to protect
    byBase.set(base, [...(byBase.get(base) ?? []), runtimeGlobRegExp(pattern)]);
    const tail = pattern.slice(base.length + 1), name = tail.replace(/^\*\*\//, '');
    const simple = !/[/?[\]{}\\!]/.test(name) && (everywhere || (tail.startsWith('**/') && SECRET_FILE_NAMES.includes(name)));
    listed.set(base, [...(listed.get(base) ?? []), simple ? name : '']);
  }
  /** @type {string[]} */
  const found = [];
  /** @type {Set<string>} */
  const unread = new Set();
  const result = () => ({ files: found, complete, unread: [...unread], ...(timedOut && { timedOut }) });
  for (const [base, regexes] of byBase) {
    const names = /** @type {string[]} */ (listed.get(base));
    const scan = everywhere ? ['--threads', scanThreads] : [];
    if (names.every(Boolean)) for (const name of names) scan.push('--glob', name);
    // Exclusions come last so a matching basename cannot override them.
    if (!everywhere) scan.push('--glob', '!**/node_modules/**', '--glob', '!**/.git/**');
    const run = spawnSync(rg, ['--no-config', '--files', '--hidden', '--no-ignore', '--null', ...scan],
    { cwd: base, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
    if (run.error && /** @type {NodeJS.ErrnoException} */ (run.error).code !== 'ETIMEDOUT') {
      if (!everywhere) onNotice(`Pion could not search ${base} (${run.error.message}). Existing files matching wildcard write rules may be unprotected.`, true);
      complete = false;
      continue;
    }
    // macOS applies extra wildcard rules when this search cannot finish.
    // Only Linux relies on the concrete matches alone.
    const timeout = /** @type {NodeJS.ErrnoException | undefined} */ (run.error)?.code === 'ETIMEDOUT';
    timedOut ||= timeout;
    // `rg: ./apps: Permission denied (os error 13)`. The text is a hint only: a
    // name may hold a line of its own. One that names no folder in here that is
    // there, or an exit code without a line: not complete.
    const lines = (run.stderr ?? '').split('\n').filter(Boolean);
    let incomplete = timeout || !!run.signal || (run.status !== 0 && run.status !== 1 && !lines.length);
    for (const line of lines) {
      const [, named, reason] = /^(?:rg: )?(.+?): ([^:]*\(os error \d+\))$/.exec(line) ?? [];
      if (/\(os error 2\)$/.test(reason ?? '')) continue; // gone while it was searched
      const dir = named === undefined ? '' : resolve(base, named);
      if (!dir || !isWithin(dir, base) || !present(dir) || UNSPELLED.test(dir)) { incomplete = true; continue; }
      if (unread.has(dir)) continue;
      unread.add(dir);
      blockedWrite(onNotice, dir, reason);
    }
    if (incomplete) {
      complete = false;
      if (!everywhere) onNotice(`Pion's search for protected files in ${base} ${timeout ? 'timed out' : 'did not finish'}. Only matches found so far have OS write protection.`, true);
    }
    for (const relative of (run.stdout ?? '').split('\0')) {
      if (!relative) continue;
      const path = join(base, relative);
      if (!regexes.some(regex => regex.test(path))) continue;
      if (found.length >= limit) {
        if (!everywhere) onNotice(`Pion found more than ${limit} files matching wildcard write rules. Only the first ${limit} have OS write protection.`, true);
        complete = false;
        return result();
      }
      found.push(path);
    }
  }
  return result();
}

const MAX_PINNED_FOLDERS = 300;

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
 * @param {{ timeoutMs?: number, rg?: string, onNotice?: import('./display.mjs').Notice }} [options] @returns {{ folders: string[], complete: boolean, unread: string[], timedOut?: boolean }} */
export function foldersWithSecrets(patterns, options = {}) {
  const { files, complete, unread, timedOut } = existingMatches(patterns, { timeoutMs: 2000, limit: 20000, everywhere: true, ...options });
  const found = unique(files.filter(path => !ENV_TEMPLATES.includes(basename(path))).map(path => onDisk(dirname(path)))).sort();
  const folders = found.filter(folder => !UNSPELLED.test(folder));
  return { folders: folders.slice(0, MAX_PINNED_FOLDERS), complete: complete && folders.length === found.length && folders.length <= MAX_PINNED_FOLDERS, unread, ...(timedOut && { timedOut }) };
}
