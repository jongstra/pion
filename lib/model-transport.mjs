import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();
/** @type {typeof fetch | undefined} */
let guardedFetch;
/** @type {(() => AbortSignal) | undefined} */
let reserve;

/** Installed only by the mandatory preload, never during setup or discovery.
 * The last allowed request may finish. An additional attempt stops the run.
 * @param {NodeJS.ProcessEnv} env */
export function limitRun(env) {
  const deadline = Number(env.PION_DEADLINE_MS ?? Infinity);
  let left = Number(env.PION_REQUESTS_LEFT ?? Infinity);
  if (deadline === Infinity && left === Infinity) return;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('exit', cancel);
  if (deadline !== Infinity) setTimeout(cancel, Math.max(0, deadline - Date.now())).unref();
  reserve = () => {
    if (Date.now() >= deadline) cancel();
    if (!abort.signal.aborted && left !== Infinity) {
      // Reserve synchronously before dispatch. All workers, repairs and SDK
      // retries use this same transport. IPC preserves the count on restart.
      process.send?.({ type: 'pion:request' });
      if (left-- <= 0) cancel();
    }
    abort.signal.throwIfAborted();
    return abort.signal;
  };
  return abort.signal;
}

/** Pi's OpenAI-compatible SDK captures global fetch when creating a client.
 * Async-local scope keeps the redirect restriction on model traffic only.
 * @template T @param {()=>T} run @returns {T} */
export function modelTransport(run) {
  if (globalThis.fetch !== guardedFetch) {
    const original = globalThis.fetch;
    guardedFetch = (input, init) => {
      if (!scope.getStore()) return original(input, init);
      const signal = reserve?.();
      const request = { ...init, redirect: /** @type {const} */ ('error') };
      if (signal) {
        const other = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        request.signal = other ? AbortSignal.any([signal, other]) : signal;
      }
      return original(input, request);
    };
    globalThis.fetch = guardedFetch;
  }
  return scope.run(true, run);
}
