import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMode, getMode, openModeAllowed } from "../lib/mode.mjs";
import { writeJson } from "../lib/settings.mjs";

const org = {
  restrictedDomains: ["llm.internal"],
  openModeExtraDomains: ["duckduckgo.com", "html.duckduckgo.com"],
};
// Two fake packages keep applyMode's multi-package handling covered even
// though Pion currently ships a single open-mode package (websearch).
const SEARCH = "/opt/pion/search";
const EXTRA = "/opt/pion/extra";
const OPEN_PKGS = [SEARCH, EXTRA];
const repo = () => mkdtempSync(join(tmpdir(), "pion-repo-"));
/** @type {(cwd: string, f: string) => any} */
const readPi = (cwd, f) => JSON.parse(readFileSync(join(cwd, ".pi", f), "utf8"));

test("default mode is restricted; policy defaults to allowed", () => {
  const cwd = repo();
  assert.equal(getMode(cwd), "restricted");
  assert.equal(openModeAllowed(cwd), true);
});

test("policy file forbids open mode", () => {
  const cwd = repo();
  writeJson(join(cwd, ".pi", "policy.json"), { allowOpenMode: false });
  assert.equal(openModeAllowed(cwd), false);
});

test("applyMode open materializes all three files and loads every open-mode package", () => {
  const cwd = repo();
  const { changed } = applyMode(cwd, "open", OPEN_PKGS, org);
  assert.equal(changed, true);
  assert.equal(getMode(cwd), "open");
  assert.ok(readPi(cwd, "sandbox.json").network.allowedDomains.includes("duckduckgo.com"));
  assert.deepEqual(readPi(cwd, "settings.json").packages, [{ source: SEARCH }, { source: EXTRA }]);
});

test("applyMode restricted removes ALL open-mode packages and DDG domains", () => {
  const cwd = repo();
  applyMode(cwd, "open", OPEN_PKGS, org);
  const { changed } = applyMode(cwd, "restricted", OPEN_PKGS, org);
  assert.equal(changed, true);
  assert.ok(!readPi(cwd, "sandbox.json").network.allowedDomains.includes("duckduckgo.com"));
  assert.deepEqual(readPi(cwd, "settings.json").packages, []);
});

test("applyMode is idempotent (changed=false second time)", () => {
  const cwd = repo();
  applyMode(cwd, "open", OPEN_PKGS, org);
  assert.equal(applyMode(cwd, "open", OPEN_PKGS, org).changed, false);
});

test("applyMode repairs damaged deny lists on reconcile", () => {
  const cwd = repo();
  applyMode(cwd, "restricted", OPEN_PKGS, org);
  const damaged = readPi(cwd, "sandbox.json");
  damaged.filesystem.denyWrite = [];
  writeJson(join(cwd, ".pi", "sandbox.json"), damaged);
  applyMode(cwd, "restricted", OPEN_PKGS, org);
  assert.ok(readPi(cwd, "sandbox.json").filesystem.denyWrite.includes(".env"));
});
