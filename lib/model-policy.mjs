import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { minimatch } from 'minimatch';
import { modelTransport } from './model-transport.mjs';
import { agentDirectory } from './paths.mjs';
import { loadEndpoints } from './endpoints.mjs';

/** Snapshot trusted global configuration for this process. Restart to change authorization. */
export function loadModelPolicy() {
  const agent = agentDirectory();
  const endpoints = loadEndpoints(agent, () => { throw new Error('Pion: invalid endpoint configuration.'); });
  const settings = JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8'));
  const patterns = settings?.enabledModels;
  if (!Array.isArray(patterns) || !patterns.length || patterns.some(p => typeof p !== 'string' || !p)) {
    throw new Error('Pion: enabledModels must be a nonempty list of approved model patterns.');
  }
  const urls = new Map(endpoints.map(e => [e.id, canonicalEndpoint(e.baseUrl)]));
  if ([...urls.values()].some(u => !u)) throw new Error("Pion: endpoints must be http(s) URLs without credentials, queries or fragments.");
  if (!urls.size) throw new Error('Pion: configure an approved endpoint before starting.');
  const providers = [...urls.keys()];
  // A pattern is matched against `provider/id` and against the bare id, as pi
  // does. Not the bare id when the pattern begins with another provider of
  // ours, by name or by wildcard: it then speaks about that provider, and a
  // second endpoint could name its model `org/x` to pass for it.
  const namesAnother = (/** @type {string} */ pattern, /** @type {string} */ provider) => pattern.includes('/') &&
    providers.some(id => id.toLowerCase() !== String(provider).toLowerCase() && minimatch(id, pattern.split('/')[0], { nocase: true }));
  return /** @param {any} model */ (model) => !!model && urls.get(model.provider) === canonicalEndpoint(model.baseUrl) &&
    patterns.map(p => p.replace(/:(off|minimal|low|medium|high|xhigh)$/, '')).some(p => minimatch(`${model.provider}/${model.id}`, p, { nocase: true }) ||
      !namesAnother(p, model.provider) && minimatch(model.id, p, { nocase: true }));
}
/** @param {string} value */
function canonicalEndpoint(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, '');
  } catch { return null; }
}

/** Install on the exact pinned ModelRuntime class before Pi starts. @param {any} Runtime @param {(model:any)=>boolean} approved @param {()=>void} ready */
export function enforceModelPolicy(Runtime, approved, ready) {
  const proto = Runtime.prototype;
  for (const method of ['getModel', 'getModels', 'getAvailable', 'getAvailableSnapshot', 'prepareRequest']) {
    if (typeof proto[method] !== 'function') throw new Error(`Pion: incompatible Pi runtime (${method}); refusing to start.`);
  }
  const getModel = proto.getModel;
  proto.getModel = function (/** @type {any[]} */ ...args) { const m = getModel.apply(this, args); return approved(m) ? m : undefined; };
  for (const method of ['getModels', 'getAvailableSnapshot']) {
    const original = proto[method];
    proto[method] = function (/** @type {any[]} */ ...args) { return original.apply(this, args).filter(approved); };
  }
  const available = proto.getAvailable;
  proto.getAvailable = async function (/** @type {any[]} */ ...args) { return (await available.apply(this, args)).filter(approved); };
  const prepare = proto.prepareRequest;
  proto.prepareRequest = async function (/** @type {any} */ model, /** @type {any} */ options) {
    ready();
    if (!approved(model)) throw new Error('Pion: model/provider endpoint is not approved. Configure an available approved model and restart.');
    const prepared = await prepare.call(this, model, options);
    ready();
    // Auth/provider composition can override baseUrl: check the final destination too.
    if (!approved(prepared.model)) throw new Error('Pion: provider authentication changed the endpoint to an unapproved destination.');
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
