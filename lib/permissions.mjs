import { isHostSyntax, shown, visible } from './display.mjs';
import { canonicalRule, isLoopbackHost, loopbackNeeds, shellHostVerdict } from './address.mjs';
import { domainMatches } from './web.mjs';
import { allowedDomains, homeContentRules, localPortsAllowed, matchesPattern } from './sandbox-policy.mjs';
import { effectivePolicy } from './policy.mjs';
import { addException, savedFile, secretParts, userExceptions } from './exceptions.mjs';
import { resolveToolPath } from './paths.mjs';
import { readPolicy } from './settings.mjs';

/** @param {import('./sandbox-policy.mjs').PolicyConfig} config @param {import('./sandbox-policy.mjs').SessionAllowances} session @param {string} cwd */
export function homeContent(config, session, cwd) {
  if (!config.protectHome) return 'not protected: commands may read your home folder, except the denied paths';
  try {
    return homeContentRules(config, session, cwd).denies.length ? 'protected: commands read the project, your tools and granted folders only'
      : 'protection is on, but hides nothing here: the project or a grant covers the whole home folder';
  } catch (error) { return `commands do not run: ${visible(error instanceof Error ? error.message : String(error))}`; }
}

/** @param {ReturnType<typeof effectivePolicy>} config @param {import('./sandbox-policy.mjs').SessionAllowances} session */
export function localPortsStatus(config, session) {
  if (process.platform !== 'darwin') return 'isolated from the host';
  if (!localPortsAllowed(config, session)) return config.mode === 'closed' ? 'not allowed (closed mode)' : 'not allowed';
  return config.network.allowLocalBinding ? 'allowed for this project' : 'allowed for this session';
}

/** @param {'domain'|'read'|'write'} kind @param {string} target */
export function policyDenial(kind, target) {
  return `${kind === 'domain' ? 'Network' : kind === 'read' ? 'Read' : 'Write'} access to "${target}" is explicitly denied by policy. Exceptions cannot override this denial. Use /sandbox to inspect the rules.`;
}

export const LOCAL_ADDRESS_REASON = 'This host is on this machine or a private network, which open mode does not cover.\n' +
  'A grant lets web tools and shell commands reach it, on any port.';
export const RUNNING_COMMAND_REASON = 'A running command wants to reach this host, which is outside the current network allowlist.';
export const HOME_CONTENT_REASON = 'A command names this folder, which is outside the project.\n' +
  'Home content is protected: commands read it only with a grant. Secret files in it stay closed.';
export const BLOCKED_ADDRESS = 'is a link-local or metadata address, which cannot be allowed.';

const HOME_OPENED_WARNING = 'This covers your home folder: with it, commands can read everything there.\n' +
  'Only the denied paths (keys, tokens, .env files) stay closed.';

/** Whether an exception for this path would leave nothing of the home folder
 * hidden from commands: `/`, `/Users` or the home folder itself. Asked of the
 * rules themselves, with the exception added, so that it cannot say otherwise.
 * @param {'domain'|'read'|'write'} kind @param {string} rule @param {string} cwd
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances */
function opensHome(kind, rule, cwd, allowances) {
  if (kind === 'domain') return false;
  try {
    const config = effectivePolicy(cwd), added = structuredClone(allowances);
    addException(cwd, added, { scope: 'session', kind, value: resolveToolPath(rule, cwd) });
    return homeContentRules(config, allowances, cwd).denies.length > 0 && homeContentRules(config, added, cwd).denies.length === 0;
  } catch { return false; }
}

export const HOME_CONTENT_OUTPUT_REASON = 'A command says it could not open something here. The folder is outside the project.\n' +
  'Allowing it also opens it to commands; .env files inside stay closed.';
export const CACHE_FOLDER_REASON = 'A command could not write to this cache folder.\n' +
  'A grant lets commands change what tools keep there, for every project that uses it.';

/** What a host that a command names needs before the command may run: the
 * question in time, or a refusal with its reason. The runtime enforces the
 * network either way. A command that talks to this machine connects directly,
 * not through the proxy, so a domain rule cannot open it. macOS: that takes
 * local ports. Linux: nothing, it has its own loopback. Open mode's wildcard
 * covers public hosts only.
 * @param {string} host under its one name (canonicalHost)
 * @param {{mode: string, network: {allowedDomains: string[], deniedDomains: string[]}}} config
 * @param {{domains: string[]}} allowances @param {NodeJS.Platform} platform
 * @param {(host: string) => Promise<string[]>} [resolve] the addresses of a name, for tests
 * @returns {Promise<{need: 'nothing'|'local-ports'} | {need: 'refusal', reason: string} | {need: 'domain', reason?: string}>} */
export async function commandHostNeeds(host, config, allowances, platform, resolve) {
  if (config.network.deniedDomains.some(p => domainMatches(host, p))) return { need: 'refusal', reason: policyDenial('domain', host) };
  const local = isLoopbackHost(host) ? loopbackNeeds(platform) : 'domain-rule';
  if (local !== 'domain-rule') return { need: local };
  const allowed = allowedDomains(config, allowances);
  const named = allowed.some(p => p !== '*' && domainMatches(host, p));
  if (!allowed.includes('*')) return { need: named ? 'nothing' : 'domain' };
  const verdict = await shellHostVerdict(host, named, resolve);
  return verdict === 'blocked' ? { need: 'refusal', reason: `${host} ${BLOCKED_ADDRESS}` }
    : verdict === 'ask' ? { need: 'domain', reason: LOCAL_ADDRESS_REASON } : { need: 'nothing' };
}

const LOCAL_PORTS_NOTICE ='Commands may then listen on and connect to EVERY port on this machine, not one.\n' +
  'That reaches any local service: a model server, a database, a dev tool.\n' +
  'If one of them is a proxy or tunnel, traffic can leave the machine through it.';

/** @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx @param {string} why
 * @returns {Promise<'abort'|'session'|'project'>} */
export async function promptLocalPorts(pi, ctx, why) {
  if (!ctx.hasUI) return 'abort';
  pi.events.emit('request-attention', { message: 'Sandbox permission required' });
  const opts = { signal: AbortSignal.timeout(600_000) };
  const choice = await ctx.ui.select(`Allow local ports?\n${visible(why).replace(/\n/g, ' ')}\n${LOCAL_PORTS_NOTICE}\n` +
    'Session: this chat only, until you switch chats or restart. Project: saved until revoked. Suspended in closed mode.',
  ['Abort', 'Allow for this session', 'Allow for this project'], opts);
  if (opts.signal.aborted) return 'abort';
  return choice === 'Allow for this session' ? 'session' : choice === 'Allow for this project' ? 'project' : 'abort';
}

export const permissionScopes = {
  session: 'this chat, until you switch chats or restart Pion',
  project: 'this project, including future sessions, until revoked',
  global: 'all projects, including future sessions, until revoked',
};

/** @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session @param {string} [activeGit] */
export function formatPermissions(cwd, session, activeGit) {
  const config = effectivePolicy(cwd);
  const list = (/** @type {string[]} */ values) => values.join(', ') || '(none)';
  const lines = [
    `Network: ${config.mode}${config.mode === 'closed' ? ', saved and session domain exceptions are suspended' : ''}`,
    `Allowed: ${list(allowedDomains(config, session))}`,
    activeGit ? `Git ${activeGit}` : `Git preference: ${config.gitAuth}`,
    `Denied (always wins): ${list(config.network.deniedDomains)}`,
    `Local ports: ${localPortsStatus(config, session)}`,
    `Home content: ${homeContent(config, session, cwd)}`,
    ...(config.strictSecrets ? ['Strict secrets · protected build settings and project keys are blocked for commands.'] : []),
  ];
  const mine = userExceptions(cwd, session);
  for (const scope of ['session', 'project', 'global']) {
    const of = (/** @type {string} */ kind) => list(mine.filter(one => one.scope === scope && one.kind === kind).map(one => one.value));
    lines.push(`${scope} exceptions:`, `  domain: ${of('domain')}`, `  read: ${of('read')}`, `  write: ${of('write')}`);
    // Ask-first files the user allowed, per tool. Session only by design.
    if (scope === 'session') lines.push(`  secret files: ${list((session.secretPaths ?? []).map(secretParts).map(({ tool, file }) => `${tool} ${file}`))}`);
  }
  const policy = readPolicy(cwd);
  const limits = [policy.allowOpenMode === false ? 'open mode forbidden' : '',
    policy.allowGitRemote === false ? 'Git authentication forbidden' : '', policy.secretGuard === 'block' ? 'secret files blocked without a prompt' : '',
    policy.protectHome === true ? 'home content protected' : ''].filter(Boolean);
  if (limits.length) lines.push(`Policy (${policy.files.join(', ')}; can only tighten): ${limits.join(', ')}`);
  lines.push(`Read denies: ${list(config.filesystem.denyRead)}`, `Write denies: ${list(config.filesystem.denyWrite)}`,
    `Project exceptions are saved in ${savedFile(cwd, 'project')}`,
    'Remove an exception: /sandbox-revoke <session|project|global> <domain|read|write> <rule>, or /sandbox-revoke <session|project> local',
    'Base policy and grants in other scopes remain. Network restrictions apply before the next command. Restart other sessions for file changes.');
  return visible(lines.join('\n'));
}

/** Native Pi dialogs keep permission UI small. Cancellation and timeout deny access.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx
 * @param {'domain'|'read'|'write'} kind @param {string} target @param {string} [reason]
 * @param {import('./sandbox-policy.mjs').SessionAllowances} [allowances] the session's, to say when a path opens the home folder
 * @returns {Promise<{action: 'abort'|'session'|'project'|'global', value: string}>} */
export async function promptPermission(pi, ctx, kind, target, reason = kind === 'domain'
  ? 'This domain is outside the current network allowlist.' : 'This path is outside the current file-access grants.', allowances) {
  const abort = { action: /** @type {const} */ ('abort'), value: target };
  if (!ctx.hasUI) return abort;
  pi.events.emit('request-attention', { message: 'Sandbox permission required' });
  const opts = { signal: AbortSignal.timeout(600_000) };
  let value = target;
  for (;;) {
    const choice = await ctx.ui.select(`Allow ${kind}: ${shown(value)}\n` +
      `${reason}\n` +
      (allowances && opensHome(kind, value, ctx.cwd, allowances) ? `${HOME_OPENED_WARNING}\n` : '') +
      `Session: this chat only, until you switch chats or restart. Project/all projects: saved until revoked.\n` +
      `Explicit denials still apply.`, [
      'Abort', 'Allow for this session', 'Allow for this project', 'Allow for all projects', 'Edit rule',
    ], opts);
    if (opts.signal.aborted || !choice || choice === 'Abort') return abort;
    if (choice === 'Edit rule') {
      const edited = (await ctx.ui.input('Permission rule', value, opts))?.trim();
      if (!edited || opts.signal.aborted) return abort;
      try {
        // A domain rule is saved, and shown again, under its one name.
        const rule = kind === 'domain' ? canonicalRule(edited) : edited;
        const matches = kind === 'domain' ? isHostSyntax(rule) && domainMatches(target, rule)
          : matchesPattern(target, [edited], ctx.cwd);
        if (!matches) throw new Error('Rule must match the blocked target.');
        value = rule;
      } catch { ctx.ui.notify('Rule must match the blocked target and name a valid path or domain.', 'error'); }
      continue;
    }
    const action = choice === 'Allow for this session' ? 'session'
      : choice === 'Allow for this project' ? 'project' : choice === 'Allow for all projects' ? 'global' : 'abort';
    if (action === 'abort') return abort;
    if (action !== 'session') {
      const display = shown(value);
      const revoke = display === value ? `/sandbox-revoke ${action} ${kind} ${display}` : '/revoke and select the saved rule';
      if (!await ctx.ui.confirm('Save permission?', `Allow ${kind}: ${display}\nApplies to ${permissionScopes[action]}.\nSave to ${shown(savedFile(ctx.cwd, action))}\nRemove with ${revoke}`, opts) || opts.signal.aborted) return abort;
    }
    return { action, value };
  }
}
