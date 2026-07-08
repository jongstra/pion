// Read-overflow guard logic, adapted from little-coder's read-guard (MIT,
// https://github.com/itayinbarr/little-coder). Decides when a `read` result
// is too large for the model's remaining context window and builds the
// replacement message. The tool_result swap lives in extensions/read-guard.ts.

export const HEAD_LINES = 30;

// When current usage is unknown (e.g. right after compaction), trim when the
// result alone would eat more than this fraction of the whole window.
export const FALLBACK_FRACTION = 0.5;

/**
 * chars→tokens estimate (~3.5 chars per token — the heuristic little-coder
 * validated against small local models).
 * @param {number} chars
 * @returns {number}
 */
export function estimateTokens(chars) {
  return Math.ceil(chars / 3.5);
}

/**
 * First n lines of text, preserving pi's `cat -n` line-number prefixes so the
 * model keeps a real structural view. Safe when text has fewer than n lines.
 * @param {string} text
 * @param {number} n
 * @returns {string}
 */
export function firstLines(text, n) {
  return text.split("\n").slice(0, n).join("\n");
}

/**
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  return text === "" ? 0 : text.split("\n").length;
}

/**
 * True when keeping the whole read result would overflow the context window:
 * with known current usage, when current + estimated crosses the window; with
 * unknown usage, when the result alone exceeds FALLBACK_FRACTION of the
 * window. Results of <= headN lines are never trimmed.
 * @param {{contentChars: number, currentTokens: number|null, contextWindow: number, lineCount: number, headN?: number}} a
 * @returns {boolean}
 */
export function shouldTrimRead(a) {
  const headN = a.headN ?? HEAD_LINES;
  if (!a.contextWindow) return false;
  if (a.lineCount <= headN) return false;
  const est = estimateTokens(a.contentChars);
  if (a.currentTokens == null) return est > a.contextWindow * FALLBACK_FRACTION;
  return a.currentTokens + est > a.contextWindow;
}

/**
 * Replacement message shown below the retained head lines — leads with the
 * consequence, then tells the model how to narrow down.
 * @param {{shownLines: number, totalLines: number, estTokens: number, contextWindow: number}} a
 * @returns {string}
 */
export function trimmedReadMessage(a) {
  return (
    `⚠️ Pion: this file is too large to read in full — all ${a.totalLines} lines ` +
    `(~${a.estTokens} tokens) would overflow the context window (${a.contextWindow} tokens). ` +
    `Only the first ${a.shownLines} lines are shown above.\n\n` +
    `Use them to understand the file's structure, then narrow down instead of re-reading everything:\n` +
    `  - grep for the content you need (by text) or find (by file name)\n` +
    `  - read only the relevant range with offset and limit\n\n` +
    `Do NOT re-read this file in full — it will be trimmed again.`
  );
}
