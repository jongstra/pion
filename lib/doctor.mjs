import { secretStatus, sensitiveSession, sessionRestrictions } from './session-options.mjs';
import { PI_PACKAGE } from './extension-check.mjs';
import { providerState } from './provider-state.mjs';
import { configuredModel, modelName, selectedModel } from './provider-models.mjs';
import { accessSync, constants, readFileSync, realpathSync, existsSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentDirectory, resolvePolicyPattern } from './paths.mjs';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, DEFAULT_SUBAGENTS, MAX_SUBAGENTS, endpointUrl, loadEndpoints, validModelPatterns } from './endpoints.mjs';
import { shown, visible } from './display.mjs';
import { permissionScopes } from './exceptions.mjs';
import { effectivePolicy } from './policy.mjs';
import { allowedDomains, localPortsAllowed } from './sandbox-policy.mjs';
import { readJson } from './settings.mjs';
import { baseProfile } from './profiles.mjs';
import { webToolsForMode } from './mode.mjs';
const root = new URL('../', import.meta.url);

/** A policy error precludes a trustworthy permissions report. @param {string} message */
export const blockedReport = message => JSON.stringify({ sandbox: `unavailable: ${message}` });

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

/** Read the same server settings as startup without loading credentials or
 * contacting the servers. @param {string} agent @param {Session} [session] */
function modelReport(agent, session) {
  const settingsPath = join(agent, 'settings.json');
  const settings = readJson(settingsPath, null);
  const preferred = configuredModel(settings);
  // A JSON parser's error can quote a key or part of a URL. Never include
  // that text in a report, even when the file is too broken to redact.
  /** @type {string[]} */
  const modelIssues = [];
  const configured = loadEndpoints(agent, () => {
    modelIssues.push('Check models.json for invalid JSON. Only whole-line // comments are supported.');
  });
  const endpoints = configured.map(e => {
    const approved = endpointUrl(e.baseUrl);
    if (!approved) modelIssues.push(`Check ${shown(e.id)} in models.json. Use an HTTP or HTTPS URL without credentials, ? or #.`);
    const u = approved ?? URL.parse(e.baseUrl);
    const url = u && (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin + u.pathname : '(invalid URL)';
    return {
      provider: e.id, url, vision: e.vision ?? 'auto',
      contextWindow: { tokens: e.contextWindow ?? DEFAULT_CONTEXT_WINDOW, source: e.contextWindow ? 'models.json' : 'default' },
      longestReply: { tokens: e.maxTokens ?? DEFAULT_MAX_TOKENS, source: e.maxTokens ? 'models.json' : 'default' },
      // What this session uses. Outside one, what the next session will use.
      subagents: providerState.subagents.get(e.id) ?? { most: e.maxSubagents ?? DEFAULT_SUBAGENTS, source: e.maxSubagents ? 'models.json' : 'default' },
      discovery: providerState.endpoints.get(e.id) ?? {
        status: 'not checked in this process', models: null, elapsedMs: undefined, action: 'Use /doctor in a session to see startup discovery results.',
      },
    };
  });
  if (!modelIssues.length && !endpoints.length) modelIssues.push('No model endpoints configured. Run pion setup in a terminal.');
  if (settings === null && existsSync(settingsPath)) modelIssues.push('Cannot read settings.json. Check the file and its JSON syntax.');
  else if (settings !== null && !validModelPatterns(settings?.enabledModels)) modelIssues.push('Set enabledModels in settings.json to a nonempty list of approved model patterns.');
  if (endpoints.length && preferred && !endpoints.some(e => e.provider === preferred.provider)) {
    modelIssues.push('The default provider is missing from models.json. Run pion setup or update defaultProvider in settings.json.');
  }
  const defaultModel = modelName(preferred);
  const activeInputs = selectedModel(session?.model)?.input;
  const blockImages = settings?.images?.blockImages === true;
  const { onlyProvider, onlyModel } = sessionRestrictions();
  return {
    endpoints, modelIssues, defaultModel, onlyProvider, onlyModel,
    ...sessionModels(defaultModel, session),
    blockImages, activeVision: activeInputs && !blockImages && activeInputs.includes('image'),
    enabledModels: settings?.enabledModels ?? [],
    requests: { silence: settings?.httpIdleTimeoutMs, retry: settings?.retry },
  };
}

/** Redacted, read-only effective configuration. @param {string} cwd @param {Session} [session] */
export async function diagnostics(cwd, session) {
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const agent = agentDirectory();
  const { mode, gitAuth, network, filesystem, guardMode, protectHome, strictSecrets } = effectivePolicy(cwd);
  const base = baseProfile(mode);
  let sandbox = 'not checked in this process; use /doctor inside a running session';
  let sensitivePending = false;
  let startup;
  /** @type {string[]} */ let sandboxLimitations = [];
  let sandboxScan;
  let deps = { errors: /** @type {string[]} */ ([]), warnings: /** @type {string[]} */ ([]) };
  /** @type {import('./sandbox-policy.mjs').SessionAllowances & {secretPaths: string[]}} */
  let sessionGrants = { domains: [], readPaths: [], writePaths: [], secretPaths: [] };
  try {
    // Diagnostics must still work when the runtime patch check fails.
    const { sandboxState, sandboxManager } = await import('./sandbox-state.mjs');
    sensitivePending = !!sandboxState.saveSensitive;
    if (session && sandboxState.startup) startup = { ...sandboxState.startup, discoveryMs: providerState.discoveryMs };
    deps = sandboxManager.checkDependencies();
    sessionGrants = { secretPaths: [], ...structuredClone(sandboxState.allowances) };
    if (sandboxState.ready) {
      sandboxLimitations = [...sandboxState.limitations];
      sandboxScan = sandboxState.scanSummary;
      sandbox = sandboxLimitations.length ? 'limited · some paths remain exposed to commands' : 'ready: wrapped startup command passed in this process';
    }
    // effectivePolicy succeeded above. A repaired file still needs a fresh probe.
    else if (sandboxState.invalidPolicy) sandbox = 'blocked after a policy error. The policy is readable again. Run /sandbox-enable to retry.';
    else if (sandboxState.failure !== 'Sandbox has not initialized') sandbox = `unavailable: ${sandboxState.failure}`;
  } catch (error) {
    sandbox = 'unavailable';
    deps.errors.push(error instanceof Error ? error.message : String(error));
  }
  const unique = (/** @type {string[]} */ values) => [...new Set(values)];
  const domains = allowedDomains({ mode, network }, sessionGrants);
  // A stale grant or an unmounted cache must not hide unrelated diagnostics.
  /** @type {Set<string>} */
  const unavailable = new Set();
  const resolve = (/** @type {string} */ path) => {
    try { return [resolvePolicyPattern(path, cwd)]; }
    catch { unavailable.add(path); return []; }
  };
  const extraPaths = (/** @type {string[]} */ values, /** @type {string[]} */ defaults) => {
    const baseline = new Set(defaults.flatMap(resolve));
    return unique(values.flatMap(resolve)).filter(p => !baseline.has(p));
  };
  const extraReadGrants = extraPaths([...filesystem.allowRead, ...sessionGrants.readPaths], base.filesystem.allowRead);
  const extraWriteGrants = extraPaths([...filesystem.allowWrite, ...sessionGrants.writePaths], base.filesystem.allowWrite);
  return {
    pion: manifest.version,
    pi: JSON.parse(readFileSync(new URL(`${PI_PACKAGE}/package.json`, root), 'utf8')).version,
    node: process.versions.node,
    build: existsSync(new URL('BUILD_INFO', root)) ? readFileSync(new URL('BUILD_INFO', root), 'utf8').trim() : 'checkout',
    deniedDomains: network.deniedDomains,
    filesystemDenies: { read: filesystem.denyRead, write: filesystem.denyWrite },
    agentDirectory: agent, projectDirectory: cwd, mode, gitAuth, gitStatus: /** @type {string|undefined} */ (undefined),
    sandbox, sandboxLimitations, sandboxScan, startup, guardMode, protectHome, strictSecrets,
    sensitive: sensitiveSession(), sensitivePending, review: sessionRestrictions().review,
    localPorts: process.platform === 'darwin' && localPortsAllowed({ mode, network }, sessionGrants),
    plainPi: plainPiOnPath(),
    dependencies: deps,
    ...modelReport(agent, session),
    domains, extraDomainGrants: domains.filter(d => !base.network.allowedDomains.includes(d)),
    extraReadGrants, extraWriteGrants, unavailablePaths: [...unavailable],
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
  const retries = again === undefined ? '3 (pi default)' : again === 0 ? 'off' : `up to ${again}`;
  const lines = [`Idle timeout: ${wait} · Retries: ${retries}`];
  if (!off && !(minutes !== undefined && minutes >= 60)) lines.push(
    '  A long chat may time out while the model reads it. To allow more time,',
    '  raise httpIdleTimeoutMs in settings.json (default 10800000) and restart Pion.');
  return lines;
}

/** @typedef {Awaited<ReturnType<typeof diagnostics>> & {loadedTools?:string[]}} Report */

/** @param {string[]} values */
function list(values) {
  return values.length > 6 ? `${values.slice(0, 6).join(', ')} (+${values.length - 6} more)` : values.join(', ') || '(none)';
}

/** @param {Report} report */
function modelLines(report) {
  const lines = [`Default model: ${report.defaultModel ?? 'not configured'}`];
  if (report.onlyProvider) lines.push(`Provider restriction: ${shown(report.onlyProvider)}${report.onlyModel ? '/' + shown(report.onlyModel) : ''}`);
  if (report.activeModel !== undefined) lines.push(`Active model: ${report.activeModel}`);
  if (report.blockImages) lines.push('Image input: off globally (images.blockImages in settings.json)');
  else if (report.activeVision !== undefined) lines.push(`Image input: ${report.activeVision ? 'enabled' : 'off'} for this model`);
  if (report.fallbackReason) lines.push(`Fallback reason: ${report.fallbackReason}`);
  if (report.selectionReason) lines.push(`Model selection: ${report.selectionReason}`);
  for (const issue of report.modelIssues) lines.push(`  Warning: ${issue}`);
  for (const { provider, url, discovery, longestReply, contextWindow, subagents, vision } of report.endpoints) {
    lines.push(`Endpoint ${shown(provider)}: ${url}`);
    if (discovery.models !== null) {
      const time = discovery.elapsedMs === undefined ? '' : ' · ' + discovery.elapsedMs + ' ms';
      lines.push(`  ${discovery.status} (${discovery.models} ${discovery.models === 1 ? 'model' : 'models'})${time}`);
      if (discovery.action) lines.push(`  Next: ${discovery.action}`);
    }
    const limit = subagents.lowered ? `lowered from ${subagents.most}`
      : subagents.source === 'default' ? 'default' : 'maxSubagents in models.json';
    lines.push(
      `  Context window: ${contextWindow.tokens.toLocaleString('en-US')} tokens (${contextWindow.source === 'default' ? 'fallback if unreported' : 'contextWindow in models.json'})`,
      `  Longest reply: ${longestReply.tokens.toLocaleString('en-US')} tokens (${longestReply.source === 'default' ? 'default cap, model may lower it' : 'maxTokens in models.json'})`,
      `  Read-only subagents at once: ${subagents.lowered ?? subagents.most} (${limit})`);
    if (subagents.lowered) lines.push(`  The server ran out of memory. Next session starts at ${subagents.most} again.`);
    lines.push(`  Vision: ${Array.isArray(vision) ? 'only ' + list(vision.map(shown)) : vision}`);
  }
  if (report.endpoints.some(e => e.discovery.models === null)) lines.push('Run /doctor in a chat to see startup discovery results.');
  // Providers run concurrently. Pinning only helps when one server dominates.
  const [slow, next] = report.endpoints.flatMap(({ discovery }) =>
    discovery.elapsedMs === undefined ? [] : [discovery.elapsedMs]).sort((a, b) => b - a);
  if (!report.onlyProvider && next !== undefined && slow >= 1000 && slow >= 2 * next) {
    lines.push('Using just one server? Start with --only-provider NAME to skip the others (exact model, no fallback).');
  }
  if (report.endpoints.length) lines.push(`Adjust concurrency with /subagents <1-${MAX_SUBAGENTS}> in a chat.`);
  lines.push(...requestLines(report.requests));
  if (validModelPatterns(report.enabledModels)) lines.push(`Model scope: ${list(report.enabledModels)}`);
  return lines;
}

/** @param {Report} report */
function permissionLines(report) {
  const network = {
    closed: 'organization hosts only, domain exceptions suspended',
    restricted: 'curated domains and approved exceptions',
    open: 'public internet and approved exceptions',
  };
  const lines = [
    ...(report.sensitive ? [report.sensitivePending
      ? 'Sensitive chat · Changes not saved yet. Run /sandbox-enable before quitting.'
      : 'Sensitive chat · Saved chats resume Closed with Git Off.'] : []),
    report.gitStatus ? `Git ${report.gitStatus}` : `Git preference: ${report.gitAuth} (interactive git_remote only)`,
    `Command network: ${report.mode} (${network[report.mode]})`,
    secretStatus(report.strictSecrets),
    `Allowed domains: ${list(report.domains)}`,
  ];
  if (report.deniedDomains.length) lines.push(`Denied domains: ${list(report.deniedDomains)} (denials always win)`);
  if (report.localPorts) lines.push('Local ports: allowed');
  if (report.extraDomainGrants.length) lines.push(`Additional domain grants: ${list(report.extraDomainGrants)}`);
  if (report.extraReadGrants.length) lines.push(`Additional read grants: ${list(report.extraReadGrants)}`);
  if (report.extraWriteGrants.length) lines.push(`Additional write grants: ${list(report.extraWriteGrants)}`);
  if (report.unavailablePaths.length) lines.push(
    `Unavailable paths: ${list(report.unavailablePaths.map(shown))}`,
    '  Check the folder or link. Use /revoke to remove an obsolete grant.');
  const session = report.sessionGrants;
  const temporary = [
    session.domains.length && `${session.domains.length} domain`,
    session.readPaths.length && `${session.readPaths.length} read`,
    session.writePaths.length && `${session.writePaths.length} write`,
    session.secretPaths.length && `${session.secretPaths.length} secret file`,
    report.localPorts && session.localPorts && 'local ports',
  ].filter(Boolean);
  if (temporary.length) lines.push(`For ${permissionScopes.session}: ${temporary.join(', ')}`);
  lines.push(
    `Home protection: ${report.protectHome ? 'on' : 'off'} · File tools on sensitive paths: ${report.guardMode}`,
    `Protected paths: ${report.filesystemDenies.read.length} read rules, ${report.filesystemDenies.write.length} write rules`,
    `Web tools: ${list(report.webTools)}`);
  if (report.loadedTools) lines.push(`Loaded tools: ${report.loadedTools.join(', ')}`);
  return lines;
}

/** Human summary. --json retains the complete rule lists and extension inventory.
 * @param {Report} report */
export function formatDiagnostics(report) {
  const timing = report.startup;
  const build = report.build.replace(/^version: [^\n]+\n/, '').replaceAll('\n', ' · ');
  const lines = [
    `Pion ${report.pion} · Pi ${report.pi} · Node ${report.node} · ${build}`,
    `Project: ${report.projectDirectory}`,
    `Configuration: ${report.agentDirectory}`,
    `Sandbox: ${report.sandbox}`,
    ...report.sandboxLimitations.map(w => `  ${w}`),
    ...(report.sandboxScan?.notes ?? []).map(note => `  ${note}`),
    ...(report.sandboxScan?.examples ?? []).map(path => `    ${path}`),
    ...(report.sandboxScan?.blockedCount ? ['  If you need one of these paths, check its permissions and restart Pion in the project folder.'] : []),
    ...(timing ? [[`Startup to sandbox ready · ${timing.readyMs} ms`,
      ...(timing.discoveryMs === undefined ? [] : [`models ${timing.discoveryMs} ms`]),
      `rules ${timing.rulesMs} ms`, `sandbox ${timing.sandboxMs} ms`].join(' · ')] : []),
    ...(report.review ? ['Review · agent limited to inspection tools.'] : []),
    ...report.dependencies.errors.map(e => `  Error: ${e}`),
    ...report.dependencies.warnings.map(w => `  Warning: ${w}`),
  ];
  if (report.dependencies.errors.length) lines.push('  Next: repair the reported sandbox dependency or installation, then restart Pion.');
  if (report.sandbox.startsWith('unavailable') && !report.dependencies.errors.length) lines.push(process.platform === 'linux'
    ? '  Next: run Pion as a non-root user on a host/container that permits Bubblewrap user namespaces, then retry /sandbox-enable.'
    : '  Next: check that this host permits sandbox-exec, then retry /sandbox-enable.');
  if (report.plainPi) lines.push(`Warning: a plain pi is on your PATH (${report.plainPi}). It runs without Pion's sandbox and rules. Start pion instead.`);
  lines.push('', ...modelLines(report), '', ...permissionLines(report), '',
    'Use /sandbox for all rules or add --json to this command for the full report.');
  return visible(lines.join('\n'));
}
