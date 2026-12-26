// A short, read-only view over the same policy and grants as /sandbox.
// Grant records say what was approved. Folder access also reflects denials
// and the roots the running sandbox actually opened.
import { recentRefusals } from './audit.mjs';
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

/** @template T
 * @param {T[]} items @param {number} limit @param {string} command @param {(item: T) => string} display */
function preview(items, limit, command, display) {
  const more = items.length - limit;
  return [...items.slice(0, limit).map(display), ...(more > 0 ? [`… ${more} more in ${command}`] : [])];
}

/** @param {string} cwd @param {import('./sandbox-policy.mjs').SessionAllowances} session @param {boolean} ready */
export function permissionOverview(cwd, session, ready) {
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
    `Project      ${folderLabels[access]} · protected files stay closed`,
    ...preview(folders, 4, '/project-add', folder => `  + ${line(folder.path)} (${folderLabels[folder.access]})`),
    `Home         ${line(homeContent(config, session, cwd))}`,
    `File tools   ${config.guardMode === 'block' ? 'block sensitive files' : 'ask before reading sensitive files'}`,
    `Network      ${config.mode} · ${hosts}${denied.length ? ' · deny rules apply' : ''}`,
    `Local ports  ${localPortsStatus(config, session)}`,
    'The model connection runs outside the command sandbox.',
    '',
    grants.length ? `Extra grants (${grants.length}) · deny rules take priority` : 'No extra grants',
    ...exceptions.map(item => '  ' + item),
    '',
    blocked.length ? 'Recent refusals here since launch' : 'No refusals recorded here since launch',
    ...blocked.map(item => '  ' + item),
    '',
    '/allow  List or add grants    /revoke  Remove a grant    /sandbox  All rules',
  ].join('\n');
}
