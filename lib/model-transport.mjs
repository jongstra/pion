import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();
/** @type {typeof fetch | undefined} */
let guardedFetch;

/** Pi's OpenAI-compatible SDK captures global fetch when creating a client.
 * Async-local scope keeps the redirect restriction on model traffic only.
 * @template T @param {()=>T} run @returns {T} */
export function modelTransport(run) {
  if (globalThis.fetch !== guardedFetch) {
    const original = globalThis.fetch;
    guardedFetch = (input, init) => original(input, scope.getStore() ? { ...init, redirect: 'error' } : init);
    globalThis.fetch = guardedFetch;
  }
  return scope.run(true, run);
}
