import { relative, dirname, basename } from 'node:path';
import { stat } from 'node:fs/promises';
import { Minimatch } from 'minimatch';
import { normalizeToolPath, resolveToolPath, availablePolicyPattern } from './paths.mjs';
import { secretPatterns, matchesDeniedPath } from './guard.mjs';
import { effectivePolicy } from './policy.mjs';
import { runSandboxed, shellQuote } from './sandbox-exec.mjs';
import { SEARCH_INCOMPLETE, SEARCH_TRUNCATED } from './tool-notices.mjs';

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
  return [...new Set([...effectivePolicy(cwd).filesystem.denyRead, ...secretPatterns()])];
}
// Positive --glob rules override .gitignore. A ripgrep type narrows the
// normal walk by basename. Match directory components against the returned
// relative path, before charging any lines to the result budget.
/** @param {string[]} args @param {string} glob */
function narrowSearch(args, glob) {
  if (glob.startsWith('!')) { args.push('--glob', glob); return; }
  const anchored = /^(?:\.\/|\/)/.test(glob);
  const pattern = glob.replace(/^(?:\.\/)+|^\//, '');
  const name = basename(pattern);
  // A colon has special meaning in --type-add. A brace spanning directories
  // cannot be split at the last slash either.
  const byName = name && !name.includes(':') && !/[{[\\]/.test(pattern.slice(0, -name.length));
  if (byName && name !== '*') args.push('--type-add', 'pion:' + name, '--type', 'pion');
  if (byName && !anchored && (pattern === name || pattern === '**/' + name)) return;
  const matcher = new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, noext: true,
    matchBase: !anchored && !pattern.includes('/') });
  return (/** @type {string} */ path) => matcher.match(path.replace(/^\.\//, ''));
}

// With --null the boundary between the filename and line number is
// unambiguous. Context lines use "-" after the number, matches use ":".
// Charge the match limit only for hits, keeping their surrounding lines.
const MAX_BYTES = 50_000;
/** @param {'grep'|'find'} kind @param {number} limit @param {number} context
 * @param {(path: string) => boolean} [include] */
export function searchResults(kind, limit, context, include) {
  /** @type {string[]} */
  const lines = [];
  /** @type {Buffer} */
  let pending = Buffer.alloc(0);
  let skipLine = false, group = false, lastFile = '';
  let remaining = MAX_BYTES, matches = 0, after = 0, truncated = false;
  /** @param {string} line */
  function add(line) {
    const boundary = kind === 'grep' ? line.indexOf('\0') : -1;
    const nearby = boundary >= 0 && /^\d+-/.test(line.slice(boundary + 1));
    // At the limit only trailing context in the final hit's group belongs
    // to the result. Include the NUL so a longer filename cannot match.
    if (matches >= limit && (!nearby || after >= context || group || !line.startsWith(lastFile))) {
      truncated = true;
      return;
    }
    if (nearby) after++;
    else {
      if (++matches === limit && context) lastFile = line.slice(0, boundary + 1);
      after = 0;
    }
    if (group && lines.length) lines.push('--');
    group = false;
    lines.push(boundary < 0 ? line : line.replace('\0', nearby ? '-' : ':'));
  }
  /** @param {Buffer} bytes */
  function partial(bytes) {
    // Don't flush a split UTF-8 character at the byte boundary.
    const line = new TextDecoder('utf8', { ignoreBOM: true }).decode(bytes.subarray(0, remaining), { stream: true });
    if (line) add(line);
    truncated = true;
  }
  return {
    /** True once some output will definitely be omitted. @param {Buffer} chunk */
    push(chunk) {
      if (truncated) return true;
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      while (start < data.length) {
        if (skipLine) {
          const end = data.indexOf(10, start);
          if (end < 0) { start = data.length; break; }
          skipLine = false;
          start = end + 1;
          continue;
        }
        // A filename may contain newlines. The NUL comes before a grep
        // line number. Only a standalone context separator lacks one.
        if (context && data[start] === 45 && data[start + 1] === 45 && data[start + 2] === 10) {
          group = true;
          start += 3;
          continue;
        }
        const nul = data.indexOf(0, start);
        if (nul < 0) break;
        if (include && !include(data.toString('utf8', start, nul))) {
          skipLine = kind === 'grep';
          start = nul + 1;
          continue;
        }
        const end = kind === 'find' ? nul : data.indexOf(10, nul + 1);
        if (end < 0) break;
        if (group && lines.length) remaining = Math.max(0, remaining - 3);
        if (end - start + 1 > remaining) { partial(data.subarray(start, end)); return true; }
        add(data.toString('utf8', start, end));
        if (truncated) return true;
        remaining -= end - start + 1;
        start = end + 1;
      }
      pending = data.subarray(start);
      // A filtered-out path can straddle two chunks even when the remaining
      // output budget is tiny. Wait for its NUL before accounting for it.
      if (pending.length > remaining) {
        if (!include || pending.includes(0)) partial(pending);
        else if (pending.length > MAX_BYTES) truncated = true;
      }
      return truncated;
    },
    finish() {
      if (!truncated && pending.length && (!include || pending.includes(0))) add(pending.toString('utf8'));
      return { text: lines.join('\n') || 'No matches found', truncated };
    },
  };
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
  const args = ['rg', '--no-config', '--hidden', '--no-follow', '--no-messages', '--color=never', '--null'];
  const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? (kind === 'grep' ? 100 : 1000))));
  const context = kind === 'grep' ? Math.min(100, Math.max(0, Math.floor(params.context ?? 0))) : 0;
  const glob = kind === 'find' ? params.pattern : params.glob;
  const include = directory && glob ? narrowSearch(args, glob) : undefined;
  // Skip repository metadata (including worktree pointer files) in ordinary
  // walks. A user can still select an authorized .git path as the search root.
  if (directory) args.push('--glob', '!**/.git', '--glob', '!**/.git/**');
  if (kind === 'find') args.push('--files');
  else {
    args.push('--line-number', '--with-filename', '--no-heading');
    if (params.literal) args.push('--fixed-strings');
    if (params.ignoreCase) args.push('--ignore-case');
    if (context) args.push('--context', String(context));
  }
  args.push(...searchExclusions(searchCwd, cwd, denies), '--');
  if (kind === 'grep') args.push(params.pattern);
  // Even after --, ripgrep treats a lone "-" as stdin. A path beginning
  // with "--\n" would also look like a context separator in its output.
  const name = basename(root);
  args.push(directory ? '.' : name.startsWith('-') ? './' + name : name);
  const results = searchResults(kind, limit, context, include);
  const full = new AbortController();
  const diagnostics = new TextDecoder();
  let errors = '', exitCode;
  try {
    ({ exitCode } = await runSandboxed(args.map(shellQuote).join(' '), searchCwd, {
      signal: signal ? AbortSignal.any([signal, full.signal]) : full.signal, timeout: 30,
      onData: chunk => { if (results.push(chunk)) full.abort(); },
      onStderr: chunk => { errors = (errors + diagnostics.decode(chunk, { stream: true })).slice(0, MAX_BYTES); },
    }));
  } catch (error) {
    // Only the collector can end a search successfully before ripgrep exits.
    signal?.throwIfAborted();
    if (!full.signal.aborted || error !== full.signal.reason) throw error;
    exitCode = errors.trim() ? 2 : 0;
  }
  errors += diagnostics.decode();
  const { text, truncated } = results.finish();
  // --no-messages suppresses file access errors (including Linux deny mounts),
  // but retains syntax/usage diagnostics. Keep partial results visibly partial.
  const incomplete = exitCode === 2 && !errors.trim();
  if (exitCode !== 0 && exitCode !== 1 && !incomplete) throw new Error(`Search failed (${exitCode}): ${errors || text}`);
  return { text: text + (incomplete ? SEARCH_INCOMPLETE : '') + (truncated ? SEARCH_TRUNCATED : ''), incomplete, truncated };
}
