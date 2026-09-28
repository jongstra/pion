import { join } from 'node:path';
import { agentDirectory, resolveToolPath } from './paths.mjs';
import { getMode, openModeAllowed } from './mode.mjs';
import { loadOrgConfig, reconcileSandbox, resolveProfileSymlinks } from './profiles.mjs';
import { readJson, readPolicy, writeJson } from './settings.mjs';

/** One effective policy for host tools, sandbox execution and web transport. @param {string} cwd */
export function effectivePolicy(cwd) {
  readPolicy(cwd);
  let mode = getMode(cwd);
  if (mode === 'open' && !openModeAllowed(cwd)) mode = 'restricted';
  const org = loadOrgConfig();
  const global = reconcileSandbox(readJson(join(agentDirectory(), 'sandbox.json'), {}), 'closed', org);
  const project = reconcileSandbox(readJson(join(cwd, '.pi/sandbox.json'), {}), mode, org);
  const union = (/** @type {string[]} */ a, /** @type {string[]} */ b) => [...new Set([...a, ...b])];
  return { mode, ...resolveProfileSymlinks({
    enabled: true,
    network: { ...project.network, allowedDomains: union(global.network.allowedDomains, project.network.allowedDomains), deniedDomains: union(global.network.deniedDomains, project.network.deniedDomains) },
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
  const path = scope === 'global' ? join(agentDirectory(), 'sandbox.json') : join(cwd, '.pi/sandbox.json');
  const config = readJson(path, {});
  const group = kind === 'domain' ? 'network' : 'filesystem';
  const key = kind === 'domain' ? 'allowedDomains' : kind === 'read' ? 'allowRead' : 'allowWrite';
  const rule = kind === 'domain' ? value.toLowerCase() : resolveToolPath(value, cwd);
  const previous = config[group]?.[key];
  writeJson(path, { ...config, [group]: { ...config[group], [key]: [...new Set([...(Array.isArray(previous) ? previous : []), rule])] } });
}
