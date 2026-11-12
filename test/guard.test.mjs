import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalKey, isSecretPath, resolveGuardMode } from "../lib/guard.mjs";

const cwd = "/repo";

test("blocks .env at repo root and nested", () => {
  assert.equal(isSecretPath(".env", cwd), true);
  assert.equal(isSecretPath("/repo/.env", cwd), true);
  assert.equal(isSecretPath("packages/api/.env", cwd), true);
  assert.equal(isSecretPath(".env.local", cwd), true);
  assert.equal(isSecretPath(".ENV", cwd), true);
});

test("blocks key material anywhere in repo", () => {
  assert.equal(isSecretPath("certs/server.pem", cwd), true);
  assert.equal(isSecretPath("deploy.key", cwd), true);
  assert.equal(isSecretPath("backup/id_rsa.old", cwd), true);
  assert.equal(isSecretPath("CERTS/SERVER.PEM", cwd), true);
});

test("blocks home secret dirs", () => {
  assert.equal(isSecretPath(join(homedir(), ".ssh/id_ed25519"), cwd), true);
  assert.equal(isSecretPath("~/.aws/credentials", cwd), true);
});

test("blocks registry credential files (publish tokens are an exfil channel)", () => {
  assert.equal(isSecretPath("~/.netrc", cwd), true);
  assert.equal(isSecretPath("~/.npmrc", cwd), true);
  assert.equal(isSecretPath("~/.pypirc", cwd), true);
});

test("blocks Pion's own config home (API key + session transcripts)", () => {
  assert.equal(isSecretPath("~/.pion/agent/auth.json", cwd), true);
  assert.equal(isSecretPath("~/.pion/agent/sessions/2026/some-session.jsonl", cwd), true);
  assert.equal(isSecretPath("~/.pion/dist/package.json", cwd), false); // runtime stays readable
});

test("blocks git HTTPS credentials, not lookalike dirs", () => {
  assert.equal(isSecretPath("~/.git-credentials", cwd), true);
  assert.equal(isSecretPath("~/.config/gh/hosts.yml", cwd), true);
  assert.equal(isSecretPath("~/.config/ghostty/config", cwd), false);
});

test("blocks secret-named files OUTSIDE the repo cwd (patterns are not cwd-anchored)", () => {
  assert.equal(isSecretPath(join(homedir(), "Downloads/server.pem"), cwd), true);
  assert.equal(isSecretPath(join(homedir(), "other-proj/.env"), cwd), true);
  assert.equal(isSecretPath("/anywhere/else/deploy.key", cwd), true);
  assert.equal(isSecretPath(join(homedir(), ".env.production"), cwd), true);
  assert.equal(isSecretPath(join(homedir(), "backup/id_rsa.old"), cwd), true);
});

test("still allows normal files outside the repo cwd", () => {
  assert.equal(isSecretPath(join(homedir(), "other-proj/README.md"), cwd), false);
  assert.equal(isSecretPath("/anywhere/else/notes.txt", cwd), false);
});

test("blocks files nested under a directory with a secret name", () => {
  assert.equal(isSecretPath("/repo/.env/config", cwd), true);
});

test("treats regex metacharacters in wildcard patterns as literals (incl. ?)", () => {
  assert.equal(isSecretPath("confg.txt", cwd, ["conf?g*"]), false);
  assert.equal(isSecretPath("cong.txt", cwd, ["conf?g*"]), false);
  assert.equal(isSecretPath("conf?g.txt", cwd, ["conf?g*"]), true);
});

test("allows normal project files", () => {
  assert.equal(isSecretPath("src/index.ts", cwd), false);
  assert.equal(isSecretPath("src/.envelope", cwd), false);
  assert.equal(isSecretPath("README.md", cwd), false);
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
