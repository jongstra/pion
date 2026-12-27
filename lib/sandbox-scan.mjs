import { parentPort, Worker, workerData } from 'node:worker_threads';
import { projectRepositories } from './git-protections.mjs';
import { buildRuntimeConfig, observe } from './sandbox-policy.mjs';

/** Build the rules and their comparison state together, once per refresh.
 * @param {Parameters<typeof observe>[0]} config
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances
 * @param {string} cwd @param {import('./git-protections.mjs').Repositories} [repositories] */
export function scanSandbox(config, allowances, cwd, repositories = projectRepositories(cwd)) {
  const observed = observe(config, allowances, cwd);
  /** @type {Set<string>} */ const notices = new Set();
  /** @type {Set<string>} */ const staysOpen = new Set();
  const runtime = buildRuntimeConfig(config, allowances, cwd, {
    observed, repositories,
    onNotice(message, open) { notices.add(message); if (open) staysOpen.add(message); },
  });
  return { runtime, observed, repositories, notices, staysOpen };
}

// Directory walks and ripgrep are synchronous. Give the editor its own event
// loop during startup. The worker only computes rules. The parent still has
// to install and probe them before allowing tools or model requests.
/** @param {Parameters<typeof scanSandbox>[0]} config
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances @param {string} cwd
 * @returns {Promise<ReturnType<typeof scanSandbox>>} */
export function scanWhileTyping(config, allowances, cwd) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [], workerData: { pionScan: true, config, allowances, cwd },
    });
    const stopped = () => reject(new Error('Sandbox scan ended without a result.'));
    worker.once('exit', stopped);
    worker.once('error', reject);
    worker.once('message', result => {
      worker.off('exit', stopped);
      resolve(result);
    });
  });
}

if (parentPort && workerData?.pionScan) {
  const { config, allowances, cwd } = workerData;
  parentPort.postMessage(scanSandbox(config, allowances, cwd));
}
