// Read-overflow guard logic, adapted from little-coder's read-guard (MIT,
// https://github.com/itayinbarr/little-coder). Decides when a tool result
// is too large for the model's remaining context window and builds the
// replacement message for the parent or a subagent.

const HEAD_LINES = 30;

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
/** Bound the entire replacement, including its explanation. @param {string} text @param {number} tokens @param {boolean} [failed] */
export function budgetedExcerpt(text, tokens, failed = false) {
  const maxChars = Math.max(0, Math.floor(tokens * 3.5));
  const note = failed ? "\n[Pion: tool failed, output trimmed to fit context.]" :
    "\n[Pion: output trimmed to fit context. Read a smaller range, or compact the session.]";
  if (maxChars <= note.length) return note.slice(0, maxChars);
  return firstLines(text, HEAD_LINES).slice(0, maxChars - note.length) + note;
}

/** Replacement for text-only output that would overflow this conversation.
 * @param {import('@earendil-works/pi-coding-agent').AgentToolResult<unknown>['content']} content
 * @param {{tokens: number | null, contextWindow: number} | undefined} usage
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext['ui']} ui
 * @param {boolean} [failed] Keep failures visible to providers that forward only text. */
export function trimmedOutput(content, usage, ui, failed = false) {
  if (!usage?.contextWindow || !content?.length || !content.every(c => c.type === "text")) return;
  const text = content.map(c => c.text).join("");
  const { tokens, contextWindow } = usage;
  if (!shouldTrimRead({ contentChars: text.length, currentTokens: tokens, contextWindow })) return;
  ui.notify(`Pion: that tool output (~${estimateTokens(text.length)} tokens) would have overflowed the context, so it was trimmed to the remaining context budget.`, "info");
  return [{ type: /** @type {const} */ ("text"), text: budgetedExcerpt(text, readBudget(tokens, contextWindow), failed) }];
}
