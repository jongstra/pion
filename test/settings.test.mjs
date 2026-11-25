import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, readJsonChecked, widenModelGlobs, writeJson } from "../lib/settings.mjs";

const temp = mkdtempSync(join(tmpdir(), "pion-settings-"));
after(() => rmSync(temp, { recursive: true, force: true }));
function tempSettings() {
  return join(mkdtempSync(join(temp, "case-")), ".pi", "settings.json");
}

test("settings migrations preserve malformed roots and fields without throwing", () => {
  for (const value of [null, [], "settings", 42, false,
    { packages: "npm:legacy/pi-mem" }, { packages: {} },
    { enabledModels: "local/*" }, { enabledModels: {} }]) {
    const p = tempSettings();
    writeJson(p, value);
    const before = readFileSync(p, "utf8");
    assert.equal(widenModelGlobs(p), false);
    assert.equal(readFileSync(p, "utf8"), before);
  }
});

test("readJson returns fallback for missing or corrupt file", () => {
  assert.deepEqual(readJson("/nonexistent/x.json", { a: 1 }), { a: 1 });
});

test("widenModelGlobs rewrites trailing single-star globs to globstars", () => {
  const p = tempSettings();
  writeJson(p, { theme: "dark", enabledModels: ["lmstudio/*", "your_org/*"] });
  assert.equal(widenModelGlobs(p), true);
  const s = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(s.enabledModels, ["lmstudio/**", "your_org/**"]);
  assert.equal(s.theme, "dark"); // other keys preserved
});

test("widenModelGlobs preserves :thinking suffixes and non-star entries", () => {
  const p = tempSettings();
  writeJson(p, { enabledModels: ["lmstudio/*:high", "anthropic/claude-opus-4-8", "*sonnet*"] });
  assert.equal(widenModelGlobs(p), true);
  const s = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(s.enabledModels, ["lmstudio/**:high", "anthropic/claude-opus-4-8", "*sonnet*"]);
});

test("widenModelGlobs is idempotent and a no-op on already-globstar or missing config", () => {
  const p = tempSettings();
  writeJson(p, { enabledModels: ["lmstudio/**", "your_org/**"] });
  assert.equal(widenModelGlobs(p), false);
  const q = tempSettings();
  writeJson(q, { theme: "dark" }); // no enabledModels key at all
  assert.equal(widenModelGlobs(q), false);
});

// readJson swallows a parse failure and returns its fallback, which is right
// for reading but wrong for WRITING BACK: reconcile would then treat a
// corrupt hand edit as "no file yet" and overwrite it with the base profile,
// silently discarding whatever the user had added. Callers that overwrite
// need to be able to say so first.
test("readJsonChecked separates an unparseable file from a missing one", () => {
  const p = tempSettings();
  assert.deepEqual(readJsonChecked(p), { found: false, value: null, corrupt: false }, "missing file is not corrupt");
  writeJson(p, { network: { allowedDomains: [] } });
  assert.deepEqual(readJsonChecked(p), { found: true, value: { network: { allowedDomains: [] } }, corrupt: false }, "valid JSON is not corrupt");
  writeFileSync(p, '{"network": {"allowedDomains": ["a.example",]}\n', "utf8");
  assert.deepEqual(readJsonChecked(p), { found: false, value: null, corrupt: true }, "a trailing comma is corrupt, not absent");
  assert.equal(readJson(p, null), null, "readJson still degrades to its fallback");
});

// A machine-wide policy file lets an administrator tighten every project on
// the machine. Like a project's own policy it can only tighten.
test("machine policy and project policy combine; the stricter setting always wins", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readPolicy, MACHINE_POLICY_PATH } = await import("../lib/settings.mjs");
  assert.equal(MACHINE_POLICY_PATH, "/etc/pion/policy.json");
  const dir = mkdtempSync(join(tmpdir(), "pion-machine-policy-"));
  const cwd = join(dir, "repo"), machine = join(dir, "machine.json"), user = join(dir, "user.json");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const project = (/** @type {object} */ value) => writeFileSync(join(cwd, ".pi", "policy.json"), JSON.stringify(value));
  const policy = () => readPolicy(cwd, machine, user);

  assert.deepEqual(policy(), { files: [] }, "no files, no policy");
  writeFileSync(machine, JSON.stringify({ allowOpenMode: false, secretGuard: "block" }));
  assert.deepEqual(policy(), { allowOpenMode: false, secretGuard: "block", files: [machine] });

  project({ allowOpenMode: true, secretGuard: "prompt" });
  const tightened = policy();
  assert.equal(tightened.allowOpenMode, false, "a project cannot re-allow open mode");
  assert.equal(tightened.secretGuard, "block", "a project cannot relax the secret guard");

  writeFileSync(machine, JSON.stringify({}));
  project({ allowOpenMode: false });
  assert.equal(policy().allowOpenMode, false, "a project may still tighten on its own");
  project({});
  writeFileSync(machine, JSON.stringify({ secretGuard: "prompt", allowOpenMode: true }));
  const relaxed = policy();
  assert.notEqual(relaxed.allowOpenMode, false);
  assert.notEqual(relaxed.secretGuard, "block");

  // Protecting home content is switched on by any file, and off by none.
  writeFileSync(machine, JSON.stringify({}));
  project({ protectHome: true });
  assert.equal(policy().protectHome, true, "a project can ask for it");
  writeFileSync(machine, JSON.stringify({ protectHome: true }));
  project({ protectHome: false });
  assert.equal(policy().protectHome, true, "a project cannot switch it off");
  project({});

  // The user's own file, for all their projects: the same settings, the same rule.
  writeFileSync(machine, JSON.stringify({}));
  assert.equal(policy().protectHome, undefined);
  writeFileSync(user, JSON.stringify({ protectHome: true, allowOpenMode: false, secretGuard: "block" }));
  assert.deepEqual(policy(), { protectHome: true, allowOpenMode: false, secretGuard: "block", files: [".pi/policy.json", user, machine] });
  project({ protectHome: false, allowOpenMode: true, secretGuard: "prompt" });
  assert.deepEqual({ ...policy(), files: [] }, { protectHome: true, allowOpenMode: false, secretGuard: "block", files: [] }, "a project cannot undo it");
  writeFileSync(user, "{");
  assert.throws(policy, /invalid.*user\.json/, "a malformed file of the user's own fails closed too");
  writeFileSync(user, JSON.stringify({}));
  project({});

  for (const text of ["{", "null", '{"allowOpenMode":"no"}', '{"secretGuard":"off"}', '{"protectHome":"yes"}']) {
    writeFileSync(machine, text);
    assert.throws(policy, /invalid.*machine\.json/, "a malformed machine policy fails closed");
  }
});
