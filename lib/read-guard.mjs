// Modified by Pion from little-coder's read guard (Apache-2.0, see NOTICE).
// A shared budget now covers all tool results and preserves failure status.
import { estimateTextAndImageContentTokens, estimateTextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';

const HEAD_LINES = 30;
// pi's OpenAI transport sends the text without the isError flag.
const FAILED = '[tool failed]', OMITTED = '[text omitted]';
const STATUS_TOKENS = Math.max(estimateTextTokens(FAILED), estimateTextTokens(OMITTED));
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

/** A complete status takes priority if even the reply reserve is in use.
 * @param {string} text @param {number} tokens @param {boolean} [failed] */
export function budgetedExcerpt(text, tokens, failed = false) {
  const maxChars = Math.max(0, Math.floor(tokens * 3.5));
  const note = failed ? "\n[Pion: tool failed, output trimmed to fit context.]" :
    "\n[Pion: output trimmed to fit context. Read a smaller range, or compact the session.]";
  if (maxChars < note.length) return failed ? FAILED : OMITTED;
  return text.slice(0, maxChars - note.length).split("\n", HEAD_LINES).join("\n") + note;
}

/** One budget for all tool results from an assistant turn. Parallel results
 * may not yet be in the conversation, so charge each as it is returned.
 * @param {{tokens: number | null, contextWindow: number} | undefined} usage
 * @param {Pick<import('@earendil-works/pi-coding-agent').ExtensionContext['ui'], 'notify'>} ui
 * @param {number} [pending] number of tool calls in this turn */
export function outputBudget(usage, ui, pending = 1) {
  let remaining = usage?.contextWindow ? readBudget(usage.tokens, usage.contextWindow) : Infinity;

  /** @param {import('@earendil-works/pi-coding-agent').AgentToolResult<unknown>['content']} content
   * @param {boolean} [failed]
   * @param {string} [status] Complete status prefix to keep when details cannot fit. */
  return (content, failed = false, status) => {
    // Leave enough for a status from every later call in this batch.
    pending = Math.max(0, pending - 1);
    const available = Math.max(0, remaining - pending * STATUS_TOKENS);
    const cost = estimateTextAndImageContentTokens(content);
    const emptyFailure = failed && cost === 0;
    if ((!emptyFailure && cost <= available) || !content.every(c => c.type === 'text')) {
      remaining = Math.max(0, remaining - cost);
      return;
    }
    const excerpt = emptyFailure ? FAILED : budgetedExcerpt(content.map(c => c.text).join(''), available, failed);
    const text = status && !excerpt.startsWith(status) ? status : excerpt;
    remaining = Math.max(0, remaining - estimateTextTokens(text));
    if (cost) ui.notify(`Pion: tool output (~${cost} tokens) was trimmed to leave room for the reply.`, 'info');
    return [{ type: /** @type {const} */ ('text'), text }];
  };
}
