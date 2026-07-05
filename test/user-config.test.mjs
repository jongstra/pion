import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPionSettings, resolveBaseUrl } from "../lib/user-config.mjs";
import { writeJson } from "../lib/settings.mjs";

const org = {
  llmBaseUrl: "https://org.placeholder/v1",
  llmBaseUrlEnvOverride: "PION_LLM_BASE_URL",
};

test("loadPionSettings returns {} when file absent, corrupt, or has no pion block", () => {
  const dir = mkdtempSync(join(tmpdir(), "pion-uc-"));
  assert.deepEqual(loadPionSettings(dir), {});
  writeJson(join(dir, "settings.json"), { theme: "dark" });
  assert.deepEqual(loadPionSettings(dir), {});
});

test("loadPionSettings reads the pion block", () => {
  const dir = mkdtempSync(join(tmpdir(), "pion-uc-"));
  writeJson(join(dir, "settings.json"), { theme: "dark", pion: { llmBaseUrl: "https://x/v1" } });
  assert.deepEqual(loadPionSettings(dir), { llmBaseUrl: "https://x/v1" });
});

test("resolveBaseUrl precedence: env > settings pion block > org default", () => {
  assert.equal(
    resolveBaseUrl(org, { PION_LLM_BASE_URL: "http://dev/v1" }, { llmBaseUrl: "https://s/v1" }),
    "http://dev/v1",
  );
  assert.equal(resolveBaseUrl(org, {}, { llmBaseUrl: "https://s/v1" }), "https://s/v1");
  assert.equal(resolveBaseUrl(org, {}, {}), "https://org.placeholder/v1");
});

test("resolveBaseUrl treats empty/whitespace as unset (scaffold-safe)", () => {
  assert.equal(resolveBaseUrl(org, { PION_LLM_BASE_URL: "" }, { llmBaseUrl: "  " }), "https://org.placeholder/v1");
  assert.equal(resolveBaseUrl(org, {}, { llmBaseUrl: "" }), "https://org.placeholder/v1");
});
