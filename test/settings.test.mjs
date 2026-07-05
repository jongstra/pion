import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPackage, readJson, removePackage, writeJson } from "../lib/settings.mjs";

function tempSettings() {
  return join(mkdtempSync(join(tmpdir(), "pion-")), ".pi", "settings.json");
}

test("addPackage creates file and entry; is idempotent", () => {
  const p = tempSettings();
  assert.equal(addPackage(p, "/opt/search"), true);
  assert.equal(addPackage(p, "/opt/search"), false);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).packages, [{ source: "/opt/search" }]);
});

test("addPackage preserves unrelated settings keys", () => {
  const p = tempSettings();
  writeJson(p, { theme: "dark", packages: ["npm:other"] });
  addPackage(p, "/opt/search");
  const s = JSON.parse(readFileSync(p, "utf8"));
  assert.equal(s.theme, "dark");
  assert.deepEqual(s.packages, ["npm:other", { source: "/opt/search" }]);
});

test("removePackage removes only the matching entry", () => {
  const p = tempSettings();
  writeJson(p, { packages: ["npm:other", { source: "/opt/search" }] });
  assert.equal(removePackage(p, "/opt/search"), true);
  assert.equal(removePackage(p, "/opt/search"), false);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).packages, ["npm:other"]);
});

test("readJson returns fallback for missing or corrupt file", () => {
  assert.deepEqual(readJson("/nonexistent/x.json", { a: 1 }), { a: 1 });
});
