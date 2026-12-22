import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { refreshNotes, refreshRequestSettings, readJson, readJsonChecked, updateJson, widenModelGlobs, writeJson } from "../lib/settings.mjs";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";
import { SETTINGS_DEFAULTS } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-defaults.js";

const TEMPLATE = join(import.meta.dirname, "..", "templates", "agent", "settings.json");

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

// Someone who keeps their settings in a dotfiles folder has a link here.
test("changing settings.json at a start writes through a link instead of replacing it", () => {
  const real = tempSettings(), link = tempSettings();
  writeJson(real, { enabledModels: ["lmstudio/*"] });
  mkdirSync(dirname(link));
  symlinkSync(real, link);
  assert.equal(widenModelGlobs(link), true);
  assert.ok(refreshRequestSettings(link, TEMPLATE).added.length);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(readJson(real, {}).enabledModels, ["lmstudio/**"]);
  assert.ok(readJson(real, {}).httpIdleTimeoutMs);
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

// pi alone waits five minutes for a silent model server and then sends the
// prompt again, three times. Pion's template says three hours and two retries
// after a pause, but it is only copied when there is no settings file.
const PIONS = { httpIdleTimeoutMs: 10800000, retry: { enabled: true, maxRetries: 2, baseDelayMs: 20000, provider: { timeoutMs: 10800000, maxRetries: 0 } } };

test("the template has Pion's request settings and their mark, and they differ from what pi does by itself", () => {
  const template = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  assert.deepEqual({ httpIdleTimeoutMs: template.httpIdleTimeoutMs, retry: template.retry }, PIONS);
  assert.equal(template._pionRequestDefaults, 2, "raise the mark when the values above change");
  // What the doctor and the docs say of pi: a pin bump that changes these fails here.
  assert.equal(DEFAULT_HTTP_IDLE_TIMEOUT_MS, 300000);
  assert.deepEqual([SETTINGS_DEFAULTS.retry.maxRetries, SETTINGS_DEFAULTS.retry.baseDelayMs], [3, 2000]);
});

test("a settings file without the request settings gets them, and keeps everything else", () => {
  const p = tempSettings();
  writeJson(p, { defaultProvider: "org", enabledModels: ["org/**"], theme: "dark" });
  assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: ["httpIdleTimeoutMs", "retry"], replaced: [] });
  assert.deepEqual(readJson(p, null), { defaultProvider: "org", enabledModels: ["org/**"], theme: "dark", ...PIONS, _pionRequestDefaults: 2 });
  const before = readFileSync(p, "utf8");
  assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: [], replaced: [] }, "nothing the second time");
  assert.equal(readFileSync(p, "utf8"), before, "and the file is not written again");
});

test("a file that was not given Pion's present values gets them once, whatever it said, and what it said is reported", () => {
  // Pion's first defaults, with what pi's settings menu wrote out beside them.
  const p = tempSettings();
  writeJson(p, { theme: "dark", httpIdleTimeoutMs: 3600000,
    retry: { enabled: true, maxRetries: 0, baseDelayMs: 2000, provider: { timeoutMs: 3600000, maxRetries: 0, maxRetryDelayMs: 60000 } } });
  const done = refreshRequestSettings(p, TEMPLATE);
  assert.deepEqual(done, { added: [], replaced: [
    { name: "httpIdleTimeoutMs", was: 3600000 }, { name: "retry.maxRetries", was: 0 },
    { name: "retry.baseDelayMs", was: 2000 }, { name: "retry.provider.timeoutMs", was: 3600000 }] });
  assert.deepEqual(readJson(p, null), { theme: "dark", httpIdleTimeoutMs: 10800000,
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 20000, provider: { timeoutMs: 10800000, maxRetries: 0, maxRetryDelayMs: 60000 } },
    _pionRequestDefaults: 2 }, "a setting the template does not name stays");
  assert.deepEqual(refreshNotes(done), [
    "replaced: httpIdleTimeoutMs (was 3600000), retry.maxRetries (was 0), retry.baseDelayMs (was 2000), retry.provider.timeoutMs (was 3600000)",
    "this happens once: set other values afterwards and they stay"]);
  // A short limit from pi's settings menu, and a retry that is no object.
  const q = tempSettings();
  writeJson(q, { httpIdleTimeoutMs: "disabled", retry: false });
  assert.deepEqual(refreshRequestSettings(q, TEMPLATE).replaced, [{ name: "httpIdleTimeoutMs", was: "disabled" }, { name: "retry", was: false }]);
  assert.deepEqual(readJson(q, null), { ...PIONS, _pionRequestDefaults: 2 });
});

test("after that a user's own values stay, and only what is missing comes back", () => {
  const p = tempSettings();
  writeJson(p, { httpIdleTimeoutMs: 3600000 });
  refreshRequestSettings(p, TEMPLATE);
  // The user wants other values after all.
  const mine = { httpIdleTimeoutMs: 30000, retry: { enabled: false, maxRetries: 5, baseDelayMs: 1, provider: { timeoutMs: 1000, maxRetries: 2 } }, _pionRequestDefaults: 2 };
  writeJson(p, mine);
  const before = readFileSync(p, "utf8");
  assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: [], replaced: [] });
  assert.equal(readFileSync(p, "utf8"), before);
  // A setting that was taken out is added again: to have pi's own value, write it.
  writeJson(p, { retry: { maxRetries: 5, provider: {} }, _pionRequestDefaults: 2 });
  assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: ["httpIdleTimeoutMs", "retry.enabled", "retry.baseDelayMs", "retry.provider.timeoutMs", "retry.provider.maxRetries"], replaced: [] });
  assert.equal(readJson(p, null).retry.maxRetries, 5);
  assert.deepEqual(refreshNotes({ added: ["retry.enabled"], replaced: [] }), ["added: retry.enabled"]);
  assert.deepEqual(refreshNotes({ added: [], replaced: [] }), []);
  // A later mark in the file (a newer Pion was here) is no reason to replace anything.
  writeJson(p, { httpIdleTimeoutMs: 1, retry: PIONS.retry, _pionRequestDefaults: 3 });
  assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: [], replaced: [] });
});

test("a settings file that is missing, does not parse or is no object is left alone, and so is its mode", () => {
  const missing = tempSettings();
  assert.deepEqual(refreshRequestSettings(missing, TEMPLATE), { added: [], replaced: [] });
  assert.equal(readJsonChecked(missing).found, false, "not created here");
  for (const text of ["{ broken", "[]", "null", '"settings"']) {
    const p = tempSettings();
    writeJson(p, {});
    writeFileSync(p, text);
    assert.deepEqual(refreshRequestSettings(p, TEMPLATE), { added: [], replaced: [] });
    assert.equal(readFileSync(p, "utf8"), text);
  }
  const p = tempSettings();
  writeJson(p, { theme: "dark" });
  chmodSync(p, 0o640);
  assert.equal(refreshRequestSettings(p, TEMPLATE).added.length, 2);
  assert.equal(statSync(p).mode & 0o777, 0o640);
  // A template without a mark only adds what is missing: nothing says its values are newer.
  const unmarked = tempSettings(), q = tempSettings();
  writeJson(unmarked, { httpIdleTimeoutMs: 7, retry: { maxRetries: 1 } });
  writeJson(q, { httpIdleTimeoutMs: 3600000 });
  assert.deepEqual(refreshRequestSettings(q, unmarked), { added: ["retry"], replaced: [] });
  assert.deepEqual(readJson(q, null), { httpIdleTimeoutMs: 3600000, retry: { maxRetries: 1 } });
});

test("updateJson changes settings, and never replaces a file it cannot read as settings", () => {
  const p = tempSettings();
  assert.equal(updateJson(p, () => {}), true);
  assert.equal(readJsonChecked(p).found, false, "nothing to say, nothing created");
  assert.equal(updateJson(p, settings => { settings.a = 1; }), true);
  assert.deepEqual(readJson(p, null), { a: 1 });
  for (const text of ["{ broken", "[]", "null"]) {
    writeFileSync(p, text);
    assert.equal(updateJson(p, settings => { settings.a = 1; }), false);
    assert.equal(readFileSync(p, "utf8"), text);
  }
});
