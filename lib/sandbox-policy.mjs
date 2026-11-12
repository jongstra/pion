// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { resolvePolicyPattern, resolveToolPath } from './paths.mjs';
import { matchesDeniedPath } from './guard.mjs';

/** @typedef {{ domains: string[], readPaths: string[], writePaths: string[] }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    if (pattern.includes('*')) {
      const escaped = resolvePolicyPattern(pattern, cwd).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${escaped}$`).test(target);
    }
    const root = resolveToolPath(pattern, cwd);
    return target === root || target.startsWith(root.endsWith('/') ? root : root + '/');
  });
}

/** Best-effort permission preflight; the runtime enforces actual network access.
 * @param {string} command */
export function extractDomainsFromCommand(command) {
  const domains = new Set();
  for (const match of command.matchAll(/https?:\/\/[^\s'"<>]+/gi)) {
    try { domains.add(new URL(match[0]).hostname.toLowerCase()); } catch { /* Not a URL. */ }
  }
  return [...domains];
}

/** A bare wildcard name (`*.pem`, `.env.*`) means "a file with this name anywhere
 * in the project" — the tool guards already read it that way. The runtime would
 * resolve it to `<cwd>/*.pem`, top level only, so spell out the depth.
 * @param {string} pattern @param {string} cwd */
function denyPattern(pattern, cwd) {
  const bare = pattern.includes('*') && !pattern.includes('/') && !pattern.startsWith('~');
  return resolvePolicyPattern(bare ? `**/${pattern}` : pattern, cwd);
}

/** The runtime's glob semantics (sandbox-utils globToRegex, as patched): only
 * `*` is a wildcard; `**\/` spans zero or more directories.
 * @param {string} pattern */
function globRegex(pattern) {
  return new RegExp('^' + pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0GS\0').replace(/\*\*/g, '\0G\0').replace(/\*/g, '[^/]*')
    .replace(/\0GS\0/g, '(.*/)?').replace(/\0G\0/g, '.*') + '$');
}

export const MAX_EXPANDED_DENIES = 1000;

/**
 * bwrap can only protect concrete paths, and the runtime silently drops
 * wildcard write-denies on Linux. Protect each EXISTING match instead: list
 * files once (ripgrep, hidden and ignored files included, node_modules and
 * .git skipped) and keep those the runtime's own pattern semantics match.
 * Point in time: files created later are covered from the next refresh.
 * @param {string[]} patterns resolved deny patterns
 * @param {{ limit?: number, timeoutMs?: number, rg?: string, onNotice?: (message: string) => void }} [options]
 * @returns {string[]}
 */
export function expandWriteDenies(patterns, options = {}) {
  const { limit = MAX_EXPANDED_DENIES, timeoutMs = 5000, rg = 'rg', onNotice = () => {} } = options;
  /** @type {Map<string, RegExp[]>} */
  const byBase = new Map();
  for (const pattern of patterns.filter(p => p.includes('*'))) {
    const prefix = pattern.slice(0, pattern.indexOf('*'));
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : dirname(prefix);
    if (!base || base === '/' || !existsSync(base)) continue; // too broad, or nothing to protect
    byBase.set(base, [...(byBase.get(base) ?? []), globRegex(pattern)]);
  }
  /** @type {string[]} */
  const found = [];
  for (const [base, regexes] of byBase) {
    const run = spawnSync(rg, ['--files', '--hidden', '--no-ignore', '--no-messages', '--null',
      '--glob', '!**/node_modules/**', '--glob', '!**/.git/**'],
    { cwd: base, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
    if (run.error && /** @type {NodeJS.ErrnoException} */ (run.error).code !== 'ETIMEDOUT') {
      onNotice(`Pion: could not search ${base} for protected key/secret files (${run.error.message}); on Linux, existing files matching wildcard write-denies are not OS-protected this session.`);
      continue;
    }
    if (run.signal || /** @type {NodeJS.ErrnoException | undefined} */ (run.error)?.code === 'ETIMEDOUT') {
      onNotice(`Pion: searching ${base} for protected key/secret files timed out; only matches found so far are OS-protected this session.`);
    }
    for (const relative of (run.stdout ?? '').split('\0')) {
      if (!relative) continue;
      const path = join(base, relative);
      if (!regexes.some(regex => regex.test(path))) continue;
      if (found.length >= limit) {
        onNotice(`Pion: more than ${limit} files match wildcard write-denies; only the first ${limit} are OS-protected on Linux this session.`);
        return unique(found);
      }
      try {
        // bwrap cannot mount over a symlink final component (it would fail every command).
        found.push(lstatSync(path).isSymbolicLink() ? realpathSync(path) : path);
      } catch { /* vanished or dangling: nothing to protect */ }
    }
  }
  return unique(found);
}

/**
 * The project's own repository runs code OUTSIDE the sandbox: hooks and
 * config (core.hooksPath, core.fsmonitor, aliases, filters) execute the next
 * time the user runs git there. Keep the agent from planting them or from
 * replacing `.git` with a pointer to a repository it controls. Nested clones
 * the agent makes itself stay writable (`git clone` must keep working).
 * @param {string} cwd @param {NodeJS.Platform} platform
 * @returns {{ denyWrite: string[], allowWrite: string[] }}
 */
export function gitProtections(cwd, platform) {
  const git = join(cwd, '.git');
  if (platform !== 'linux') {
    // Seatbelt matches patterns, existing or not. `.gi*t` is the only way to
    // name the `.git` entry itself without covering its contents (only * is a
    // wildcard): it blocks renaming, deleting or replacing it (and creating
    // it, so `git init` at the project root is the user's job). Side effect:
    // root-level names like `.gitlint` are read-only too. `hooks/**/*`, not
    // `hooks/**`: the runtime strips a trailing `/**` from write denies.
    return { allowWrite: [], denyWrite: [join(cwd, '.gi*t'),
      join(git, '**/hooks'), join(git, '**/hooks/**/*'), join(git, '**/config'), join(git, '**/config.worktree')] };
  }
  // bwrap protects concrete existing paths only.
  /** @type {import('node:fs').Stats | undefined} */
  let entry;
  try { entry = lstatSync(git); } catch { return { allowWrite: [], denyWrite: [] }; }
  const exists = (/** @type {string} */ path) => existsSync(path);
  if (entry.isFile()) {
    // Worktree or submodule checkout: `.git` points at the real git dir.
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, 'utf8'));
    if (!match) return { allowWrite: [], denyWrite: [git] };
    const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(cwd, match[1].trim());
    let common = gitdir;
    try { common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* not a worktree */ }
    return { allowWrite: [], denyWrite: [git, ...[join(common, 'hooks'), join(common, 'config'),
      join(gitdir, 'hooks'), join(gitdir, 'config'), join(gitdir, 'config.worktree')].filter(exists)] };
  }
  if (!entry.isDirectory()) return { allowWrite: [], denyWrite: [] };
  /** @type {string[]} */
  const denies = [join(git, 'hooks'), join(git, 'config')];
  // Submodule and worktree git dirs keep their own hooks and config.
  for (const sub of ['modules', 'worktrees']) {
    try {
      for (const found of readdirSync(join(git, sub), { recursive: true, withFileTypes: true })) {
        if (['hooks', 'config', 'config.worktree'].includes(found.name)) denies.push(join(found.parentPath, found.name));
      }
    } catch { /* none */ }
  }
  // Binding `.git` onto itself makes it a mount point, which cannot be renamed
  // or removed: the protected hooks and config cannot be swapped out.
  return { allowWrite: [git], denyWrite: unique(denies.filter(exists)) };
}

/** Tool-layer twin of gitProtections for pi's own write/edit tools, which run
 * in the host process: the `.git` entry itself, any hooks directory and any
 * config file inside the project's `.git`. Case-insensitive, as on macOS.
 * @param {string} target absolute path @param {string} cwd */
export function isGitProtectedPath(target, cwd) {
  return unique([cwd, resolveToolPath(cwd, cwd)]).some(root => {
    const git = join(root, '.git').toLowerCase();
    const path = target.toLowerCase();
    if (path === git) return true;
    if (!path.startsWith(git + '/')) return false;
    const parts = path.slice(git.length + 1).split('/');
    return parts.includes('hooks') || ['config', 'config.worktree'].includes(parts[parts.length - 1]);
  });
}

/** @param {ReturnType<import('./policy.mjs').effectivePolicy>} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ platform?: NodeJS.Platform, onNotice?: (message: string) => void }} [options]
 * @returns {import('@carderne/sandbox-runtime').SandboxRuntimeConfig} */
export function buildRuntimeConfig(config, allowances, cwd, options = {}) {
  const { platform = process.platform, onNotice } = options;
  const canonical = (/** @type {string[]} */ paths) => unique(paths.map(path => resolvePolicyPattern(path, cwd)));
  // Linux restores write mounts inside read-denied directories. Such a grant
  // would expose their contents, so it cannot survive a read deny.
  const git = gitProtections(cwd, platform);
  const writes = [...config.filesystem.allowWrite, ...allowances.writePaths, ...git.allowWrite]
    .filter(path => !matchesDeniedPath(path, cwd, config.filesystem.denyRead));
  const denyPatterns = unique([...config.filesystem.denyWrite.map(path => denyPattern(path, cwd)), ...git.denyWrite]);
  const denies = platform === 'linux'
    ? unique([...denyPatterns, ...expandWriteDenies(denyPatterns, { onNotice })])
    : denyPatterns;
  return {
    network: { ...config.network, allowedDomains: unique([...config.network.allowedDomains,
      ...(config.mode === 'closed' ? [] : allowances.domains)]) },
    filesystem: {
      // Linux: the runtime itself expands wildcard read-denies on every command.
      denyRead: unique(config.filesystem.denyRead.map(path => denyPattern(path, cwd))),
      // OS reads are default-allow. Runtime allowRead means an exception to
      // denyRead, unlike our tool-layer prompt grants, and can expose secrets.
      allowRead: [],
      allowWrite: canonical(writes),
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: denies.filter(path => !denies.some(parent => parent !== path &&
        !parent.includes('*') && path.startsWith(parent.endsWith('/') ? parent : parent + '/'))),
    },
    enableWeakerNetworkIsolation: true,
  };
}
