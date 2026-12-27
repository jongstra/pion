// An existing process may follow tighter project settings. Widening needs
// this terminal's approval (or a new launch). The preload and extensions
// can load separate module instances, so share the ceiling, not the policy.
const key = Symbol.for('pion.liveNetwork');
/** @typedef {Pick<import('./mode.mjs').Access, 'mode'|'gitAuth'> & {
 *   cwd: string, network: import('./profiles.mjs').SandboxConfig['network']
 * }} Ceiling */
/** @type {Map<string, Ceiling>} */
const state = /** @type {any} */ (globalThis)[key] ??= new Map();

// A real quit ends the ceiling. Pi also emits shutdown when switching
// conversations in the same process, which must keep it.
export function endLaunch() { state.clear(); }

/** @param {string} cwd */
export function ceiling(cwd) {
  return state.get(cwd);
}

/** @param {string} cwd @param {Omit<Ceiling, 'cwd'>} config */
export function rememberNetwork(cwd, { mode, gitAuth, network }) {
  state.set(cwd, { cwd, mode, gitAuth, network });
}

/** A local grant admits only the rule just confirmed. Never import other
 * pending changes from disk along with it. Temporary grants are overlaid
 * separately in sandbox-policy.mjs.
 * @param {string} cwd @param {import('./exceptions.mjs').UserException} grant */
export function admitRule(cwd, grant) {
  const prior = ceiling(cwd);
  if (!prior || grant.scope === 'session') return;
  if (grant.kind === 'local') prior.network.allowLocalBinding = true;
  if (grant.kind === 'domain') prior.network.allowedDomains.push(grant.value);
}

/** @param {string} cwd @param {Ceiling['network']} network */
export function limitNetwork(cwd, network) {
  const prior = ceiling(cwd)?.network;
  if (!prior) return network;
  const allowed = new Set(prior.allowedDomains);
  network.allowedDomains = network.allowedDomains.filter(rule => allowed.has(rule));
  network.deniedDomains = [...new Set([...prior.deniedDomains, ...network.deniedDomains])];
  if (!prior.allowLocalBinding) delete network.allowLocalBinding;
  return network;
}
