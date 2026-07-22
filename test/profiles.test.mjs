import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { SECRET_PATTERNS } from "../lib/guard.mjs";
import { baseProfile, reconcileSandbox, resolveProfileSymlinks, strandedDomains } from "../lib/profiles.mjs";

const org = {
  restrictedDomains: ["llm.internal", "npm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};

test("org retracts a previously shipped domain via retractedDomains", () => {
  const before = { ...org, restrictedDomains: [...org.restrictedDomains, "retired.internal"] };
  const stale = reconcileSandbox(null, "restricted", before);
  stale.network.allowedDomains.push("granted.example.com");
  const after = { ...org, retractedDomains: ["retired.internal"] };
  const fixed = reconcileSandbox(stale, "restricted", after);
  assert.ok(!fixed.network.allowedDomains.includes("retired.internal"), "retired org domain must go");
  assert.ok(fixed.network.allowedDomains.includes("granted.example.com"), "user grant must stay");
  assert.ok(!baseProfile("restricted", after).network.allowedDomains.includes("retired.internal"));
});

test("strandedDomains reports stray grants pion cannot reach, ignoring known ones", () => {
  // The pi-sandbox 0.4.3 "allow for all projects" bug writes grants to
  // ~/.pi/agent/sandbox.json, which pion never reads. This flags the ones
  // that would otherwise be silently lost — but not ones already covered.
  const stray = { network: { allowedDomains: ["evil.example", "github.com", "pypi.org"] } };
  assert.deepEqual(strandedDomains(stray, ["github.com", "pypi.org", "llm.internal"]), ["evil.example"]);
  assert.deepEqual(strandedDomains(stray, []), ["evil.example", "github.com", "pypi.org"]);
  // Malformed / absent stray profile is not an error — nothing stranded.
  assert.deepEqual(strandedDomains(null, ["x"]), []);
  assert.deepEqual(strandedDomains({}, ["x"]), []);
  assert.deepEqual(strandedDomains({ network: {} }, ["x"]), []);
});

test("OS layer denies bash reads of Pion's config home (key + transcripts; reads are default-allow)", () => {
  const p = baseProfile("restricted", org);
  assert.ok(p.filesystem.denyRead.includes("~/.pion/agent"));
  // The runtime next door must stay readable (vendored context CLI, skills).
  assert.ok(!p.filesystem.denyRead.includes("~/.pion"));
});

test("OS layer denies pure credential files but keeps npm's mixed config readable", () => {
  const p = baseProfile("restricted", org);
  assert.ok(p.filesystem.denyRead.includes("~/.netrc"));
  assert.ok(p.filesystem.denyRead.includes("~/.pypirc"));
  // ~/.npmrc mixes registry CONFIG (npm must read it to resolve mirrors)
  // with auth tokens — OS-denying it would break npm installs, so it is
  // tool-layer gated only.
  assert.ok(!p.filesystem.denyRead.includes("~/.npmrc"));
});

test("every OS-layer secret deny entry is also tool-layer guarded (lists must not drift)", () => {
  const fs = baseProfile("restricted", org).filesystem;
  const isConfigProtection = (/** @type {string} */ e) =>
    e.startsWith(".pi/") || e.startsWith("~/.pi/");
  for (const entry of fs.denyRead) {
    assert.ok(SECRET_PATTERNS.includes(entry), `denyRead "${entry}" missing from SECRET_PATTERNS`);
  }
  for (const entry of fs.denyWrite.filter((e) => !isConfigProtection(e))) {
    assert.ok(SECRET_PATTERNS.includes(entry), `denyWrite "${entry}" missing from SECRET_PATTERNS`);
  }
});

test("profile allows reading the package dir (agent reads SKILL.md and runs vendored context)", () => {
  const p = baseProfile("restricted", org);
  const entry = p.filesystem.allowRead.find(
    (x) => x.startsWith("/") && existsSync(`${x}/skills`) && existsSync(`${x}/org-config.json`),
  );
  assert.ok(entry, "package root (skills + vendored tools) missing from allowRead");
});

test("closed profile has org domains only — the locked-down baseline", () => {
  const p = baseProfile("closed", org);
  assert.deepEqual(p.network.allowedDomains, ["llm.internal", "npm.internal"]);
  assert.equal(p.enabled, true);
  assert.ok(!p.network.allowedDomains.includes("duckduckgo.com"));
  assert.ok(!p.network.allowedDomains.includes("*"));
  assert.ok(p.filesystem.denyWrite.includes(".pi/sandbox.json"));
  assert.ok(p.filesystem.denyRead.includes("~/.ssh"));
});

test("restricted profile adds the curated extra domains, but not '*'", () => {
  const p = baseProfile("restricted", org);
  assert.ok(p.network.allowedDomains.includes("llm.internal"));
  assert.ok(p.network.allowedDomains.includes("duckduckgo.com"));
  assert.ok(!p.network.allowedDomains.includes("*"));
});

test("open profile is unbounded — '*' plus the curated set", () => {
  const p = baseProfile("open", org);
  assert.ok(p.network.allowedDomains.includes("*"));
  assert.ok(p.network.allowedDomains.includes("llm.internal"));
  assert.ok(p.network.allowedDomains.includes("duckduckgo.com"));
});

test("unknown / absent mode falls back to closed (fail-safe)", () => {
  assert.deepEqual(
    baseProfile(/** @type {any} */ ("bogus"), org).network.allowedDomains,
    baseProfile("closed", org).network.allowedDomains,
  );
});

test("reconcile from null equals base profile", () => {
  assert.deepEqual(reconcileSandbox(null, "restricted", org), baseProfile("restricted", org));
});

test("reconcile preserves user-granted domains but drops mode-managed ones on narrowing", () => {
  const open = reconcileSandbox(null, "open", org);
  open.network.allowedDomains.push("granted.example.com");
  const closed = reconcileSandbox(open, "closed", org);
  // a genuine user grant survives the switch to the locked-down mode…
  assert.ok(closed.network.allowedDomains.includes("granted.example.com"));
  // …but the wide-open "*" and the curated extras do not.
  assert.ok(!closed.network.allowedDomains.includes("*"));
  assert.ok(!closed.network.allowedDomains.includes("duckduckgo.com"));
});

test("reconcile never shrinks deny lists (grant-erasure defense)", () => {
  const damaged = baseProfile("restricted", org);
  damaged.filesystem.denyWrite = []; // simulates upstream grant writing denyWrite: []
  const fixed = reconcileSandbox(damaged, "restricted", org);
  assert.ok(fixed.filesystem.denyWrite.includes(".env"));
  assert.ok(fixed.filesystem.denyWrite.includes(".pi/sandbox.json"));
});

// bwrap can't mount over a symlink final component ("Can't mount tmpfs on
// /newroot/…: No such file or directory") — endemic on WSL2 where dotdirs
// like ~/.aws symlink into /mnt/c. Materialized profiles must carry the
// realpath instead; mounting there works and masks the symlink route too.
test("resolveProfileSymlinks rewrites symlinked entries to realpath (WSL2 bwrap fix)", () => {
  const home = "/home/u";
  // Fake realpath: ~/.aws is a symlink into /mnt/c; ~/.gnupg is missing
  // (throws, like realpathSync); everything else resolves to itself.
  const realpath = (/** @type {string} */ p) => {
    if (p === "/home/u/.aws") return "/mnt/c/Users/u/.aws";
    if (p === "/home/u/.gnupg") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return p;
  };
  const p = resolveProfileSymlinks(baseProfile("closed", org), { realpath, home, platform: "linux" });
  const dr = p.filesystem.denyRead;
  assert.ok(dr.includes("/mnt/c/Users/u/.aws"), "symlinked entry must become its realpath");
  assert.ok(!dr.includes("~/.aws"), "the unmountable symlink form must be gone");
  // Non-symlink entries keep the portable ~ form; missing paths pass through
  // (sandbox-runtime skips non-existent deny paths itself).
  assert.ok(dr.includes("~/.ssh"));
  assert.ok(dr.includes("~/.gnupg"));
  // Globs and project-relative entries are matched lexically downstream —
  // never resolved here.
  assert.ok(dr.includes(".env.*"));
  assert.ok(p.filesystem.denyWrite.includes("*id_rsa*"));
  assert.ok(p.filesystem.allowRead.includes("."));
  assert.ok(p.filesystem.denyWrite.includes(".pi/sandbox.json"));
  // Idempotent: resolving an already-resolved profile changes nothing, so
  // applyMode's stringify comparison stays quiescent across launches.
  assert.deepEqual(resolveProfileSymlinks(p, { realpath, home, platform: "linux" }), p);
});

test("resolveProfileSymlinks dedupes when a user grant already holds the realpath", () => {
  const home = "/home/u";
  const realpath = (/** @type {string} */ p) =>
    p === "/home/u/.aws" ? "/mnt/c/Users/u/.aws" : p;
  const existing = baseProfile("closed", org);
  existing.filesystem.denyRead.push("/mnt/c/Users/u/.aws");
  const p = resolveProfileSymlinks(existing, { realpath, home, platform: "linux" });
  assert.equal(p.filesystem.denyRead.filter((e) => e === "/mnt/c/Users/u/.aws").length, 1);
});

test("resolveProfileSymlinks is a no-op off Linux (Seatbelt has no symlink-mount failure)", () => {
  const realpath = () => "/somewhere/else";
  const base = baseProfile("closed", org);
  assert.deepEqual(resolveProfileSymlinks(base, { realpath, home: "/home/u", platform: "darwin" }), base);
});

test("reconcile preserves granted write paths and is idempotent", () => {
  const p = reconcileSandbox(null, "restricted", org);
  p.filesystem.allowWrite.push("~/granted-dir");
  const once = reconcileSandbox(p, "restricted", org);
  assert.ok(once.filesystem.allowWrite.includes("~/granted-dir"));
  assert.deepEqual(reconcileSandbox(once, "restricted", org), once);
});
