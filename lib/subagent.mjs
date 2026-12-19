import { AsyncLocalStorage } from 'node:async_hooks';
import { estimateContextTokens } from '../node_modules/@earendil-works/pi-ai/dist/utils/estimate.js';

/** @typedef {readonly import('@earendil-works/pi-ai').Message[]} Messages */

/** Pending results cost context but cannot authorize a write. pi-ai reserves
 * another 4096 tokens when it fits the next response (api/simple-options.js).
 * @param {Messages} messages @param {Messages} pending @param {number} window */
export function workerContext(messages, pending, window) {
  const { tokens } = estimateContextTokens([...messages, ...pending]);
  return { tokens, contextWindow: Math.max(1, window - 4096) };
}

// jiti can load a separate module for each extension. Share the storage,
// keeping the worker's history local to its nested calls.
const key = Symbol.for('pion.subagent');
/** @type {AsyncLocalStorage<Messages>} */
export const subagentHistory = /** @type {any} */ (globalThis)[key] ??= new AsyncLocalStorage();

/** Match pi's provider settings for direct registry requests, including
 * the long wait Pion allows while a local server queues a prompt.
 * @param {ReturnType<import('@earendil-works/pi-coding-agent').ExtensionAPI['getSettings']>} settings */
export function providerOptions({ retry, httpIdleTimeoutMs: idle }) {
  const { maxRetries, maxRetryDelayMs, timeoutMs } = retry?.provider ?? {};
  return { maxRetries, maxRetryDelayMs, timeoutMs: timeoutMs ?? (idle === 'disabled' || idle === 0 ? 2147483647 : idle ?? 300_000) };
}
