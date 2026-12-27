import { withProfileLock } from './profile-lock.mjs';
import { join } from 'node:path';
import { canonicalRule } from './address.mjs';
import { agentDirectory, projectStatePath, resolveToolPath } from './paths.mjs';
import { baseProfile, loadOrgConfig, retiredGrant, stringArray } from './profiles.mjs';
import { readJson, readJsonChecked, writeJson } from './settings.mjs';

// What the user allowed beyond the rules Pion ships with, as one model: what it
// is (`kind`), how far it reaches (`scope`) and its rule (`value`). A session
// exception lives in memory, the others in a sandbox.json. Listing, adding and
// taking back all happen here, and nowhere else (test/pin-invariants).

export const permissionScopes = {
  session: 'this chat, until you switch chats or restart Pion',
  project: 'this project, including future sessions, until revoked',
  global: 'all projects, including future sessions, until revoked',
};

/** @typedef {import('./sandbox-policy.mjs').SessionAllowances} SessionAllowances */
/** @typedef {'domain'|'read'|'write'} GrantKind */
/** A secret file is allowed per tool (`tool:path`) and for the session only; local ports are never for all projects.
 * @typedef {{ scope: 'session'|'project'|'global', kind: GrantKind, value: string }
 *   | { scope: 'session', kind: 'secret', value: string }
 *   | { scope: 'session'|'project', kind: 'local', value: string }} UserException */

// Keep the object: several registered tools hold it for the process lifetime.
/** @param {SessionAllowances} allowances */
export function clearTemporaryGrants(allowances) {
  allowances.domains = [];
  allowances.readPaths = [];
  allowances.writePaths = [];
  delete allowances.localPorts;
  delete allowances.secretPaths;
}

/** Where each kind of grant is kept: in a saved profile, and in the session. */
const LISTS = /** @type {const} */ ({
  domain: { group: 'network', saved: 'allowedDomains', session: 'domains' },
  read: { group: 'filesystem', saved: 'allowRead', session: 'readPaths' },
  write: { group: 'filesystem', saved: 'allowWrite', session: 'writePaths' },
});
const KINDS = /** @type {GrantKind[]} */ (Object.keys(LISTS));

/** A secret file is allowed per tool: allowing a read must not allow a later
 * write. The key of that allowance and its two parts, written out here only.
 * @param {string} tool @param {string} file resolved path shown to the user */
export const secretKey = (tool, file) => `${tool}:${file}`;
/** @param {string} key from secretKey @returns {{ tool: string, file: string }} */
export const secretParts = key => ({ tool: key.slice(0, key.indexOf(':')), file: key.slice(key.indexOf(':') + 1) });

/** The file that holds the saved exceptions of a scope. @param {string} cwd @param {'project'|'global'} scope */
export const savedFile = (cwd, scope) => scope === 'global' ? join(agentDirectory(), 'sandbox.json') : projectStatePath(cwd, 'sandbox.json');

/** Everything the user allowed, without the rules that Pion ships with.
 * @param {string} cwd @param {SessionAllowances} allowances @returns {UserException[]} */
export function userExceptions(cwd, allowances) {
  /** @type {Record<string, any>} */ const shipped = baseProfile('open', loadOrgConfig());
  const saved = { project: readJson(savedFile(cwd, 'project'), {}) ?? {}, global: readJson(savedFile(cwd, 'global'), {}) ?? {} };
  /** @type {UserException[]} */ const found = [];
  for (const scope of /** @type {const} */ (['session', 'project', 'global'])) {
    for (const kind of KINDS) {
      const { group, saved: list, session } = LISTS[kind];
      const values = scope === 'session' ? allowances[session] : saved[scope][group]?.[list];
      found.push(...stringArray(values).filter(value => !shipped[group][list].includes(value) && !retiredGrant(kind, value)).map(value => ({ scope, kind, value })));
    }
  }
  found.push(...(allowances.secretPaths ?? []).map(value => ({ scope: /** @type {const} */ ('session'), kind: /** @type {const} */ ('secret'), value })));
  if (allowances.localPorts) found.push({ scope: 'session', kind: 'local', value: 'local' });
  if (saved.project.network?.allowLocalBinding === true) found.push({ scope: 'project', kind: 'local', value: 'local' });
  return found;
}

/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception */
export function addException(cwd, allowances, exception) { change(cwd, allowances, exception, true); }
/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception
 * @returns {boolean} whether the exception was still there and removed */
export function removeException(cwd, allowances, exception) { return change(cwd, allowances, exception, false); }

/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception @param {boolean} add */
function change(cwd, allowances, exception, add) {
  if (exception.kind === 'local') {
    if (exception.scope === 'project') return setLocalPorts(cwd, add);
    if (!!allowances.localPorts === add) return false;
    allowances.localPorts = add;
    return true;
  }
  if (exception.scope !== 'session') return updateGrant(cwd, exception.scope, exception.kind, exception.value, add);
  if (add && (exception.kind === 'read' || exception.kind === 'write')) checkApprovedPath(exception.value, cwd);
  const list = exception.kind === 'secret' ? 'secretPaths' : LISTS[exception.kind].session, entries = allowances[list] ?? [];
  if (entries.includes(exception.value) === add) return false;
  allowances[list] = add ? [...entries, exception.value] : entries.filter(entry => entry !== exception.value);
  return true;
}

/** Persist human grants atomically; reconciliation always restores mandatory denies.
 * @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value */
export function saveGrant(cwd, scope, kind, value) {
  updateGrant(cwd, scope, kind, value, true);
}

/** @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value */
export function revokeGrant(cwd, scope, kind, value) {
  return updateGrant(cwd, scope, kind, value, false);
}

/** A saved profile, to change one entry in it. One that does not parse is never
 * written over: what the user put there by hand is in it. Adding to it is
 * refused, with the file named. Taking from it changes nothing: as it is, it
 * grants nothing, and the next start rebuilds it and says so.
 * @param {string} path @param {boolean} add @returns {Record<string, any> | undefined} */
function savedProfile(path, add) {
  const { value, corrupt } = readJsonChecked(path);
  if (!corrupt) return value ?? {};
  if (add) throw new Error(`${path} does not parse, so nothing was saved to it. Check the JSON (a trailing comma is the usual culprit), or restart Pion: it rebuilds the file and says so.`);
  return undefined;
}

/** Save or remove the project's local-ports grant. @param {string} cwd @param {boolean} allowed */
export function setLocalPorts(cwd, allowed) {
  const path = savedFile(cwd, 'project');
  return withProfileLock(path, () => {
    const config = savedProfile(path, allowed);
    if (!config || (config.network?.allowLocalBinding === true) === allowed) return false;
    const { allowLocalBinding: _dropped, ...network } = config.network ?? {};
    writeJson(path, { ...config, network: allowed ? { ...network, allowLocalBinding: true } : network });
    return true;
  });
}

/** A domain in canonical form or a path where it really is.
 * @param {string} kind @param {string} value @param {string} cwd */
export function grantRule(kind, value, cwd) {
  return kind === 'domain' ? canonicalRule(value) : resolveToolPath(value, cwd);
}

/** Never redirect an approval to a link's new target.
 * @param {string} value @param {string} cwd */
function checkApprovedPath(value, cwd) {
  if (resolveToolPath(value, cwd) !== value) throw new Error('The path changed during approval. Review the new path and try again.');
}

/** @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value @param {boolean} add */
function updateGrant(cwd, scope, kind, value, add) {
  const path = savedFile(cwd, scope), { group, saved: list } = LISTS[kind];
  return withProfileLock(path, () => {
    const config = savedProfile(path, add);
    if (!config) return false;
    // A path selected for removal is the stored name. A link there now must
    // not take back a second grant for the folder where it leads.
    if (add && kind !== 'domain') checkApprovedPath(value, cwd);
    const rule = kind === 'domain' ? canonicalRule(value) : value;
    const entries = stringArray(config[group]?.[list]);
    const next = add ? [...new Set([...entries, rule])] : entries.filter(entry =>
      kind === 'domain' ? canonicalRule(entry) !== rule : entry !== rule);
    if (!add && next.length === entries.length) return false;
    writeJson(path, { ...config, [group]: { ...config[group], [list]: next } });
    return true;
  });
}
