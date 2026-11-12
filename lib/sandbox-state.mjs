import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { checkSandboxPatch } from './sandbox-patch.mjs';

checkSandboxPatch();

// The mandatory ESM preload and jiti-loaded extensions share one manager: the
// runtime's module-level SandboxManager, pinned on first load so a second
// module instance (jiti) cannot bring its own.
const key = Symbol.for('pion.sandbox.state');
/** @type {{ready:boolean, failure:string, manager:typeof SandboxManager, allowances:import('./sandbox-policy.mjs').SessionAllowances}} */
export const sandboxState = /** @type {any} */ (globalThis)[key] ??= {
  ready: false, failure: 'Sandbox has not initialized', manager: SandboxManager,
  allowances: { domains: [], readPaths: [], writePaths: [] },
};
export const sandboxManager = sandboxState.manager;
export function requireSandbox() {
  if (!sandboxState.ready) throw new Error(`Pion: tools and model requests are blocked. ${sandboxState.failure}`);
}
/** @param {import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig} config @param {string} [cwd] */
export async function startSandbox(config, cwd = process.cwd()) {
  const wasReady = sandboxState.ready;
  sandboxState.ready = false;
  sandboxState.failure = 'Sandbox startup check is running.';
  try {
    if (wasReady) sandboxManager.updateConfig(config);
    else {
      await sandboxManager.reset();
      await sandboxManager.initialize(config);
      // Import lazily: the tool runner also reads this shared readiness state.
      const { probeSandbox } = await import('./sandbox-exec.mjs');
      await probeSandbox(cwd);
    }
    sandboxState.ready = true;
    sandboxState.failure = '';
  } catch (error) {
    sandboxState.failure = `${error instanceof Error ? error.message : String(error)}\nRun /doctor for details, then /sandbox-enable to retry.`;
    throw new Error(sandboxState.failure, { cause: error });
  }
}
export async function stopSandbox() {
  sandboxState.ready = false;
  sandboxState.failure = 'Sandbox stopped.';
  await sandboxManager.reset();
}
