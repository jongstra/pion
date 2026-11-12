import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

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
const BLOCKED = blockList(
  [['169.254.0.0', 16], ['224.0.0.0', 4], ['255.255.255.255', 32]],
  [['fe80::', 10], ['ff00::', 8], ['fd00:ec2::254', 128]]);
const PRIVATE = blockList(
  [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['240.0.0.0', 4]],
  [['::', 127], ['fc00::', 7]]);
// IPv4-mapped and NAT64 addresses are delivered to the IPv4 address they carry.
const CARRIES_IPV4 = blockList([], [['::ffff:0:0', 96], ['64:ff9b::', 96]]);

/** @param {string} address @returns {'public'|'private'|'blocked'} text that is not an address counts as private */
export function addressClass(address) {
  const family = isIP(address);
  if (!family) return 'private';
  if (family === 6 && CARRIES_IPV4.check(address, 'ipv6')) {
    const [hi, lo] = ipv6Groups(address).slice(6);
    return addressClass(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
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
export async function resolveHost(host) {
  try { return (await lookup(host, { all: true })).map(entry => entry.address); } catch { return []; }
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
