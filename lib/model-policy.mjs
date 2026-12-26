import { sessionRestrictions } from './session-options.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escape, minimatch, Minimatch } from 'minimatch';
import { isValidThinkingLevel, resolveModelReference } from './pi-session.mjs';
import { modelTransport } from './model-transport.mjs';
import { agentDirectory } from './paths.mjs';
import { endpointUrl, loadEndpoints, validModelPatterns } from './endpoints.mjs';

/** Snapshot trusted global configuration for this process. Restart to change authorization. */
export function loadModelPolicy() {
  const agent = agentDirectory();
  const endpoints = loadEndpoints(agent, () => { throw new Error('Pion: invalid endpoint configuration.'); });
  const settings = JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8'));
  const patterns = settings?.enabledModels;
  if (!validModelPatterns(patterns)) {
    throw new Error('Pion: enabledModels must be a nonempty list of approved model patterns.');
  }
  const urls = new Map(endpoints.map(e => [e.id, canonicalEndpoint(e.baseUrl)]));
  const { onlyProvider: provider, onlyModel: model } = sessionRestrictions();
  if (provider && !urls.has(provider)) throw new Error('Pion: the selected provider is no longer configured.');
  if ([...urls.values()].some(u => !u)) throw new Error("Pion: endpoints must be http(s) URLs without credentials, queries or fragments.");
  if (!urls.size) throw new Error('Pion: configure an approved endpoint before starting.');
  const onEndpoint = (/** @type {any} */ m) => !!m && urls.has(m.provider) && urls.get(m.provider) === canonicalEndpoint(m.baseUrl);
  const providers = [...urls.keys()].sort((a, b) => b.length - a.length);
  const rules = patterns.map(pattern => modelRule(pattern.trim(), providers));
  // Resolve each rule once against the full trusted catalog. Availability
  // or a provider filter must never turn a literal id back into a glob.
  return (/** @type {any[]} */ catalog) => {
    const known = catalog.filter(onEndpoint);
    const matches = rules.map(resolve => resolve(known));
    // Narrow the authorized set last. An unavailable default must not
    // redirect the request to another approved server or a similar model.
    return (/** @type {any} */ m) => onEndpoint(m) && (!provider || m.provider === provider) &&
      (!model || m.id === model) && matches.some(match => match(m));
  };
}

/** @param {string} pattern @param {string[]} providers Longest names first. */
function modelRule(pattern, providers) {
  const colon = pattern.lastIndexOf(':');
  const base = colon >= 0 && isValidThinkingLevel(pattern.slice(colon + 1)) ? pattern.slice(0, colon) : pattern;
  // Like pi, try the longest literal provider first (names may contain /
  // or brackets). Other providers cannot borrow its name via a bare id.
  const literal = providers.find(id => {
    const slash = base.indexOf('/', id.length);
    return slash >= 0 && base.slice(0, slash).trim().toLowerCase() === id.toLowerCase();
  });
  const prefix = base.split('/')[0].trim();
  const named = literal ? [literal] : providers.filter(id => base.includes('/') && minimatch(id, prefix, { nocase: true }));
  const bare = (/** @type {any} */ m) => named.every(id => id === m.provider);
  const glob = new Minimatch(literal ? escape(literal) + base.slice(literal.length) : base, { nocase: true });

  return (/** @type {any[]} */ known) => {
    const pool = known.filter(bare);
    for (const text of pattern === base ? [pattern] : [pattern, base]) {
      const exact = resolveModelReference({ text, thinkingSuffix: 'none', fuzzy: false }, pool, () => true);
      if (exact.status === 'not-found') continue;
      const models = exact.status === 'resolved' ? [exact.model] : exact.candidates;
      return (/** @type {any} */ m) => models.some(x => x.provider === m.provider && x.id === m.id);
    }
    return (/** @type {any} */ m) => (!literal || m.provider === literal) &&
      (glob.match(`${m.provider}/${m.id}`) || bare(m) && glob.match(m.id));
  };
}

/** @param {string} value */
function canonicalEndpoint(value) {
  return endpointUrl(value)?.href.replace(/\/+$/, '') ?? null;
}

/** Install on the exact pinned ModelRuntime class before Pi starts. @param {any} Runtime @param {ReturnType<typeof loadModelPolicy>} forCatalog @param {()=>void} ready */
export function enforceModelPolicy(Runtime, forCatalog, ready) {
  const proto = Runtime.prototype;
  for (const method of ['getModel', 'getModels', 'getAvailable', 'getAvailableSnapshot', 'prepareRequest']) {
    if (typeof proto[method] !== 'function') throw new Error(`Pion: incompatible Pi runtime (${method}); refusing to start.`);
  }
  const { getModel, getModels } = proto;
  const approved = (/** @type {any} */ runtime) => forCatalog(getModels.call(runtime));
  proto.getModel = function (/** @type {any[]} */ ...args) {
    const model = getModel.apply(this, args);
    return approved(this)(model) ? model : undefined;
  };
  for (const method of ['getModels', 'getAvailableSnapshot']) {
    const original = proto[method];
    proto[method] = function (/** @type {any[]} */ ...args) { return original.apply(this, args).filter(approved(this)); };
  }
  const available = proto.getAvailable;
  proto.getAvailable = async function (/** @type {any[]} */ ...args) { return (await available.apply(this, args)).filter(approved(this)); };
  const prepare = proto.prepareRequest;
  proto.prepareRequest = async function (/** @type {any} */ model, /** @type {any} */ options) {
    ready();
    if (!approved(this)(model)) throw new Error('Pion: model/provider endpoint is not approved. Configure an available approved model and restart.');
    const prepared = await prepare.call(this, model, options);
    ready();
    // Auth/provider composition can override baseUrl: check the final destination too.
    if (!approved(this)(prepared.model)) throw new Error('Pion: provider authentication changed the endpoint to an unapproved destination.');
    // Pi's provider SDK uses fetch internally. Keep its entire async stream in
    // a transport scope so redirects cannot forward prompts outside authorization.
    // Every method, not a list of them: a provider also classifies, makes
    // images and fetches deferred answers, and a later pi may add a kind.
    if (prepared.provider) {
      prepared.provider = new Proxy(prepared.provider, { get(provider, key) {
        const value = Reflect.get(provider, key, provider);
        return typeof value !== 'function' ? value : (/** @type {any[]} */ ...args) => modelTransport(() => value.apply(provider, args));
      } });
    }
    return prepared;
  };
}
