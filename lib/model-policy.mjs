import { sessionRestrictions } from './session-options.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelRules } from './pi-models.mjs';
import { modelTransport } from './model-transport.mjs';
import { agentDirectory } from './paths.mjs';
import { endpointUrl, loadEndpoints, validModelPatterns } from './endpoints.mjs';

/** Share one endpoint snapshot between early discovery and authorization. */
export function modelConfiguration() {
  const agent = agentDirectory();
  const endpoints = loadEndpoints(agent, () => { throw new Error('Pion: invalid endpoint configuration.'); });
  const settings = JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8'));
  return { agent, endpoints, settings };
}

/** Snapshot trusted global configuration for this process. Restart to change authorization. */
export function loadModelPolicy({ endpoints, settings } = modelConfiguration()) {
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
  const rules = modelRules(patterns, urls.keys());
  return (/** @type {any[]} */ catalog) => {
    const approved = rules(catalog.filter(onEndpoint));
    // Narrow the authorized set last. An unavailable default must not
    // redirect the request to another approved server or a similar model.
    return (/** @type {any} */ m) => onEndpoint(m) && (!provider || m.provider === provider) &&
      (!model || m.id === model) && approved(m);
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
