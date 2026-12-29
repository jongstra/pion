import { isDeepStrictEqual } from 'node:util';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { providerKeyEnv } from './endpoints.mjs';
import { storedApiKey } from './pi-credentials.mjs';
import { discoverModels } from './provider-models.mjs';
import { providerState } from './provider-state.mjs';

/** @typedef {import('./endpoints.mjs').Endpoint} Endpoint
 * @typedef {{endpoint: Endpoint, key?: string}} Lookup
 * @typedef {Awaited<ReturnType<typeof listModels>>} Listing
 * @typedef {(agent: string, lookups: Lookup[]) => Promise<Listing | undefined> | undefined} TakeDiscovery */

/** @param {string} agent @param {Endpoint[]} endpoints @param {boolean} early */
function requests(agent, endpoints, early) {
  /** @type {Lookup[]} */
  const lookups = [];
  for (const endpoint of endpoints) {
    const key = storedApiKey(agent, endpoint.id, early);
    if (key === null) return;
    lookups.push({ endpoint, key: key ?? process.env[providerKeyEnv(endpoint.id)] });
  }
  return lookups;
}

/** @param {Lookup[]} lookups */
async function listModels(lookups) {
  const start = performance.now();
  const results = await Promise.all(lookups.map(async ({ endpoint, key }) => {
    const since = performance.now();
    const result = await discoverModels(endpoint, key);
    return { ...result, elapsedMs: Math.round(performance.now() - since) };
  }));
  return { results, ms: Math.round(performance.now() - start) };
}

// Fetch only the configured catalogs. No inference, session, or saved cache.
if (parentPort && workerData?.pionDiscovery) {
  parentPort.postMessage(await listModels(workerData.pionDiscovery));
}

/** Overlap one fresh lookup with Pi's synchronous imports. If Pi exits
 * before loading the provider, the worker must not hold the process open.
 * @param {ReturnType<typeof import('./model-policy.mjs').modelConfiguration>} config @param {string} [only] */
export function startDiscovery({ agent, endpoints, settings }, only) {
  // Pi installs its proxy dispatcher later. Never race it with a direct connection.
  if (settings.httpProxy || ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].some(name =>
    process.env[name] || process.env[name.toLowerCase()])) return;
  const lookups = requests(agent, endpoints.filter(e => !only || e.id === only), true);
  if (!lookups?.length) return;
  let worker;
  try {
    worker = new Worker(new URL(import.meta.url), {
      execArgv: [], env: { PION_LMS_PROVIDER: process.env.PION_LMS_PROVIDER }, workerData: { pionDiscovery: lookups },
    });
  } catch { return; } // The extension can still run the normal lookup.
  /** @type {Promise<Listing | undefined>} */
  const pending = new Promise(resolve => {
    worker.once('message', resolve);
    worker.once('error', () => resolve(undefined));
    worker.once('exit', () => resolve(undefined));
    worker.unref();
  });
  providerState.takeDiscovery = (dir, current) => {
    if (dir !== agent || !isDeepStrictEqual(current, lookups)) {
      void worker.terminate();
      return;
    }
    worker.ref();
    return pending;
  };
}

/** Consume at most once. A reload, different credential or changed
 * configuration always gets a fresh result. @param {string} agent @param {Endpoint[]} endpoints */
export async function discoverProviders(agent, endpoints) {
  const take = providerState.takeDiscovery;
  delete providerState.takeDiscovery;
  const lookups = requests(agent, endpoints, false);
  if (!lookups) throw new Error('Pion: missing provider credentials.');
  return await take?.(agent, lookups) ?? listModels(lookups);
}
