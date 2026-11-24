// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { resolvePolicyPattern, resolveToolPath } from './paths.mjs';
import { ENV_TEMPLATES, matchesDeniedPath, wildcardRegExp } from './guard.mjs';
import { HOME_TOOL_FOLDERS, homeContentDenies, pathToolFolders } from './home-content.mjs';

/** Session exceptions, memory only. secretPaths holds `tool:path` keys for ask-first files the user allowed.
 * @typedef {{ domains: string[], readPaths: string[], writePaths: string[], secretPaths?: string[], localPorts?: boolean }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    if (pattern.includes('*')) return wildcardRegExp(resolvePolicyPattern(pattern, cwd)).test(target);
    const root = resolveToolPath(pattern, cwd);
    return target === root || target.startsWith(root.endsWith('/') ? root : root + '/');
  });
}

/** Whether the local-ports grant is in force: a project or session grant, outside closed mode.
 * @param {{mode: string, network: {allowLocalBinding?: boolean}}} config @param {SessionAllowances} allowances */
export function localPortsAllowed(config, allowances) {
  return config.mode !== 'closed' && (config.network.allowLocalBinding === true || allowances.localPorts === true);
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

/** `.env` is a secret at any depth too. It keeps its concrete top-level entry
 * as well: on Linux that closes the project's own `.env` at every command
 * start, without a search. A missing one gets no write deny there
 * (withoutLinuxPlaceholders): that would put a placeholder in the project.
 * @param {string[]} patterns @param {string} cwd */
function denyPatterns(patterns, cwd) {
  return unique(patterns.flatMap(pattern => pattern === '.env'
    ? [denyPattern(pattern, cwd), resolvePolicyPattern('**/.env', cwd)] : [denyPattern(pattern, cwd)]));
}

/** NOT Pion's wildcard rule (guard.mjs wildcardRegExp): this mirrors the
 * sandbox runtime's glob semantics (glob-pattern.js parseGlob, as patched), so
 * Pion protects exactly the files the runtime would. There `*` stops at a `/`
 * and `**\/` spans zero or more directories.
 * @param {string} pattern */
function runtimeGlobRegExp(pattern) {
  return new RegExp('^' + pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0GS\0').replace(/\*\*/g, '\0G\0').replace(/\*/g, '[^/]*')
    .replace(/\0GS\0/g, '(.*/)?').replace(/\0G\0/g, '.*') + '$');
}

const MAX_EXPANDED_DENIES = 1000;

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
    byBase.set(base, [...(byBase.get(base) ?? []), runtimeGlobRegExp(pattern)]);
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
 * time the user runs git there. Pion's runtime patch drops the runtime's
 * built-in git denies (their any-depth form breaks git init/clone into
 * subfolders), so protect the project's own repository here. The runtime pins
 * every parent folder of a deny (macOS move rules, Linux self-binds), so `.git`
 * cannot be renamed or replaced to escape them. Nested clones the agent makes
 * itself stay writable.
 * @param {string} cwd @param {NodeJS.Platform} platform
 * @returns {string[]} write-deny paths
 */
export function gitProtections(cwd, platform) {
  const git = join(cwd, '.git');
  /** @type {import('node:fs').Stats | undefined} */
  let entry;
  try { entry = lstatSync(git); } catch { /* no repository (yet) */ }
  // macOS denies paths that do not exist yet (this also leaves `git init` at
  // the project root to the user). bwrap protects existing paths only.
  if (!entry) return platform === 'linux' ? [] : [join(git, 'hooks'), join(git, 'config')];
  if (entry.isFile()) {
    // Worktree or submodule checkout: `.git` points at the real git dir.
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, 'utf8'));
    if (!match) return [git];
    const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(cwd, match[1].trim());
    let common = gitdir;
    try { common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* not a worktree */ }
    return [git, ...[join(common, 'hooks'), join(common, 'config'),
      join(gitdir, 'hooks'), join(gitdir, 'config'), join(gitdir, 'config.worktree')].filter(path => existsSync(path))];
  }
  if (!entry.isDirectory()) return [];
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
  return unique(platform === 'linux' ? denies.filter(path => existsSync(path)) : denies);
}

/** Folders git may use despite "dubious ownership": inside the Linux sandbox
 * the repository's owner is an unmapped user, so git refuses to run there
 * (exit 128) unless it is marked safe. The project folder, plus the
 * repository root when Pion runs in a subfolder of it. Marking does not grant
 * write access; this is the user's own repository.
 * @param {string} cwd */
export function gitSafeDirectories(cwd) {
  const dirs = [cwd];
  for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) { if (dir !== cwd) dirs.push(dir); break; }
  }
  return dirs;
}

/** Tool-layer twin of gitProtections for the write and edit tools, so that a
 * refusal comes with a reason: the `.git` entry itself, any hooks directory and any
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

/** Linux can only keep a missing path from being created by leaving a
 * placeholder in the project while a command runs. Commands then see a file
 * that is not there, and a model takes it for real. So three project paths
 * get no write deny on Linux while they are missing:
 * - `.pi` and `.agents`: Pion takes nothing from a project's `.pi` but
 *   policy.json, which can only tighten, and nothing from its `.agents`,
 *   because pi is told to ignore the project's own files. A folder the agent
 *   creates gains it nothing.
 * - `.env`: a new one holds only what the command wrote, and the read deny
 *   closes every `.env` that exists when a command starts. Linux has the same
 *   gap for `.env.local` and for a `.env` in a subfolder anyway: wildcard
 *   write denies cover existing files only.
 * An existing one stays protected (a policy, skills that other tools load or
 * a secret must not be edited), and macOS denies the paths without leaving
 * anything behind.
 * @param {string[]} denies resolved write denies @param {string} cwd @param {NodeJS.Platform} platform */
function withoutLinuxPlaceholders(denies, cwd, platform) {
  if (platform !== 'linux') return denies;
  const missing = ['.pi', '.agents', '.env'].map(name => resolvePolicyPattern(name, cwd)).filter(path => !existsSync(path));
  return denies.filter(path => !missing.some(gone => path === gone || path.startsWith(gone + '/')));
}

/** The effective policy; the three home-content fields are optional so that
 * a bare profile (the real-sandbox suites) is one too.
 * @typedef {Omit<ReturnType<import('./policy.mjs').effectivePolicy>, 'protectHome'|'homeToolFolders'|'readGrants'> &
 *   { protectHome?: boolean, homeToolFolders?: string[], readGrants?: string[] }} PolicyConfig */

/** Folders git reads for this project besides the project itself: the
 * repository root when Pion runs in a subfolder, and for a linked worktree or
 * submodule the git directories its `.git` file points to.
 * @param {string} cwd */
function gitReadRoots(cwd) {
  const roots = gitSafeDirectories(cwd);
  for (const root of [...roots]) {
    try {
      const git = join(root, '.git');
      if (!lstatSync(git).isFile()) continue;
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, 'utf8'));
      if (!match) continue;
      const gitdir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(root, match[1].trim());
      roots.push(gitdir);
      try { roots.push(resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim())); } catch { /* not a worktree */ }
    } catch { /* no repository here */ }
  }
  return roots;
}

/**
 * "Protect home content" (home-content.mjs) for this project: the home entries
 * commands may not read, and the secret-file rules that keep holding inside
 * folders the user granted. Empty when the switch is off.
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ onNotice?: (message: string) => void, path?: string }} [options] `path`: PATH, for tests
 * @returns {{ denies: string[], secretDenies: string[], templates: string[] }}
 */
export function homeContentRules(config, allowances, cwd, options = {}) {
  if (!config.protectHome) return { denies: [], secretDenies: [], templates: [] };
  /** Real paths; a rule with a wildcard, or one that cannot be resolved, keeps nothing readable. @param {string[]} paths */
  const real = (paths) => paths.filter(path => !path.includes('*')).flatMap(path => {
    try { return [resolveToolPath(path, cwd)]; } catch { return []; }
  });
  const home = resolveToolPath('~', cwd);
  const project = resolveToolPath(cwd, cwd);
  const within = (/** @type {string} */ path, /** @type {string} */ root) => path === root || path.startsWith(root + '/');
  const grants = real([...(config.readGrants ?? []), ...allowances.readPaths]);
  // Tool folders count only where they exist: one that is missing has nothing
  // to read, and would have its parent listed entry by entry for nothing.
  const tools = [...real([...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? [])]),
    ...pathToolFolders(real((options.path ?? process.env.PATH ?? '').split(':').filter(isAbsolute)), home)]
    .filter(folder => existsSync(folder));
  const keep = unique([project, ...real(gitReadRoots(cwd)),
    ...real([...config.filesystem.allowRead, ...config.filesystem.allowWrite, ...allowances.writePaths]),
    ...grants, ...tools]);
  // A granted folder is another place where `.env` files live. The project's
  // own are covered by the profile; a grant of the home folder or wider is too
  // broad to search on every Linux command. A folder that a rule denies gets
  // no template exception: it stays closed whole.
  const elsewhere = grants.filter(root => !within(root, project) && !within(home, root) &&
    !matchesDeniedPath(root, cwd, config.filesystem.denyRead));
  return {
    denies: homeContentDenies({ home, keep, onNotice: options.onNotice }),
    secretDenies: elsewhere.flatMap(root => [join(root, '.env'), join(root, '**/.env'), join(root, '**/.env.*')]),
    templates: elsewhere.flatMap(root => ENV_TEMPLATES.map(name => join(root, '**', name))),
  };
}

/** @param {PolicyConfig} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ platform?: NodeJS.Platform, onNotice?: (message: string) => void }} [options]
 * @returns {Omit<import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig, 'filesystem'> & { filesystem: { denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[] } }} */
export function buildRuntimeConfig(config, allowances, cwd, options = {}) {
  const { platform = process.platform, onNotice } = options;
  const canonical = (/** @type {string[]} */ paths) => unique(paths.map(path => resolvePolicyPattern(path, cwd)));
  // Linux restores write mounts inside read-denied directories. Such a grant
  // would expose their contents, so it cannot survive a read deny.
  const writes = [...config.filesystem.allowWrite, ...allowances.writePaths]
    .filter(path => !matchesDeniedPath(path, cwd, config.filesystem.denyRead));
  const writeDenies = withoutLinuxPlaceholders(unique([...denyPatterns(config.filesystem.denyWrite, cwd), ...gitProtections(cwd, platform)]), cwd, platform);
  const denies = platform === 'linux'
    ? unique([...writeDenies, ...expandWriteDenies(writeDenies, { onNotice })])
    : writeDenies;
  const homeContent = homeContentRules(config, allowances, cwd, { onNotice });
  return {
    network: { ...config.network, allowedDomains: unique([...config.network.allowedDomains,
      ...(config.mode === 'closed' ? [] : allowances.domains)]),
    // macOS: lets commands listen on and connect to every local port, which
    // includes any local proxy or forwarder. Only by an explicit grant, and
    // suspended in closed mode. Linux ignores it (the sandbox has its own loopback).
    allowLocalBinding: localPortsAllowed(config, allowances) },
    filesystem: {
      // Linux: the runtime itself expands wildcard read-denies on every command.
      denyRead: unique([...denyPatterns(config.filesystem.denyRead, cwd), ...homeContent.secretDenies, ...homeContent.denies]),
      // OS reads are default-allow. Runtime allowRead means an exception to
      // denyRead, unlike our tool-layer prompt grants, and can expose secrets.
      // No grant goes here: only the environment templates `.env.*` would hide,
      // unless a rule names one of them.
      allowRead: [...ENV_TEMPLATES.filter(name => !config.filesystem.denyRead.some(deny => deny.toLowerCase() === name))
        .map(name => resolvePolicyPattern(`**/${name}`, cwd)), ...homeContent.templates],
      allowWrite: canonical(writes),
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: denies.filter(path => !denies.some(parent => parent !== path &&
        !parent.includes('*') && path.startsWith(parent.endsWith('/') ? parent : parent + '/'))),
    },
    // macOS: lets sandboxed programs reach the system certificate service.
    // Go tools (gh, terraform, kubectl) cannot verify TLS without it, even
    // against organization hosts. The runtime documents that service as a
    // possible exfiltration route; Pion accepts that in every mode.
    enableWeakerNetworkIsolation: true,
    git: { safeDirectories: gitSafeDirectories(cwd) },
  };
}
