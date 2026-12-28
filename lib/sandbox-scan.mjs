import { parentPort, Worker, workerData } from 'node:worker_threads';
import { projectRepositories } from './git-protections.mjs';
import { buildRuntimeConfig, observe } from './sandbox-policy.mjs';
import { shown, textPrefix } from './display.mjs';

/** Build the rules and their comparison state together, once per refresh.
 * @param {Parameters<typeof observe>[0]} config
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances
 * @param {string} cwd @param {import('./git-protections.mjs').Repositories} [repositories]
 * @param {ReturnType<typeof observe>} [observed] a fresh, complete look for this command only */
export function scanSandbox(config, allowances, cwd, repositories = projectRepositories(cwd), observed = observe(config, allowances, cwd)) {
  /** @type {Set<string>} */ const notices = new Set();
  /** @type {Set<string>} */ const staysOpen = new Set();
  /** @type {Set<string>} */ const blocked = new Set();
  /** @type {string | undefined} */ let fallback;
  const runtime = buildRuntimeConfig(config, allowances, cwd, {
    observed, repositories,
    onNotice(message, open, detail) {
      if (detail && 'blocked' in detail) blocked.add(detail.blocked);
      else if (detail?.fallback) fallback = message;
      else { notices.add(message); if (open) staysOpen.add(message); }
    },
  });
  const { scope } = observed.home;
  const home = scope === 'project' ? 'Your project includes your home folder. Commands can change most files there. To limit access, restart Pion in a smaller project folder.'
    : scope === 'write' || scope === 'read' ? `A ${scope} rule covers your home folder. Review it with /sandbox.` : undefined;
  const examples = [...blocked].sort().slice(0, 3).map(path => textPrefix(shown(path), 180));
  const blockedCount = blocked.size;
  const closed = blockedCount ? `Writes blocked in ${blockedCount} ${blockedCount === 1 ? 'path' : 'paths'} Pion could not inspect.` : undefined;
  const notes = [home, fallback, closed].filter(text => text !== undefined);
  const summary = { notes, blockedCount, examples };
  return { runtime, observed, repositories, notices, staysOpen, summary };
}

// Directory walks and ripgrep are synchronous. Give the editor its own event
// loop during startup and slow rechecks. The worker only computes rules. The parent still has
// to install and probe them before allowing tools or model requests.
/** @param {Parameters<typeof scanSandbox>[0]} config
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances @param {string} cwd
 * @param {import('./git-protections.mjs').Repositories} [repositories] session-start snapshot on a recheck
 * @param {AbortSignal} [signal]
 * @returns {Promise<ReturnType<typeof scanSandbox>>} */
export function scanWhileTyping(config, allowances, cwd, repositories, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [], workerData: { pionScan: true, config, allowances, cwd, repositories },
    });
    // Drop the result immediately. A synchronous directory walk may take
    // a little longer to stop in the worker.
    const cancel = () => {
      reject(signal?.reason);
      void worker.terminate();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('exit', () => signal?.removeEventListener('abort', cancel));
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
  const { config, allowances, cwd, repositories } = workerData;
  parentPort.postMessage(scanSandbox(config, allowances, cwd, repositories));
}
