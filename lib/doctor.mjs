import { providerStatus } from "./provider-state.mjs";
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { agentDirectory, resolvePolicyPattern } from './paths.mjs';
import { loadEndpoints } from './endpoints.mjs';
import { effectivePolicy } from './policy.mjs';
import { readJson, readPolicy } from './settings.mjs';
import { baseProfile, loadOrgConfig } from './profiles.mjs';
const root = new URL('../', import.meta.url);
/** Redacted, read-only effective configuration. @param {string} cwd */
export async function diagnostics(cwd) {
  readPolicy(cwd);
  const agent = agentDirectory();
  const settings = readJson(join(agent, 'settings.json'), {});
  const org = loadOrgConfig();
  const { mode, network, filesystem } = effectivePolicy(cwd);
  const base = baseProfile(mode, org);
  let sandbox = 'not checked in this process; use /doctor inside a running session';
  let deps = { errors: /** @type {string[]} */ ([]), warnings: /** @type {string[]} */ ([]) };
  let sessionGrants = { domains: /** @type {string[]} */ ([]), readPaths: /** @type {string[]} */ ([]), writePaths: /** @type {string[]} */ ([]), secretPaths: /** @type {string[]} */ ([]) };
  try {
    // Diagnostics must still work when the runtime patch check fails.
    const { sandboxState, sandboxManager } = await import('./sandbox-state.mjs');
    deps = sandboxManager.checkDependencies();
    sessionGrants = { secretPaths: [], ...structuredClone(sandboxState.allowances) };
    if (sandboxState.ready) sandbox = 'ready — wrapped startup command passed in this process';
    else if (sandboxState.failure !== 'Sandbox has not initialized') sandbox = `unavailable — ${sandboxState.failure}`;
  } catch (error) {
    sandbox = 'unavailable';
    deps.errors.push(error instanceof Error ? error.message : String(error));
  }
  const unique = (/** @type {string[]} */ values) => [...new Set(values)];
  const domains = unique([...network.allowedDomains, ...(mode === 'closed' ? [] : sessionGrants.domains)]);
  const extraPaths = (/** @type {string[]} */ values, /** @type {string[]} */ defaults) => {
    const baseline = defaults.map(p => resolvePolicyPattern(p, cwd));
    return unique(values.map(p => resolvePolicyPattern(p, cwd))).filter(p => !baseline.includes(p));
  };
  return {
    pion: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version,
    pi: JSON.parse(readFileSync(new URL('node_modules/@earendil-works/pi-coding-agent/package.json', root), 'utf8')).version,
    node: process.versions.node,
    build: existsSync(new URL('BUILD_INFO', root)) ? readFileSync(new URL('BUILD_INFO', root), 'utf8').trim() : 'checkout',
    deniedDomains: network.deniedDomains,
    filesystemDenies: { read: filesystem.denyRead, write: filesystem.denyWrite },
    agentDirectory: agent, projectDirectory: cwd, mode,
    sandbox,
    dependencies: deps,
    endpoints: loadEndpoints(agent).map(e => {
      let url = '(invalid URL)';
      try { const u = new URL(e.baseUrl); url = u.origin + u.pathname; } catch {}
      return { provider: e.id, url, discovery: providerStatus.get(e.id) ?? {
        status: 'not checked in this process', models: null, action: 'Use /doctor in a session to see startup discovery results.',
      } };
    }),
    enabledModels: settings?.enabledModels ?? [],
    domains, extraDomainGrants: domains.filter(d => !base.network.allowedDomains.includes(d)),
    extraReadGrants: extraPaths([...filesystem.allowRead, ...sessionGrants.readPaths], base.filesystem.allowRead),
    extraWriteGrants: extraPaths([...filesystem.allowWrite, ...sessionGrants.writePaths], base.filesystem.allowWrite),
    sessionGrants,
    extensions: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).pi.extensions,
    webTools: mode === 'closed' ? [] : existsSync(new URL('extensions/web.ts', root)) ? mode === 'open' ? ['web_search', 'web_fetch'] : ['web_search (DuckDuckGo, checked redirects)'] : [],
    modelAuthorization: 'provider, endpoint and global enabledModels checked on every request; restart after config changes',
  };
}

/** Human summary; --json retains the complete rule lists and extension inventory.
 * @param {Awaited<ReturnType<typeof diagnostics>> & {activeModel?:string, loadedTools?:string[]}} report */
export function formatDiagnostics(report) {
  const list = (/** @type {string[]} */ values) => values.length > 6
    ? `${values.slice(0, 6).join(', ')} (+${values.length - 6} more)` : values.join(', ') || '(none)';
  const lines = [
    `Pion ${report.pion} · Pi ${report.pi} · Node ${report.node} · ${report.build}`,
    `Project: ${report.projectDirectory}`,
    `Configuration: ${report.agentDirectory}`,
    `Mode: ${report.mode}${report.mode === 'closed' ? ' — organization domains only; domain exceptions suspended' : report.mode === 'open' ? ' — all domains, except explicit denials' : ' — curated domains and approved exceptions'}`,
    `Sandbox: ${report.sandbox}`,
    ...report.dependencies.errors.map(e => `  Error: ${e}`),
    ...report.dependencies.warnings.map(w => `  Warning: ${w}`),
  ];
  if (report.dependencies.errors.length) lines.push('  Next: repair the reported sandbox dependency or installation, then restart Pion.');
  if (report.sandbox.startsWith('unavailable') && !report.dependencies.errors.length) lines.push(process.platform === 'linux'
    ? '  Next: run Pion as a non-root user on a host/container that permits Bubblewrap user namespaces, then retry /sandbox-enable.'
    : '  Next: check that this host permits sandbox-exec, then retry /sandbox-enable.');
  if (report.activeModel !== undefined) lines.push(`Active model: ${report.activeModel}`);
  if (!report.endpoints.length) lines.push('No model endpoints configured. Add a provider in models.json, then restart Pion.');
  for (const endpoint of report.endpoints) {
    const discovery = endpoint.discovery;
    lines.push(`Endpoint ${endpoint.provider}: ${endpoint.url}`,
      `  ${discovery.status}${discovery.models === null ? '' : ` (${discovery.models} models)`}`);
    if (discovery.action) lines.push(`  Next: ${discovery.action}`);
  }
  lines.push(`Model scope: ${Array.isArray(report.enabledModels) ? list(report.enabledModels) : 'invalid enabledModels setting; repair settings.json and restart Pion'}`,
    `Allowed domains: ${list(report.domains)}`,
    `Additional domain grants: ${list(report.extraDomainGrants)}`,
    `Denied domains: ${list(report.deniedDomains)} (denials always win)`,
    `Additional read grants: ${list(report.extraReadGrants)}`,
    `Additional write grants: ${list(report.extraWriteGrants)}`,
    `Session exceptions (until Pion exits or restarts): ${report.sessionGrants.domains.length} domain, ${report.sessionGrants.readPaths.length} read, ${report.sessionGrants.writePaths.length} write, ${report.sessionGrants.secretPaths.length} secret file`,
    `Protected paths: ${report.filesystemDenies.read.length} read rules, ${report.filesystemDenies.write.length} write rules`,
    `Web tools: ${list(report.webTools)}`);
  if (report.loadedTools) lines.push(`Loaded tools: ${report.loadedTools.join(', ')}`);
  lines.push('Use /sandbox for all permission rules; add --json to this doctor command for full diagnostics.');
  return lines.join('\n');
}
