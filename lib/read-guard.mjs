// Read-overflow guard logic, adapted from little-coder's read-guard (MIT,
// https://github.com/itayinbarr/little-coder). Decides when a tool result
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
 * First n lines of text. Safe when text has fewer than n lines.
 * @param {string} text
 * @param {number} n
 * @returns {string}
 */
export function firstLines(text, n) {
  return text.split("\n").slice(0, n).join("\n");
}

/**
 * True when keeping the whole read result would overflow the context window:
 * with known current usage, when current + estimated crosses the window; with
 * unknown usage, when the result alone exceeds FALLBACK_FRACTION of the
 * window, reserving room for a response regardless of line count.
 * @param {{contentChars: number, currentTokens: number|null, contextWindow: number}} a
 * @returns {boolean}
 */
export function shouldTrimRead(a) {
  if (!a.contextWindow) return false;
  return estimateTokens(a.contentChars) > readBudget(a.currentTokens, a.contextWindow);
}

/** Reserve response space, even when the result is only one very long line.
 * @param {number|null} current @param {number} window */
export function readBudget(current, window) {
  const reserve = Math.min(2048, Math.ceil(window / 4));
  return Math.max(0, current == null ? window * FALLBACK_FRACTION : window - current - reserve);
}
/** Bound the entire replacement, including its explanation. @param {string} text @param {number} tokens */
export function budgetedExcerpt(text, tokens) {
  const maxChars = Math.max(0, Math.floor(tokens * 3.5));
  const note = "\n[Pion: output trimmed to fit context. Read a smaller range, or compact the session.]";
  if (maxChars <= note.length) return note.slice(0, maxChars);
  return firstLines(text, HEAD_LINES).slice(0, maxChars - note.length) + note;
}
