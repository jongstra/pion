import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tempFolder } from "./home-fixture.mjs";
import { join } from "node:path";
import { loadCatalog, missingDocPackages, resolveCatalog, selectDocPackages } from "../lib/context-catalog.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

/** @param {string} content */
function scratchCatalog(content) {
  const root = tempFolder("pion-catalog-");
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
  assert.deepEqual(loadCatalog(tempFolder("pion-nocat-")), []);
  const root = scratchCatalog("just some text without pipes\nname | only-two-fields\n");
  assert.deepEqual(loadCatalog(root), []);
});

test("the installer and /context agree on pinned, unpinned and scoped packages", () => {
  const entries = loadCatalog(scratchCatalog([
    "python | Python | add https://example.org --name python/docs --tag main",
    "react | React | install npm/react",
    "scoped | Scoped | install npm/@team/lib@2",
    "fixed | Fixed | install npm/fixed 3",
    "git | Release | add https://example.org --name git/docs --tag v3.13.1",
    "mono | Monorepo | add https://example.org --name mono/docs --tag @team/lib@2",
    "label | Custom | add https://example.org --name label/docs --tag main --pkg-version 4",
    "mirror | Mirror | install npm/mirror --server internal",
  ].join("\n")));
  const installed = ["python/docs@old", "react@18", "@team/lib@1", "fixed@30",
    "git/docs@3.13.1", "mono/docs@2", "label/docs@4", "mirror@5"];
  assert.deepEqual(missingDocPackages(entries, installed).map(e => e.names[0]), ["python", "scoped", "fixed"]);
  assert.deepEqual(missingDocPackages(entries, [...installed, "python/docs@main", "@team/lib@2", "fixed@3"]), []);
});

test('installer doc selection resolves aliases, deduplicates and rejects unknown names', () => {
  assert.deepEqual(selectDocPackages(PKG_ROOT, 'none'), []);
  // Resolving the default bundle itself checks that every recipe is in the catalog.
  const defaults = selectDocPackages(PKG_ROOT, 'default');
  assert.deepEqual(defaults, selectDocPackages(PKG_ROOT, 'python,go,rust,node,pandas,kubernetes,helm'));
  const legacy = scratchCatalog('react | React | install npm/react\n');
  writeFileSync(join(legacy, 'templates/context-packages.txt'), 'install npm/react\n');
  assert.deepEqual(selectDocPackages(legacy, 'default'), selectDocPackages(legacy, 'react'));
  assert.deepEqual(selectDocPackages(PKG_ROOT, 'py,python,JS').map(entry => entry.names[0]), ['python', 'node']);
  for (const names of ['pythno', '', 'node,', 'python; touch BAD']) {
    assert.throws(() => selectDocPackages(PKG_ROOT, names), /Unknown doc collection/);
  }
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
