import { canonicalRule } from './address.mjs';
import { isHostSyntax } from './display.mjs';
import { secretParts } from './exceptions.mjs';
import { normalizeToolPath, removalPaths } from './paths.mjs';
import { unquoted } from './project-folders.mjs';

// What the user means by `/allow <target>`: a website or a path. The question
// that follows shows how it was understood, so a wrong guess is seen.

/** @typedef {{ local: true } | { domain?: string, path?: string, access?: 'read'|'write' }} Target */

/** @param {string} text @returns {string | undefined} */
function host(text) {
  // Strip a port only from a single-colon host, leaving IPv6 intact.
  const bare = text.replace(/^([^:]*):\d+$/, '$1');
  // The question shows the name that is saved: one spelling, punycode for Unicode.
  const name = canonicalRule(bare);
  return isHostSyntax(name) ? name : undefined;
}

/** Both a domain and a path: it could be either.
 * @param {string} text @param {(path: string) => boolean} exists in the project
 * @returns {Target | undefined} undefined when it names nothing */
export function classifyTarget(text, exists) {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'local') return { local: true };
  // The kind may be named, as with /sandbox-allow.
  const named = /^(domain|read|write)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (named) {
    const [, kind, rest] = named;
    if (!rest) return undefined;
    if (kind !== 'domain') return { path: unquoted(rest), access: kind === 'read' ? 'read' : 'write' };
    const domain = host(rest);
    return domain ? { domain } : undefined;
  }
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

/** A revoked path may be gone. For an ambiguous name offer both the path and the website.
 * @param {import('./exceptions.mjs').UserException[]} exceptions @param {string} text @param {string} cwd */
export function matchingExceptions(exceptions, text, cwd) {
  if (!text.trim()) return exceptions;
  const target = classifyTarget(text, () => true);
  if (!target) return [];
  if ('local' in target) return exceptions.filter(({ kind }) => kind === 'local');
  const paths = target.path === undefined ? [] : removalPaths(target.path, cwd);
  return exceptions.filter(({ kind, value }) => {
    if (kind === 'domain') return canonicalRule(value) === target.domain;
    if (kind === 'local' || (target.access && target.access !== kind)) return false;
    const path = kind === 'secret' ? secretParts(value).file : value;
    return paths.includes(normalizeToolPath(path, cwd));
  });
}
