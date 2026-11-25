import { join } from 'node:path';
import { canonicalRule } from './address.mjs';
import { agentDirectory, normalizeToolPath, projectStatePath, resolveToolPath } from './paths.mjs';
import { getMode, openModeAllowed } from './mode.mjs';
import { baseProfile, loadOrgConfig, reconcileSandbox, resolveProfileSymlinks, stringArray } from './profiles.mjs';
import { readJson, readPolicy, writeJson } from './settings.mjs';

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
  let mode = getMode(cwd);
  if (mode === 'open' && !openModeAllowed(cwd)) mode = 'restricted';
  const org = loadOrgConfig();
  const global = reconcileSandbox(readJson(join(agentDirectory(), 'sandbox.json'), {}), 'closed', org);
  const project = reconcileSandbox(readJson(projectStatePath(cwd, 'sandbox.json'), {}), mode, org);
  const union = (/** @type {string[]} */ a, /** @type {string[]} */ b) => [...new Set([...a, ...b])];
  const shipped = baseProfile('closed', org).filesystem.allowRead;
  return { mode,
    protectHome: protectsHome(org, policy),
    homeToolFolders: stringArray(org.homeToolFolders),
    // Read grants the user saved, without the roots every profile ships with.
    readGrants: union(global.filesystem.allowRead, project.filesystem.allowRead).filter(path => !shipped.includes(path)),
    ...resolveProfileSymlinks({
    enabled: true,
    network: { ...project.network,
      // Keep saved exceptions on disk, but suspend them while closed.
      allowedDomains: mode === 'closed' ? baseProfile('closed', org).network.allowedDomains
        : union(global.network.allowedDomains, project.network.allowedDomains),
      deniedDomains: union(global.network.deniedDomains, project.network.deniedDomains) },
    filesystem: {
      allowRead: union(global.filesystem.allowRead, project.filesystem.allowRead),
      denyRead: union(global.filesystem.denyRead, project.filesystem.denyRead),
      allowWrite: union(global.filesystem.allowWrite, project.filesystem.allowWrite),
      denyWrite: union(global.filesystem.denyWrite, project.filesystem.denyWrite),
    },
  }) };
}

/** Persist human grants atomically; reconciliation always restores mandatory denies.
 * @param {string} cwd @param {'project'|'global'} scope @param {'domain'|'read'|'write'} kind @param {string} value */
export function saveGrant(cwd, scope, kind, value) {
  updateGrant(cwd, scope, kind, value, true);
}

/** Save or remove the project's local-ports grant. Session grants live in memory only.
 * @param {string} cwd @param {boolean} allowed */
export function setLocalPorts(cwd, allowed) {
  const path = projectStatePath(cwd, 'sandbox.json');
  const config = readJson(path, {}) ?? {};
  const { allowLocalBinding: _dropped, ...network } = config.network ?? {};
  writeJson(path, { ...config, network: allowed ? { ...network, allowLocalBinding: true } : network });
}

/** @param {string} cwd @param {'project'|'global'} scope
 * @param {'domain'|'read'|'write'} kind @param {string} value */
export function revokeGrant(cwd, scope, kind, value) {
  updateGrant(cwd, scope, kind, value, false);
}

/** A path as a grant is saved: where it really is. A grant is only made for a
 * path that leads somewhere. Taking one back must also work when a link to
 * nowhere lies there by now, or the grant would stay: then by its name.
 * @param {string} value @param {string} cwd @param {boolean} add */
function savedSpelling(value, cwd, add) {
  try { return resolveToolPath(value, cwd); }
  catch (error) { if (add) throw error; return normalizeToolPath(value, cwd); }
}

/** @param {string} cwd @param {'project'|'global'} scope
 * @param {'domain'|'read'|'write'} kind @param {string} value @param {boolean} add */
function updateGrant(cwd, scope, kind, value, add) {
  const path = scope === 'global' ? join(agentDirectory(), 'sandbox.json') : projectStatePath(cwd, 'sandbox.json');
  const config = readJson(path, {}) ?? {};
  const group = kind === 'domain' ? 'network' : 'filesystem';
  const key = kind === 'domain' ? 'allowedDomains' : kind === 'read' ? 'allowRead' : 'allowWrite';
  const rule = kind === 'domain' ? canonicalRule(value) : savedSpelling(value, cwd, add);
  const previous = config[group]?.[key];
  const entries = Array.isArray(previous) ? previous.filter(entry => typeof entry === 'string') : [];
  writeJson(path, { ...config, [group]: { ...config[group],
    [key]: add ? [...new Set([...entries, rule])] : entries.filter(entry =>
      kind === 'domain' ? canonicalRule(entry) !== rule : entry !== value && entry !== rule) } });
}
