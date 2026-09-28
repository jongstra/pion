import { createSandboxManager } from '@carderne/sandbox-runtime';
import { checkSandboxPatch } from './sandbox-patch.mjs';

checkSandboxPatch();

// The mandatory ESM preload and jiti-loaded extensions share one owned manager.
const key = Symbol.for('pion.sandbox.state');
/** @type {{ready:boolean, failure:string, manager:ReturnType<typeof createSandboxManager>}} */
export const sandboxState = /** @type {any} */ (globalThis)[key] ??= {
  ready: false, failure: 'Sandbox has not initialized', manager: createSandboxManager(),
};
export const sandboxManager = sandboxState.manager;
export function requireSandbox() {
  if (!sandboxState.ready) throw new Error(`Pion: tools and model requests are blocked. ${sandboxState.failure}`);
}
/** @param {import('@carderne/sandbox-runtime').SandboxRuntimeConfig} config */
export async function startSandbox(config) {
  const wasReady = sandboxState.ready;
  sandboxState.ready = false;
  sandboxState.failure = 'Sandbox initialization failed; repair the environment and restart.';
  if (wasReady) sandboxManager.updateConfig(config);
  else {
    await sandboxManager.reset();
    await sandboxManager.initialize(config);
  }
  sandboxState.ready = true;
  sandboxState.failure = '';
}
export async function stopSandbox() {
  sandboxState.ready = false;
  sandboxState.failure = 'Sandbox stopped.';
  await sandboxManager.reset();
}
