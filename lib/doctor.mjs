import { providerStatus } from "./provider-state.mjs";
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { agentDirectory } from './paths.mjs';
import { loadEndpoints } from './endpoints.mjs';
import { effectivePolicy } from './policy.mjs';
import { readJson, readPolicy } from './settings.mjs';
import { baseProfile, loadOrgConfig } from './profiles.mjs';
import { sandboxState, sandboxManager } from './sandbox-state.mjs';
const root = new URL('../', import.meta.url);
/** Redacted, read-only effective configuration. @param {string} cwd */
export function diagnostics(cwd) {
  readPolicy(cwd);
  const agent = agentDirectory();
  const settings = readJson(join(agent, 'settings.json'), {});
  const org = loadOrgConfig();
  const { mode, network, filesystem } = effectivePolicy(cwd);
  const domains = network.allowedDomains;
  const base = baseProfile(mode, org).network.allowedDomains;
  const deps = sandboxManager.checkDependencies();
  return {
    pion: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version,
    pi: JSON.parse(readFileSync(new URL('node_modules/@earendil-works/pi-coding-agent/package.json', root), 'utf8')).version,
    node: process.versions.node,
    build: existsSync(new URL('BUILD_INFO', root)) ? readFileSync(new URL('BUILD_INFO', root), 'utf8').trim() : 'checkout',
    deniedDomains: network.deniedDomains,
    filesystemDenies: { read: filesystem.denyRead, write: filesystem.denyWrite },
    agentDirectory: agent, mode,
    sandbox: sandboxState.ready ? 'ready in this process' : 'not initialized in this process; dependency checks do not prove OS enforcement',
    dependencies: deps,
    endpoints: loadEndpoints(agent).map(e => {
      let url = '(invalid URL)';
      try { const u = new URL(e.baseUrl); url = u.origin + u.pathname; } catch {}
      return { provider: e.id, url, discovery: providerStatus.get(e.id) ?? 'not checked in this process; use /doctor in a session' };
    }),
    enabledModels: settings?.enabledModels ?? [],
    domains, extraDomainGrants: domains.filter(d => !base.includes(d)),
    extraWriteGrants: filesystem.allowWrite.filter(p => !baseProfile(mode, org).filesystem.allowWrite.includes(p)),
    extensions: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).pi.extensions,
    webTools: mode === 'closed' ? [] : existsSync(new URL('extensions/web.ts', root)) ? mode === 'open' ? ['web_search', 'web_fetch'] : ['web_search (DuckDuckGo, checked redirects)'] : [],
    modelAuthorization: 'provider, endpoint and global enabledModels checked on every request; restart after config changes',
  };
}
