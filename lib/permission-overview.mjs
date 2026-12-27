// A short, read-only view over the same policy and grants as /sandbox.
// Grant records say what was approved. Folder access also reflects denials
// and the roots the running sandbox actually opened.
import { sessionRestrictions } from './session-options.mjs';
import { recentRefusals } from './audit.mjs';
import { authorizeFile, fileToolPath } from './authorize.mjs';
import { visible } from './display.mjs';
import { secretParts, userExceptions } from './exceptions.mjs';
import { homeContent, localPortsStatus } from './permissions.mjs';
import { effectivePolicy } from './policy.mjs';
import { folderAccess, projectFolders } from './project-folders.mjs';
import { allowedDomains } from './sandbox-policy.mjs';
import { domainMatches } from './web.mjs';

export const folderLabels = { read: 'read only', write: 'read and change', gone: 'not there, or a link now', closed: 'closed by a rule now' };
export const grantScopes = { session: 'this session', project: 'this project', global: 'all projects' };
export const grantKinds = { domain: 'website', read: 'read', write: 'write', secret: 'secret file', local: 'local ports' };

// Keep values on one line, including paths and diagnostics chosen by a tool.
/** @param {string} text */
const line = text => visible(text.replaceAll('\n', '\\n'));

/** A review never prompts or grants access. Git names an exact path, so do
 * not substitute a similarly named file or follow a link to a different one.
 * Only reuse this predicate within one synchronous listing. Each check
 * after an await must get a new policy and fresh roots.
 * @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session */
export function reviewAccess(cwd, session) {
  const config = effectivePolicy(cwd);
  const scope = { denied: new Map() };
  return (/** @type {string} */ path) => {
    const result = authorizeFile('read', path, cwd, config, session, scope);
    return result.verdict === 'allow' && result.path === path;
  };
}

/** Preview the same first obstacle the tool would encounter, without opening
 * the file, asking a question or recording an attempted access.
 * @param {string} path @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session
 * @param {string[]} active */
export function pathPermissions(path, cwd, session, active) {
  const config = effectivePolicy(cwd);
  const rows = ['read', 'edit', 'write'].map(tool => {
    const label = tool.padEnd(7);
    if (!active.includes(tool)) return label + 'disabled in this session';
    try {
      const result = authorizeFile(tool, fileToolPath(tool, path, cwd), cwd, config, session);
      switch (result.verdict) {
        case 'allow': return label + 'allowed · ' + line(result.path);
        case 'ask-grant': return label + `needs a ${result.kind} grant · ${line(result.path)}`;
        case 'ask-secret': return label + 'asks first · sensitive file · ' + line(result.path);
        case 'deny': return label + 'denied · ' + line(result.reason);
      }
    } catch { return label + 'cannot safely resolve this path'; }
  });
  return [`File tool permissions · ${line(path)}`, ...rows,
    'Policy preview only. File existence, overwrite checks and OS permissions still apply.',
    'Shell commands have separate rules. See /sandbox.'].join('\n');
}

/** @template T
 * @param {T[]} items @param {number} limit @param {string} command @param {(item: T) => string} display */
function preview(items, limit, command, display) {
  const more = items.length - limit;
  return [...items.slice(0, limit).map(display), ...(more > 0 ? [`… ${more} more in ${command}`] : [])];
}

/** @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session @param {boolean} ready @param {string} [activeGit] */
export function permissionOverview(cwd, session, ready, activeGit) {
  const config = effectivePolicy(cwd);
  const access = folderAccess(cwd, cwd, session, config) ?? 'closed';
  const folders = projectFolders(cwd, session, config);
  const added = new Set(folders.map(({ path }) => path));
  const denied = config.network.deniedDomains;
  const domains = allowedDomains(config, session).filter(host => !denied.some(rule => domainMatches(host, rule)));
  const hosts = domains.includes('*') ? 'public internet' :
    preview(domains, 3, '/sandbox', line).join(', ') || 'no hosts';
  const grants = userExceptions(cwd, session).filter(({ scope, kind, value }) =>
    !(scope === 'project' && (kind === 'read' || kind === 'write') && added.has(value)));
  const exceptions = preview(grants, 6, '/allow', ({ kind, value, scope }) => {
    let target = value, state = '';
    if (kind === 'secret') {
      const { tool, file } = secretParts(value);
      target = `${tool} ${file}`;
      if (config.guardMode === 'block') state = ', blocked by policy';
    }
    if (kind === 'domain' && denied.some(rule => domainMatches(value, rule))) state = ', denied by policy';
    else if (kind === 'local' && process.platform !== 'darwin') state = ', unavailable here';
    else if ((kind === 'domain' || kind === 'local') && config.mode === 'closed') state = ', suspended';
    else if (kind === 'domain' && !domains.includes(value) || kind === 'local' && !config.network.allowLocalBinding && !session.localPorts)
      state = ', pending approval here or restart';
    return `${grantKinds[kind]}${kind === 'local' ? '' : ' ' + line(target)} (${grantScopes[scope]}${state})`;
  });
  const blocked = recentRefusals(cwd).map(({ tool, target, reason }) => {
    const name = target && !reason?.includes(target) ? ' ' + line(target) : '';
    const why = line(reason ?? 'blocked by policy').replace(' Exceptions cannot override this denial. Use /sandbox to inspect the rules.', '');
    return `${line(tool)}${name} — ${why.length > 180 ? why.slice(0, 179) + '…' : why}`;
  });
  return [
    `Permissions · ${line(cwd)}`,
    ...(!ready ? ['Sandbox unavailable · tools and model requests are blocked. See /doctor.'] : []),
    ...(sessionRestrictions().review ? ['Review mode · agent inspection tools only. Shell rules still apply to your ! commands.'] : []),
    `Project      ${folderLabels[access]} · protected files stay closed`,
    ...preview(folders, 4, '/project-add', folder => `  + ${line(folder.path)} (${folderLabels[folder.access]})`),
    `Home         ${line(homeContent(config, session, cwd))}`,
    `File tools   ${config.guardMode === 'block' ? 'block sensitive files' : 'ask before reading sensitive files'}`,
    config.strictSecrets ? 'Commands     strict secrets · protected build settings and project keys are blocked'
      : 'Commands     can read build settings and project keys in accessible folders unless denied',
    `Network      ${config.mode} · ${hosts}${denied.length ? ' · deny rules apply' : ''}`,
    `Git auth     ${activeGit ?? config.gitAuth}`,
    `Local ports  ${localPortsStatus(config, session)}`,
    'The model connection runs outside the command sandbox.',
    '',
    grants.length ? `Extra grants (${grants.length}) · session grants end on chat switch or restart · deny rules take priority` : 'No extra grants',
    ...exceptions.map(item => '  ' + item),
    '',
    blocked.length ? 'Recent refusals here since launch' : 'No refusals recorded here since launch',
    ...blocked.map(item => '  ' + item),
    '',
    '/permissions <path>  Check a file    /sandbox  All rules',
    '/allow  List or add grants    /revoke  Remove a grant',
  ].join('\n');
}
