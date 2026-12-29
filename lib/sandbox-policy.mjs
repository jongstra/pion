// Adapted from pi-sandbox 0.6.8; see pi-sandbox.LICENSE.
import { existsSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { availablePolicyPattern, fixedPart, insideRoots, isWithin, leadsOut, normalizeToolPath, onDisk, outermostRules, ownPlace, present, resolvePolicyPattern, resolveToolPath, wildcardRegExp, why } from './paths.mjs';
import { ENV_FILE_NAMES, ENV_TEMPLATES, SECRET_FILE_NAMES, matchesDeniedPath } from './guard.mjs';
import { TEMP_FOLDERS } from './profiles.mjs';
import { coversHome, groupDenies, HOME_TOOL_FOLDERS, homeContentDenies, homeListing, linkedTools, MAX_GROUPED_DENIES, NOT_IN_A_PROFILE, pathToolFolders, TOOL_VARIABLES, TRASH_FOLDERS } from './home-content.mjs';
import { blockedWrite } from './display.mjs';
import { foldersAround, gitProtections, gitReadRoots, gitSafeDirectories, MAX_REPOSITORIES, projectRepositories, repositoriesIn, repositoryDenies, REPOSITORY_DEPTH } from './git-protections.mjs';
import { expandWriteDenies, foldersWithSecrets } from './secret-files.mjs';

// The rules the sandbox runs with: which domains count, where commands may
// write, what they may not read, and the runtime's configuration made of all
// that. Which git paths to close is in git-protections.mjs, which files a rule
// with a wildcard matches in secret-files.mjs.

/** @typedef {import('./git-protections.mjs').Repositories} Repositories */
/** Session exceptions, memory only. secretPaths holds `tool:path` keys for ask-first files the user allowed.
 * @typedef {{ domains: string[], readPaths: string[], writePaths: string[], secretPaths?: string[], localPorts?: boolean }} SessionAllowances */
const unique = (/** @type {string[]} */ values) => [...new Set(values)];

/** Allow rules cover a canonical path and its descendants; only * is a wildcard.
 * @param {string} path @param {string[]} patterns @param {string} cwd */
export function matchesPattern(path, patterns, cwd) {
  const target = resolveToolPath(path, cwd);
  return patterns.some(pattern => {
    const rule = availablePolicyPattern(pattern, cwd);
    if (!rule) return false;
    return pattern.includes('*') ? wildcardRegExp(rule).test(target) : isWithin(target, rule);
  });
}

/** Only skip directory protections for a known regular file. Missing or
 * unreadable roots may be directories. @param {string} path */
function regularFile(path) {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

/** Whether the local-ports grant is in force: a project or session grant, outside closed mode.
 * @param {{mode: string, network: {allowLocalBinding?: boolean}}} config @param {SessionAllowances} allowances */
export function localPortsAllowed(config, allowances) {
  return config.mode !== 'closed' && (config.network.allowLocalBinding === true || allowances.localPorts === true);
}

/** The domains in force: the policy's own, and the session's exceptions outside
 * closed mode, which suspends them. For the shell, the web tools and what the
 * user is shown alike: the one place the two are put together (test/pin-invariants).
 * @param {{mode: string, network: {allowedDomains: string[]}}} config @param {{domains: string[]}} allowances */
export function allowedDomains(config, allowances) {
  return unique([...config.network.allowedDomains, ...(config.mode === 'closed' ? [] : allowances.domains)]);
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
 * @param {string} pattern @param {string} cwd @param {Dangling} dangling where a rule that is a link to nowhere is noted: never left out,
 *   or Linux keeps the link in its rules and every command fails */
function denyPattern(pattern, cwd, dangling) {
  const bare = pattern.includes('*') && !pattern.includes('/') && !pattern.startsWith('~');
  try { return resolvePolicyPattern(bare ? `**/${pattern}` : pattern, cwd); }
  catch {
    // A link that leads nowhere (`~/.kube` on a disk that is not mounted, a
    // `.pi` link a repository ships): one such rule must not stop the sandbox
    // and with it every command. The rule keeps the link's own name.
    const named = normalizeToolPath(pattern, cwd);
    let place = named;
    try { place = join(resolveToolPath(dirname(named), cwd), basename(named)); } catch { /* as it is called */ }
    dangling.set(place, danglingEnd(place));
    return place;
  }
}

/** The denied paths that are links to nowhere, with where each one leads: made
 * later, that is what lies behind it. Noted while the rules are made.
 * @typedef {Map<string, string | undefined>} Dangling */

/** @param {string} place a link that leads nowhere @returns {string | undefined} undefined for one that leads in a circle */
function danglingEnd(place) {
  let at = place;
  for (let links = 0; links < 40; links++) {
    let target;
    try { target = readlinkSync(at); } catch { return at; }
    const next = resolve(dirname(at), target);
    try { at = join(resolveToolPath(dirname(next), '/'), basename(next)); } catch { at = next; }
  }
  return undefined;
}

/** `.env` is a secret at any depth too. It keeps its concrete top-level entry
 * as well: on Linux that closes the project's own `.env` at every command
 * start, without a search. A missing one gets no write deny there
 * (withoutLinuxPlaceholders): that would put a placeholder in the project.
 * @param {string[]} patterns @param {string} cwd @param {Dangling} dangling */
function denyPatterns(patterns, cwd, dangling) {
  return unique(patterns.flatMap(pattern => {
    const rule = denyPattern(pattern, cwd, dangling), end = dangling.get(rule);
    return [rule, ...(end === undefined ? [] : [end]), ...(pattern === '.env' ? [resolvePolicyPattern('**/.env', cwd)] : [])];
  }));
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
 * @param {string[]} denies resolved write denies @param {string[]} roots the project and the folders the user added
 * @param {NodeJS.Platform} platform @param {Dangling} dangling one of them that is a link to nowhere is noted there */
function withoutLinuxPlaceholders(denies, roots, platform, dangling) {
  if (platform !== 'linux') return denies;
  const missing = roots.flatMap(root => ['.pi', '.agents', '.env'].map(name => denyPattern(name, root, dangling))).filter(path => !present(path));
  return denies.filter(path => !missing.some(absent => isWithin(path, absent)));
}

/** The sandbox also accepts a bare profile with a mode in the OS tests.
 * @typedef {import('./profiles.mjs').SandboxConfig & { mode: 'closed'|'restricted'|'open',
 *   protectHome?: boolean, homeToolFolders?: string[], readGrants?: string[], strictSecrets?: boolean }} PolicyConfig */

/** Where commands may write: the project (real path) and the resolved rules,
 * each resolved once. A command may replace an allowed folder by a link to
 * anywhere: the folder itself (macOS), or one inside another allowed folder. A
 * rule that is a link by now, or leads out of another rule, is left out; for
 * the project itself that is an error. `places` is where every rule was, also
 * the ones left out: what passes there is not the user's word.
 * @param {{filesystem: {allowWrite: string[]}}} config @param {{writePaths: string[]}} allowances @param {string} cwd
 * @param {(message: string) => void} [onNotice] */
export function writeRoots(config, allowances, cwd, onNotice = () => {}) {
  /** Every spelling that goes on to be used: as it is called, and as on disk (macOS). @param {string} path */
  const look = (path) => {
    const called = resolvePolicyPattern(path, cwd);
    return { path, place: placeOf(path), ends: path.includes('*') ? [called] : unique([onDisk(called), called]) };
  };
  /** @param {string} path */
  const placeOf = (path) => {
    const rule = normalizeToolPath(path, cwd), start = fixedPart(rule);
    return join(ownPlace(start, cwd), rule.slice(start.length));
  };
  const rules = [look(cwd)];
  /** @type {string[]} */
  const lost = [];
  const project = rules[0].ends[0];
  for (const path of unique([...config.filesystem.allowWrite, ...allowances.writePaths])) {
    try { rules.push(look(path)); }
    catch {
      try { lost.push(placeOf(path)); } catch { /* not even the way there */ }
      onNotice(`Pion: commands may not write to ${path} now: it leads nowhere.`);
    }
  }
  // Each against all, itself too.
  const kept = rules.filter(rule => rules.every(other => rule.ends.every(end =>
    !leadsOut(fixedPart(rule.path), fixedPart(end), [other.place], cwd))));
  if (!kept.includes(rules[0])) throw new Error(`The project folder ${cwd} was replaced by a link to ${project}. Restart Pion in the folder you want to work in.`);
  for (const { path, ends } of rules.filter(rule => !kept.includes(rule))) {
    onNotice(`Pion: commands may not write to ${path} now: it is, or lies behind, a link to ${ends[0]}. If you made that link, allow the folder it leads to; if not, remove it.`);
  }
  return { project, roots: unique(kept.slice(1).flatMap(rule => rule.ends)), places: unique([...rules.map(rule => rule.place), ...lost]) };
}

/** More than these, and every command is slow: each costs several rules. */
const MAX_WILDCARD_ENTRIES = 20;

/** A rule with a wildcard in the last part of its path, as the entries that
 * match it now; commands have no read exceptions, so a pattern opens nothing.
 * @param {string} path @param {string} cwd @param {(message: string) => void} [onNotice] @returns {string[]} */
function withWildcard(path, cwd, onNotice = () => {}) {
  if (!path.includes('*')) return [path];
  try {
    const rule = resolvePolicyPattern(path, cwd), dir = fixedPart(rule);
    const entries = readdirSync(dir).map(name => join(dir, name)).filter(entry => !basename(entry).includes('*') && wildcardRegExp(rule).test(entry));
    if (entries.length <= MAX_WILDCARD_ENTRIES) return entries;
    onNotice(`Pion: ${path} matches more than ${MAX_WILDCARD_ENTRIES} entries, so it opens nothing. Allow ${dir} instead, or fewer of them.`);
    return [];
  } catch { return []; }
}

/** Recursive read denies for additional project folders, matching the
 * project's own secret patterns. @param {string} root @param {PolicyConfig} config */
const folderSecrets = (root, config) => (config.strictSecrets ? SECRET_FILE_NAMES : ENV_FILE_NAMES)
  .map(name => join(root, '**', name));

/**
 * "Protect home content" (home-content.mjs) for this project: the home entries
 * commands may not read, and the secret-file rules that keep holding inside
 * folders the user granted. Empty when the switch is off.
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ onNotice?: import('./display.mjs').Notice, path?: string, platform?: NodeJS.Platform, roots?: ReturnType<typeof writeRoots> }} [options]
 *   `path`: PATH, for tests. `roots`: the write roots, where they were worked out already
 * @returns {{ scope: 'project'|'write'|'read'|'protected'|'disabled', denies: string[], rules: string[], secretDenies: string[], templates: string[], limitations: string[] }}
 */
export function homeContentRules(config, allowances, cwd, options = {}) {
  const home = onDisk(resolveToolPath('~', cwd));
  const { project, roots, places } = options.roots ?? writeRoots(config, allowances, cwd);
  const writable = unique([project, ...roots.filter(root => !root.includes('*'))]);
  const broad = isWithin(home, project) ? 'project' : coversHome(home, writable) ? 'write' : undefined;
  if (!config.protectHome) return { scope: broad ?? 'disabled', denies: [], rules: [], secretDenies: [], templates: [], limitations: [] };
  const resolved = (/** @type {string} */ path) => { try { return [onDisk(resolveToolPath(path, cwd))]; } catch { return []; } };
  /** Real paths; a rule with a wildcard, or one that cannot be resolved, keeps
   * nothing readable. Nor does a path that leads out of a place commands may
   * write: the link on the way may be the agent's. @param {string[]} paths */
  const real = (paths) => paths.filter(path => !path.includes('*'))
    .flatMap(path => resolved(path).filter(end => !leadsOut(path, end, [project, ...places], cwd)));
  const grants = real([...(config.readGrants ?? []), ...allowances.readPaths].flatMap(path => withWildcard(path, cwd, options.onNotice)));
  const path = (options.path ?? process.env.PATH ?? '').split(':').filter(isAbsolute);
  // Only the user's own PATH entries can make other home folders readable.
  const pathFolders = real(path).filter(folder => isWithin(folder, home) && !writable.some(root => isWithin(folder, root)));
  const variables = TOOL_VARIABLES.map(name => process.env[name] ?? '').filter(isAbsolute);
  const list = homeListing(home);
  const links = linkedTools({ home, path: pathFolders, list });
  // Tool folders count only where they exist: one that is missing has nothing
  // to read, and would have its parent listed entry by entry for nothing.
  const tools = [
    ...real([...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? []), ...variables]),
    ...real(links).filter(target => !isWithin(project, target)),
    ...pathToolFolders(pathFolders, home),
  ].filter(folder => existsSync(folder) && !isWithin(home, folder));
  const keep = unique([...writable, ...real(gitReadRoots(project, home)), ...real(config.filesystem.allowRead), ...grants, ...tools]);
  // A granted folder is another place where `.env` files live. The project's
  // own are covered by the profile; a grant of the home folder or wider is too
  // broad to search on every Linux command. A folder that a rule denies gets
  // no template exception: it stays closed whole.
  const denied = new Map();
  const elsewhere = grants.filter(root => !isWithin(root, project) && !isWithin(home, root) && !regularFile(root) &&
    !matchesDeniedPath(root, cwd, config.filesystem.denyRead, denied));
  const grouped = (options.platform ?? process.platform) === 'darwin';
  /** @type {string[]} */ const limitations = [];
  const denies = homeContentDenies({ home, keep, list, onNotice(message, open) {
    if (open) limitations.push(message);
    options.onNotice?.(message, open);
  }, ...(grouped ? { limit: MAX_GROUPED_DENIES, unwritable: NOT_IN_A_PROFILE } : {}),
    // Hidden, but content.
    also: TRASH_FOLDERS.flatMap(resolved).filter(present), alsoKeep: [...writable, ...grants] });
  return {
    scope: broad ?? (coversHome(home, keep) ? 'read' : 'protected'),
    denies, rules: grouped ? groupDenies(denies, keep, list) : denies, limitations,
    secretDenies: elsewhere.flatMap(root => [join(root, '.env'), ...folderSecrets(root, config)]),
    templates: elsewhere.flatMap(root => envTemplates(config).map(name => join(root, '**', name))),
  };
}

/**
 * A folder the user allowed for writing is a second place to work, so what
 * Pion protects in the project holds there too: git hooks and config, `.env`
 * files, `.pi` and `.agents`. In cache and tool folders, and for a grant of
 * the home folder or wider, only what can be named: a search for `.env` files
 * would run on every Linux command. Point in time, like the project's own.
 * @param {string[]} writes real paths and wildcard rules, from writeRoots
 * @param {PolicyConfig} config @param {string} cwd
 * @param {{ platform: NodeJS.Platform, onNotice?: import('./display.mjs').Notice }} options
 */
function addedFolders(writes, config, cwd, { platform, onNotice = () => {} }) {
  const real = (/** @type {string} */ path) => onDisk(resolveToolPath(path, cwd));
  const home = real('~'), project = real(cwd);
  const tools = [...HOME_TOOL_FOLDERS, ...(config.homeToolFolders ?? [])].flatMap(path => { try { return [real(path)]; } catch { return []; } });
  /** @type {string[]} */ const bases = [];
  /** Searched whole, so a grant inside it needs no rules of its own. @type {string[]} */ const searched = [];
  /** @type {Set<string>} */ const repositoryRoots = new Set();
  /** @type {string[]} */ const secrets = [];
  /** @type {string[]} */ const templates = [];
  /** @type {Set<string>} */ const tooMany = new Set();
  /** @type {Set<string>} */ const files = new Set();
  /** Not to be listed, so closed whole. @type {string[]} */ const unread = [];
  /** @type {string[]} */ const around = [];
  for (const root of [...writes].sort((a, b) => a.length - b.length)) {
    const base = fixedPart(root);
    if (TEMP_FOLDERS.includes(root) || isWithin(base, project)) continue;
    // Even a single file can lie inside a repository's .git directory.
    const inside = base.toLowerCase().split('/').indexOf('.git');
    if (inside > 0) repositoryRoots.add(base.split('/').slice(0, inside).join('/'));
    if (regularFile(base)) { files.add(base); continue; }
    const tool = (isWithin(base, home) && base.slice(home.length + 1).startsWith('.')) || tools.some(folder => isWithin(base, folder));
    const below = repositoriesIn(base, tool ? 1 : REPOSITORY_DEPTH);
    if (!below) {
      tooMany.add(root);
      onNotice(`Pion: commands may not write to ${root} now: it holds too many folders or git repositories to protect (more than ${MAX_REPOSITORIES} repositories). Allow the ones you work on instead.`);
    }
    for (const { dir, error } of below?.unread ?? []) {
      unread.push(dir);
      blockedWrite(onNotice, dir, why(error));
    }
    const found = below?.found ?? [];
    for (const dir of found) {
      if (root === base || insideRoots(join(dir, '.git/config'), [root])) repositoryRoots.add(dir);
    }
    if (platform !== 'linux') around.push(...foldersAround(base, found).map(dir => join(dir, '.git')));
    if (root !== base && platform === 'linux') continue; // commands cannot write by a wildcard there
    if (searched.some(outer => isWithin(base, outer))) continue;
    bases.push(base);
    secrets.push(join(base, '.env'));
    if (tool || isWithin(home, base)) continue;
    if (below) searched.push(base);
    secrets.push(...folderSecrets(base, config));
    templates.push(...envTemplates(config).map(name => join(base, '**', name)));
  }
  const repositories = [...repositoryRoots];
  const writeDenies = [
    ...secrets, ...unread,
    ...around.filter(git => !repositoryRoots.has(dirname(git))),
    ...bases.flatMap(base => [join(base, '.pi'), join(base, '.agents')]),
    ...repositories.flatMap(dir => gitProtections(dir, platform, onNotice)),
  ];
  return { bases, files, secrets, templates, tooMany, repositories, writeDenies };
}

/** macOS: the user's terminals. To read one is to read what is typed there. */
const TERMINALS = ['/dev/tty*', '/dev/pty*', '/dev/cu.*', '/dev/console'];

/** @param {string[]} rules */
const recursiveRules = rules => rules.filter(rule => rule.includes('/**/'));

/** @typedef {ReturnType<typeof observe>} Observed */

/** One look at where commands may write, which folders hold a closed file
 * (macOS) and what lies in the home folder. buildRuntimeConfig makes the rules
 * from it and reads the rest itself (git protections, the files a rule matches
 * on Linux). sameLook compares a later look with it in two things only, as
 * before: the home folder and the held folders. For those two, what is
 * compared is what the rules were made from, never a list kept beside it
 * (test/pin-invariants). Everything else waits for the next refresh.
 * @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd @param {NodeJS.Platform} [platform] */
export function observe(config, allowances, cwd, platform = process.platform) {
  /** @type {Parameters<import('./display.mjs').Notice>[]} */ const notices = [];
  /** @type {import('./display.mjs').Notice} */
  const onNotice = (...args) => { notices.push(args); };
  /** @type {Dangling} */ const dangling = new Map();
  const roots = writeRoots(config, allowances, cwd, onNotice);
  // Linux restores write mounts inside read-denied directories. Such a grant
  // would expose their contents, so it cannot survive a read deny.
  const denied = new Map();
  const writes = roots.roots.filter(path => {
    try { return !matchesDeniedPath(path, cwd, config.filesystem.denyRead, denied); }
    catch { return false; /* a link to nowhere by now */ }
  });
  const added = addedFolders(writes, config, cwd, { platform, onNotice });
  // macOS lets a command replace a folder it may write by a link, unless a deny
  // lies in it; Linux never does. So there is nothing to hold there.
  const denyRead = platform === 'darwin' ? denyPatterns(config.filesystem.denyRead, cwd, dangling) : undefined;
  const denyWrite = denyPatterns(config.filesystem.denyWrite, cwd, dangling);
  const held = denyRead ? foldersWithSecrets(unique(recursiveRules([...denyRead, ...denyWrite, ...added.secrets])), { onNotice })
    : { folders: [], complete: true, unread: [] };
  const home = homeContentRules(config, allowances, cwd, { onNotice, platform, roots });
  return { writes, added, held, home, denyRead, denyWrite, dangling, notices };
}

/** The look to take before a tool call: all of it before a command, where
 * folders are held in place (macOS). Otherwise the home folder alone: a file
 * tool moves no folder, and nothing else is compared.
 * @param {boolean} command @param {PolicyConfig} config @param {SessionAllowances} allowances @param {string} cwd @param {NodeJS.Platform} [platform]
 * @returns {Observed | { home: Observed['home'], held?: undefined }} */
export function lookBefore(command, config, allowances, cwd, platform = process.platform) {
  return command && platform === 'darwin' ? observe(config, allowances, cwd, platform) : { home: homeContentRules(config, allowances, cwd, { platform }) };
}

/** Whether a later look shows the same home folder and, where it has them
 * (`held`), the same held folders. Nothing else of a look is compared.
 * @param {{ home: Observed['home'], held?: Observed['held'] }} now @param {Observed} last */
export function sameLook(now, last) {
  // ripgrep reports in any order.
  const key = (/** @type {Observed['held']} */ { folders, complete, unread, timedOut }) => [String(complete), String(!!timedOut), ...folders, '', ...[...unread].sort()].join('\0');
  // An entry we could not describe in a rule can appear or disappear
  // without changing the list of rules at all.
  return now.home.scope === last.home.scope && now.home.rules.join('\0') === last.home.rules.join('\0') &&
    now.home.limitations.join('\0') === last.home.limitations.join('\0') &&
    (!now.held || key(now.held) === key(last.held));
}

/** The environment templates commands may read: not one that a rule names.
 * @param {{ filesystem: { denyRead: string[] } }} config */
const envTemplates = config => ENV_TEMPLATES.filter(name => !config.filesystem.denyRead.some(deny => deny.toLowerCase() === name));

/** @param {PolicyConfig} config
 * @param {SessionAllowances} allowances @param {string} cwd
 * @param {{ platform?: NodeJS.Platform, onNotice?: import('./display.mjs').Notice, repositories?: Repositories, observed?: Observed }} [options]
 *   `repositories`: those in the project folder when the session started; without it, those that are there now.
 *   `observed`: the look to make the rules from; without it, one is taken now
 * @returns {Omit<import('@anthropic-ai/sandbox-runtime').SandboxRuntimeConfig, 'filesystem'> & { filesystem: { denyRead: string[], allowRead: string[], allowWrite: string[], denyWrite: string[] } }} */
export function buildRuntimeConfig(config, allowances, cwd, options = {}) {
  const { platform = process.platform, onNotice } = options;
  const project = onDisk(resolveToolPath(cwd, cwd));
  const repositories = options.repositories ?? projectRepositories(cwd);
  const observed = options.observed ?? observe(config, allowances, cwd, platform);
  const { writes, added, held, home: homeContent, denyRead, denyWrite } = observed;
  for (const args of observed.notices) onNotice?.(...args);
  const dangling = new Map(observed.dangling);
  // One that lies in another adds nothing, and a command could replace it while
  // the next one starts.
  const allowWrite = outermostRules(writes.filter(root => !added.tooMany.has(root)));
  // A pin holds a folder in place (macOS). Only where there is something: a
  // pinned place cannot be made either.
  const folders = allowWrite.map(fixedPart).filter(root => !added.files.has(root));
  const pins = platform === 'darwin' ? [...folders.filter(present), ...held.folders].map(root => join(root, '.pion-pin')) : [];
  // Then what a rule closes by its name is closed by that name in every folder
  // commands may write: for reading where the rule is one for reading.
  const named = (/** @type {string[]} */ rules) => {
    if (held.complete) return [];
    const names = unique(recursiveRules(rules).map(rule => rule.slice(rule.indexOf('/**/') + 1)));
    return folders.flatMap(root => names.map(name => join(root, name)));
  };
  const elsewhere = named(denyRead ?? []), elsewhereWrite = named(denyWrite);
  if (!held.complete) onNotice?.(`Secret scan ${held.timedOut ? 'timed out' : 'incomplete'}. Extra .env and key file restrictions apply in other writable folders, including temporary folders.`, false, { fallback: true });
  // By its real path: macOS holds a deny of something missing to the letter.
  const writeDenies = withoutLinuxPlaceholders(unique([...denyWrite, ...gitProtections(project, platform, onNotice),
    ...repositoryDenies(repositories, platform, onNotice), ...added.writeDenies, ...held.unread,
    ...elsewhere, ...elsewhereWrite, ...pins]), [cwd, ...added.bases], platform, dangling);
  const denies = platform === 'linux'
    ? unique([...writeDenies, ...expandWriteDenies(writeDenies, { onNotice })])
    : writeDenies;
  // Linux has no held-folder scan. Resolve read patterns after checking
  // missing write paths to preserve the order of dangling-link notices.
  const readDenies = unique([...(denyRead ?? denyPatterns(config.filesystem.denyRead, cwd, dangling)), ...added.secrets, ...elsewhere,
    ...(platform === 'darwin' ? TERMINALS : []), ...homeContent.secretDenies, ...homeContent.rules]);
  // macOS closes such a link by its name. bubblewrap cannot mount on a link and
  // would fail every command; nothing lies behind this one, and once something
  // does, the rule is resolved like any other.
  for (const path of dangling.keys()) onNotice?.(`Pion: ${path} is on the deny list and is a link that leads nowhere. ${platform === 'linux' ? 'There is nothing behind it to close' : 'It stays closed by its name'}; remove the link, or mount what it leads to and restart Pion.`);
  const unmountable = new Set([...dangling.keys(), ...dangling.values()]);
  const closable = (/** @type {string[]} */ paths) => platform === 'linux' ? paths.filter(path => !unmountable.has(path)) : paths;
  return {
    network: { ...config.network, allowedDomains: allowedDomains(config, allowances),
    // macOS: lets commands listen on and connect to every local port, which
    // includes any local proxy or forwarder. Only by an explicit grant, and
    // suspended in closed mode. Linux ignores it (the sandbox has its own loopback).
    allowLocalBinding: localPortsAllowed(config, allowances) },
    filesystem: {
      // Linux: the runtime itself expands wildcard read-denies on every command.
      denyRead: closable(readDenies),
      // OS reads are default-allow. Runtime allowRead means an exception to
      // denyRead, unlike our tool-layer prompt grants, and can expose secrets.
      // No grant goes here: only the environment templates `.env.*` would hide,
      // unless a rule names one of them.
      allowRead: unique([...envTemplates(config).map(name => resolvePolicyPattern(`**/${name}`, cwd)), ...added.templates, ...homeContent.templates]),
      allowWrite,
      // A denied parent already protects its children. Old saved profiles may
      // still name individual .pi files; extra mounts would create placeholders.
      denyWrite: closable(outermostRules(denies)),
    },
    // macOS: lets sandboxed programs reach the system certificate service.
    // Go tools (gh, terraform, kubectl) cannot verify TLS without it, even
    // against organization hosts. The runtime documents that service as a
    // possible exfiltration route; Pion accepts that in every mode.
    enableWeakerNetworkIsolation: true,
    // agentEnvironment drops the host's Git config entries. Tell the wrapper
    // to number safe.directory from zero instead of continuing the host count.
    credentials: { envVars: [{ name: 'GIT_CONFIG_COUNT', mode: 'deny' }] },
    git: { safeDirectories: unique([...gitSafeDirectories(cwd), ...repositories.found.slice(0, MAX_REPOSITORIES), ...added.repositories]) },
  };
}
