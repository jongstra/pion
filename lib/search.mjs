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
  return [...new Set([...effectivePolicy(cwd).filesystem.denyRead, ...SECRET_PATTERNS, agentDirectory()])];
}
// With --null the boundary between the filename and line number is
// unambiguous. Context lines use "-" after the number, matches use ":".
// Charge the match limit only for hits, keeping their surrounding lines.
const MAX_BYTES = 50_000;
/** @param {'grep'|'find'} kind @param {number} limit @param {number} context */
export function searchResults(kind, limit, context) {
  const decoder = new TextDecoder('utf8', { ignoreBOM: true });
  const separator = kind === 'find' ? '\0' : '\n';
  /** @type {string[]} */
  const lines = [];
  let pending = '', remaining = MAX_BYTES, matches = 0, after = 0, truncated = false;
  /** @param {string} line */
  function add(line) {
    const boundary = kind === 'grep' ? line.indexOf('\0') : -1;
    const nearby = boundary >= 0 && /^\d+-/.test(line.slice(boundary + 1));
    if (matches >= limit && (!nearby || after >= context)) {
      truncated = true;
      return;
    }
    if (nearby) after++;
    else if (!(context && line === '--')) { matches++; after = 0; }
    lines.push(boundary < 0 ? line : line.replace('\0', nearby ? '-' : ':'));
  }
  return {
    /** True once some output will definitely be omitted. @param {Buffer} chunk */
    push(chunk) {
      if (truncated) return true;
      const text = pending + decoder.decode(chunk.subarray(0, remaining), { stream: true });
      remaining -= chunk.length;
      let start = 0;
      while (start < text.length) {
        // A filename may contain newlines. Only look for a grep line ending
        // after its NUL, except for ripgrep's standalone group separator.
        const group = context && text.startsWith('--\n', start);
        const from = kind === 'grep' && !group ? text.indexOf('\0', start) : start;
        if (from < 0) break;
        const end = text.indexOf(separator, from);
        if (end < 0) break;
        add(text.slice(start, end));
        if (truncated) return true;
        start = end + 1;
      }
      pending = text.slice(start);
      if (remaining < 0) {
        // Do not flush an incomplete UTF-8 character at the byte boundary.
        if (pending) add(pending);
        truncated = true;
      }
      return truncated;
    },
    finish() {
      if (!truncated) {
        pending += decoder.decode();
        if (pending) add(pending);
      }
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
  // ripgrep matches names without the `./`; a leading slash anchors the pattern here just the same.
  if (kind === 'find') args.push('--files', '--glob', params.pattern.replace(/^(?:\.\/)+/, '/'));
  else {
    args.push('--line-number', '--with-filename', '--no-heading');
    if (params.literal) args.push('--fixed-strings');
    if (params.ignoreCase) args.push('--ignore-case');
    if (params.glob) args.push('--glob', params.glob);
    if (context) args.push('--context', String(context));
  }
  args.push(...searchExclusions(searchCwd, cwd, denies), '--');
  if (kind === 'grep') args.push(params.pattern);
  // Even after --, ripgrep treats a lone "-" as stdin. A path beginning
  // with "--\n" would also look like a context separator in its output.
  const name = basename(root);
  args.push(directory ? '.' : name.startsWith('-') ? './' + name : name);
  const results = searchResults(kind, limit, context);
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
  return text +
    (incomplete ? '\n[Pion: search incomplete; some paths could not be read.]' : '') +
    (truncated ? '\n[Pion: results truncated. Narrow the search to check the rest.]' : '');
}
