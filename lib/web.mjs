import { effectivePolicy } from './policy.mjs';
import { allowedDomains } from './sandbox-policy.mjs';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostClass, ipLiteral, addressClass, canonicalHost, canonicalRule } from './address.mjs';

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
/** @param {string} domain @param {string} pattern */
export function domainMatches(domain, pattern) {
  // Every spelling of a host is that host: `Example.com.` and punycode for
  // Unicode. The proxy reads names the same way.
  domain = comparable(domain); pattern = pattern.startsWith('*.') ? canonicalRule(pattern) : comparable(pattern);
  // Match the sandbox proxy: wildcards cover strict subdomains, never IPs.
  return pattern === '*' || domain === pattern || pattern.startsWith('*.') && !isIP(domain) && domain.endsWith(pattern.slice(1));
}
/** A name in its canonical form; an address in the one way to write it,
 * without brackets: `[0:0:0:0:0:0:0:1]` and `::1`, `0x7f.1` and `127.0.0.1`.
 * @param {string} host */
function comparable(host) {
  const name = canonicalHost(host), bare = name.replace(/^\[|\]$/g, '');
  if (isIP(bare) === 6) return new URL(`http://[${bare}]`).hostname.slice(1, -1);
  return ipLiteral(name) ?? name;
}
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
}
/** Open mode's wildcard reaches public hosts only. A local or private host
 * needs a rule that names it; link-local and metadata addresses are refused
 * even then. The name is resolved here and again by the request itself, so a
 * host that changes its answer in between is not caught.
 * @param {string} url @param {{allowed:string[]}} policy @param {(host: string) => Promise<string[]>} [resolve] */
async function assertPublicDestination(url, policy, resolve) {
  const host = new URL(url).hostname;
  const literal = ipLiteral(host);
  const named = policy.allowed.some(p => p !== '*' && domainMatches(host, p));
  const reach = named && literal ? addressClass(literal) : await hostClass(host, resolve);
  if (reach === 'blocked') throw new WebRefusal(`Pion: ${host} is a link-local or metadata address, which cannot be allowed.`, host);
  if (named) return;
  if (reach === 'unresolved') throw new WebRefusal(`Pion: web host ${host} could not be resolved.`, host);
  if (reach === 'private') throw new LocalDestinationError(host);
}
/** Bounded HTTP transport; validate every redirect before issuing it.
 * @param {string} url @param {{allowed:string[], denied:string[]}} policy @param {AbortSignal|undefined} signal
 * @param {typeof fetch} request @param {(host: string) => Promise<string[]>} [resolve] */
export async function fetchText(url, policy, signal, request = fetch, resolve) {
  const boundedSignal = AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]);
  for (let hop = 0; hop <= 5; hop++) {
    assertWebDestination(url, policy);
    await assertPublicDestination(url, policy, resolve);
    const response = await request(url, { redirect: 'manual', signal: boundedSignal, headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/json' } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('Pion: redirect without destination.');
      url = new URL(location, url).href;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Pion: web request failed (${response.status}).`); }
    if (!response.body) return '';
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let text = '', bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        const remaining = 512000 - bytes;
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytes += value.length;
        if (bytes >= 512000) return text + decoder.decode() + '\n[Response truncated]';
      }
    } finally { await reader.cancel(); }
  }
  throw new Error('Pion: too many web redirects.');
}
/** @param {string} html */
export function plainText(html) { return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }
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
