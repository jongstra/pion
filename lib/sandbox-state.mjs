import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { checkSandboxPatch } from './sandbox-patch.mjs';
import { proxyDecision } from './address.mjs';

checkSandboxPatch();

// The mandatory ESM preload and jiti-loaded extensions share one manager: the
// runtime's module-level SandboxManager, pinned on first load so a second
// module instance (jiti) cannot bring its own.
const key = Symbol.for('pion.sandbox.state');
/** Asks the user for an exception; resolves to a failure message, or undefined once granted.
 * @typedef {(kind: 'domain'|'read'|'write', target: string, ctx: import('@earendil-works/pi-coding-agent').ExtensionContext, reason?: string) => Promise<string | undefined>} Grant */
/** @type {{ready:boolean, failure:string, manager:typeof SandboxManager, allowances:import('./sandbox-policy.mjs').SessionAllowances,
 *   wildcard:boolean, grant?:Grant}} */
export const sandboxState = /** @type {any} */ (globalThis)[key] ??= {
  ready: false, failure: 'Sandbox has not initialized', manager: SandboxManager,
  allowances: { domains: [], readPaths: [], writePaths: [] },
  wildcard: false,
};
export const sandboxManager = sandboxState.manager;
export function requireSandbox() {
  if (!sandboxState.ready) throw new Error(`Pion: tools and model requests are blocked. ${sandboxState.failure}`);
}
/** The proxy never receives open mode's `*`: it would also match this machine
 * and private networks. Hosts no named rule covers are put to proxyDecision,
 * which lets the wildcard reach public hosts only.
 * @param {import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig} config @param {string} [cwd] */
export async function startSandbox(config, cwd = process.cwd()) {
  const domains = config.network?.allowedDomains ?? [];
  const wildcard = domains.includes('*');
  if (wildcard) config = { ...config, network: { ...config.network, allowedDomains: domains.filter(d => d !== '*') } };
  const wasReady = sandboxState.ready;
  sandboxState.ready = false;
  sandboxState.failure = 'Sandbox startup check is running.';
  try {
    sandboxState.wildcard = false;
    if (wasReady) sandboxManager.updateConfig(config);
    else {
      await sandboxManager.reset();
      await sandboxManager.initialize(config, ({ host }) => proxyDecision(host, sandboxState.wildcard));
      // Import lazily: the tool runner also reads this shared readiness state.
      const { probeSandbox } = await import('./sandbox-exec.mjs');
      await probeSandbox(cwd);
    }
    sandboxState.wildcard = wildcard;
    sandboxState.ready = true;
    sandboxState.failure = '';
  } catch (error) {
    sandboxState.failure = `${error instanceof Error ? error.message : String(error)}\nRun /doctor for details, then /sandbox-enable to retry.`;
    throw new Error(sandboxState.failure, { cause: error });
  }
}
export async function stopSandbox() {
  sandboxState.ready = false;
  sandboxState.wildcard = false;
  sandboxState.failure = 'Sandbox stopped.';
  await sandboxManager.reset();
}
