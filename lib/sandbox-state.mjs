import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { checkRuntimePatches } from './runtime-patches.mjs';
import { hostAnswer, hostVerdict } from './address.mjs';
import { audit } from './audit.mjs';

checkRuntimePatches();

// The mandatory ESM preload and jiti-loaded extensions share one manager: the
// runtime's module-level SandboxManager, pinned on first load so a second
// module instance (jiti) cannot bring its own.
const key = Symbol.for('pion.sandbox.state');
/** Why an exception was not given. `byUser`: a person said no (declined, cancelled
 * or let it time out). Otherwise a rule, the mode or a missing UI did, which can
 * change: only a person's no is remembered.
 * @typedef {{ reason: string, byUser: boolean }} Refusal */
/** Asks the user for an exception; resolves to the refusal, or undefined once granted.
 * @typedef {(kind: 'domain'|'read'|'write', target: string, ctx: import('@earendil-works/pi-coding-agent').ExtensionContext, reason?: string) => Promise<Refusal | undefined>} Grant */
/** Puts a host that no rule covers to the user; resolves to the proxy's answer.
 * @typedef {(host: string, isPrivate: boolean) => Promise<true | {allow: false, reason: string}>} Ask */
/** What the preload, the extensions and the command runner share.
 * @typedef {object} SandboxState
 * @property {boolean} ready whether tools and model requests may run; only startSandbox says yes
 * @property {string} failure why not, for the user
 * @property {boolean} [invalidPolicy] last check failed to read a policy
 * @property {string[]} limitations current warnings about paths the OS sandbox could not close
 * @property {typeof SandboxManager} manager
 * @property {import('./sandbox-policy.mjs').SessionAllowances} allowances what the user allowed for this session (changed in exceptions.mjs only)
 * @property {boolean} wildcard whether open mode's `*` is in force; the proxy never gets it
 * @property {() => Promise<void> | undefined} [checkNetwork] reconcile before a command or permission display
 * @property {(ctx: import('@earendil-works/pi-coding-agent').ExtensionContext) => void} [syncAccess] revoke a grant and update active Git and web tools
 * @property {{id: string, file: string, saved: boolean, startup: boolean}} [openedSession] survives Pi reloading the extensions
 * @property {(ctx: import('@earendil-works/pi-coding-agent').ExtensionContext) => void} [saveSensitive] finish an interrupted session start
 * @property {(ctx: import('@earendil-works/pi-coding-agent').ExtensionContext) => void} [syncWeb]
 * @property {(ctx: import('@earendil-works/pi-coding-agent').ExtensionContext) => string} [gitStatus]
 * @property {Grant} [grant] from sandbox.ts, for guard.ts and web.ts
 * @property {AbortSignal} [runSignal] print-mode request or time limit
 * @property {AbortController} edits edits waiting to save under the current sandbox rules
 * @property {() => void} [duringProbe] optional local work while the OS runs the startup check
 * @property {{ readyMs: number, rulesMs: number, sandboxMs: number }} [startup] first successful launch, measured in the Pi process
 * @property {Ask} [ask] from sandbox.ts, for the proxy (decideHost)
 * @property {string} [temp] the temp folder commands get now
 * @property {string[]} [temps] every one that was made, removed at exit
 * @property {string[]} [writeRoots] what the running sandbox opened for writing, for the file tools (write-roots.mjs)
 * @property {string[]} [writeDenies] and what it closed (sandbox-files.mjs)
 * @property {string} [cwd] the project a refusal at the proxy is logged under
 * @property {import('./git-protections.mjs').Repositories} [repositories] those in the project folder when the session started
 * @property {ReturnType<typeof import('./sandbox-scan.mjs').scanSandbox>['summary']} [scanSummary] bounded notes for /doctor
 * @property {{path: string, target?: string}[]} [refusedContext] context files that were not passed on (context-files.mjs), to tell the user (files.ts)
 */
/** @type {SandboxState} */
export const sandboxState = /** @type {any} */ (globalThis)[key] ??= {
  ready: false, failure: 'Sandbox has not initialized', limitations: [], manager: SandboxManager,
  allowances: { domains: [], readPaths: [], writePaths: [] },
  wildcard: false, edits: new AbortController(),
};
export const sandboxManager = sandboxState.manager;
export function requireSandbox() {
  sandboxState.runSignal?.throwIfAborted();
  if (!sandboxState.ready) throw new Error(`Pion: tools and model requests are blocked. ${sandboxState.failure}`);
}

// An edit can hold a sandbox open between reading the file and saving it.
// It must never resume under the old rules after a refresh or a shutdown.
function cancelEdits() {
  sandboxState.edits.abort(new Error('Sandbox permissions changed. Retry the edit.'));
  sandboxState.edits = new AbortController();
}

/** The temp folder commands get as TMPDIR. The runtime names /tmp/claude and
 * never makes it: it exists only where Claude Code made it. Without it Go,
 * Node's os.tmpdir() and mktemp fail for want of a folder. So Pion makes one
 * for the session and names it to the runtime through the variable the
 * runtime reads: under /tmp, which commands may write on both platforms,
 * for the owner only, with a name nobody can predict. A command may delete
 * it or put something else in its place; the next command gets a new one.
 * @returns {string} */
export function commandTempFolder() {
  const mine = (/** @type {string} */ dir) => {
    try { const entry = lstatSync(dir); return entry.isDirectory() && entry.uid === process.getuid?.(); } catch { return false; }
  };
  if (!sandboxState.temp || !mine(sandboxState.temp)) {
    try { sandboxState.temp = mkdtempSync('/tmp/pion-'); }
    catch (error) { throw new Error(`Pion: cannot make a temp folder for commands in /tmp: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
    if (!sandboxState.temps) {
      sandboxState.temps = [];
      process.once('exit', () => { for (const dir of sandboxState.temps ?? []) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } } });
    }
    sandboxState.temps.push(sandboxState.temp);
  }
  process.env.CLAUDE_CODE_TMPDIR = sandboxState.temp;
  return sandboxState.temp;
}
/** What the proxy is told about a host that no named rule covers. Open mode's
 * wildcard lets public hosts through. A host that is the user's call is put to
 * the session when it can ask (sandboxState.ask), at the moment a running
 * command needs it; otherwise it is refused.
 * @param {string} host */
export async function decideHost(host) {
  const verdict = await hostVerdict(host, sandboxState.wildcard);
  const answer = (verdict === 'ask' || verdict === 'ask-private') && sandboxState.ask
    ? await sandboxState.ask(host, verdict === 'ask-private') : hostAnswer(host, verdict);
  // A refusal here is a try the command line did not show. The host and
  // Pion's reason only; a host tried again and again is one line (audit.mjs).
  if (answer !== true) audit(sandboxState.cwd ?? process.cwd(), 'deny', { tool: 'network', target: host, reason: answer.reason });
  return answer;
}
/** The proxy never receives open mode's `*`: it would also match this machine
 * and private networks. Hosts no named rule covers are put to decideHost.
 * @param {import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig} config @param {string} [cwd]
 * @param {string[]} [limitations] bounded, printable warnings for this configuration */
export async function startSandbox(config, cwd = process.cwd(), limitations = []) {
  const domains = config.network?.allowedDomains ?? [];
  const wildcard = domains.includes('*');
  if (wildcard) config = { ...config, network: { ...config.network, allowedDomains: domains.filter(d => d !== '*') } };
  const wasReady = sandboxState.ready;
  cancelEdits();
  // The project a refusal at the proxy is logged under.
  sandboxState.cwd = cwd;
  sandboxState.ready = false;
  sandboxState.limitations = [];
  sandboxState.scanSummary = undefined;
  sandboxState.writeRoots = sandboxState.writeDenies = undefined;
  sandboxState.failure = 'Sandbox startup check is running.';
  sandboxState.invalidPolicy = false;
  try {
    sandboxState.wildcard = false;
    commandTempFolder();
    if (wasReady) sandboxManager.updateConfig(config);
    else {
      await sandboxManager.reset();
      // The optional log monitor assumes upstream's generic project denies.
      await sandboxManager.initialize(config, ({ host }) => decideHost(host), false);
      // Import lazily: the tool runner also reads this shared readiness state.
      const { probeSandbox } = await import('./sandbox-exec.mjs');
      if (sandboxState.duringProbe) setImmediate(sandboxState.duringProbe);
      await probeSandbox(cwd);
    }
    sandboxState.wildcard = wildcard;
    // What commands may really write, for the file tools (write-roots.mjs).
    const texts = (/** @type {readonly unknown[]} */ list = []) => list.flatMap(entry => typeof entry === 'string' ? [entry] : []);
    sandboxState.writeRoots = texts(config.filesystem?.allowWrite);
    sandboxState.writeDenies = texts(config.filesystem?.denyWrite);
    sandboxState.limitations = limitations;
    sandboxState.ready = true;
    sandboxState.failure = '';
  } catch (error) {
    sandboxState.failure = `${error instanceof Error ? error.message : String(error)}\nRun /doctor for details, then /sandbox-enable to retry.`;
    throw new Error(sandboxState.failure, { cause: error });
  }
}
export async function stopSandbox() {
  cancelEdits();
  sandboxState.ready = false;
  sandboxState.limitations = [];
  sandboxState.scanSummary = undefined;
  sandboxState.wildcard = false;
  sandboxState.writeRoots = sandboxState.writeDenies = undefined;
  sandboxState.failure = 'Sandbox stopped.';
  sandboxState.invalidPolicy = false;
  await sandboxManager.reset();
}
