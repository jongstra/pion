import { isHostSyntax } from './display.mjs';
import { unquoted } from './project-folders.mjs';

// What the user means by `/allow <target>`: a website or a path. The question
// that follows shows how it was understood, so a wrong guess is seen.

/** @typedef {{ local: true } | { domain?: string, path?: string, access?: 'read'|'write' }} Target */

/** @param {string} text @returns {string | undefined} */
function host(text) {
  const bare = /^\[.*\]$/.test(text) || !/:\d+$/.test(text) || (text.match(/:/g) ?? []).length > 1 ? text : text.replace(/:\d+$/, '');
  return isHostSyntax(bare) ? bare.toLowerCase() : undefined;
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
    try { return { domain: new URL(trimmed).hostname.toLowerCase() }; } catch { return undefined; }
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
