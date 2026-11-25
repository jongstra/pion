// A path or host in a question to the user was chosen by the model, a command
// or a repository. It must not be able to look like part of the question.

/** Controls, text direction marks and line separators: they change how other text looks. */
const DISGUISE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u;
/** Also blanks that are not spaces, marks that strike through, and marks with nothing to stand on. */
const INVISIBLE = /[^\P{C}\n]|[\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}|[\u0334-\u0338\u20d2\u20d3\u20d8-\u20db\u20e5-\u20eb]|(?<![\p{L}\p{M}\p{N}\p{S}])\p{M}/gu;
const escaped = (/** @type {string} */ char) => `\\u{${/** @type {number} */ (char.codePointAt(0)).toString(16)}}`;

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
