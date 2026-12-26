// Pion adapted little-coder's overwrite warning (Apache-2.0, see NOTICE).
// Pion tracks reads, edits and earlier warnings by file version.
import { createHash } from "node:crypto";
import { fileStamp } from "./file-stamp.mjs";
import { toolPath } from "./paths.mjs";

// Pi passes the same validated arguments to tool_call and execute. Keep the
// approval private, per call, even across jiti loaders and reused call IDs.
const key = Symbol.for('pion.approved-writes');
/** @type {WeakMap<object, {path: string, stamp: string}>} */
export const approvedWrites = /** @type {any} */ (globalThis)[key] ??= new WeakMap();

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

/** Match calls to their results in conversation order. A full read, a
 * successful write or an exact edit can show the model the current contents.
 * A refused write can instead tell it which version it would replace.
 * @param {readonly SeenMessage[]} messages what the model still sees
 * @param {(path: string) => boolean} same whether this is the file being written
 * @param {string} [current] id of the write being checked */
export function writeHistory(messages, same, current) {
  /** @type {Map<string, { name: string, input: Record<string, unknown>, message: SeenMessage }[]>} */
  const calls = new Map();
  /** @type {string[]} */
  const seen = [];
  /** @type {{ message: SeenMessage, path: string, text: string }[]} */
  const refusals = [];
  for (const message of messages) {
    const parts = Array.isArray(message.content) ? message.content : [];
    if (message.role === "assistant") {
      // Some servers omit IDs. pi uses "" for each and returns results in call order.
      calls.clear();
      for (const part of parts) {
        if (part?.type === "toolCall" && typeof part.id === "string") {
          const queue = calls.get(part.id) ?? [];
          queue.push({ name: part.name, input: part.arguments, message });
          calls.set(part.id, queue);
        }
      }
      continue;
    }
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const call = calls.get(message.toolCallId)?.shift();
    if (!call) continue;
    const { name, input } = call;
    const path = toolPath(input);
    if (path === undefined) continue;
    if (message.isError) {
      if (name === "write" && typeof parts[0]?.text === "string") {
        refusals.push({ message: call.message, path, text: parts[0].text });
      }
      continue;
    }
    if (!same(path)) continue;
    if (name === "write") {
      if (typeof input.content === "string") seen.push(input.content);
    } else if (name === "read") {
      // All of it, as text. A part of a file, an image, or a result that was cut short is not the file.
      // No offset and no limit may be spelled as null: a strict tool schema has the model name every field.
      if (input.offset == null && input.limit == null && parts.length && parts.every((part) => part?.type === "text" && typeof part.text === "string")) {
        // The file comes first; an extension may have put a note of its own after
        // it. So all parts count, and all but the last, down to the first alone:
        // that one last, as the content a later edit is made to.
        for (let end = parts.length; end > 0; end--) seen.push(parts.slice(0, end).map((part) => part.text).join(""));
      }
    } else if (name === "edit" && seen.length) {
      const edits = editsOf(input), next = edits && edited(seen[seen.length - 1], edits);
      if (next !== undefined) seen.push(next);
    }
  }
  // Two writes sent together both precede the answer to either one.
  const now = current === undefined ? undefined : calls.get(current)?.[0]?.message;
  return {
    contents: seen.reverse(),
    toldOf: (/** @type {string} */ version) =>
      refusals.some(r => r.message !== now && r.text.startsWith(refusalStart(version)) && same(r.path)),
  };
}

/** A retry needs the same file version that the writer will check. Keep raw
 * device and inode numbers out of messages. Older size/time warnings no
 * longer match, so the first retry gets a fresh warning.
 * @param {import('node:fs').BigIntStats} stat */
export function fileVersion(stat) {
  const id = createHash("sha256").update(fileStamp(stat)).digest("base64url").slice(0, 16);
  return `file of ${stat.size} bytes, last changed ${stat.mtime.toISOString()}, version ${id}`;
}

/** How a refusal of the write guard begins. Nothing the model chose comes
 * before the version, so no path can dress up as one. @param {string} [version] */
const refusalStart = (version) => `Pion: write refused${version ? ` (${version})` : ""}:`;

/**
 * Refusal shown when a write would replace a file as a whole whose content
 * the model has not seen. With a version (a regular file), a later write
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
    (version ? `\nTo replace it without reading it, send another write for this file in a later message. If the file changes, Pion will warn again.\n` : ``) +
    `\n` +
    `If a previous edit failed on OVERLAPPING regions, do NOT retry the same ` +
    `edits: make non-overlapping sequential edits, or read the file fresh and ` +
    `rewrite it with write. Creating new files is always allowed.`
  );
}
