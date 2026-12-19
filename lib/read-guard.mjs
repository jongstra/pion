// Adapted from little-coder's read-guard (MIT, https://github.com/itayinbarr/little-coder).
import { estimateTextAndImageContentTokens, estimateTextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';

const HEAD_LINES = 30;
// pi-ai keeps this margin even when the remaining window is small
// (api/simple-options.js). Leave room for an answer on top of it.
const CONTEXT_SAFETY_TOKENS = 4096;

/** @param {number|null} current @param {number} window */
export function readBudget(current, window) {
  const usable = Math.max(0, window - CONTEXT_SAFETY_TOKENS);
  if (current == null) return Math.floor(usable / 2);
  const reserve = Math.min(2048, Math.ceil(usable / 4));
  return Math.max(0, usable - current - reserve);
}

/** Bound the entire replacement, including its explanation.
 * @param {string} text @param {number} tokens @param {boolean} [failed] */
export function budgetedExcerpt(text, tokens, failed = false) {
  const maxChars = Math.max(0, Math.floor(tokens * 3.5));
  const note = failed ? "\n[Pion: tool failed, output trimmed to fit context.]" :
    "\n[Pion: output trimmed to fit context. Read a smaller range, or compact the session.]";
  if (maxChars <= note.length) return note.slice(0, maxChars);
  return text.slice(0, maxChars - note.length).split("\n", HEAD_LINES).join("\n") + note;
}

/** One budget for all tool results from an assistant turn. Parallel results
 * may not yet be in the conversation, so charge each as it is returned.
 * @param {{tokens: number | null, contextWindow: number} | undefined} usage
 * @param {Pick<import('@earendil-works/pi-coding-agent').ExtensionContext['ui'], 'notify'>} ui */
export function outputBudget(usage, ui) {
  let remaining = usage?.contextWindow ? readBudget(usage.tokens, usage.contextWindow) : Infinity;

  /** @param {import('@earendil-works/pi-coding-agent').AgentToolResult<unknown>['content']} content
   * @param {boolean} [failed] */
  return (content, failed = false) => {
    if (!content?.length || remaining === Infinity) return;
    const cost = estimateTextAndImageContentTokens(content);
    if (cost <= remaining || !content.every(c => c.type === 'text')) {
      remaining = Math.max(0, remaining - cost);
      return;
    }
    const text = budgetedExcerpt(content.map(c => c.text).join(''), remaining, failed);
    remaining -= estimateTextTokens(text);
    ui.notify(`Pion: tool output (~${cost} tokens) was trimmed to leave room for the reply.`, 'info');
    return [{ type: /** @type {const} */ ('text'), text }];
  };
}
