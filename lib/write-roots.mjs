import { dirname } from 'node:path';
import { sandboxState } from './sandbox-state.mjs';
import { insideRoots, writeRoots } from './sandbox-policy.mjs';

// Where the file tools may write. The rules (writeRoots) say what the user
// allowed. The sandbox can leave one of those folders out when it starts: one
// in a folder closed for reading, one with too many repositories to protect.
// Commands cannot write there, so the file tools must not either, least of
// all the one write Pion does outside the sandbox (a template file).

/** The folder a rule starts in: itself, or what comes before its `*`. @param {string} root */
const start = root => root.includes('*') ? dirname(root.slice(0, root.indexOf('*')) + 'x') : root;

/** The write roots of the rules, split by what the running sandbox opened.
 * `roots` is what both agree on; `closed` is allowed by a rule and left out by
 * the sandbox. Before a sandbox runs there is nothing to compare with, and no
 * tool can write: then the rules alone are the answer.
 * @param {{filesystem: {allowWrite: string[]}}} config @param {{writePaths: string[]}} allowances @param {string} cwd
 * @returns {{ roots: string[], closed: string[] }} */
export function effectiveWriteRoots(config, allowances, cwd) {
  const { roots } = writeRoots(config, allowances, cwd);
  const opened = sandboxState.writeRoots;
  if (!opened) return { roots, closed: [] };
  // The sandbox drops a root that lies in another one: the outer one opens it.
  const whole = opened.filter(root => !root.includes('*'));
  const open = (/** @type {string} */ root) => opened.includes(root) || insideRoots(start(root), whole);
  return { roots: roots.filter(open), closed: roots.filter(root => !open(root)) };
}
