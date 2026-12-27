import { sessionRestrictions } from './session-options.mjs';
import { savedFile } from './exceptions.mjs';
import { ASK_FIRST_PATTERNS, resolveGuardMode } from './guard.mjs';
import { limitNetwork } from './live-network.mjs';
import { effectiveAccess } from './mode.mjs';
import { baseProfile, loadOrgConfig, reconcileSandbox, resolveProfileSymlinks, stringArray } from './profiles.mjs';
import { readJson, readPolicy } from './settings.mjs';

/** Whether commands read only the project, the user's tools and granted folders
 * (home-content.mjs): yes, unless the organization switches it off. Anything
 * but a plain `false` there means on. A policy file can switch it on, never off.
 * @param {{protectHome?: unknown}} org @param {{protectHome?: unknown}} policy */
export function protectsHome(org, policy) {
  return org.protectHome !== false || policy.protectHome === true;
}

/** One effective policy for host tools, sandbox execution and web transport. @param {string} cwd */
export function effectivePolicy(cwd) {
  const policy = readPolicy(cwd);
  const { mode, gitAuth } = effectiveAccess(cwd, policy);
  const org = loadOrgConfig();
  const global = reconcileSandbox(readJson(savedFile(cwd, 'global'), {}), 'closed', org);
  const project = reconcileSandbox(readJson(savedFile(cwd, 'project'), {}), mode, org);
  const union = (/** @type {string[]} */ a, /** @type {string[]} */ b) => [...new Set([...a, ...b])];
  const base = baseProfile('closed', org);
  const allowRead = union(global.filesystem.allowRead, project.filesystem.allowRead);
  // Session-only. Adding these rules to a saved profile would make them
  // permanent, since reconciliation deliberately preserves every denial.
  const strictSecrets = sessionRestrictions().strictSecrets;
  const config = resolveProfileSymlinks({
    enabled: true,
    network: { ...project.network,
      // Keep saved exceptions on disk, but suspend them while closed.
      allowedDomains: mode === 'closed' ? base.network.allowedDomains
        : union(global.network.allowedDomains, project.network.allowedDomains),
      deniedDomains: union(global.network.deniedDomains, project.network.deniedDomains) },
    filesystem: {
      allowRead,
      denyRead: union(global.filesystem.denyRead, strictSecrets
        ? [...project.filesystem.denyRead, ...ASK_FIRST_PATTERNS] : project.filesystem.denyRead),
      allowWrite: union(global.filesystem.allowWrite, project.filesystem.allowWrite),
      denyWrite: union(global.filesystem.denyWrite, project.filesystem.denyWrite),
    },
  });
  limitNetwork(cwd, config.network);
  return {
    ...config, mode, gitAuth, strictSecrets,
    guardMode: strictSecrets ? /** @type {const} */ ('block') : resolveGuardMode(policy, org),
    protectHome: protectsHome(org, policy),
    homeToolFolders: stringArray(org.homeToolFolders),
    // Read grants the user saved, without the roots every profile ships with.
    readGrants: allowRead.filter(path => !base.filesystem.allowRead.includes(path)),
  };
}
