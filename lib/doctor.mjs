import { providerStatus } from "./provider-state.mjs";
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { agentDirectory } from './paths.mjs';
import { loadEndpoints } from './endpoints.mjs';
import { getMode, openModeAllowed } from './mode.mjs';
import { readJson, readPolicy } from './settings.mjs';
import { baseProfile, reconcileSandbox, loadOrgConfig } from './profiles.mjs';
import { sandboxState } from './sandbox-state.mjs';
import { SandboxManager } from '@carderne/sandbox-runtime';
const root = new URL('../', import.meta.url);
/** Redacted, read-only effective configuration. @param {string} cwd */
export function diagnostics(cwd) {
  readPolicy(cwd);
  const agent = agentDirectory();
  const settings = readJson(join(agent, 'settings.json'), {});
  const org = loadOrgConfig();
  let mode = getMode(cwd);
  if (mode === 'open' && !openModeAllowed(cwd)) mode = 'restricted';
  const project = reconcileSandbox(readJson(join(cwd, '.pi/sandbox.json'), {}), mode, org);
  const global = reconcileSandbox(readJson(join(agent, 'sandbox.json'), {}), 'closed', org);
  const domains = [...new Set([...project.network.allowedDomains, ...global.network.allowedDomains])];
  const base = baseProfile(mode, org).network.allowedDomains;
  const deps = SandboxManager.checkDependencies();
  return {
    pion: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version,
    pi: JSON.parse(readFileSync(new URL('node_modules/@earendil-works/pi-coding-agent/package.json', root), 'utf8')).version,
    node: process.versions.node,
    agentDirectory: agent, mode,
    sandbox: sandboxState.ready ? 'ready in this process' : 'not initialized in this process; dependency checks do not prove OS enforcement',
    dependencies: deps,
    endpoints: loadEndpoints(agent).map(e => {
      let url = '(invalid URL)';
      try { const u = new URL(e.baseUrl); url = u.origin + u.pathname; } catch {}
      return { provider: e.id, url, discovery: providerStatus.get(e.id) ?? 'not checked in this process; use /doctor in a session' };
    }),
    enabledModels: settings.enabledModels ?? [],
    domains, extraDomainGrants: domains.filter(d => !base.includes(d)),
    extraWriteGrants: [...new Set([...project.filesystem.allowWrite, ...global.filesystem.allowWrite])].filter(p => !baseProfile(mode, org).filesystem.allowWrite.includes(p)),
    extensions: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).pi.extensions,
    webTools: mode === 'closed' ? [] : existsSync(new URL('extensions/web.ts', root)) ? mode === 'open' ? ['web_search', 'web_fetch'] : ['web_search (DuckDuckGo, checked redirects)'] : [],
    modelAuthorization: 'provider, endpoint and global enabledModels checked on every request; restart after config changes',
  };
}
