import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSecretPath } from "../lib/guard.mjs";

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

test("allows normal project files", () => {
  assert.equal(isSecretPath("src/index.ts", cwd), false);
  assert.equal(isSecretPath("src/.envelope", cwd), false);
  assert.equal(isSecretPath("README.md", cwd), false);
});
