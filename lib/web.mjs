import { effectivePolicy } from './policy.mjs';
import { textPrefix } from './display.mjs';
import { WEB_TRUNCATED } from './tool-notices.mjs';
import { allowedDomains } from './sandbox-policy.mjs';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { canonicalHost, domainMatches, isLoopbackHost, resolvedAddresses, addressVerdict } from './address.mjs';

/** How the web tools name themselves: Pion and its version, nothing about the user or machine. */
const USER_AGENT = `Pion/${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}`;

/** A request Pion did not make because the rules forbid its destination. It
 * carries the host and nothing else of the address: a path or a query may
 * hold what the agent wanted to send. */
export class WebRefusal extends Error {
  /** @param {string} message @param {string} host empty when the address names none */
  constructor(message, host) {
    super(message);
    this.host = host;
  }
}
/** The host of a refused request, for the audit log; undefined for any other failure. @param {unknown} error */
export const refusedWebHost = error => error instanceof WebRefusal ? error.host : undefined;

/** A destination on this machine or a private network that no named rule covers. The user may allow it. */
export class LocalDestinationError extends WebRefusal {
  /** @param {string} host */
  constructor(host) {
    super(`Pion: ${host} is a local or private address. Web tools reach it only when the host is allowed by name: /sandbox-allow domain ${host}`, host);
  }
}
export { domainMatches } from './address.mjs';
/** Session exceptions count for web tools as they do for the shell; closed mode suspends them.
 * @param {string} cwd @param {string[]} [sessionDomains] */
export function webPolicy(cwd, sessionDomains = []) {
  const config = effectivePolicy(cwd);
  return { mode: config.mode, allowed: allowedDomains(config, { domains: sessionDomains }), denied: config.network.deniedDomains };
}
/** @param {string} url @param {{allowed:string[], denied:string[]}} policy */
function assertWebDestination(url, policy) {
  /** @type {URL} */ let u;
  try { u = new URL(url); } catch { throw new WebRefusal('Pion: this is not a web address.', ''); }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || policy.denied.some(p => domainMatches(u.hostname, p)) || !policy.allowed.some(p => domainMatches(u.hostname, p))) {
    throw new WebRefusal('Pion: web destination blocked by network policy.', ['https:', 'http:'].includes(u.protocol) ? u.hostname : '');
  }
  return u.hostname;
}
// Use a fresh dispatcher per hop. Only socket lookup is replaced: the
// original URL still controls the Host header, TLS server name and certificate.
/** @param {string} host @param {string[]} addresses @returns {import('node:net').LookupFunction} */
function pinned(host, addresses) {
  const list = addresses.map(address => ({ address, family: isIP(address) }));
  return (name, options, done) => {
    if (canonicalHost(name) !== canonicalHost(host)) return done(new Error('Unexpected web host.'), '');
    if (options.all) done(null, list);
    else done(null, list[0].address, list[0].family);
  };
}

const MAX_RESPONSE_BYTES = 512_000;
const MAX_PAGE_CHARS = 50_000;

/** @typedef {{allowed: string[], denied: string[]}} WebPolicy */
/** Bounded HTTP transport. Check before DNS and again immediately before
 * connecting, including after a same-host redirect.
 * @param {string} url @param {WebPolicy | (() => WebPolicy)} policy @param {AbortSignal|undefined} signal
 * @param {typeof fetch} [request] @param {(host: string) => Promise<string[]>} [resolve] */
export async function fetchText(url, policy, signal, request, resolve) {
  const current = typeof policy === 'function' ? policy : () => policy;
  const bounded = AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]);
  for (let hop = 0; hop <= 5; hop++) {
    bounded.throwIfAborted();
    const before = current();
    const host = assertWebDestination(url, before);
    const named = (/** @type {WebPolicy} */ rules) => rules.allowed.some(p => p !== '*' && domainMatches(host, p));
    if (isLoopbackHost(host) && !named(before)) throw new LocalDestinationError(host);
    const addresses = await resolvedAddresses(host, resolve, bounded);
    const { Agent, fetch: send } = await import('undici');
    bounded.throwIfAborted();
    const rules = current();
    assertWebDestination(url, rules);
    const reach = addressVerdict(addresses, rules.denied);
    if (reach === 'denied') throw new WebRefusal('Pion: web address blocked by network policy.', host);
    if (reach === 'blocked') throw new WebRefusal(`Pion: ${host} is a link-local or metadata address, which cannot be allowed.`, host);
    if (reach === 'unresolved') throw new WebRefusal(`Pion: web host ${host} could not be resolved.`, host);
    if ((reach === 'private' || isLoopbackHost(host)) && !named(rules)) throw new LocalDestinationError(host);
    const dispatcher = new Agent({ connect: { lookup: pinned(host, addresses) } });
    try {
      const options = { dispatcher, redirect: /** @type {const} */ ('manual'), signal: bounded,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/json' } };
      const response = await (request ?? send)(url, options);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new Error('Pion: redirect without destination.');
        url = new URL(location, url).href;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Pion: web request failed (${response.status}).`); }
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
      if (!response.body) return { text: '', truncated: false, mediaType };
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let text = '', bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return { text: text + decoder.decode(), truncated: false, mediaType };
          const remaining = MAX_RESPONSE_BYTES - bytes;
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
          // Exactly at the limit, look for EOF. On overflow leave any
          // incomplete UTF-8 sequence in the decoder.
          if (value.length > remaining) return { text, truncated: true, mediaType };
          bytes += value.length;
        }
      } finally { await reader.cancel(); }
    } finally { await dispatcher.destroy(); }
  }
  throw new Error('Pion: too many web redirects.');
}
/** @param {string} html */
export function plainText(html) {
  // Stop a malformed tag at the next '<'. A page full of comparisons
  // must not scan the remaining suffix again for each one.
  return html.replace(/<(script|style)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<\/?[a-z!?][^<>]*>/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** Extract before adding the notice. Stripping tags can shrink a partial
 * page to a few words, or remove a notice inside an unfinished script.
 * @param {{text:string, truncated:boolean, mediaType?:string}} page @param {boolean} [search] */
export function webExcerpt(page, search = false) {
  // Keep the historical HTML fallback for unlabelled pages. Running the
  // tag stripper on code or JSON can silently remove comparisons and types.
  const html = !page.mediaType || page.mediaType === 'text/html' || page.mediaType === 'application/xhtml+xml';
  const body = search ? searchResults(page.text) : html ? plainText(page.text) : page.text;
  if (!page.truncated && (search || body.length <= MAX_PAGE_CHARS)) return { text: body, truncated: false };
  const excerpt = search ? body : textPrefix(body, MAX_PAGE_CHARS - WEB_TRUNCATED.length - 1);
  return { text: (excerpt ? excerpt + '\n' : '') + WEB_TRUNCATED, truncated: true };
}
/** Keep search links usable without loading another unsandboxed extension. @param {string} html */
export function searchResults(html) {
  const results = [];
  for (const match of html.matchAll(/<a\b[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let url = match[1].replace(/&amp;/g, '&');
    try {
      const parsed = new URL(url, 'https://duckduckgo.com');
      url = parsed.searchParams.get('uddg') ?? parsed.href;
      if (!['http:', 'https:'].includes(new URL(url).protocol)) continue;
    } catch { continue; }
    results.push(`${plainText(match[2])}\n${url}`);
    if (results.length === 8) break;
  }
  return results.join('\n\n') || 'No search results returned. Try a different query.';
}
