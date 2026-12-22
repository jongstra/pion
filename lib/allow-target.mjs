import { canonicalRule } from './address.mjs';
import { isHostSyntax } from './display.mjs';
import { secretParts } from './exceptions.mjs';
import { normalizeToolPath, removalPaths } from './paths.mjs';
import { unquoted } from './project-folders.mjs';

// What the user means by `/allow <target>`: a website or a path. The question
// that follows shows how it was understood, so a wrong guess is seen.

/** @typedef {{ local: true } | { domain?: string, path?: string, access?: 'read'|'write' }} Target */
/** @typedef {import('./exceptions.mjs').UserException} UserException */

/** @param {string} text @returns {string | undefined} */
function host(text) {
  // Strip a port only from a single-colon host, leaving IPv6 intact.
  const bare = text.replace(/^([^:]*):\d+$/, '$1');
  // The question shows the name that is saved: one spelling, punycode for Unicode.
  const name = canonicalRule(bare);
  return isHostSyntax(name) ? name : undefined;
}

/** Split off just the scope or kind. Spaces inside a path belong to its name.
 * @param {string} text */
const firstWord = text => text.trim().split(/\s+([\s\S]*)/, 2);

/** @param {string} text */
export function namedRule(text) {
  const [kind, rest = ''] = firstWord(text);
  return { kind, value: ['read', 'write', 'secret'].includes(kind) ? unquoted(rest) : rest };
}

/** @param {string} text */
export function scopedRule(text) {
  const [scope, rest = ''] = firstWord(text);
  return { scope, ...namedRule(rest) };
}

/** @param {ReturnType<typeof namedRule>} rule @returns {Target | undefined} */
function namedTarget({ kind, value }) {
  if (kind === 'local' && !value) return { local: true };
  if (!value) return undefined;
  if (kind === 'read' || kind === 'write') return { path: value, access: kind };
  if (kind !== 'domain') return undefined;
  const domain = host(value);
  return domain ? { domain } : undefined;
}

/** Both a domain and a path: it could be either.
 * @param {string} text @param {(path: string) => boolean} exists in the project
 * @returns {Target | undefined} undefined when it names nothing */
export function classifyTarget(text, exists) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  // The kind may be named, as with /sandbox-allow.
  const rule = namedRule(trimmed);
  if (trimmed === 'local' || ['domain', 'read', 'write'].includes(rule.kind)) return namedTarget(rule);
  if (/^https?:/i.test(trimmed)) {
    try { return { domain: canonicalRule(new URL(trimmed).hostname) }; } catch { return undefined; }
  }
  const path = unquoted(trimmed);
  if (path !== trimmed || /^[/~.]/.test(path)) return { path };
  const [head, ...below] = path.split('/');
  const domain = host(head);
  // A single word is a folder of the project sooner than a machine's name.
  const website = domain && (/[.*:]/.test(domain) || domain === 'localhost');
  if (!website) return { path };
  return below.length || exists(path) ? { domain, path } : { domain };
}

/** For an ambiguous name offer both the path and the website, even if the path is gone.
 * @param {UserException[]} exceptions @param {string} text @param {string} cwd */
export function matchingExceptions(exceptions, text, cwd) {
  return text.trim() ? matching(exceptions, classifyTarget(text, () => true), cwd) : exceptions;
}

/** The long form names an exact kind and scope, and takes back a secret file for every tool.
 * @param {UserException[]} exceptions @param {ReturnType<typeof scopedRule>} rule @param {string} cwd */
export function scopedExceptions(exceptions, rule, cwd) {
  const { scope, kind, value } = rule;
  const scoped = exceptions.filter(item => item.scope === scope && item.kind === kind);
  if (kind === 'secret') {
    // Prefer the stored name if it has since become a link to another grant.
    const file = removalPaths(value, cwd).find(path => scoped.some(item => secretParts(item.value).file === path));
    return { file, found: scoped.filter(item => secretParts(item.value).file === file) };
  }
  const found = matching(scoped, namedTarget(rule), cwd);
  // A replacement link can match two grants. Prefer the name the user gave.
  if ((kind === 'read' || kind === 'write') && found.length > 1) {
    const path = normalizeToolPath(value, cwd);
    return { found: [found.find(item => item.value === value) ?? found.find(item => normalizeToolPath(item.value, cwd) === path) ?? found[0]] };
  }
  return { found };
}

/** @param {UserException[]} exceptions @param {Target | undefined} target @param {string} cwd */
function matching(exceptions, target, cwd) {
  if (!target) return [];
  if ('local' in target) return exceptions.filter(({ kind }) => kind === 'local');
  const paths = target.path === undefined ? [] : removalPaths(target.path, cwd);
  return exceptions.filter(({ kind, value }) => {
    if (kind === 'domain') return canonicalRule(value) === target.domain;
    if (kind === 'local' || (target.access && target.access !== kind)) return false;
    if (kind === 'secret') return paths.includes(secretParts(value).file);
    return paths.includes(normalizeToolPath(value, cwd));
  });
}
