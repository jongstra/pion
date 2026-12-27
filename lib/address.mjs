import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { domainToASCII } from 'node:url';

/** The one name of a host among its spellings: lower case, without the dot DNS
 * allows at the end (nor several), and in punycode. Rules and hosts are compared in this
 * form, so a deny rule cannot be passed with another spelling of its host.
 * A text that is no host name stays as it is, in lower case.
 * @param {string} host */
export function canonicalHost(host) {
  const lower = host.toLowerCase().replace(/\.+$/, '');
  // Plain ASCII needs no conversion, and must not be read as an address here.
  return /^[\x00-\x7f]*$/.test(lower) ? lower : domainToASCII(lower).replace(/\.+$/, '') || lower;
}
/** A rule in the same form; the `*.` of a wildcard rule stays. @param {string} rule */
export function canonicalRule(rule) {
  return rule.startsWith('*.') ? `*.${canonicalHost(rule.slice(2))}` : canonicalHost(rule);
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
// One rule for "may a wildcard allowance reach this destination", shared by
// the web tools (host process) and the proxy that carries shell traffic.
//   public  — the internet: a wildcard covers it
//   private — this machine or a private network: only when allowed by name
//   blocked — link-local (cloud metadata), multicast, broadcast: never

/** @param {[string, number][]} v4 @param {[string, number][]} v6 */
function blockList(v4, v6) {
  const list = new BlockList();
  for (const [net, bits] of v4) list.addSubnet(net, bits, 'ipv4');
  for (const [net, bits] of v6) list.addSubnet(net, bits, 'ipv6');
  return list;
}
// Cloud metadata services outside the link-local range count as blocked too:
// Alibaba (100.100.100.200), Oracle (192.0.0.192), Azure's platform address
// (168.63.129.16), and the IPv6 ones of AWS and Google.
const BLOCKED = blockList(
  [['169.254.0.0', 16], ['224.0.0.0', 4], ['255.255.255.255', 32], ['100.100.100.200', 32], ['192.0.0.192', 32], ['168.63.129.16', 32]],
  [['fe80::', 10], ['ff00::', 8], ['fd00:ec2::254', 128], ['fd20:ce::254', 128]]);
const PRIVATE = blockList(
  [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['240.0.0.0', 4]],
  // fec0::/10 is the old site-local range; 64:ff9b:1::/48 is NAT64 for local use.
  [['::', 127], ['fc00::', 7], ['fec0::', 10], ['64:ff9b:1::', 48]]);
// IPv4-mapped and NAT64 addresses are delivered to the IPv4 address they carry.
const CARRIES_IPV4 = blockList([], [['::ffff:0:0', 96], ['64:ff9b::', 96]]);
// So are, where a network still routes them, IPv4-compatible (::a.b.c.d) and
// IPv4-translated (::ffff:0:a.b.c.d) addresses, and 6to4 (2002:AABB:CCDD::/48),
// which carries its IPv4 address in the second and third group.
const CARRIES_IPV4_OLD = blockList([], [['::', 96], ['::ffff:0:0:0', 96]]);
const SIX_TO_FOUR = blockList([], [['2002::', 16]]);
const dotted = (/** @type {number} */ hi, /** @type {number} */ lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
/** The IPv4 address an IPv6 address carries, if it is one of those forms. `::` and `::1` are themselves.
 * @param {string} address IPv6 @returns {string | undefined} */
function carriedIPv4(address) {
  const groups = ipv6Groups(address);
  if (SIX_TO_FOUR.check(address, 'ipv6')) return dotted(groups[1], groups[2]);
  if (CARRIES_IPV4.check(address, 'ipv6')) return dotted(groups[6], groups[7]);
  // The first two addresses of ::/96 are "unspecified" and loopback, not carriers.
  if (CARRIES_IPV4_OLD.check(address, 'ipv6') && !(groups.slice(0, 7).every(group => group === 0) && groups[7] < 2)) return dotted(groups[6], groups[7]);
  return undefined;
}

/** @param {string} address @returns {'public'|'private'|'blocked'} text that is not an address counts as private */
export function addressClass(address) {
  const family = isIP(address);
  if (!family) return 'private';
  const carried = family === 6 ? carriedIPv4(address) : undefined;
  if (carried) return addressClass(carried);
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return BLOCKED.check(address, type) ? 'blocked' : PRIVATE.check(address, type) ? 'private' : 'public';
}
/** @param {string} address @returns {number[]} eight 16-bit groups */
function ipv6Groups(address) {
  const dotted = address.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    address = address.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const fill = address.includes('::') ? Array(8 - left.length - right.length).fill('0') : [];
  return [...left, ...fill, ...right].map(group => parseInt(group, 16));
}

/** The IP literal a host spells, in canonical form (`2130706433` and `127.1`
 * are 127.0.0.1), or undefined for a name.
 * @param {string} host */
export function ipLiteral(host) {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return bare;
  try {
    const canonical = new URL(`http://${host}`).hostname;
    return isIP(canonical) ? canonical : undefined;
  } catch { return undefined; }
}
const LOOPBACK = blockList([['127.0.0.0', 8]], [['::1', 128]]);
/** Whether a host is this machine's loopback: `localhost`, a name under it, or
 * a loopback address in any spelling. Decided without a DNS lookup.
 * @param {string} host */
export function isLoopbackHost(host) {
  const literal = ipLiteral(host);
  if (!literal) return /(^|\.)localhost\.?$/i.test(host);
  const family = isIP(literal);
  if (family === 6 && CARRIES_IPV4.check(literal, 'ipv6')) {
    const [hi, lo] = ipv6Groups(literal).slice(6);
    return LOOPBACK.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return LOOPBACK.check(literal, family === 4 ? 'ipv4' : 'ipv6');
}
/** What a shell command that names this machine needs before it may run.
 * macOS refuses direct local connections until the user grants local ports.
 * The Linux sandbox has its own loopback: such a command reaches only servers
 * it started itself, so there is nothing to ask or refuse. Elsewhere the
 * ordinary domain rule decides.
 * @param {NodeJS.Platform} platform @returns {'local-ports'|'nothing'|'domain-rule'} */
export function loopbackNeeds(platform) {
  return platform === 'darwin' ? 'local-ports' : platform === 'linux' ? 'nothing' : 'domain-rule';
}
/** @param {string} host @returns {Promise<string[]>} */
async function resolveHost(host) {
  try { return (await lookup(host, { all: true })).map(entry => entry.address); } catch { return []; }
}
/** Resolve once for a host-side connection. A cancelled lookup can never
 * resume a request, even on platforms where getaddrinfo keeps running.
 * @param {string} host @param {(name: string) => Promise<string[]>} [resolve] @param {AbortSignal} [signal] */
export async function resolvedAddresses(host, resolve = resolveHost, signal) {
  signal?.throwIfAborted();
  const literal = ipLiteral(host);
  if (literal) return [literal];
  const pending = resolve(canonicalHost(host));
  if (!signal) return pending;
  return new Promise((accept, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pending.then(accept, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Reject mixed answers as a whole. A deny on an IPv4 address also
 * covers an IPv6 address carrying it.
 * @param {string[]} addresses @param {string[]} denied */
export function addressVerdict(addresses, denied) {
  if (!addresses.length || addresses.some(ip => !isIP(ip) || !/^[0-9a-f:.]+$/i.test(ip))) return 'unresolved';
  for (const ip of addresses) {
    const inner = isIP(ip) === 6 && carriedIPv4(ip);
    if (denied.some(rule => domainMatches(ip, rule) || inner && domainMatches(inner, rule))) return 'denied';
  }
  const classes = addresses.map(addressClass);
  return classes.includes('blocked') ? 'blocked' : classes.includes('private') ? 'private' : 'public';
}

/** Classify a host by its literal address, or by the worst address its name
 * resolves to. The name is resolved here, not pinned for a later connection.
 * @param {string} host @param {(host: string) => Promise<string[]>} [resolve]
 * @returns {Promise<'public'|'private'|'blocked'|'unresolved'>} */
export async function hostClass(host, resolve = resolveHost) {
  const literal = ipLiteral(host);
  if (literal) return addressClass(literal);
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return 'private';
  const classes = (await resolve(name)).map(addressClass);
  if (!classes.length) return 'unresolved';
  return classes.includes('blocked') ? 'blocked' : classes.includes('private') ? 'private' : 'public';
}

/** What to do about a host a shell command names. Shell traffic to a literal
 * local address or `localhost` bypasses the proxy and the OS sandbox refuses
 * it whatever is granted, so a prompt there would promise something a grant
 * cannot deliver ('direct'). A name on a private network goes through the
 * proxy, where a grant does help ('ask').
 * @param {string} host @param {boolean} named whether a rule other than `*` covers the host
 * @param {(host: string) => Promise<string[]>} [resolve]
 * @returns {Promise<'ok'|'ask'|'direct'|'blocked'>} */
export async function shellHostVerdict(host, named, resolve) {
  const literal = ipLiteral(host);
  if (named) return literal && addressClass(literal) === 'blocked' ? 'blocked' : 'ok';
  const reach = await hostClass(host, resolve);
  if (reach === 'blocked') return 'blocked';
  if (reach !== 'private') return 'ok';
  return literal || /(^|\.)localhost\.?$/i.test(host) ? 'direct' : 'ask';
}

/** What to do about a host that no named rule covers. Open mode's wildcard
 * lets public hosts through. Every other host is the user's call, except
 * link-local and metadata addresses and, under the wildcard, names that do not
 * resolve. Without the wildcard no name is looked up.
 * @param {string} host @param {boolean} wildcard @param {(host: string) => Promise<string[]>} [resolve]
 * @returns {Promise<'allow'|'ask'|'ask-private'|'blocked'|'unresolved'>} */
export async function hostVerdict(host, wildcard, resolve) {
  const literal = ipLiteral(host);
  if (literal && addressClass(literal) === 'blocked') return 'blocked';
  if (!wildcard) return 'ask';
  const reach = await hostClass(host, resolve);
  return reach === 'public' ? 'allow' : reach === 'private' ? 'ask-private' : reach;
}

/** The proxy's answer for a verdict when nobody is asked: only "allow" passes.
 * @param {string} host @param {Awaited<ReturnType<typeof hostVerdict>>} verdict
 * @returns {true | {allow: false, reason: string}} */
export function hostAnswer(host, verdict) {
  if (verdict === 'allow') return true;
  return { allow: false, reason: verdict === 'ask' ? 'host is not on the allow list'
    : verdict === 'ask-private' ? `${host} is a local or private address; the user can allow it with /sandbox-allow domain ${host}`
    : verdict === 'blocked' ? 'link-local and metadata addresses cannot be allowed' : 'host could not be resolved' };
}
