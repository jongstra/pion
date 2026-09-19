// Shared across the ESM launcher and jiti-loaded extensions.
const key = Symbol.for('pion.sandbox.state');
/** @type {{ready:boolean, failure:string, installed?:boolean}} */
export const sandboxState = /** @type {any} */ (globalThis)[key] ??= { ready: false, failure: 'Sandbox has not initialized' };
export function requireSandbox() {
  if (!sandboxState.ready) throw new Error(`Pion: tools and model requests are blocked. ${sandboxState.failure}`);
}
/** Track completed initialization, not upstream's config-present flag. @param {any} manager */
export function trackSandbox(manager) {
  if (sandboxState.installed) return;
  sandboxState.installed = true;
  const initialize = manager.initialize.bind(manager);
  manager.initialize = async (/** @type {any[]} */ ...args) => {
    sandboxState.ready = false;
    sandboxState.failure = 'Sandbox initialization failed; restart after repairing the environment.';
    await initialize(...args);
    sandboxState.ready = true;
    sandboxState.failure = '';
  };
  const reset = manager.reset.bind(manager);
  manager.reset = async (/** @type {any[]} */ ...args) => {
    sandboxState.ready = false;
    sandboxState.failure = 'Sandbox stopped or is being reinitialized.';
    return reset(...args);
  };
  for (const name of ['wrapWithSandbox', 'wrapWithSandboxArgv']) {
    const wrap = manager[name].bind(manager);
    manager[name] = (/** @type {any[]} */ ...args) => { requireSandbox(); return wrap(...args); };
  }
}
