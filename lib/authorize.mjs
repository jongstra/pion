import { join } from 'node:path';
import { agentDirectory, insideRoots, isWithin, normalizeToolPath, resolveToolPath } from './paths.mjs';
import { isSecretPath, matchesDeniedPath, SEARCH_TOOLS, WRITE_TOOLS } from './guard.mjs';
import { matchesPattern } from './sandbox-policy.mjs';
import { isGitProtectedPath } from './git-protections.mjs';
import { secretKey } from './exceptions.mjs';
import { effectiveWriteRoots } from './write-roots.mjs';
import { sandboxState } from './sandbox-state.mjs';
import { cannotBeShown } from './display.mjs';
import { policyDenial } from './permissions.mjs';
import { resolveReadPath } from './pi-tools.mjs';
import { effectivePolicy } from './policy.mjs';

/** Recheck the approved spelling without prompting. Secret grants can be
 * revoked without a sandbox refresh. @param {'write'|'edit'} tool @param {string} path @param {string} cwd */
export function recheckWrite(tool, path, cwd) {
  const result = authorizeFile(tool, path, cwd, effectivePolicy(cwd), sandboxState.allowances);
  if (result.verdict !== 'allow' || result.path !== path) throw new Error('File access or path changed. Retry the tool call.');
}

/** Match Pi's spelling before authorization. Preserve the link name so both
 * the name and target are checked. Writes always use the supplied name.
 * @param {string} tool @param {string} path @param {string} cwd */
export const fileToolPath = (tool, path, cwd) => tool === 'read' || tool === 'edit' ? resolveReadPath(path, cwd) : path;

/** What may not be read may not be written either: an edit reads the file it
 * changes, and a write grant inside a read-denied folder would expose that
 * folder to the shell on Linux.
 * @param {{denyRead: string[], denyWrite: string[]}} filesystem */
export const writeDenies = filesystem => [...filesystem.denyWrite, ...filesystem.denyRead];

/**
 * @typedef {{ verdict: 'allow', path: string }
 *   | { verdict: 'deny', reason: string }
 *   | { verdict: 'ask-secret', key: string, path: string }
 *   | { verdict: 'ask-grant', kind: 'read'|'write', path: string }} FileVerdict
 */

/**
 * The one decision about a file tool call. Checks run in this order and the
 * first obstacle is the answer; after the user settles an "ask", call again.
 *   1. the path cannot be resolved safely            → deny
 *   2. write into Pion's configuration or .pi         → deny
 *   3. write to git hooks, git config or .git itself  → deny
 *   4. on the deny list (a read deny also stops writes) → deny
 *   5. an ask-first secret                            → deny for search or block mode, else ask unless allowed
 *   6. a write where a rule allows it and the sandbox does not → deny
 *   7. outside the granted folders                    → ask-grant
 *   8. otherwise                                      → allow, with the checked path
 * @param {string} tool @param {string} path as the tool received it
 * @param {string} cwd
 * @param {Pick<ReturnType<typeof import('./policy.mjs').effectivePolicy>, 'filesystem'|'guardMode'>} config
 * @param {import('./sandbox-policy.mjs').SessionAllowances} allowances
 * @param {{denied: Map<string, string[]>, writes?: ReturnType<typeof effectiveWriteRoots>}} [scope]
 * Resolved roots for one synchronous decision or listing. Never reuse after an await.
 * @returns {FileVerdict}
 */
export function authorizeFile(tool, path, cwd, config, allowances, scope = { denied: new Map() }) {
  const { denied } = scope;
  const writing = WRITE_TOOLS.includes(tool);
  /** @type {string} */
  let checked;
  /** @type {string} */
  let lexical;
  try {
    checked = resolveToolPath(path, cwd);
    lexical = normalizeToolPath(path, cwd);
  } catch {
    return { verdict: 'deny', reason: `cannot safely resolve file path "${path}". Check the path or symlink before retrying.` };
  }
  const spellings = [lexical, checked];
  if (writing) {
    // A `.pi` that is a link to nowhere (a repository can ship one) has one name only.
    const roots = [agentDirectory(), join(cwd, '.pi')].flatMap(root => { try { return [root, resolveToolPath(root, cwd)]; } catch { return [root]; } });
    if (roots.some(root => spellings.some(p => isWithin(p, root)))) {
      return { verdict: 'deny', reason: `write access to "${checked}" is blocked because it is in a Pion configuration or policy directory. Permission exceptions cannot override this protection.` };
    }
    if (spellings.some(p => isGitProtectedPath(p, cwd, [...sandboxState.repositories?.found ?? [], ...sandboxState.repositories?.around ?? []]))) {
      return { verdict: 'deny', reason: `write access to "${checked}" is blocked: git hooks, git config and the .git entry run code outside the sandbox when you next use git. Change them yourself if needed.` };
    }
  }
  const fs = config.filesystem;
  const rules = writing ? writeDenies(fs) : fs.denyRead;
  // What was resolved is what is opened, so it is judged as it is: a command
  // that keeps running can make the path lead elsewhere by now.
  if (matchesDeniedPath(path, cwd, rules, denied) || (path !== checked && matchesDeniedPath(checked, cwd, rules, denied))) {
    return { verdict: 'deny', reason: policyDenial(writing ? 'write' : 'read', checked) };
  }
  if (isSecretPath(path, cwd, undefined, denied) || (path !== checked && isSecretPath(checked, cwd, undefined, denied))) {
    if (SEARCH_TOOLS.includes(tool)) {
      return { verdict: 'deny', reason: 'Search and directory listings always skip protected paths. Choose a different path.' };
    }
    if (config.guardMode === 'block') {
      return { verdict: 'deny', reason: `"${path}" matches a secret pattern: access is blocked by policy and never prompted.` };
    }
    if (cannotBeShown(checked)) return { verdict: 'deny', reason: 'this path holds control or text-direction characters, so it cannot be put to the user.' };
    // Consent follows the exact target shown in the prompt. Only denials fold case.
    const key = secretKey(tool, checked);
    if (!(allowances.secretPaths ?? []).includes(key)) return { verdict: 'ask-secret', key, path: checked };
  }
  const { roots, closed } = scope.writes ??= effectiveWriteRoots(config, allowances, cwd);
  // Commands read such a folder, and nothing can be written there: a question would change nothing.
  if (writing && !insideRoots(checked, roots) && insideRoots(checked, closed)) {
    return { verdict: 'deny', reason: `write access to "${checked}" is allowed by a rule, but the sandbox does not open it for writing: the folder holds too many git repositories to protect, or lies in one that is closed for reading. /sandbox shows the rules; allow the folder you work in instead.` };
  }
  const granted = insideRoots(checked, writing ? roots : [...roots, ...closed]) || (!writing && matchesPattern(checked, [...fs.allowRead, ...allowances.readPaths], cwd));
  if (!granted) return { verdict: 'ask-grant', kind: writing ? 'write' : 'read', path: checked };
  return { verdict: 'allow', path: checked };
}
