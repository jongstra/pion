import { join } from 'node:path';
import { agentDirectory, projectStatePath } from './paths.mjs';
import { isHostSyntax, shown, visible } from './display.mjs';
import { canonicalRule } from './address.mjs';
import { domainMatches } from './web.mjs';
import { homeContentRules, matchesPattern } from './sandbox-policy.mjs';
import { effectivePolicy } from './policy.mjs';
import { baseProfile, loadOrgConfig, stringArray } from './profiles.mjs';
import { readJson, readPolicy } from './settings.mjs';

/** @param {import('./sandbox-policy.mjs').PolicyConfig} config @param {import('./sandbox-policy.mjs').SessionAllowances} session @param {string} cwd */
function homeContent(config, session, cwd) {
  try {
    return homeContentRules(config, session, cwd).denies.length ? 'protected: commands read the project, your tools and granted folders only'
      : 'protection is on, but hides nothing here: the project or a grant covers the whole home folder';
  } catch (error) { return `commands do not run: ${visible(error instanceof Error ? error.message : String(error))}`; }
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

export const HOME_CONTENT_OUTPUT_REASON = 'A command says it could not open something here. The folder is outside the project.\n' +
  'Allowing it also opens it to commands; .env files inside stay closed.';
export const CACHE_FOLDER_REASON = 'A command could not write to this cache folder.\n' +
  'A grant lets commands change what tools keep there, for every project that uses it.';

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
    'Session: until Pion exits or restarts. Project: saved until revoked. Suspended in closed mode.',
  ['Abort', 'Allow for this session', 'Allow for this project'], opts);
  if (opts.signal.aborted) return 'abort';
  return choice === 'Allow for this session' ? 'session' : choice === 'Allow for this project' ? 'project' : 'abort';
}

export const permissionScopes = {
  session: 'this session, until Pion exits or restarts',
  project: 'this project, including future sessions, until revoked',
  global: 'all projects, including future sessions, until revoked',
};

/** @typedef {{ scope: 'session'|'project'|'global', kind: 'domain'|'read'|'write'|'secret'|'local', value: string }} UserException */

/** Everything the user allowed, without the rules that Pion ships with.
 * @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session @returns {UserException[]} */
export function userExceptions(cwd, session) {
  const base = baseProfile('open', loadOrgConfig());
  /** @type {UserException[]} */ const found = [];
  const project = readJson(projectStatePath(cwd, 'sandbox.json'), {}) ?? {};
  for (const [scope, grants] of /** @type {const} */ ([
    ['session', { network: { allowedDomains: session.domains }, filesystem: { allowRead: session.readPaths, allowWrite: session.writePaths } }],
    ['project', project],
    ['global', readJson(join(agentDirectory(), 'sandbox.json'), {}) ?? {}],
  ])) {
    for (const [kind, values, shipped] of /** @type {const} */ ([
      ['domain', grants.network?.allowedDomains, base.network.allowedDomains],
      ['read', grants.filesystem?.allowRead, base.filesystem.allowRead],
      ['write', grants.filesystem?.allowWrite, base.filesystem.allowWrite],
    ])) found.push(...stringArray(values).filter(value => !shipped.includes(value)).map(value => ({ scope, kind, value })));
  }
  found.push(...(session.secretPaths ?? []).map(value => ({ scope: /** @type {const} */ ('session'), kind: /** @type {const} */ ('secret'), value })));
  if (session.localPorts) found.push({ scope: 'session', kind: 'local', value: 'local' });
  if (project.network?.allowLocalBinding === true) found.push({ scope: 'project', kind: 'local', value: 'local' });
  return found;
}

/** @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session */
export function formatPermissions(cwd, session) {
  const config = effectivePolicy(cwd);
  const base = baseProfile('open', loadOrgConfig());
  const list = (/** @type {unknown} */ values, /** @type {string[]} */ defaults = []) =>
    (Array.isArray(values) ? values.filter(v => typeof v === 'string' && !defaults.includes(v)) : []).join(', ') || '(none)';
  const lines = [
    `Network: ${config.mode}${config.mode === 'closed' ? ', saved and session domain exceptions are suspended' : ''}`,
    `Allowed: ${list([...new Set([...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : session.domains)])])}`,
    `Denied (always wins): ${list(config.network.deniedDomains)}`,
    `Local ports: ${config.mode === 'closed' ? 'not allowed (closed mode)'
      : config.network.allowLocalBinding === true ? 'allowed for this project'
      : session.localPorts ? 'allowed for this session' : 'not allowed'}`,
    `Home content: ${!config.protectHome ? 'not protected: commands may read your home folder, except the denied paths'
      : homeContent(config, session, cwd)}`,
  ];
  for (const [scope, grants] of [
    ['session', { network: { allowedDomains: session.domains }, filesystem: { allowRead: session.readPaths, allowWrite: session.writePaths } }],
    ['project', readJson(projectStatePath(cwd, 'sandbox.json'), {}) ?? {}],
    ['global', readJson(join(agentDirectory(), 'sandbox.json'), {}) ?? {}],
  ]) {
    lines.push(`${scope} exceptions:`,
      `  domain: ${list(grants.network?.allowedDomains, base.network.allowedDomains)}`,
      `  read: ${list(grants.filesystem?.allowRead, base.filesystem.allowRead)}`,
      `  write: ${list(grants.filesystem?.allowWrite, base.filesystem.allowWrite)}`);
    // Ask-first files the user allowed, per tool. Session only by design.
    if (scope === 'session') lines.push(`  secret files: ${list((session.secretPaths ?? []).map(key => key.replace(':', ' ')))}`);
  }
  const policy = readPolicy(cwd);
  const limits = [policy.allowOpenMode === false ? 'open mode forbidden' : '', policy.secretGuard === 'block' ? 'secret files blocked without a prompt' : '',
    policy.protectHome === true ? 'home content protected' : ''].filter(Boolean);
  if (limits.length) lines.push(`Policy (${policy.files.join(', ')}; can only tighten): ${limits.join(', ')}`);
  lines.push(`Read denies: ${list(config.filesystem.denyRead)}`, `Write denies: ${list(config.filesystem.denyWrite)}`,
    `Project exceptions are saved in ${projectStatePath(cwd, 'sandbox.json')}`,
    'Remove an exception: /sandbox-revoke <session|project|global> <domain|read|write> <rule>, or /sandbox-revoke <session|project> local',
    'Base policy and grants in other scopes remain. Other running sessions must restart after revocation.');
  return visible(lines.join('\n'));
}

/** Native Pi dialogs keep permission UI small. Cancellation and timeout deny access.
 * @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi
 * @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx
 * @param {'domain'|'read'|'write'} kind @param {string} target @param {string} [reason]
 * @returns {Promise<{action: 'abort'|'session'|'project'|'global', value: string}>} */
export async function promptPermission(pi, ctx, kind, target, reason = kind === 'domain'
  ? 'This domain is outside the current network allowlist.' : 'This path is outside the current file-access grants.') {
  const abort = { action: /** @type {const} */ ('abort'), value: target };
  if (!ctx.hasUI) return abort;
  pi.events.emit('request-attention', { message: 'Sandbox permission required' });
  const opts = { signal: AbortSignal.timeout(600_000) };
  let value = target;
  for (;;) {
    const choice = await ctx.ui.select(`Allow ${kind}: ${shown(value)}\n` +
      `${reason}\n` +
      `Session: until Pion exits or restarts. Project/all projects: saved until revoked.\n` +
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
      const file = action === 'global' ? join(agentDirectory(), 'sandbox.json') : projectStatePath(ctx.cwd, 'sandbox.json');
      if (!await ctx.ui.confirm('Save permission?', `Allow ${kind}: ${shown(value)}\nApplies to ${permissionScopes[action]}.\nSave to ${shown(file)}\nRemove with /sandbox-revoke ${action} ${kind} ${shown(value)}`, opts) || opts.signal.aborted) return abort;
    }
    return { action, value };
  }
}
