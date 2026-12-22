import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEndpoints, providerKeyEnv } from "../lib/endpoints.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "pion-ep-"));

test("loadEndpoints returns [] when models.json is absent or corrupt", () => {
  assert.deepEqual(loadEndpoints(dir()), []);
  const d = dir();
  writeFileSync(join(d, "models.json"), "{ not json");
  assert.deepEqual(loadEndpoints(d, () => {}), []);
});

test("loadEndpoints warns on a corrupt models.json but stays silent when absent", () => {
  /** @type {string[]} */
  const warnings = [];
  const warn = (/** @type {string} */ msg) => warnings.push(msg);
  assert.deepEqual(loadEndpoints(dir(), warn), []);
  assert.deepEqual(warnings, []);
  const d = dir();
  // Inline comments are NOT supported (only whole-line // comments) — the
  // easiest real-world way to corrupt the file. The user must hear about it.
  writeFileSync(
    join(d, "models.json"),
    '{ "providers": { "lmstudio": { "baseUrl": "http://localhost:1234/v1" } // oops\n} }',
  );
  assert.deepEqual(loadEndpoints(d, warn), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /models\.json/);
});

test("loadEndpoints normalizes trailing slashes off baseUrl", () => {
  const d = dir();
  writeFileSync(
    join(d, "models.json"),
    '{ "providers": { "a": { "baseUrl": "http://localhost:1234/v1/" }, "b": { "baseUrl": "https://h/v1//" } } }',
  );
  assert.deepEqual(loadEndpoints(d), [
    { id: "a", baseUrl: "http://localhost:1234/v1" },
    { id: "b", baseUrl: "https://h/v1" },
  ]);
});

test("loadEndpoints reads providers with baseUrls and ignores // comment lines", () => {
  const d = dir();
  writeFileSync(
    join(d, "models.json"),
    '// endpoints\n{\n  "providers": {\n' +
      '    "lmstudio": { "baseUrl": "http://localhost:1234/v1" },\n' +
      '    "your_org": { "baseUrl": "https://x/v1" }\n' +
      "  }\n}\n",
  );
  assert.deepEqual(loadEndpoints(d), [
    { id: "lmstudio", baseUrl: "http://localhost:1234/v1" },
    { id: "your_org", baseUrl: "https://x/v1" },
  ]);
});

test("loadEndpoints skips providers without a usable baseUrl", () => {
  const d = dir();
  writeFileSync(join(d, "models.json"), '{ "providers": { "a": { "baseUrl": "" }, "b": {}, "c": { "baseUrl": "http://h/v1" } } }');
  assert.deepEqual(loadEndpoints(d), [{ id: "c", baseUrl: "http://h/v1" }]);
});

test("loadEndpoints passes through numeric contextWindow/maxTokens overrides only", () => {
  const d = dir();
  writeFileSync(
    join(d, "models.json"),
    '{ "providers": {' +
      ' "a": { "baseUrl": "http://h/v1", "contextWindow": 200000, "maxTokens": 16384 },' +
      ' "b": { "baseUrl": "http://h2/v1", "contextWindow": "big", "maxTokens": 0 }' +
      " } }",
  );
  assert.deepEqual(loadEndpoints(d), [
    { id: "a", baseUrl: "http://h/v1", contextWindow: 200000, maxTokens: 16384 },
    { id: "b", baseUrl: "http://h2/v1" },
  ]);
});

test("loadEndpoints accepts maxSubagents only as a whole number from 1 to 16", () => {
  const d = dir();
  const values = { one: 1, most: 16, zero: 0, over: 17, half: 1.5, text: "4" };
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: Object.fromEntries(
    Object.entries(values).map(([id, maxSubagents]) => [id, { baseUrl: "http://h/v1", maxSubagents }])) }));
  assert.deepEqual(loadEndpoints(d).map(e => [e.id, e.maxSubagents]),
    [["one", 1], ["most", 16], ["zero", undefined], ["over", undefined], ["half", undefined], ["text", undefined]]);
});

test("providerKeyEnv builds a safe env var name", () => {
  assert.equal(providerKeyEnv("lmstudio"), "LMSTUDIO_API_KEY");
  assert.equal(providerKeyEnv("your_org"), "YOUR_ORG_API_KEY");
});
