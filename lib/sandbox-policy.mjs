// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { normalizeToolPath, resolveToolPath } from './paths.mjs';

/** @typedef {{ domains: string[], readPaths: string[], writePaths: string[] }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** Resolve the concrete parent of a wildcard too (e.g. /tmp → /private/tmp).
 * @param {string} pattern @param {string} cwd */
function canonicalPattern(pattern, cwd) {
  const path = normalizeToolPath(pattern, cwd);
  if (!path.includes('*')) return resolveToolPath(path, cwd);
  const boundary = path.lastIndexOf('/', path.indexOf('*'));
  return join(resolveToolPath(path.slice(0, boundary) || '/', cwd), path.slice(boundary + 1));
}

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    if (pattern.includes('*')) {
      const escaped = canonicalPattern(pattern, cwd).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${escaped}$`).test(target);
    }
    const root = resolveToolPath(pattern, cwd);
    return target === root || target.startsWith(root.endsWith('/') ? root : root + '/');
  });
}

/** Best-effort permission preflight; the runtime enforces actual network access.
 * @param {string} command */
export function extractDomainsFromCommand(command) {
  const domains = new Set();
  for (const match of command.matchAll(/https?:\/\/[^\s'"<>]+/gi)) {
    try { domains.add(new URL(match[0]).hostname.toLowerCase()); } catch { /* Not a URL. */ }
  }
  return [...domains];
}

/** @param {ReturnType<import('./policy.mjs').effectivePolicy>} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {NodeJS.Platform} platform
 * @returns {import('@carderne/sandbox-runtime').SandboxRuntimeConfig} */
export function buildRuntimeConfig(config, allowances, cwd, platform = process.platform) {
  const canonical = (/** @type {string[]} */ paths) => unique(paths.map(path => canonicalPattern(path, cwd)));
  const writes = [...config.filesystem.allowWrite, ...allowances.writePaths];
  // Bubblewrap's seccomp helper must remain reachable inside the namespace.
  const helpers = platform === 'linux'
    ? [fileURLToPath(new URL('../vendor/seccomp', import.meta.resolve('@carderne/sandbox-runtime')))] : [];
  const denies = canonical(config.filesystem.denyWrite);
  return {
    network: { ...config.network, allowedDomains: unique([...config.network.allowedDomains,
      ...(config.mode === 'closed' ? [] : allowances.domains)]) },
    filesystem: {
      denyRead: canonical(config.filesystem.denyRead),
      allowRead: canonical([...config.filesystem.allowRead, ...allowances.readPaths, ...writes, ...helpers]),
      allowWrite: canonical(writes),
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: denies.filter(path => !denies.some(parent => parent !== path &&
        !parent.includes('*') && path.startsWith(parent.endsWith('/') ? parent : parent + '/'))),
    },
    enableWeakerNetworkIsolation: true,
  };
}
