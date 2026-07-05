import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadUserConfig, resolveProviderConfig } from "../lib/user-config.mjs";
import { writeJson } from "../lib/settings.mjs";

const org = {
  llmBaseUrl: "https://org.placeholder/v1",
  llmBaseUrlEnvOverride: "PION_LLM_BASE_URL",
  llmApiKeyEnv: "PION_LLM_API_KEY",
};

test("loadUserConfig returns {} when file absent or corrupt", () => {
  const dir = mkdtempSync(join(tmpdir(), "pion-uc-"));
  assert.deepEqual(loadUserConfig(dir), {});
});

test("loadUserConfig reads pion.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "pion-uc-"));
  writeJson(join(dir, "pion.json"), { llmBaseUrl: "https://x/v1", llmApiKey: "sk-1" });
  assert.deepEqual(loadUserConfig(dir), { llmBaseUrl: "https://x/v1", llmApiKey: "sk-1" });
});

test("precedence: env > user file > org placeholder", () => {
  const user = { llmBaseUrl: "https://user/v1", llmApiKey: "sk-user" };
  const withEnv = resolveProviderConfig(org, { PION_LLM_BASE_URL: "http://dev/v1", PION_LLM_API_KEY: "sk-env" }, user);
  assert.equal(withEnv.baseUrl, "http://dev/v1");
  assert.equal(withEnv.discoveryKey, "sk-env");
  assert.equal(withEnv.apiKeyRef, "$PION_LLM_API_KEY");

  const noEnv = resolveProviderConfig(org, {}, user);
  assert.equal(noEnv.baseUrl, "https://user/v1");
  assert.equal(noEnv.discoveryKey, "sk-user");
  assert.equal(noEnv.apiKeyRef, "sk-user");

  const empty = resolveProviderConfig(org, {}, {});
  assert.equal(empty.baseUrl, "https://org.placeholder/v1");
  assert.equal(empty.discoveryKey, undefined);
  assert.equal(empty.apiKeyRef, "$PION_LLM_API_KEY");
});

test("apiKeyRef preserves a !command reference from the user file", () => {
  const r = resolveProviderConfig(org, {}, { llmApiKey: "!op read op://vault/pion/key" });
  assert.equal(r.apiKeyRef, "!op read op://vault/pion/key");
  assert.equal(r.discoveryKey, "!op read op://vault/pion/key");
});
