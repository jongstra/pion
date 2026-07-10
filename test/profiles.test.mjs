import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { baseProfile, reconcileSandbox } from "../lib/profiles.mjs";

const org = {
  restrictedDomains: ["llm.internal", "npm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};

test("profile allows reading the package dir (agent reads SKILL.md and runs vendored context)", () => {
  const p = baseProfile("restricted", org);
  const entry = p.filesystem.allowRead.find(
    (x) => x.startsWith("/") && existsSync(`${x}/skills`) && existsSync(`${x}/org-config.json`),
  );
  assert.ok(entry, "package root (skills + vendored tools) missing from allowRead");
});

test("restricted profile has org domains only, no DDG", () => {
  const p = baseProfile("restricted", org);
  assert.deepEqual(p.network.allowedDomains, ["llm.internal", "npm.internal"]);
  assert.equal(p.enabled, true);
  assert.ok(p.filesystem.denyWrite.includes(".pi/sandbox.json"));
  assert.ok(p.filesystem.denyWrite.includes(".env"));
  assert.ok(p.filesystem.denyRead.includes("~/.ssh"));
});

test("open profile adds DDG domains", () => {
  const p = baseProfile("open", org);
  assert.ok(p.network.allowedDomains.includes("duckduckgo.com"));
  assert.ok(p.network.allowedDomains.includes("llm.internal"));
});

test("reconcile from null equals base profile", () => {
  assert.deepEqual(reconcileSandbox(null, "restricted", org), baseProfile("restricted", org));
});

test("reconcile preserves user-granted domains across mode switch", () => {
  const open = reconcileSandbox(null, "open", org);
  open.network.allowedDomains.push("granted.example.com");
  const restricted = reconcileSandbox(open, "restricted", org);
  assert.ok(restricted.network.allowedDomains.includes("granted.example.com"));
  assert.ok(!restricted.network.allowedDomains.includes("duckduckgo.com"));
});

test("reconcile never shrinks deny lists (grant-erasure defense)", () => {
  const damaged = baseProfile("restricted", org);
  damaged.filesystem.denyWrite = []; // simulates upstream grant writing denyWrite: []
  const fixed = reconcileSandbox(damaged, "restricted", org);
  assert.ok(fixed.filesystem.denyWrite.includes(".env"));
  assert.ok(fixed.filesystem.denyWrite.includes(".pi/sandbox.json"));
});

test("reconcile preserves granted write paths and is idempotent", () => {
  const p = reconcileSandbox(null, "restricted", org);
  p.filesystem.allowWrite.push("~/granted-dir");
  const once = reconcileSandbox(p, "restricted", org);
  assert.ok(once.filesystem.allowWrite.includes("~/granted-dir"));
  assert.deepEqual(reconcileSandbox(once, "restricted", org), once);
});
