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

/** A message of the conversation, as far as the guard looks at it.
 * @typedef {{ role: string, content?: unknown, toolCallId?: string, isError?: boolean }} SeenMessage */

/** The replacements of one edit call, in the forms pi takes them: a list, one
 * of them, a list as JSON text, and the old pair of fields beside it.
 * @param {Record<string, unknown>} input @returns {{ oldText: string, newText: string }[] | undefined} */
function editsOf(input) {
  let edits = input.edits;
  if (typeof edits === "string") { try { edits = JSON.parse(edits); } catch { return undefined; } }
  const list = Array.isArray(edits) ? [...edits] : edits ? [edits] : [];
  if (typeof input.oldText === "string" && typeof input.newText === "string") list.push({ oldText: input.oldText, newText: input.newText });
  return list.length && list.every((one) => typeof one?.oldText === "string" && one.oldText && typeof one?.newText === "string") ? list : undefined;
}

/** A content with the edits of one call made to it, as pi's edit tool makes
 * them: every old text is looked for in the content as it was, must be there
 * exactly once, and no two may overlap. Undefined where that does not hold
 * to the letter (pi also matches loosely; then the file has to be read again).
 * @param {string} content @param {{ oldText: string, newText: string }[]} edits @returns {string | undefined} */
function edited(content, edits) {
  /** @type {{ at: number, end: number, newText: string }[]} */
  const spots = [];
  for (const { oldText, newText } of edits) {
    const at = content.indexOf(oldText);
    if (at < 0 || content.indexOf(oldText, at + 1) >= 0) return undefined;
    spots.push({ at, end: at + oldText.length, newText });
  }
  spots.sort((a, b) => a.at - b.at);
  if (spots.some((spot, i) => i > 0 && spot.at < spots[i - 1].end)) return undefined;
  let result = "", from = 0;
  for (const { at, end, newText } of spots) { result += content.slice(from, at) + newText; from = end; }
  return result + content.slice(from);
}

/**
 * Every whole content of one file that the model has seen and still has in
 * its context, newest first: what a read of all of it showed, what a write of
 * its own put there, and such a content with its own edits made to it. Read
 * from the conversation, not kept in memory: it is there again after a
 * restart, and gone where a compaction summed it up or pi cut it from the
 * context. Nothing has to be forgotten when a file changes: a write is
 * allowed only when the file IS one of these contents now.
 * @param {readonly SeenMessage[]} messages what the model gets (buildSessionProjection)
 * @param {(path: string) => boolean} same whether a path that a tool was given is this file
 * @returns {string[]}
 */
export function seenContents(messages, same) {
  /** @type {Map<string, { name?: unknown, arguments?: unknown }>} */
  const calls = new Map();
  /** @type {string[]} */
  const seen = [];
  for (const message of messages) {
    const parts = Array.isArray(message.content) ? message.content : [];
    if (message.role === "assistant") {
      for (const part of parts) if (part?.type === "toolCall" && typeof part.id === "string") calls.set(part.id, part);
      continue;
    }
    // A call that failed showed or changed nothing that counts.
    if (message.role !== "toolResult" || message.isError || typeof message.toolCallId !== "string") continue;
    const call = calls.get(message.toolCallId);
    const input = /** @type {Record<string, unknown>} */ (call?.arguments && typeof call.arguments === "object" ? call.arguments : {});
    const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
    if (path === undefined || !same(path)) continue;
    if (call?.name === "write") {
      if (typeof input.content === "string") seen.push(input.content);
    } else if (call?.name === "read") {
      // All of it, as text. A part of a file, an image, or a result that was cut short is not the file.
      // No offset and no limit may be spelled as null: a strict tool schema has the model name every field.
      if (input.offset == null && input.limit == null && parts.length && parts.every((part) => part?.type === "text" && typeof part.text === "string")) {
        // The file comes first; an extension may have put a note of its own after
        // it. So all parts count, and all but the last, down to the first alone:
        // that one last, as the content a later edit is made to.
        for (let end = parts.length; end > 0; end--) seen.push(parts.slice(0, end).map((part) => part.text).join(""));
      }
    } else if (call?.name === "edit" && seen.length) {
      const edits = editsOf(input), next = edits && edited(seen[seen.length - 1], edits);
      if (next !== undefined) seen.push(next);
    }
  }
  return seen.reverse();
}

/** A file as it is now, in words the refusal carries and a later look can
 * compare with: its size and when it last changed. Not its content: that is
 * what the model has not seen. @param {number} size @param {number} mtimeMs */
export function fileVersion(size, mtimeMs) {
  return `file of ${size} bytes, last changed ${new Date(mtimeMs).toISOString()}`;
}

/** How a refusal of the write guard begins. Nothing the model chose comes
 * before the version, so no path can dress up as one. @param {string} [version] */
const refusalStart = (version) => `Pion: write refused${version ? ` (${version})` : ""}:`;

/**
 * Whether the model was told that a write to this file, as it is now, would
 * replace content it has not seen. Told once, the same write goes through:
 * the rule is that it knows, not that it reads. A file that changed since is
 * another version, and is told of again. Read from the conversation, like
 * what the model has seen: pi keeps a refused call as an error with the
 * guard's own text as its result.
 * A refusal of a call in the same message as this one does not count: the
 * model sent both before it could read either answer.
 * @param {readonly SeenMessage[]} messages what the model gets (buildSessionProjection)
 * @param {(path: string) => boolean} same whether a path that a tool was given is this file
 * @param {string} version from fileVersion
 * @param {string} [current] the id of the call that is asked about now
 */
export function toldOf(messages, same, version, current) {
  /** Every call, with the message of the assistant it came in. @type {Map<string, { name?: unknown, arguments?: unknown, message: SeenMessage }>} */
  const calls = new Map();
  /** @type {SeenMessage[]} */
  const told = [];
  for (const message of messages) {
    const parts = Array.isArray(message.content) ? message.content : [];
    if (message.role === "assistant") {
      for (const part of parts) if (part?.type === "toolCall" && typeof part.id === "string") calls.set(part.id, { ...part, message });
    } else if (message.role === "toolResult" && message.isError && typeof message.toolCallId === "string") {
      const call = calls.get(message.toolCallId);
      const input = /** @type {Record<string, unknown>} */ (call?.arguments && typeof call.arguments === "object" ? call.arguments : {});
      const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
      if (call?.name === "write" && path !== undefined && same(path) && typeof parts[0]?.text === "string" && parts[0].text.startsWith(refusalStart(version))) told.push(call.message);
    }
  }
  const now = current === undefined ? undefined : calls.get(current)?.message;
  return told.some((message) => message !== now);
}

/**
 * Refusal shown when a write would replace a file as a whole whose content
 * the model has not seen. With a version (a regular file), the same write
 * goes through the next time, as long as the file is still that version.
 * Why it has not seen it is not said as a fact: a read that was cut short, a
 * part of the file and a change by something else look the same from here.
 * @param {string} path
 * @param {string} [version] from fileVersion; left out, the write stays refused until the file is read
 * @returns {string}
 */
export function writeRefusal(path, version) {
  return (
    `${refusalStart(version)} "${path}" already exists, and you have not seen in full what is in it now: ` +
    `you did not read all of it in this conversation, or it changed since you did. ` +
    `This write would replace the whole file.\n` +
    `\n` +
    `Read it first. Then either:\n` +
    `  - change part of it with edit: exact oldText, 2-3 surrounding lines so ` +
    `it is unique, one edits[] entry per change; or\n` +
    `  - replace it wholesale with write.\n` +
    (version ? `\nTo replace it without reading it, send the same write again: it then goes through, unless the file changed meanwhile.\n` : ``) +
    `\n` +
    `If a previous edit failed on OVERLAPPING regions, do NOT retry the same ` +
    `edits: make non-overlapping sequential edits, or read the file fresh and ` +
    `rewrite it with write. Creating new files is always allowed.`
  );
}
