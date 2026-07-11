import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * Canonical key for a path in the write-guard's session "seen" set: absolute,
 * with `~` expanded. Unlike guard.mjs's canonicalKey this does NOT lowercase —
 * on a case-sensitive filesystem `A.md` and `a.md` are distinct files, and a
 * lowercased key would let a read of one green-light a blind write of the
 * other. The read/edit/write events and the write call all resolve against the
 * same session cwd, so plain resolve is enough to match them.
 * @param {string} filePath
 * @param {string} cwd
 * @returns {string}
 */
export function writeKey(filePath, cwd) {
  return resolve(cwd, filePath.replace(/^~(?=$|\/)/, homedir()));
}

/**
 * Whether a `write` should be blocked. The destructive mistake this guards is
 * blindly overwriting a file the model has never looked at (a hallucinated,
 * often truncated copy). A file read or successfully edited this session has
 * passed through context, so rewriting it wholesale is informed and allowed —
 * that unblocks the legitimate "edit failed on overlapping regions, rewrite
 * instead" recovery. Creating a new file is always allowed.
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
    `Pion: write refused — "${path}" already exists and has not been read this ` +
    `session, so write would blindly replace the whole file.\n` +
    `\n` +
    `Read it first. Then either:\n` +
    `  - change part of it with edit — exact oldText, 2-3 surrounding lines so ` +
    `it is unique, one edits[] entry per change; or\n` +
    `  - replace it wholesale with write (allowed once you have read it this ` +
    `session).\n` +
    `\n` +
    `If a previous edit failed on OVERLAPPING regions, do NOT retry the same ` +
    `edits — make non-overlapping sequential edits, or read the file fresh and ` +
    `rewrite it with write. Creating new files is always allowed.`
  );
}
