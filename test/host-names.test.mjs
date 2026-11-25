// One host has several spellings: with a trailing dot, in capitals, in Unicode
// or in punycode. A deny rule must win in every one of them, in the web tools
// as in the proxy, and a question must show the one name that is saved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalHost, canonicalRule } from "../lib/address.mjs";
import { domainMatches, fetchText } from "../lib/web.mjs";
import { isHostSyntax } from "../lib/display.mjs";
import { classifyTarget } from "../lib/allow-target.mjs";
import { baseProfile, reconcileSandbox } from "../lib/profiles.mjs";

const publicHost = async () => ["93.184.216.34"];
/** @param {string} url @param {{allowed: string[], denied: string[]}} policy @param {() => Response} [respond] */
async function fetched(url, policy, respond = () => new Response("ok")) {
  /** @type {string[]} */
  const urls = [];
  const request = /** @type {typeof fetch} */ (async (target) => { urls.push(String(target)); return respond(); });
  try { await fetchText(url, policy, undefined, request, publicHost); } catch { /* refused */ }
  return urls;
}

test("a host has one canonical name: lower case, no trailing dot, punycode", () => {
  for (const [spelled, name] of [["Example.COM", "example.com"], ["example.com.", "example.com"], ["bücher.example", "xn--bcher-kva.example"],
    ["BÜCHER.example.", "xn--bcher-kva.example"], ["xn--bcher-kva.example", "xn--bcher-kva.example"], ["127.0.0.1", "127.0.0.1"], ["[::1]", "[::1]"], ["localhost.", "localhost"]]) {
    assert.equal(canonicalHost(spelled), name, spelled);
  }
  assert.equal(canonicalRule("*.Bücher.example."), "*.xn--bcher-kva.example");
  assert.equal(canonicalRule("*"), "*");
  // More dots at the end name no other host: a resolver that accepts them means the same one.
  assert.equal(canonicalHost("example.com.."), "example.com");
});

test("a deny rule wins in every spelling of the host, in the web tools", async () => {
  const policy = { allowed: ["*"], denied: ["denied.example", "*.corp.example", "bücher.example"] };
  for (const url of ["http://denied.example/", "http://DENIED.example/", "http://denied.example./", "http://a.corp.example./", "http://A.Corp.Example./",
    "http://bücher.example/", "http://xn--bcher-kva.example/", "http://xn--bcher-kva.example./", "http://BÜCHER.example./"]) {
    assert.deepEqual(await fetched(url, policy), [], `${url} must not be requested`);
  }
  assert.deepEqual(await fetched("http://denied.example../", policy), [], "two dots at the end");
  assert.equal((await fetched("http://allowed.example/", policy)).length, 1, "control: another host is fetched");
});

test("a deny rule for an address holds for every way to write that address", async () => {
  const policy = { allowed: ["*"], denied: ["::1", "[fd00::5]", "203.0.113.7", "2001:db8:0:0:0:0:0:1"] };
  for (const url of ["http://[::1]/", "http://[0:0:0:0:0:0:0:1]/", "http://[fd00::5]/", "http://[FD00:0::5]/", "http://203.0.113.7/", "http://3405803783/", "http://0xcb.0.0x71.7/", "http://[2001:db8::1]/", "http://[2001:DB8::0:1]/"]) {
    assert.deepEqual(await fetched(url, policy), [], `${url} must not be requested`);
  }
  for (const [host, rule] of [["0x7f.1", "127.0.0.1"], ["[::1]", "::1"], ["::1", "[0:0:0:0:0:0:0:1]"], ["2130706433", "127.0.0.1"]]) assert.equal(domainMatches(host, rule), true, `${host} is ${rule}`);
  // An address is never a name under a wildcard, in any spelling.
  assert.equal(domainMatches("0x7f.1", "*.1"), false);
  assert.equal(domainMatches("127.0.0.1", "127.0.0.2"), false);
  assert.equal((await fetched("http://203.0.113.8/", policy)).length, 1, "control: the next address is fetched");
});

test("a redirect to another spelling of a denied host is refused", async () => {
  let hop = 0;
  const urls = await fetched("http://ok.example/", { allowed: ["*"], denied: ["denied.example"] },
    () => hop++ ? new Response("DENIED") : new Response("", { status: 302, headers: { location: "http://denied.example./x" } }));
  assert.deepEqual(urls, ["http://ok.example/"]);
});

test("an allow rule covers its own host only, however the rule or the host is spelled", async () => {
  const policy = { allowed: ["example.com", "*.docs.example", "bücher.example"], denied: [] };
  for (const url of ["http://example.com/", "http://EXAMPLE.com./", "http://a.docs.example./", "http://xn--bcher-kva.example/"]) assert.equal((await fetched(url, policy)).length, 1, url);
  // Not wider than the host itself: no other name, no subdomain of a plain rule, no parent of a wildcard.
  for (const url of ["http://example.com.evil.example/", "http://sub.example.com/", "http://docs.example/", "http://docs.example./", "http://xexample.com/", "http://example.co/",
    "http://xn--bcher-kva.example.evil.example/", "http://bucher.example/"]) assert.deepEqual(await fetched(url, policy), [], url);
});

test("domainMatches compares canonical names; a wildcard never covers an address or the bare domain", () => {
  assert.equal(domainMatches("EVIL.com.", "evil.com"), true);
  assert.equal(domainMatches("evil.com", "EVIL.COM."), true);
  assert.equal(domainMatches("xn--bcher-kva.example", "Bücher.example"), true);
  assert.equal(domainMatches("a.evil.com.", "*.evil.com"), true);
  assert.equal(domainMatches("evil.com.", "*.evil.com"), false);
  assert.equal(domainMatches("xevil.com", "*.evil.com"), false);
  assert.equal(domainMatches("1.2.3.4", "*.3.4"), false);
  assert.equal(domainMatches("evil.com.", "*"), true);
});

test("a question is asked about the canonical name only", () => {
  for (const host of ["evil.com.", "a.b.", "localhost.", "*.evil.com."]) assert.equal(isHostSyntax(host), false, host);
  for (const host of ["evil.com", "*.evil.com", "xn--bcher-kva.example", "[::1]", "*"]) assert.equal(isHostSyntax(host), true, host);
});

test("/allow understands every spelling as the one host it names", () => {
  const none = () => false;
  assert.deepEqual(classifyTarget("https://EVIL.COM./x", none), { domain: "evil.com" });
  assert.deepEqual(classifyTarget("domain Evil.com.", none), { domain: "evil.com" });
  assert.deepEqual(classifyTarget("bücher.example", none), { domain: "xn--bcher-kva.example" });
  assert.deepEqual(classifyTarget("domain *.Bücher.example", none), { domain: "*.xn--bcher-kva.example" });
  assert.deepEqual(classifyTarget("https://bücher.example/", none), { domain: "xn--bcher-kva.example" });
  assert.deepEqual(classifyTarget("evil.com.:443", none), { domain: "evil.com" });
  // A look-alike stays what it is: its punycode shows in the question.
  assert.deepEqual(classifyTarget("pаypal.com", none), { domain: "xn--pypal-4ve.com" });
});

test("saved rules reach the proxy in canonical form, and a retraction holds in every spelling", () => {
  const org = { restrictedDomains: [], openModeExtraDomains: ["Mirror.Example."], retractedDomains: ["Bücher.example.", "gone.example"] };
  const saved = { network: { allowedDomains: ["Docs.Example.", "gone.example.", "GONE.example", "xn--bcher-kva.example", "müller.example"], deniedDomains: ["Straße.example.", "BAD.example"] } };
  const profile = reconcileSandbox(saved, "restricted", org);
  assert.deepEqual([...profile.network.deniedDomains].sort(), ["bad.example", "gone.example", "xn--bcher-kva.example", "xn--strae-oqa.example"].sort());
  assert.deepEqual([...profile.network.allowedDomains].sort(), ["docs.example", "mirror.example", "xn--mller-kva.example"].sort());
  assert.deepEqual([...baseProfile("restricted", org).network.deniedDomains].sort(), ["gone.example", "xn--bcher-kva.example"]);
  // Twice gives the same: the launcher rewrites a profile only when it changed.
  assert.deepEqual(reconcileSandbox(profile, "restricted", org), profile);
});
