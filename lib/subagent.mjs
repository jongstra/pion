import { AsyncLocalStorage } from 'node:async_hooks';

/** @typedef {readonly import('@earendil-works/pi-ai').Message[]} Messages */

// jiti can load a separate module for each extension. Share the storage,
// keeping the worker's history local to its nested calls.
const key = Symbol.for('pion.subagent');
/** @type {AsyncLocalStorage<Messages>} */
export const subagentHistory = /** @type {any} */ (globalThis)[key] ??= new AsyncLocalStorage();

// The wording of oMLX 0.8.8 (server.py, scheduler.py and engine_core.py), then the
// usual words elsewhere. oMLX sends most as a 400, which pi does not retry.
const OUT_OF_MEMORY = /oMLX (?:prefill )?memory guard|memory limit exceeded|too large for available memory|could not be admitted because no request|out of memory|insufficient memory/i;

/** @param {{stopReason: string, errorMessage?: string}} reply */
export const isOutOfMemory = ({ stopReason, errorMessage }) => stopReason === 'error' && OUT_OF_MEMORY.test(errorMessage ?? '');

/** Limit how many workers use a server at once. How much memory each needs depends
 * on the model and is not reported, so start at the user's number and halve it
 * when the server runs out.
 * @param {number} most */
export function workerSlots(most) {
  let running = 0;
  /** @type {(() => void)[]} */
  const waiting = [];
  const fill = () => {
    while (running < most && waiting.length) { running++; waiting.shift()?.(); }
  };
  return {
    get running() { return running; },
    /** @returns {Promise<void>} */
    take: () => new Promise(resolve => { waiting.push(resolve); fill(); }),
    release() { running--; fill(); },
    /** Lower the limit to half of a crowd that was too large, and return it.
     * @param {number} crowd */
    halve: crowd => most = Math.min(most, crowd >> 1),
    /** Give the slot up and wait for one before any new task gets it.
     * @returns {Promise<void>} */
    requeue: () => new Promise(resolve => { running--; waiting.unshift(resolve); fill(); }),
  };
}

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
