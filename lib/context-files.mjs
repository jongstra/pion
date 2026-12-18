import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agentDirectory, isWithin, readRealFile } from './paths.mjs';
import { resolveReadPath } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js';
import { authorizeFile } from './authorize.mjs';
import { effectivePolicy } from './policy.mjs';
import { audit } from './audit.mjs';
import { sandboxState } from './sandbox-state.mjs';

// pi reads AGENTS.md and CLAUDE.md with the user's rights and sends them to the
// model before any tool call. A repository, or a command in an earlier session,
// can make one a link to a file the agent may not read. So what pi found is
// judged where it really is, and read again from there.

/** @typedef {{path: string, content: string}} ContextFile */

const NO_SESSION_GRANTS = { domains: [], readPaths: [], writePaths: [], secretPaths: [] };
/** What the read tool would say, without asking anyone. @param {string} real @param {string} cwd */
const readVerdict = (real, cwd) => authorizeFile('read', real, cwd, effectivePolicy(cwd), NO_SESSION_GRANTS).verdict;

/** The repository Pion was started in, or the folder itself. A home folder kept
 * in git is not one project: a link in one must not reach everything else.
 * @param {string} cwd real path */
function repositoryRoot(cwd) {
  let home = homedir();
  try { home = realpathSync(home); } catch { /* no such folder: compare the name */ }
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (isWithin(home, dir)) return cwd;
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

/** Far more than any instruction file; every byte goes into every prompt. */
const MAX_CONTEXT_BYTES = 1024 * 1024;

// pi 1.10 keeps the nearest spelling of a file. A project link can therefore
// displace the parent's own entry. Recover only the file pi would choose in
// that ancestor, never a lower-priority name or a shadowed worktree file.
const INSTRUCTION_NAMES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
/** @param {string} real @param {string} root */
function inheritedInstruction(real, root) {
  const parent = dirname(real);
  if (!isWithin(root, parent) || root === parent) return false;
  const git = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (git && !git.isDirectory()) return false;
  const first = INSTRUCTION_NAMES.map(name => join(parent, name))
    .find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
  return first === real;
}

/** The context files the model may get. A file in a folder above the
 * project counts, as pi means it to. A link counts when the agent may read its
 * target without a question, or when it stays in its own folder or repository. The user's own global file is
 * theirs to link: the agent cannot write there.
 * @param {ContextFile[]} found @param {string} cwd @param {string} agentDir
 * @returns {{files: ContextFile[], refused: {path: string, target?: string}[]}} */
export function contextPolicy(found, cwd, agentDir) {
  /** @type {ContextFile[]} */
  const files = [];
  /** @type {{path: string, target?: string}[]} */
  const refused = [];
  for (const file of found) {
    if (dirname(file.path) === resolve(agentDir)) { files.push(file); continue; }
    /** @type {string | undefined} */
    let real;
    try {
      real = realpathSync(file.path);
      const verdict = readVerdict(real, cwd);
      if (verdict !== 'allow' && verdict !== 'ask-grant') throw new Error('not readable for the agent');
      const root = repositoryRoot(realpathSync(cwd));
      const inherited = verdict === 'ask-grant' && !isWithin(real, realpathSync(dirname(file.path))) && !isWithin(real, root);
      if (inherited && !inheritedInstruction(real, root)) throw new Error('outside the project');
      const content = String(readRealFile(real, { max: MAX_CONTEXT_BYTES })).replace(/^\uFEFF/, '');
      if (!inherited) { files.push({ path: file.path, content }); continue; }
      // Keep global instructions first and ancestor instructions before their descendants.
      const parent = dirname(real);
      const next = files.findIndex(other => dirname(other.path) !== resolve(agentDir) && isWithin(realpathSync(dirname(other.path)), parent));
      files.splice(next < 0 ? files.length : next, 0, { path: real, content });
    } catch { refused.push({ path: file.path, ...(real ? { target: real } : {}) }); }
  }
  return { files, refused };
}

/** Install on the pinned loader class before Pi starts. Everything that uses
 * context files asks this one method. @param {any} Loader */
export function enforceContextPolicy(Loader) {
  const original = Loader.prototype?.getAgentsFiles;
  if (typeof original !== 'function') throw new Error('Pion: incompatible Pi runtime (getAgentsFiles); refusing to start.');
  // pi makes a new list at every load: one decision per list.
  /** @type {WeakMap<ContextFile[], ContextFile[]>} */
  const decided = new WeakMap();
  Loader.prototype.getAgentsFiles = function () {
    const found = original.call(this).agentsFiles;
    let files = decided.get(found);
    if (!files) {
      const result = contextPolicy(found, this.cwd, this.agentDir ?? agentDirectory());
      files = result.files;
      decided.set(found, files);
      sandboxState.refusedContext = result.refused;
      for (const { path, target } of result.refused) audit(this.cwd, 'deny', { tool: 'context file', target: target ?? path, reason: `${path} leads to a place the agent may not read` });
    }
    return { agentsFiles: files };
  };
}

/** Why an `@file` argument is not passed on: in the repository, a link that
 * leads out of it or to a closed file. Any other path is the user's own call.
 * @param {string} arg @param {string} cwd @returns {string | undefined} */
export function linkRefusal(arg, cwd) {
  if (!arg.startsWith('@')) return undefined;
  try {
    const here = realpathSync(cwd), root = repositoryRoot(here);
    // pi's own resolution, which also tries other spellings of a name: both must mean the same file.
    const typed = resolve(resolveReadPath(arg.slice(1), cwd));
    const named = typed !== cwd && isWithin(typed, cwd) ? here + typed.slice(cwd.length) : typed;
    if (!isWithin(named, root)) return undefined;
    let real;
    // A file that is not there is pi's to report.
    try { real = realpathSync(named); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined; throw error; }
    if (real === named) return undefined;
    const verdict = readVerdict(real, cwd);
    if (verdict === 'allow' || verdict === 'ask-grant' && isWithin(real, root)) return undefined;
    return `${arg} leads to ${real}, which the agent may not read.`;
  } catch (error) {
    return `${arg} could not be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
}
