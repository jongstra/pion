import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, removePackagesBySuffix, writeJson } from "../lib/settings.mjs";

function tempSettings() {
  return join(mkdtempSync(join(tmpdir(), "pion-")), ".pi", "settings.json");
}

test("removePackagesBySuffix keeps (not crashes on) entries without a source field", () => {
  const p = tempSettings();
  writeJson(p, { packages: [{ enabled: true }, { source: "/a/node_modules/pi-mem" }, 42] });
  assert.equal(removePackagesBySuffix(p, ["/pi-mem"]), true);
  const s = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(s.packages, [{ enabled: true }, 42]);
});

test("removePackagesBySuffix removes matching entries only, handles missing file", () => {
  const p = tempSettings();
  assert.equal(removePackagesBySuffix(p, ["/pi-mem"]), false);
  writeJson(p, {
    theme: "dark",
    packages: ["npm:other", { source: "/a/node_modules/pi-native-search" }, { source: "/a/node_modules/pi-mem" }],
  });
  assert.equal(removePackagesBySuffix(p, ["/pi-native-search", "/pi-mem"]), true);
  const s = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(s.packages, ["npm:other"]);
  assert.equal(s.theme, "dark");
});

test("readJson returns fallback for missing or corrupt file", () => {
  assert.deepEqual(readJson("/nonexistent/x.json", { a: 1 }), { a: 1 });
});
