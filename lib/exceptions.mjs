import { join } from 'node:path';
import { canonicalRule } from './address.mjs';
import { agentDirectory, normalizeToolPath, projectStatePath, resolveToolPath } from './paths.mjs';
import { baseProfile, loadOrgConfig, stringArray } from './profiles.mjs';
import { readJson, readJsonChecked, writeJson } from './settings.mjs';

// What the user allowed beyond the rules Pion ships with, as one model: what it
// is (`kind`), how far it reaches (`scope`) and its rule (`value`). A session
// exception lives in memory, the others in a sandbox.json. Listing, adding and
// taking back all happen here, and nowhere else (test/pin-invariants).

/** @typedef {import('./sandbox-policy.mjs').SessionAllowances} SessionAllowances */
/** @typedef {'domain'|'read'|'write'} GrantKind */
/** A secret file is allowed per tool (`tool:path`) and for the session only; local ports are never for all projects.
 * @typedef {{ scope: 'session'|'project'|'global', kind: GrantKind, value: string }
 *   | { scope: 'session', kind: 'secret', value: string }
 *   | { scope: 'session'|'project', kind: 'local', value: string }} UserException */

/** Where each kind of grant is kept: in a saved profile, and in the session. */
const LISTS = /** @type {const} */ ({
  domain: { group: 'network', saved: 'allowedDomains', session: 'domains' },
  read: { group: 'filesystem', saved: 'allowRead', session: 'readPaths' },
  write: { group: 'filesystem', saved: 'allowWrite', session: 'writePaths' },
});
const KINDS = /** @type {GrantKind[]} */ (Object.keys(LISTS));

/** A secret file is allowed per tool: allowing a read must not allow a later
 * write. The key of that allowance and its two parts, written out here only.
 * @param {string} tool @param {string} file as canonicalKey spells it (guard.mjs) */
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
      found.push(...stringArray(values).filter(value => !shipped[group][list].includes(value)).map(value => ({ scope, kind, value })));
    }
  }
  found.push(...(allowances.secretPaths ?? []).map(value => ({ scope: /** @type {const} */ ('session'), kind: /** @type {const} */ ('secret'), value })));
  if (allowances.localPorts) found.push({ scope: 'session', kind: 'local', value: 'local' });
  if (saved.project.network?.allowLocalBinding === true) found.push({ scope: 'project', kind: 'local', value: 'local' });
  return found;
}

/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception */
export function addException(cwd, allowances, exception) { change(cwd, allowances, exception, true); }
/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception */
export function removeException(cwd, allowances, exception) { change(cwd, allowances, exception, false); }

/** @param {string} cwd @param {SessionAllowances} allowances @param {UserException} exception @param {boolean} add */
function change(cwd, allowances, exception, add) {
  if (exception.kind === 'local') {
    if (exception.scope === 'session') allowances.localPorts = add; else setLocalPorts(cwd, add);
  } else if (exception.scope !== 'session') updateGrant(cwd, exception.scope, exception.kind, exception.value, add);
  else {
    const list = exception.kind === 'secret' ? 'secretPaths' : LISTS[exception.kind].session, entries = allowances[list] ?? [];
    allowances[list] = !add ? entries.filter(entry => entry !== exception.value) : entries.includes(exception.value) ? entries : [...entries, exception.value];
  }
}

/** Persist human grants atomically; reconciliation always restores mandatory denies.
 * @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value */
export function saveGrant(cwd, scope, kind, value) {
  updateGrant(cwd, scope, kind, value, true);
}

/** @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value */
export function revokeGrant(cwd, scope, kind, value) {
  updateGrant(cwd, scope, kind, value, false);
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
  const config = savedProfile(path, allowed);
  if (!config) return;
  const { allowLocalBinding: _dropped, ...network } = config.network ?? {};
  writeJson(path, { ...config, network: allowed ? { ...network, allowLocalBinding: true } : network });
}

/** A domain in canonical form or a path where it really is. A grant is only made for a
 * path that leads somewhere. Taking one back must also work when a link to
 * nowhere lies there by now, or the grant would stay: then by its name.
 * @param {string} kind @param {string} value @param {string} cwd @param {boolean} add */
export function grantRule(kind, value, cwd, add) {
  if (kind === 'domain') return canonicalRule(value);
  try { return resolveToolPath(value, cwd); }
  catch (error) { if (add) throw error; return normalizeToolPath(value, cwd); }
}

/** @param {string} cwd @param {'project'|'global'} scope @param {GrantKind} kind @param {string} value @param {boolean} add */
function updateGrant(cwd, scope, kind, value, add) {
  const path = savedFile(cwd, scope), { group, saved: list } = LISTS[kind];
  const config = savedProfile(path, add);
  if (!config) return;
  const rule = grantRule(kind, value, cwd, add);
  const entries = stringArray(config[group]?.[list]);
  writeJson(path, { ...config, [group]: { ...config[group],
    [list]: add ? [...new Set([...entries, rule])] : entries.filter(entry =>
      kind === 'domain' ? canonicalRule(entry) !== rule : entry !== value && entry !== rule) } });
}
