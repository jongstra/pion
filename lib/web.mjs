import { readJson } from './settings.mjs';
import { agentDirectory } from './paths.mjs';
import { getMode, openModeAllowed } from './mode.mjs';
import { reconcileSandbox, loadOrgConfig } from './profiles.mjs';
import { join } from 'node:path';
/** @param {string} domain @param {string} pattern */
export function domainMatches(domain, pattern) {
  domain = domain.toLowerCase(); pattern = pattern.toLowerCase();
  return pattern === '*' || domain === pattern || pattern.startsWith('*.') && (domain === pattern.slice(2) || domain.endsWith(pattern.slice(1)));
}
/** @param {string} cwd */
export function webPolicy(cwd) {
  let mode = getMode(cwd);
  if (mode === 'open' && !openModeAllowed(cwd)) mode = 'restricted';
  const org = loadOrgConfig();
  const project = reconcileSandbox(readJson(join(cwd, '.pi/sandbox.json'), {}), mode, org);
  const global = reconcileSandbox(readJson(join(agentDirectory(), 'sandbox.json'), {}), 'closed', org);
  return { mode, allowed: [...project.network.allowedDomains, ...global.network.allowedDomains], denied: [...project.network.deniedDomains, ...global.network.deniedDomains, ...(org.retractedDomains ?? [])] };
}
/** @param {string} url @param {{allowed:string[], denied:string[]}} policy */
export function assertWebDestination(url, policy) {
  const u = new URL(url);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || policy.denied.some(p => domainMatches(u.hostname, p)) || !policy.allowed.some(p => domainMatches(u.hostname, p))) {
    throw new Error('Pion: web destination blocked by network policy.');
  }
}
/** Bounded HTTP transport; validate every redirect before issuing it.
 * @param {string} url @param {{allowed:string[], denied:string[]}} policy @param {AbortSignal|undefined} signal
 * @param {typeof fetch} request */
export async function fetchText(url, policy, signal, request = fetch) {
  const boundedSignal = AbortSignal.any([AbortSignal.timeout(20000), ...(signal ? [signal] : [])]);
  for (let hop = 0; hop <= 5; hop++) {
    assertWebDestination(url, policy);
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
