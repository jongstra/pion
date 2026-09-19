import { resolveToolPath } from "./paths.mjs";

/**
 * Canonical key for a path in the write-guard's session "seen" set: absolute,
 * with `~` expanded. Unlike guard.mjs's canonicalKey this does NOT lowercase —
 * on a case-sensitive filesystem `A.md` and `a.md` are distinct files, and a
 * lowercased key would let a read of one green-light a blind write of the
 * other. The read/edit/write events and the write call all resolve against the
 * same session cwd, with input aliases and symlinks resolved.
 * @param {string} filePath
 * @param {string} cwd
 * @returns {string}
 */
export function writeKey(filePath, cwd) {
  return resolveToolPath(filePath, cwd);
}

/**
 * Whether a `write` should be blocked. The destructive mistake this guards is
 * blindly overwriting a file whose complete, current content has not passed
 * through context. The extension tracks full-read hashes; partial reads and
 * edits alone do not authorize a wholesale replacement. New files are allowed.
 * @param {{exists: boolean, seen: boolean}} a
 * @returns {boolean}
 */
export function shouldBlockWrite({ exists, seen }) {
  return exists && !seen;
}

/**
 * Refusal shown when a write is blocked (an existing, unseen file).
 * @param {string} path
 * @returns {string}
 */
export function writeRefusal(path) {
  return (
    `Pion: write refused — "${path}" already exists and has not been fully read at its current version this ` +
    `session, so write would blindly replace the whole file.\n` +
    `\n` +
    `Read it first. Then either:\n` +
    `  - change part of it with edit — exact oldText, 2-3 surrounding lines so ` +
    `it is unique, one edits[] entry per change; or\n` +
    `  - replace it wholesale with write (allowed after a full, untruncated read of its current version this ` +
    `session).\n` +
    `\n` +
    `If a previous edit failed on OVERLAPPING regions, do NOT retry the same ` +
    `edits — make non-overlapping sequential edits, or read the file fresh and ` +
    `rewrite it with write. Creating new files is always allowed.`
  );
}
