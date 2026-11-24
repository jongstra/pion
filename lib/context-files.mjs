import { closeSync, constants, existsSync, fstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agentDirectory, normalizeToolPath, openRealPath } from './paths.mjs';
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
const readVerdict = (real, cwd) => authorizeFile('read', real, cwd, effectivePolicy(cwd), NO_SESSION_GRANTS, 'prompt').verdict;

const within = (/** @type {string} */ path, /** @type {string} */ root) => path === root || path.startsWith(root + '/');

/** The repository Pion was started in, or the folder itself. A home folder kept
 * in git is not one project: a link in one must not reach everything else.
 * @param {string} cwd real path */
function repositoryRoot(cwd) {
  let home = homedir();
  try { home = realpathSync(home); } catch { /* no such folder: compare the name */ }
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (within(home, dir)) return cwd;
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

/** @param {string} real @param {NodeJS.Platform} platform */
function readRegularFile(real, platform) {
  // O_NONBLOCK: opening a pipe would wait for a writer.
  const fd = openRealPath(real, constants.O_RDONLY | constants.O_NONBLOCK, platform);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    return readFileSync(fd, 'utf8').replace(/^\uFEFF/, '');
  } finally { closeSync(fd); }
}

/** The context files the model may get. A file in a folder above the
 * project counts, as pi means it to. A link counts when the agent may read its
 * target without a question, or when it stays in its own folder or repository. The user's own global file is
 * theirs to link: the agent cannot write there.
 * @param {ContextFile[]} found @param {string} cwd @param {string} agentDir @param {NodeJS.Platform} [platform]
 * @returns {{files: ContextFile[], refused: {path: string, target?: string}[]}} */
export function contextPolicy(found, cwd, agentDir, platform = process.platform) {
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
      const folder = realpathSync(dirname(file.path)), verdict = readVerdict(real, cwd);
      const stays = within(real, folder) || within(real, repositoryRoot(realpathSync(cwd)));
      if (verdict !== 'allow' && !(verdict === 'ask-grant' && stays)) throw new Error('not readable for the agent');
      files.push({ path: file.path, content: readRegularFile(real, platform) });
    } catch { refused.push({ path: file.path, ...(real ? { target: real } : {}) }); }
  }
  return { files, refused };
}

/** Install on the pinned loader class before Pi starts. Everything that uses
 * context files asks this one method. @param {any} Loader @param {NodeJS.Platform} [platform] */
export function enforceContextPolicy(Loader, platform = process.platform) {
  const original = Loader.prototype?.getAgentsFiles;
  if (typeof original !== 'function') throw new Error('Pion: incompatible Pi runtime (getAgentsFiles); refusing to start.');
  // pi makes a new list at every load: one decision per list.
  /** @type {WeakMap<ContextFile[], ContextFile[]>} */
  const decided = new WeakMap();
  Loader.prototype.getAgentsFiles = function () {
    const found = original.call(this).agentsFiles;
    let files = decided.get(found);
    if (!files) {
      const result = contextPolicy(found, this.cwd, this.agentDir ?? agentDirectory(), platform);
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
    const typed = normalizeToolPath(arg, here);
    const named = typed.startsWith(cwd + '/') ? here + typed.slice(cwd.length) : typed;
    if (!within(named, root)) return undefined;
    let real;
    // A file that is not there is pi's to report.
    try { real = realpathSync(named); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined; throw error; }
    if (real === named) return undefined;
    const verdict = readVerdict(real, cwd);
    if (verdict === 'allow' || verdict === 'ask-grant' && within(real, root)) return undefined;
    return `${arg} leads to ${real}, which the agent may not read.`;
  } catch (error) {
    return `${arg} could not be checked: ${error instanceof Error ? error.message : String(error)}`;
  }
}
