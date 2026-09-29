import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog, resolveCatalog, selectDocPackages } from "../lib/context-catalog.mjs";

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

test("the optional default doc set is a verbatim subset of the catalog", () => {
  // context-packages.txt promises to stay a subset of context-catalog.txt —
  // enforce it: every seed recipe must appear as some catalog entry's args,
  // so /context install <name> can always refresh a seeded package.
  const seedLines = readFileSync(join(PKG_ROOT, "templates", "context-packages.txt"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const recipes = new Set(loadCatalog(PKG_ROOT).map((e) => e.args.join(" ")));
  for (const line of seedLines) {
    assert.ok(recipes.has(line), `seed entry not in catalog: ${line}`);
  }
  // Node.js ships in the default set — its API docs are among the most
  // queried by coding agents.
  assert.ok(
    seedLines.some((l) => l.includes("--name node/docs")),
    "node/docs missing from the default seed set",
  );
});

test('installer doc selection resolves aliases, deduplicates and rejects unknown names', () => {
  assert.deepEqual(selectDocPackages(PKG_ROOT, 'none'), []);
  assert.equal(selectDocPackages(PKG_ROOT, 'default').length, 7);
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
