// One rule for "is this destination on the public internet", shared by the web
// tools (host process) and the sandbox proxy that carries shell traffic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addressClass, hostAnswer, hostClass, hostVerdict, isLoopbackHost, loopbackNeeds, shellHostVerdict } from "../lib/address.mjs";

/** What the proxy is told when nobody is asked. @param {string} host @param {boolean} wildcard @param {(host: string) => Promise<string[]>} [resolve] */
const proxyDecision = async (host, wildcard, resolve) => hostAnswer(host, await hostVerdict(host, wildcard, resolve));

/** @param {Record<string, string[]>} table */
const resolver = (table) => async (/** @type {string} */ host) => table[host] ?? [];

test("addressClass separates public, private and never-allowed addresses", () => {
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) {
    assert.equal(addressClass(ip), "public", ip);
  }
  for (const ip of [
    "127.0.0.1", "127.8.9.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.10", "100.64.0.1", "198.18.0.1",
    "::1", "::", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "not-an-address",
  ]) {
    assert.equal(addressClass(ip), "private", ip);
  }
  // Link-local carries cloud metadata services; nothing should ask for these.
  for (const ip of ["169.254.169.254", "169.254.0.1", "fe80::1", "fd00:ec2::254", "::ffff:169.254.169.254", "224.0.0.1", "255.255.255.255", "ff02::1"]) {
    assert.equal(addressClass(ip), "blocked", ip);
  }
});

test("hostClass reads literals in every spelling and resolves names to their worst address", async () => {
  const lookup = resolver({ "public.example": ["93.184.216.34"], "intranet.example": ["10.0.0.5"],
    "mixed.example": ["93.184.216.34", "127.0.0.1"], "meta.example": ["10.0.0.5", "169.254.169.254"] });
  for (const [host, expected] of [
    ["93.184.216.34", "public"], ["public.example", "public"],
    ["127.0.0.1", "private"], ["2130706433", "private"], ["0x7f.1", "private"], ["127.1", "private"], ["[::1]", "private"], ["::1", "private"],
    ["localhost", "private"], ["LOCALHOST", "private"], ["app.localhost", "private"], ["intranet.example", "private"], ["mixed.example", "private"],
    ["169.254.169.254", "blocked"], ["2852039166", "blocked"], ["meta.example", "blocked"],
    ["nowhere.example", "unresolved"],
  ]) {
    assert.equal(await hostClass(host, lookup), expected, host);
  }
});

test("the proxy lets a wildcard reach public hosts only", async () => {
  const lookup = resolver({ "public.example": ["93.184.216.34"], "intranet.example": ["10.0.0.5"] });
  assert.equal(await proxyDecision("public.example", true, lookup), true);
  assert.equal(await proxyDecision("93.184.216.34", true, lookup), true);
  for (const host of ["127.0.0.1", "localhost", "2130706433", "::1", "10.0.0.5", "intranet.example", "169.254.169.254", "nowhere.example"]) {
    const answer = await proxyDecision(host, true, lookup);
    assert.notEqual(answer, true, host);
    assert.equal(/** @type {{allow: boolean}} */ (answer).allow, false, host);
  }
  const local = /** @type {{reason: string}} */ (await proxyDecision("localhost", true, lookup));
  assert.match(local.reason, /sandbox-allow domain localhost/);
  const meta = /** @type {{reason: string}} */ (await proxyDecision("169.254.169.254", true, lookup));
  assert.doesNotMatch(meta.reason, /sandbox-allow/, "never-allowed addresses offer no grant");
});

test("without a wildcard the proxy refuses every host that reaches it", async () => {
  const lookup = resolver({ "public.example": ["93.184.216.34"] });
  const answer = /** @type {{allow: boolean, reason: string}} */ (await proxyDecision("public.example", false, lookup));
  assert.equal(answer.allow, false);
  assert.match(answer.reason, /not on the allow list/);
});

test("a shell command prompts for private names, not for addresses a grant cannot open", async () => {
  const lookup = resolver({ "public.example": ["93.184.216.34"], "wiki.corp.example": ["10.0.0.5"], "meta.example": ["169.254.169.254"] });
  for (const [host, named, expected] of /** @type {[string, boolean, string][]} */ ([
    ["public.example", false, "ok"], ["nowhere.example", false, "ok"],
    ["wiki.corp.example", false, "ask"], ["wiki.corp.example", true, "ok"],
    ["127.0.0.1", false, "direct"], ["localhost", false, "direct"], ["10.0.0.5", false, "direct"], ["localhost", true, "ok"],
    ["169.254.169.254", false, "blocked"], ["169.254.169.254", true, "blocked"], ["meta.example", false, "blocked"],
  ])) {
    assert.equal(await shellHostVerdict(host, named, lookup), expected, `${host} named=${named}`);
  }
});

test("loopback hosts are this machine in every spelling; private networks are not", () => {
  for (const host of ["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.8.9.1", "2130706433", "::1", "[::1]", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ["10.0.0.5", "192.168.1.1", "example.com", "localhost.example.com", "169.254.169.254", "0.0.0.0"]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

// What a shell command that names this machine needs before it may run.
test("a command that names this machine: macOS needs local ports, Linux needs nothing", () => {
  assert.equal(loopbackNeeds("darwin"), "local-ports");
  // The Linux sandbox has its own loopback: only servers the command started itself.
  assert.equal(loopbackNeeds("linux"), "nothing");
  // Anywhere else, the ordinary domain rule decides.
  assert.equal(loopbackNeeds("freebsd"), "domain-rule");
});

// The proxy puts every host that no rule covers to Pion. The answer is to let
// it through, to ask the user, or to refuse.
test("a host no rule covers is allowed, put to the user, or refused", async () => {
  const lookup = resolver({ "public.example": ["93.184.216.34"], "intranet.example": ["10.0.0.5"], "meta.example": ["169.254.169.254"] });
  // Open mode: public hosts pass, private ones are the user's call.
  assert.equal(await hostVerdict("public.example", true, lookup), "allow");
  assert.equal(await hostVerdict("intranet.example", true, lookup), "ask-private");
  assert.equal(await hostVerdict("10.0.0.5", true, lookup), "ask-private");
  assert.equal(await hostVerdict("meta.example", true, lookup), "blocked");
  assert.equal(await hostVerdict("nowhere.example", true, lookup), "unresolved");
  // Without the wildcard every host is the user's call, and no name is looked up.
  const never = async () => { throw new Error("no lookup expected"); };
  assert.equal(await hostVerdict("public.example", false, never), "ask");
  assert.equal(await hostVerdict("intranet.example", false, never), "ask");
  // Link-local and metadata addresses are never the user's call.
  assert.equal(await hostVerdict("169.254.169.254", false, never), "blocked");
  assert.equal(await hostVerdict("169.254.169.254", true, lookup), "blocked");
});

// IPv6 has more ways to carry an IPv4 address than the mapped form, and older
// ranges for private use. Where a network delivers them, they lead to the same
// local places; none of them is the public internet.
test("IPv6 forms that carry or stand for a local address are not public", async () => {
  for (const [ip, expected] of /** @type {const} */ ([
    ["::127.0.0.1", "private"], ["::7f00:1", "private"], ["::10.0.0.5", "private"], ["::169.254.169.254", "blocked"],
    ["2002:7f00:1::", "private"], ["2002:a9fe:a9fe::1", "blocked"], ["2002:c0a8:101::1", "private"],
    ["::ffff:0:127.0.0.1", "private"], ["::ffff:0:a9fe:a9fe", "blocked"],
    ["64:ff9b:1::7f00:1", "private"], ["64:ff9b:1:abcd::1", "private"],
    ["fec0::1", "private"], ["feff::1", "private"],
  ])) {
    assert.equal(addressClass(ip), expected, ip);
    assert.notEqual(await hostVerdict(`[${ip}]`, true), "allow", ip);
    assert.notEqual(await hostVerdict("named.test", true, resolver({ "named.test": [ip] })), "allow", `a name that resolves to ${ip}`);
  }
  // The same forms around a public address stay public, and so does ordinary IPv6.
  for (const ip of ["::8.8.8.8", "2002:808:808::1", "::ffff:0:8.8.8.8", "2001:db8::1", "2606:4700:4700::1111", "2001::1"]) assert.equal(addressClass(ip), "public", ip);
});

test("the metadata addresses of other clouds can never be allowed", async () => {
  for (const ip of ["100.100.100.200", "192.0.0.192", "168.63.129.16", "fd20:ce::254", "fd00:ec2::254", "169.254.169.254", "::ffff:100.100.100.200", "64:ff9b::c000:c0"]) {
    assert.equal(addressClass(ip), "blocked", ip);
    assert.equal(await hostVerdict(ip.includes(":") ? `[${ip}]` : ip, false), "blocked", `${ip} without a wildcard`);
    assert.equal(await shellHostVerdict(ip.includes(":") ? `[${ip}]` : ip, true), "blocked", `${ip} under a rule that names it`);
  }
  assert.equal(await hostVerdict("metadata.test", true, resolver({ "metadata.test": ["100.100.100.200"] })), "blocked");
  // Their neighbours are ordinary private or public addresses.
  assert.equal(addressClass("100.100.100.201"), "private");
  assert.equal(addressClass("192.0.0.191"), "private");
  assert.equal(addressClass("168.63.129.17"), "public");
});
