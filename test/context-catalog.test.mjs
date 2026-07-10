import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog, resolveCatalog } from "../lib/context-catalog.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

/** @param {string} content */
function scratchCatalog(content) {
  const root = mkdtempSync(join(tmpdir(), "pion-catalog-"));
  mkdirSync(join(root, "templates"));
  writeFileSync(join(root, "templates", "context-catalog.txt"), content);
  return root;
}

test("loadCatalog parses names, blurb, args, and installName", () => {
  const root = scratchCatalog(
    "# comment\n" +
      "\n" +
      "python, py | Python docs | add https://x --path Doc --name python/docs --tag main\n" +
      "react | React docs | install npm/react\n",
  );
  const cat = loadCatalog(root);
  assert.equal(cat.length, 2);
  assert.deepEqual(cat[0].names, ["python", "py"]);
  assert.equal(cat[0].blurb, "Python docs");
  assert.equal(cat[0].installName, "python/docs");
  assert.equal(cat[0].args[0], "add");
  assert.equal(cat[1].installName, "react"); // registry id minus ecosystem
});

test("resolveCatalog matches canonical names and aliases case-insensitively", () => {
  const root = scratchCatalog("python, py | Python docs | add https://x --name python/docs\n");
  const cat = loadCatalog(root);
  assert.equal(resolveCatalog(cat, "python"), cat[0]);
  assert.equal(resolveCatalog(cat, "PY"), cat[0]);
  assert.equal(resolveCatalog(cat, "java"), undefined);
});

test("loadCatalog returns [] for a missing file and skips malformed lines", () => {
  assert.deepEqual(loadCatalog(mkdtempSync(join(tmpdir(), "pion-nocat-"))), []);
  const root = scratchCatalog("just some text without pipes\nname | only-two-fields\n");
  assert.deepEqual(loadCatalog(root), []);
});

test("the shipped catalog parses and covers the org seed set", () => {
  const cat = loadCatalog(PKG_ROOT);
  assert.ok(cat.length >= 15, "shipped catalog should have entries");
  for (const name of ["python", "go", "rust", "kubernetes", "helm", "pandas"]) {
    assert.ok(resolveCatalog(cat, name), `${name} missing from shipped catalog`);
  }
  // registry-backed language entries (install formats verified against the
  // hosted server: java/, hex/, npm/, pip/)
  for (const name of ["java", "elixir", "typescript", "vue", "django"]) {
    assert.equal(resolveCatalog(cat, name)?.args[0], "install", `${name} should be registry-backed`);
  }
  // aliases work
  assert.equal(resolveCatalog(cat, "js"), resolveCatalog(cat, "node"));
  assert.equal(resolveCatalog(cat, "k8s"), resolveCatalog(cat, "kubernetes"));
  assert.equal(resolveCatalog(cat, "jdk"), resolveCatalog(cat, "java"));
});
