import { relative, dirname, basename } from 'node:path';
import { stat } from 'node:fs/promises';
import { normalizeToolPath, resolveToolPath, availablePolicyPattern, agentDirectory } from './paths.mjs';
import { SECRET_PATTERNS, matchesDeniedPath } from './guard.mjs';
import { effectivePolicy } from './policy.mjs';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';

// ripgrep does not follow directory symlinks. Exclusions come AFTER user globs,
// and cover directory descendants too, so a broad user glob cannot undo a deny.
/** @param {string} root @param {string} cwd @param {string[]} patterns */
export function searchExclusions(root, cwd, patterns) {
  const literal = (/** @type {string} */ value) => value.replace(/[?\[\]{}!\\]/g, '\\$&');
  return [...new Set(patterns.flatMap(pattern => {
    if (!pattern.includes('/')) return [literal(pattern), `**/${literal(pattern)}`];
    const paths = [normalizeToolPath(pattern, cwd)];
    const resolved = availablePolicyPattern(pattern, cwd);
    if (resolved) paths.push(resolved);
    return paths.map(p => literal(relative(root, p))).filter(p => p && !p.startsWith('../'));
  }))].flatMap(p => ['--iglob', `!${p}`, '--iglob', `!${p}/**`]);
}
/** @param {string} cwd */
export function searchDenies(cwd) {
  return [...effectivePolicy(cwd).filesystem.denyRead, ...SECRET_PATTERNS, agentDirectory()];
}
/** @param {'grep'|'find'} kind @param {any} params @param {string} cwd @param {AbortSignal|undefined} signal */
export async function search(kind, params, cwd, signal) {
  const root = resolveToolPath(params.path || '.', cwd);
  const denies = searchDenies(cwd);
  if (matchesDeniedPath(root, cwd, denies)) throw new Error('Pion: search path denied by policy');
  // Search from the root, not an absolute argument: exclusion globs have one
  // unambiguous relative namespace. Explicit file searches use the parent.
  const directory = (await stat(root)).isDirectory();
  const searchCwd = directory ? root : dirname(root);
  const args = ['rg', '--no-config', '--hidden', '--no-follow', '--no-messages', '--color=never'];
  const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? (kind === 'grep' ? 100 : 1000))));
  // ripgrep matches names without the `./`; a leading slash anchors the pattern here just the same.
  if (kind === 'find') args.push('--files', '--glob', params.pattern.replace(/^(?:\.\/)+/, '/'));
  else {
    args.push('--line-number', '--with-filename', '--no-heading');
    if (params.literal) args.push('--fixed-strings');
    if (params.ignoreCase) args.push('--ignore-case');
    if (params.glob) args.push('--glob', params.glob);
    if (params.context) args.push('--context', String(Math.min(100, Math.max(0, Math.floor(params.context)))));
  }
  args.push(...searchExclusions(searchCwd, cwd, denies), '--');
  if (kind === 'grep') args.push(params.pattern);
  args.push(directory ? '.' : basename(root));
  let output = '', errors = '', truncated = false;
  const { exitCode } = await runSandboxed(args.map(shellQuote).join(' '), searchCwd, {
    signal, timeout: 30, onData: chunk => {
      output += chunk.toString('utf8');
      if (output.length > 50000) { output = output.slice(0, 50000); truncated = true; }
    },
    onStderr: chunk => { errors = (errors + chunk.toString('utf8')).slice(0, 50000); },
  });
  // --no-messages suppresses file access errors (including Linux deny mounts),
  // but retains syntax/usage diagnostics. Keep partial results visibly partial.
  const incomplete = exitCode === 2 && !errors.trim();
  if (exitCode !== 0 && exitCode !== 1 && !incomplete) throw new Error(`Search failed (${exitCode}): ${errors || output}`);
  const lines = output.trimEnd().split('\n');
  if (lines.length > limit) truncated = true;
  return (lines.slice(0, limit).join('\n') || 'No matches found') +
    (incomplete ? '\n[Pion: search incomplete; some paths could not be read.]' : '') +
    (truncated ? '\n[Pion: results truncated; narrow the search.]' : '');
}
