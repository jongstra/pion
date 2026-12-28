// A path or host in a question to the user was chosen by the model, a command
// or a repository. It must not be able to look like part of the question.

/** Controls, text direction marks and line separators: they change how other text looks. */
const DISGUISE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u;
/** Also blanks that are not spaces, marks that strike through, and marks with nothing to stand on. */
const INVISIBLE = /[^\P{C}\n]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}|[\u0334-\u0338\u20d2\u20d3\u20d8-\u20db\u20e5-\u20eb]|(?<![\p{L}\p{M}\p{N}\p{S}])\p{M}/gu;
const escaped = (/** @type {string} */ char) => `\\u{${/** @type {number} */ (char.codePointAt(0)).toString(16)}}`;

/** Leave out a character that straddles the cut. @param {string} text @param {number} limit */
export const textPrefix = (text, limit) => text.slice(0, limit).replace(/[\ud800-\udbff]$/, '');

/** Tells the user something about the rules. `staysOpen`: the message says that
 * something is NOT closed to commands. Those are shown before the others.
 * @typedef {(message: string, staysOpen?: boolean, detail?: { blocked: string } | { fallback: true }) => void} Notice */

/** Unreadable paths can turn up in several scans. Keep their identity until
 * the UI counts them, without having to parse a message or the path in it.
 * @param {Notice} notify @param {string} path @param {string} reason */
export function blockedWrite(notify, path, reason) {
  notify(`Pion could not inspect ${path} (${reason}). Commands cannot write there.`, false, { blocked: path });
}

/** The messages of one refresh to show: a few at a time, because a command can
 * bring about hundreds before every next one and bury the one that matters.
 * What says that something stays open comes first, so it is never left out
 * for a message about a closed folder, and the last line says the truth
 * about the rest.
 * @param {string[]} fresh @param {Set<string>} staysOpen @param {number} max @returns {string[]} */
export function fewNotices(fresh, staysOpen, max) {
  const sorted = [...fresh].sort((a, b) => Number(staysOpen.has(b)) - Number(staysOpen.has(a)));
  const left = sorted.slice(max), open = left.filter(message => staysOpen.has(message)).length;
  if (!left.length) return sorted;
  return [...sorted.slice(0, max), `Pion omitted ${left.length} more sandbox notice${left.length === 1 ? '' : 's'}.` +
    (open ? ` ${open} concern${open === 1 ? 's' : ''} paths that may still be exposed.` : '')];
}

/** Whether a value cannot be put to the user at all. @param {string} value */
export const cannotBeShown = value => DISGUISE.test(value);

/** Any text for a notice: what cannot be seen becomes visible, spaces and line ends stay. @param {string} text */
export const visible = text => text.replace(INVISIBLE, escaped);

/** One value for a question. Spaces are marked too: a long value wraps at them,
 * and the next line on the screen could then read like the question itself.
 * @param {string} value */
export const shown = value => visible(value.replace(/[\\\u2423]/g, escaped)).replace(/\n/g, escaped).replace(/ /g, '\u2423');

/** A host name as DNS has it, an address, or a wildcard rule. Others never reach a question.
 * Not with a dot at the end: that is a second spelling of a host, and a rule is saved under one. @param {string} host */
export const isHostSyntax = host => host.length <= 253 && /^(?:\*|\[?[0-9a-f:.]*:[0-9a-f:.]*\]?|(?:\*\.)?[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)$/i.test(host);
