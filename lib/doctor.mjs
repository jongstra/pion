import { providerState } from './provider-state.mjs';
import { configuredModel, modelName, selectedModel } from './provider-models.mjs';
import { accessSync, constants, readFileSync, realpathSync, existsSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentDirectory, resolvePolicyPattern } from './paths.mjs';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, DEFAULT_SUBAGENTS, MAX_SUBAGENTS, loadEndpoints } from './endpoints.mjs';
import { effectivePolicy } from './policy.mjs';
import { allowedDomains } from './sandbox-policy.mjs';
import { readJson } from './settings.mjs';
import { baseProfile } from './profiles.mjs';
import { webToolsForMode } from './mode.mjs';
const root = new URL('../', import.meta.url);

/** A plain pi on the PATH starts without Pion's sandbox and rules: typing `pi`
 * out of habit is the easiest way to work unprotected. Pion's own copy of pi
 * does not count; it is never started by that name.
 * @param {string} [path] @returns {string | null} where the plain pi is */
export function plainPiOnPath(path = process.env.PATH ?? '') {
  let own = fileURLToPath(root);
  try { own = realpathSync(own) + sep; } catch {}
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'pi');
    try {
      accessSync(candidate, constants.X_OK);
      const real = realpathSync(candidate);
      if (real.includes('pi-coding-agent') && !real.startsWith(own)) return candidate;
    } catch {}
  }
  return null;
}

/** @typedef {Pick<import("@earendil-works/pi-coding-agent").ExtensionContext, "model">} Session */

/** @param {string|null} saved @param {Session} [session]
 * @returns {{activeModel?:string, fallbackReason?:string, selectionReason?:string}} */
function sessionModels(saved, session) {
  if (!session) return {};
  const model = selectedModel(session.model);
  const active = modelName(model);
  const tokens = (/** @type {string} */ label, /** @type {number} */ n) => n > 0 ? ` · ${label} ${n.toLocaleString('en-US')} tokens` : '';
  const activeModel = model
    ? `${active}${tokens('context', model.contextWindow)}${tokens('longest reply', model.maxTokens)}`
    : 'none selected: check endpoint results below, then use /model';
  if (!saved || saved === active) return { activeModel };
  const choice = providerState.selection;
  if (!choice || choice.active !== active) return { activeModel, selectionReason: 'The model was changed during this session.' };
  if (choice.saved !== saved) return { activeModel, selectionReason: 'The saved default changed after this session started.' };
  return choice.fallback ? { activeModel, fallbackReason: choice.reason } : { activeModel, selectionReason: choice.reason };
}

/** Redacted, read-only effective configuration. @param {string} cwd @param {Session} [session] */
export async function diagnostics(cwd, session) {
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const agent = agentDirectory();
  const settings = readJson(join(agent, 'settings.json'), {});
  const defaultModel = modelName(configuredModel(settings));
  const { mode, network, filesystem } = effectivePolicy(cwd);
  const base = baseProfile(mode);
  let sandbox = 'not checked in this process; use /doctor inside a running session';
  let deps = { errors: /** @type {string[]} */ ([]), warnings: /** @type {string[]} */ ([]) };
  let sessionGrants = { domains: /** @type {string[]} */ ([]), readPaths: /** @type {string[]} */ ([]), writePaths: /** @type {string[]} */ ([]), secretPaths: /** @type {string[]} */ ([]) };
  try {
    // Diagnostics must still work when the runtime patch check fails.
    const { sandboxState, sandboxManager } = await import('./sandbox-state.mjs');
    deps = sandboxManager.checkDependencies();
    sessionGrants = { secretPaths: [], ...structuredClone(sandboxState.allowances) };
    if (sandboxState.ready) sandbox = 'ready: wrapped startup command passed in this process';
    else if (sandboxState.failure !== 'Sandbox has not initialized') sandbox = `unavailable: ${sandboxState.failure}`;
  } catch (error) {
    sandbox = 'unavailable';
    deps.errors.push(error instanceof Error ? error.message : String(error));
  }
  const unique = (/** @type {string[]} */ values) => [...new Set(values)];
  const domains = allowedDomains({ mode, network }, sessionGrants);
  const extraPaths = (/** @type {string[]} */ values, /** @type {string[]} */ defaults) => {
    const baseline = defaults.map(p => resolvePolicyPattern(p, cwd));
    return unique(values.map(p => resolvePolicyPattern(p, cwd))).filter(p => !baseline.includes(p));
  };
  return {
    pion: manifest.version,
    pi: JSON.parse(readFileSync(new URL('node_modules/@earendil-works/pi-coding-agent/package.json', root), 'utf8')).version,
    node: process.versions.node,
    build: existsSync(new URL('BUILD_INFO', root)) ? readFileSync(new URL('BUILD_INFO', root), 'utf8').trim() : 'checkout',
    deniedDomains: network.deniedDomains,
    filesystemDenies: { read: filesystem.denyRead, write: filesystem.denyWrite },
    agentDirectory: agent, projectDirectory: cwd, mode,
    sandbox,
    plainPi: plainPiOnPath(),
    dependencies: deps,
    endpoints: loadEndpoints(agent).map(e => {
      let url = '(invalid URL)';
      try { const u = new URL(e.baseUrl); url = u.origin + u.pathname; } catch {}
      return { provider: e.id, url,
        contextWindow: { tokens: e.contextWindow ?? DEFAULT_CONTEXT_WINDOW, source: e.contextWindow ? 'models.json' : 'default' },
        longestReply: { tokens: e.maxTokens ?? DEFAULT_MAX_TOKENS, source: e.maxTokens ? 'models.json' : 'default' },
        // What this session uses. Outside one, what the next session will use.
        subagents: providerState.subagents.get(e.id) ?? { most: e.maxSubagents ?? DEFAULT_SUBAGENTS, source: e.maxSubagents ? 'models.json' : 'default' },
        discovery: providerState.endpoints.get(e.id) ?? {
        status: 'not checked in this process', models: null, action: 'Use /doctor in a session to see startup discovery results.',
      } };
    }),
    defaultModel,
    ...sessionModels(defaultModel, session),
    enabledModels: settings?.enabledModels ?? [],
    requests: { silence: settings?.httpIdleTimeoutMs, retry: settings?.retry },
    domains, extraDomainGrants: domains.filter(d => !base.network.allowedDomains.includes(d)),
    extraReadGrants: extraPaths([...filesystem.allowRead, ...sessionGrants.readPaths], base.filesystem.allowRead),
    extraWriteGrants: extraPaths([...filesystem.allowWrite, ...sessionGrants.writePaths], base.filesystem.allowWrite),
    sessionGrants,
    extensions: manifest.pi.extensions,
    webTools: existsSync(new URL('extensions/web.ts', root)) ? webToolsForMode(mode) : [],
    modelAuthorization: 'provider, endpoint and global enabledModels checked on every request; restart after config changes',
  };
}

/** How long pi waits for a silent model server and whether it sends a failed
 * request again, as settings.json has it. The launcher gives a file Pion's
 * values (refreshRequestSettings), so "pi's own" shows only for a file it
 * could not read. A cold read of 200,000 tokens took half an hour on a fast
 * Mac, and a read that passes the limit is sent again from the start.
 * @param {{ silence?: unknown, retry?: any }} requests @returns {string[]} */
function requestLines({ silence, retry }) {
  const off = silence === 0 || (typeof silence === 'string' && silence.trim().toLowerCase() === 'disabled');
  const minutes = typeof silence === 'number' && silence > 0 ? Math.round(silence / 6000) / 10 : undefined;
  const wait = off ? 'without limit' : minutes !== undefined ? (minutes >= 120 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} min`)
    : silence === undefined ? "pi's own limit (5 min)" : 'an invalid httpIdleTimeoutMs';
  const again = retry?.enabled === false ? 0 : typeof retry?.maxRetries === 'number' ? retry.maxRetries : undefined;
  const lines = [`Model server: a silent response may last ${wait}; a failed request is sent again ${again === undefined ? "as pi does by itself (3 times)" : again === 0 ? 'never' : `up to ${again} times`}`];
  if (!off && !(minutes !== undefined && minutes >= 60)) lines.push('  Next: a local model reading a long conversation is silent for longer than that, and the prompt is then sent again from the start. Raise httpIdleTimeoutMs in settings.json (Pion\'s default: 10800000) and restart Pion.');
  return lines;
}

/** Human summary; --json retains the complete rule lists and extension inventory.
 * @param {Awaited<ReturnType<typeof diagnostics>> & {loadedTools?:string[]}} report */
export function formatDiagnostics(report) {
  const list = (/** @type {string[]} */ values) => values.length > 6
    ? `${values.slice(0, 6).join(', ')} (+${values.length - 6} more)` : values.join(', ') || '(none)';
  const lines = [
    `Pion ${report.pion} · Pi ${report.pi} · Node ${report.node} · ${report.build}`,
    `Project: ${report.projectDirectory}`,
    `Configuration: ${report.agentDirectory}`,
    `Mode: ${report.mode}${report.mode === 'closed' ? ', only hosts you listed; domain exceptions suspended' : report.mode === 'open' ? ', public internet and approved exceptions' : ', curated domains and approved exceptions'}`,
    `Sandbox: ${report.sandbox}`,
    ...report.dependencies.errors.map(e => `  Error: ${e}`),
    ...report.dependencies.warnings.map(w => `  Warning: ${w}`),
  ];
  if (report.dependencies.errors.length) lines.push('  Next: repair the reported sandbox dependency or installation, then restart Pion.');
  if (report.sandbox.startsWith('unavailable') && !report.dependencies.errors.length) lines.push(process.platform === 'linux'
    ? '  Next: run Pion as a non-root user on a host/container that permits Bubblewrap user namespaces, then retry /sandbox-enable.'
    : '  Next: check that this host permits sandbox-exec, then retry /sandbox-enable.');
  if (report.plainPi) lines.push(`Warning: a plain pi is on your PATH (${report.plainPi}). It runs without Pion's sandbox and rules: start pion instead.`);
  lines.push(`Default model: ${report.defaultModel ?? 'not configured'}`);
  if (report.activeModel !== undefined) lines.push(`Active model: ${report.activeModel}`);
  if (report.fallbackReason) lines.push(`Fallback reason: ${report.fallbackReason}`);
  if (report.selectionReason) lines.push(`Model selection: ${report.selectionReason}`);
  if (!report.endpoints.length) lines.push('No model endpoints configured. Run pion setup in a terminal, or add a provider in models.json, then restart Pion.');
  for (const endpoint of report.endpoints) {
    const discovery = endpoint.discovery;
    const reply = endpoint.longestReply, window = endpoint.contextWindow, workers = endpoint.subagents;
    lines.push(`Endpoint ${endpoint.provider}: ${endpoint.url}`,
      `  ${discovery.status}${discovery.models === null ? '' : ` (${discovery.models} models)`}`,
      `  Context window: ${window.tokens.toLocaleString('en-US')} tokens (${window.source === 'models.json' ? 'contextWindow in models.json' : "Pion's fallback, for models whose endpoint reports none"})`,
      `  Longest reply: ${reply.tokens.toLocaleString('en-US')} tokens (${reply.source === 'models.json' ? 'maxTokens in models.json' : "Pion's default, lower if the model reports a smaller limit"})`,
      `  Read-only subagents at once: ${workers.lowered ? `${workers.lowered}, lowered from ${workers.most} because the server ran out of memory. The next session starts at ${workers.most} again.`
        : `${workers.most} (${workers.source === 'models.json' ? 'maxSubagents in models.json' : "Pion's default"})`}`);
    if (discovery.action) lines.push(`  Next: ${discovery.action}`);
  }
  if (report.endpoints.length) lines.push(`Subagents: /subagents <1-${MAX_SUBAGENTS}> in a session changes how many run at once on the active model's server. Each needs room for its own context in the server's memory.`);
  lines.push(...requestLines(report.requests));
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
