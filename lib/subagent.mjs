import { AsyncLocalStorage } from 'node:async_hooks';

/** @typedef {readonly import('@earendil-works/pi-ai').Message[]} Messages */

// jiti can load a separate module for each extension. Share the storage,
// keeping the worker's history local to its nested calls.
const key = Symbol.for('pion.subagent');
/** @type {AsyncLocalStorage<Messages>} */
export const subagentHistory = /** @type {any} */ (globalThis)[key] ??= new AsyncLocalStorage();

/** Retry a failed request as often as the main agent does, with pi's defaults.
 * @param {ReturnType<import('@earendil-works/pi-coding-agent').ExtensionAPI['getSettings']>} settings */
export function retryPolicy({ retry }) {
  return { maxRetries: retry?.enabled === false ? 0 : retry?.maxRetries ?? 3, baseDelayMs: retry?.baseDelayMs ?? 2000,
    maxAgentDelayMs: retry?.maxAgentDelayMs };
}

/** Match pi's provider settings for direct registry requests, including
 * the long wait Pion allows while a local server queues a prompt.
 * @param {ReturnType<import('@earendil-works/pi-coding-agent').ExtensionAPI['getSettings']>} settings */
export function providerOptions({ retry, httpIdleTimeoutMs: idle }) {
  const { maxRetries, maxRetryDelayMs, timeoutMs } = retry?.provider ?? {};
  return { maxRetries, maxRetryDelayMs, timeoutMs: timeoutMs ?? (idle === 'disabled' || idle === 0 ? 2147483647 : idle ?? 300_000) };
}
