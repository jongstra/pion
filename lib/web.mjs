import { effectivePolicy } from './policy.mjs';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

// Web tools run in the host process, so a wildcard allowance must not reach
// this machine, the local network or a cloud metadata service.
const NON_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) {
  NON_PUBLIC.addSubnet(String(net), Number(bits), 'ipv4');
}
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  NON_PUBLIC.addSubnet(String(net), Number(bits), 'ipv6');
}
const EMBEDDED_IPV4 = new BlockList();
EMBEDDED_IPV4.addSubnet('::ffff:0:0', 96, 'ipv6');
EMBEDDED_IPV4.addSubnet('64:ff9b::', 96, 'ipv6');

/** Whether an IP address is on the public internet. Anything else, including
 * text that is not an address, counts as not public.
 * @param {string} address */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !NON_PUBLIC.check(address, 'ipv4');
  if (family !== 6) return false;
  if (EMBEDDED_IPV4.check(address, 'ipv6')) {
    // IPv4-mapped and NAT64 addresses carry an IPv4 address in the last 32 bits.
    const groups = expandIpv6(address);
    const [hi, lo] = [groups[6], groups[7]];
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !NON_PUBLIC.check(address, 'ipv6');
}
/** @param {string} address @returns {number[]} eight 16-bit groups */
function expandIpv6(address) {
  const dotted = address.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    address = address.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const fill = address.includes('::') ? Array(8 - left.length - right.length).fill('0') : [];
  return [...left, ...fill, ...right].map(g => parseInt(g, 16));
}
/** @param {string} host @returns {Promise<string[]>} */
async function resolveHost(host) {
  try { return (await lookup(host, { all: true })).map(a => a.address); } catch { return []; }
}
/** @param {string} domain @param {string} pattern */
export function domainMatches(domain, pattern) {
  domain = domain.toLowerCase(); pattern = pattern.toLowerCase();
  // Match the sandbox proxy: wildcards cover strict subdomains, never IPs.
  return pattern === '*' || domain === pattern || pattern.startsWith('*.') &&
    !isIP(domain.replace(/^\[|\]$/g, '')) && domain.endsWith(pattern.slice(1));
}
/** @param {string} cwd */
export function webPolicy(cwd) {
  const { mode, network } = effectivePolicy(cwd);
  return { mode, allowed: network.allowedDomains, denied: network.deniedDomains };
}
/** @param {string} url @param {{allowed:string[], denied:string[]}} policy */
export function assertWebDestination(url, policy) {
  const u = new URL(url);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || policy.denied.some(p => domainMatches(u.hostname, p)) || !policy.allowed.some(p => domainMatches(u.hostname, p))) {
    throw new Error('Pion: web destination blocked by network policy.');
  }
}
/** Refuse a destination on this machine or a private network, unless the user
 * or organization allowed that host by name (not through `*`). The name is
 * resolved here and again by the request itself, so a host that changes its
 * answer in between is not caught.
 * @param {string} url @param {{allowed:string[]}} policy @param {(host: string) => Promise<string[]>} resolve */
export async function assertPublicDestination(url, policy, resolve = resolveHost) {
  const host = new URL(url).hostname;
  if (policy.allowed.some(p => p !== '*' && domainMatches(host, p))) return;
  const literal = host.replace(/^\[|\]$/g, '');
  const addresses = isIP(literal) ? [literal] : await resolve(host);
  if (!addresses.length) throw new Error(`Pion: web host ${host} could not be resolved.`);
  if (!addresses.every(isPublicAddress)) {
    throw new Error(`Pion: ${host} is a local or private address. Web tools reach it only when the host is allowed by name: /sandbox-allow domain ${host}`);
  }
}
/** Bounded HTTP transport; validate every redirect before issuing it.
 * @param {string} url @param {{allowed:string[], denied:string[]}} policy @param {AbortSignal|undefined} signal
 * @param {typeof fetch} request @param {(host: string) => Promise<string[]>} [resolve] */
export async function fetchText(url, policy, signal, request = fetch, resolve) {
  const boundedSignal = AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]);
  for (let hop = 0; hop <= 5; hop++) {
    assertWebDestination(url, policy);
    await assertPublicDestination(url, policy, resolve);
    const response = await request(url, { redirect: 'manual', signal: boundedSignal, headers: { 'User-Agent': 'Pion/0.2', Accept: 'text/html,text/plain,application/json' } });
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
