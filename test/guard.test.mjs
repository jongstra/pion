import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tempFolder } from "./home-fixture.mjs";
import { canonicalKey, isSecretPath, matchesDeniedPath, resolveGuardMode } from "../lib/guard.mjs";

const cwd = "/repo";

test("secret paths stay protected across spellings and project boundaries", () => {
  const home = homedir();
  for (const path of [
    "/repo/.env", "packages/api/.env", ".ENV", "/repo/.env/config",
    "certs/server.pem", "deploy.key", "backup/id_rsa.old", "CERTS/SERVER.PEM",
    join(home, ".ssh/id_ed25519"), "~/.aws/credentials", "~/.netrc", "~/.npmrc", "~/.pypirc",
    "~/.pion/agent/auth.json", "~/.pion/agent/sessions/2026/some-session.jsonl",
    "~/.git-credentials", "~/.config/gh/hosts.yml",
    join(home, "Downloads/server.pem"), join(home, "other-proj/.env"), "/anywhere/else/deploy.key",
    join(home, ".env.production"), join(home, "backup/id_rsa.old"),
  ]) assert.equal(isSecretPath(path, cwd), true, path);
});

test("normal files, lookalike names and the installed runtime stay readable", () => {
  for (const path of [
    "src/index.ts", "src/.envelope", "README.md", "~/.config/ghostty/config",
    "~/.pion/dist/package.json", join(homedir(), "other-proj/README.md"), "/anywhere/else/notes.txt",
  ]) assert.equal(isSecretPath(path, cwd), false, path);
});

test("treats regex metacharacters in wildcard patterns as literals (incl. ?)", () => {
  assert.equal(isSecretPath("confg.txt", cwd, ["conf?g*"]), false);
  assert.equal(isSecretPath("cong.txt", cwd, ["conf?g*"]), false);
  assert.equal(isSecretPath("conf?g.txt", cwd, ["conf?g*"]), true);
});

test("canonicalKey normalizes case, relative segments, and ~", () => {
  assert.equal(canonicalKey(".ENV", cwd), "/repo/.env");
  assert.equal(canonicalKey("sub/../.env", cwd), "/repo/.env");
  assert.equal(canonicalKey("~/.aws/credentials", cwd), join(homedir(), ".aws/credentials").toLowerCase());
});

test("resolveGuardMode: default prompt; either side can set block; a repo cannot relax the org; unknown falls back", () => {
  assert.equal(resolveGuardMode({}, {}), "prompt");
  assert.equal(resolveGuardMode({}, { secretGuardMode: "block" }), "block");
  assert.equal(resolveGuardMode({ secretGuard: "block" }, {}), "block");
  assert.equal(resolveGuardMode({ secretGuard: "prompt" }, { secretGuardMode: "block" }), "block");
  assert.equal(resolveGuardMode({ secretGuard: "block" }, { secretGuardMode: "prompt" }), "block");
  assert.equal(resolveGuardMode({ secretGuard: "bogus" }, {}), "prompt");
});

// .env.example and friends are templates: committed to git, no secrets. The
// `.env.*` rule is aimed at .env.local, .env.production and the like.
test("environment templates are not secrets; every other .env file still is", () => {
  for (const file of [".env.example", ".env.sample", ".env.template", "apps/web/.env.example", ".ENV.Example", "/elsewhere/.env.sample"]) {
    assert.equal(isSecretPath(file, cwd), false, file);
    assert.equal(matchesDeniedPath(file, cwd, [".env", ".env.*"]), false, file);
  }
  for (const file of [".env", ".env.local", ".env.production", ".env.example.local", ".env.examples", "apps/web/.env.test", ".env.example/../.env"]) {
    assert.equal(isSecretPath(file, cwd), true, file);
  }
});

test("a template name does not excuse a secret: explicit denies and symlinks still apply", () => {
  assert.equal(matchesDeniedPath(".env.example", "/repo", [".env.example"]), true, "a rule that names the file wins");
  assert.equal(matchesDeniedPath("keys/.env.example/server.pem", "/repo", [".env.*", "*.pem"]), true);
  const cwd = realpathSync(tempFolder("pion-envtpl-"));
  writeFileSync(join(cwd, ".env"), "SECRET=fake\n");
  symlinkSync(join(cwd, ".env"), join(cwd, ".env.example"));
  assert.equal(isSecretPath(".env.example", cwd), true, "a template-named link to .env is still .env");
});

test("every secret pattern has exactly one label: denied or ask first", async () => {
  const { DENIED_PATTERNS, ASK_FIRST_PATTERNS, SECRET_PATTERNS, KEY_FILE_NAMES } = await import("../lib/guard.mjs");
  const { baseProfile } = await import("../lib/profiles.mjs");
  const { agentDirectory } = await import("../lib/paths.mjs");
  assert.deepEqual(DENIED_PATTERNS.filter((p) => ASK_FIRST_PATTERNS.includes(p)), [], "no pattern carries both labels");
  assert.deepEqual([...SECRET_PATTERNS].sort(), [...DENIED_PATTERNS, ...ASK_FIRST_PATTERNS].sort());
  assert.equal(new Set(SECRET_PATTERNS).size, SECRET_PATTERNS.length, "no duplicates");
  const fs = baseProfile("closed", { restrictedDomains: [], openModeExtraDomains: [] }).filesystem;
  // Denied means denied on both routes: the shell's read denials are this very list.
  assert.deepEqual(fs.denyRead.filter((p) => p !== agentDirectory()), DENIED_PATTERNS);
  // Ask first never reaches the shell's read denials; key files are write-denied.
  for (const pattern of ASK_FIRST_PATTERNS) assert.ok(!fs.denyRead.includes(pattern), pattern);
  for (const pattern of KEY_FILE_NAMES) assert.ok(fs.denyWrite.includes(pattern), pattern);
});
