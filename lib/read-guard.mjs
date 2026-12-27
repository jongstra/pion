// Modified by Pion from little-coder's read guard (Apache-2.0, see NOTICE).
// A shared budget now covers all tool results and preserves failure status.
import { estimateTextAndImageContentTokens, estimateTextTokens } from './pi-tools.mjs';
import { compactShellOutput } from './progress.mjs';
import { textPrefix } from './display.mjs';
import { FAILURE_NOTE, OUTPUT_TRIMMED } from './tool-notices.mjs';

const HEAD_LINES = 30;
const COMPARABLE = new Set(['bash', 'grep', 'find', 'ls']);
// pi's OpenAI transport sends the text without the isError flag.
const FAILED = '[tool failed]', OMITTED = '[text omitted]', IMAGE_OMITTED = 'Image omitted.';
const IMAGE_RETRY = 'Image omitted for space. Retry with a shorter context.';
const STATUS_TOKENS = Math.max(...[FAILED, OMITTED, IMAGE_OMITTED].map(estimateTextTokens));
// pi-ai keeps this margin even when the remaining window is small
// (api/simple-options.js). Leave room for an answer on top of it.
const CONTEXT_SAFETY_TOKENS = 4096;

/** @param {number|null} current @param {number} window
 * @param {number} [reply] room to keep for the reply */
export function readBudget(current, window, reply = 2048) {
  const usable = Math.max(0, window - CONTEXT_SAFETY_TOKENS);
  if (current == null) return Math.floor(usable / 2);
  const reserve = Math.min(reply, Math.ceil(usable / 4));
  return Math.max(0, usable - current - reserve);
}

/** A complete status takes priority if even the reply reserve is in use.
 * @param {string} text @param {number} tokens @param {boolean} [failed] */
export function budgetedExcerpt(text, tokens, failed = false) {
  const maxChars = Math.max(0, Math.floor(tokens * 3.5));
  const note = failed ? FAILURE_NOTE : OUTPUT_TRIMMED;
  if (maxChars < note.length) return failed ? FAILED : OMITTED;
  return textPrefix(text, maxChars - note.length).split("\n", HEAD_LINES).join("\n") + note;
}

/** Before the omission was also saved in details. @param {string} text */
export function savedImageOmission(text) {
  return text === IMAGE_OMITTED || text === IMAGE_RETRY ||
    (text.startsWith('Read image file ') && text.endsWith('\n' + IMAGE_RETRY));
}

/** Pixels cannot be excerpted. Keep the read metadata or diagnostic when
 * it fits, and never describe a failed call as a successful image read.
 * @param {import('@earendil-works/pi-coding-agent').AgentToolResult<unknown>['content']} content
 * @param {number} tokens @param {boolean} failed */
function withoutImages(content, tokens, failed) {
  const status = failed ? FAILED : IMAGE_OMITTED;
  const note = failed ? FAILED + ' ' + IMAGE_OMITTED : IMAGE_RETRY;
  if (estimateTextTokens(note) > tokens) return status;
  const metadata = content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
  const text = metadata ? metadata + '\n' + note : note;
  return estimateTextTokens(text) <= tokens ? text : note;
}

/** @param {string} text */
const textBlock = text => ({ type: /** @type {const} */ ('text'), text });

/** Keep the end of a failed command, where Pi puts the exit code. Leave
 * permission notes in separate blocks if they fit alongside the diagnostic.
 * @param {import('@earendil-works/pi-ai').TextContent[]} content @param {number} tokens @param {boolean} failed */
function commandExcerpt([first, ...notes], tokens, failed) {
  const room = Math.floor(tokens * 3.5);
  const marker = !failed ? OUTPUT_TRIMMED : room >= FAILURE_NOTE.length + 64 ? FAILURE_NOTE + '\n' : FAILED + '\n';
  const available = room - marker.length;
  if (available <= 0) return [textBlock(failed ? FAILED : OMITTED)];
  const log = first.text;
  const cost = estimateTextAndImageContentTokens(notes);
  // Keep enough of the tail for a whole exit status even in a tiny window.
  const reserve = Math.min(log.length, 256, Math.max(64, Math.ceil(available / 2)));
  const keep = Math.ceil(cost * 3.5) <= available - reserve;
  const budget = keep ? tokens - cost : tokens;
  const size = Math.floor(budget * 3.5) - marker.length;
  let text;
  if (!failed) text = budgetedExcerpt(log, budget);
  else if (log.length <= size) text = log + marker;
  else {
    const head = textPrefix(log, Math.min(512, Math.floor(size / 5))).split('\n', 5).join('\n');
    const tail = log.slice(head.length - size).replace(/^[\udc00-\udfff]/, '');
    text = head + marker + tail;
  }
  return [textBlock(text), ...(keep ? notes : [])];
}

// The sandbox has already inspected the original diagnostics. Only the
// first block is shell output. Leave any permission notes after it alone.
/** @param {import('@earendil-works/pi-ai').TextContent[]} content
 * @param {unknown} details @param {number} available */
function commandOutput(content, details, available) {
  const [first, ...notes] = content;
  if (!first) return;
  const text = compactShellOutput(first.text);
  const shorter = text !== first.text ? [{ ...first, text }, ...notes] : undefined;
  const prefix = Object.getOwnPropertyDescriptor(details ?? {}, 'commandStart')?.value;
  if (typeof prefix !== 'string') return shorter;
  const start = { type: /** @type {const} */ ('text'), text: prefix + '\n[End of command prefix. Command tail follows.]\n' };
  const both = [start, ...(shorter ?? content)];
  return estimateTextAndImageContentTokens(both) <= available ? both : shorter;
}

/** One budget for all tool results from an assistant turn. Parallel results
 * may not yet be in the conversation, so charge each as it is returned.
 * @param {{tokens: number | null, contextWindow: number} | undefined} usage
 * @param {Pick<import('@earendil-works/pi-coding-agent').ExtensionContext['ui'], 'notify'>} ui
 * @param {number} [pending] number of tool calls in this turn
 * @param {number} [reply] room to keep for the reply */
export function outputBudget(usage, ui, pending = 1, reply) {
  let remaining = usage?.contextWindow ? readBudget(usage.tokens, usage.contextWindow, reply) : Infinity;
  const calls = pending;
  let reportedImages = false;
  /** @type {{tool: string, text: string, index: number}[]} */
  const previous = [];

  /** @param {import('@earendil-works/pi-coding-agent').AgentToolResult<unknown>['content']} content
   * @param {boolean} [failed]
   * @param {string} [toolName]
   * @param {unknown} [details] */
  return (content, failed = false, toolName, details) => {
    // Leave enough for a status from every later call in this batch.
    pending = Math.max(0, pending - 1);
    const available = Math.max(0, remaining - pending * STATUS_TOKENS);
    // Never trade part of the tail or a later result for an optional prefix.
    let formatted = toolName === 'bash' && content.every(c => c.type === 'text')
      ? commandOutput(content, pending ? undefined : details, available) : undefined;
    // Every call has already run. Refer only to a complete result shown in
    // this same batch. Keep reads, diagnostics, notices and partial logs intact.
    const block = content.length === 1 && content[0].type === 'text' ? content[0] : undefined;
    if (calls > 1 && !failed && !formatted && toolName && COMPARABLE.has(toolName) &&
        block && block.text.length >= 1024 && !block.text.includes('[Pion:') &&
        !Object.hasOwn(details ?? {}, 'truncation')) {
      const first = previous.find(item => item.tool === toolName && item.text === block.text);
      if (first) formatted = [{ type: 'text', text: `[Pion: same ${toolName} output as tool result ${first.index} in this batch.]` }];
      else if (pending && previous.length < 8 && estimateTextTokens(block.text) <= available) {
        previous.push({ tool: toolName, text: block.text, index: calls - pending });
      }
    }
    const shown = formatted ?? content;
    const cost = estimateTextAndImageContentTokens(shown);
    const emptyFailure = failed && cost === 0;
    if (!emptyFailure && cost <= available) {
      remaining = Math.max(0, remaining - cost);
      return formatted;
    }
    let clipped;
    if (!shown.every(c => c.type === 'text')) {
      clipped = [textBlock(withoutImages(shown, available, failed))];
      if (!reportedImages) ui.notify('Pion: skipped image data to leave room for the reply. Try /compact and read again.', 'info');
      reportedImages = true;
    } else {
      if (toolName === 'bash' && !emptyFailure) clipped = commandExcerpt(shown, available, failed);
      else {
        const excerpt = emptyFailure ? FAILED : budgetedExcerpt(shown.map(c => c.text).join(''), available, failed);
        // A worker batch starts with one short status block for all its tasks.
        const status = toolName === 'subagent' && shown.length > 1 ? shown[0].text : undefined;
        clipped = [textBlock(status && !excerpt.startsWith(status) ? status : excerpt)];
      }
      if (cost) ui.notify(`Pion: tool output (~${cost} tokens) was trimmed to leave room for the reply.`, 'info');
    }
    remaining = Math.max(0, remaining - estimateTextAndImageContentTokens(clipped));
    return clipped;
  };
}
