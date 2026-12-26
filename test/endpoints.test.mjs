import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEndpoints, providerKeyEnv, saveMaxSubagents, saveEndpoint } from "../lib/endpoints.mjs";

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

test("only a literal false opts a provider out of LM Studio metadata", () => {
  const d = dir();
  const values = [false, true, "false", 0, null, undefined];
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: Object.fromEntries(values.map((lmStudioMetadata, i) =>
    [`test${i}`, { baseUrl: "http://h/v1", lmStudioMetadata }])) }));
  assert.deepEqual(loadEndpoints(d).map(e => e.lmStudioMetadata),
    [false, undefined, undefined, undefined, undefined, undefined]);
});

test("vision defaults to automatic detection and malformed overrides turn it off", () => {
  const d = dir();
  const values = [undefined, "auto", "off", ["org/ID"], ["x", ""], [], true, false, "on", null];
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: Object.fromEntries(values.map((vision, i) =>
    [`test${i}`, { baseUrl: "http://h/v1", vision }])) }));
  assert.deepEqual(loadEndpoints(d).map(e => e.vision),
    [undefined, "auto", "off", ["org/ID"], "off", "off", "off", "off", "off", "off"]);
  assert.ok(saveEndpoint(d, "test3", "http://new/v1"));
  assert.ok(saveMaxSubagents(d, "test3", 2));
  assert.deepEqual(loadEndpoints(d)[3].vision, ["org/ID"]);
});

test("provider discovery timeouts can only shorten the three-second startup wait", () => {
  const d = dir();
  const values = [1, 500, 3000, 0, -1, 1.5, 3001, "1000"];
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: Object.fromEntries(values.map((discoveryTimeoutMs, i) =>
    [`test${i}`, { baseUrl: "http://h/v1", discoveryTimeoutMs }])) }));
  assert.deepEqual(loadEndpoints(d).map(e => e.discoveryTimeoutMs),
    [1, 500, 3000, undefined, undefined, undefined, undefined, undefined]);
});

test("loadEndpoints accepts maxSubagents only as a whole number from 1 to 16", () => {
  const d = dir();
  const values = { one: 1, most: 16, zero: 0, over: 17, half: 1.5, text: "4" };
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: Object.fromEntries(
    Object.entries(values).map(([id, maxSubagents]) => [id, { baseUrl: "http://h/v1", maxSubagents }])) }));
  assert.deepEqual(loadEndpoints(d).map(e => [e.id, e.maxSubagents]),
    [["one", 1], ["most", 16], ["zero", undefined], ["over", undefined], ["half", undefined], ["text", undefined]]);
});

test("saveMaxSubagents changes one value in models.json and keeps the rest of the text", () => {
  const d = dir(), path = join(d, "models.json");
  const text = `// My servers. "omlx": { "maxSubagents": 5 } was too many.
{
  "providers": {
    // "omlx": { "baseUrl": "http://old/v1" },
    "omlx": { "baseUrl": "http://h/v1", "contextWindow": 32768 },
    "big": {
      "baseUrl": "http://big/v1",
      "maxSubagents": 4
    },
    "odd \\"name\\"": { "maxSubagents": "many", "baseUrl": "http://odd/v1" }
  }
}
`;
  writeFileSync(path, text, { mode: 0o640 });
  const values = () => Object.fromEntries(loadEndpoints(d).map(e => [e.id, e.maxSubagents]));
  assert.equal(saveMaxSubagents(d, "omlx", 6), true);
  assert.equal(readFileSync(path, "utf8"), text.replace('"omlx": { "baseUrl": "http://h', '"omlx": { "maxSubagents": 6, "baseUrl": "http://h'));
  assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.equal(saveMaxSubagents(d, "big", 12), true);
  assert.equal(saveMaxSubagents(d, 'odd "name"', 2), true);
  assert.deepEqual(values(), { omlx: 6, big: 12, 'odd "name"': 2 });
  // Saving the same number, an unknown server or a broken file changes nothing.
  const before = readFileSync(path, "utf8");
  assert.ok(before.startsWith(text.split("\n")[0]));
  assert.equal(saveMaxSubagents(d, "omlx", 6), true);
  assert.equal(saveMaxSubagents(d, "missing", 6), false);
  assert.equal(readFileSync(path, "utf8"), before);
  writeFileSync(path, "{ broken");
  assert.equal(saveMaxSubagents(d, "omlx", 6), false);
  assert.equal(readFileSync(path, "utf8"), "{ broken");
  assert.equal(saveMaxSubagents(dir(), "omlx", 6), false);
  // A link, as in a dotfiles folder, stays a link.
  const linked = dir();
  writeFileSync(path, text);
  symlinkSync(path, join(linked, "models.json"));
  assert.equal(saveMaxSubagents(linked, "omlx", 6), true);
  assert.ok(lstatSync(join(linked, "models.json")).isSymbolicLink());
  assert.equal(values().omlx, 6);
});

test("providerKeyEnv builds a safe env var name", () => {
  assert.equal(providerKeyEnv("lmstudio"), "LMSTUDIO_API_KEY");
  assert.equal(providerKeyEnv("your_org"), "YOUR_ORG_API_KEY");
});

test("saveEndpoint adds, moves or replaces a server and keeps the rest of the text", () => {
  const d = dir(), path = join(d, "models.json");
  const text = `// "omlx": { "baseUrl": "http://old/v1" }
{ "providers": {
    "a": { "baseUrl": "http://a/v1", "maxTokens": 5 },
    "b": { "baseUrl": "http://a/v1" }
} }
`;
  const saved = (/** @type {string} */ from, /** @type {Parameters<typeof saveEndpoint>} */ ...args) => {
    writeFileSync(path, from);
    return saveEndpoint(...args) ? readFileSync(path, "utf8") : null;
  };
  assert.equal(saved(text, d, "omlx", "http://x/$&/v1"), text.replace('"providers": {', () => '"providers": {\n    "omlx": { "baseUrl": "http://x/$&/v1" },'));
  assert.equal(saved(text, d, "b", "http://b/v1"), text.replace('"b": { "baseUrl": "http://a/v1"', '"b": { "baseUrl": "http://b/v1"'));
  assert.equal(saved(text, d, "a", "http://a/v1"), text);
  assert.match(saved('{ "providers": {} }', d, "a", "http://a/v1") ?? "", /"a": \{ "baseUrl": "http:\/\/a\/v1" \}/);
  const only = saved('// Mine\n{ "providers": { "lmstudio": { "baseUrl": "http://l/v1" } } }', d, "omlx", "http://o/v1", true);
  assert.equal(only, '// Mine\n{ "providers": { "omlx": { "baseUrl": "http://o/v1" } } }');
  assert.equal(saved("{ broken", d, "a", "http://a/v1"), null);
  assert.equal(readFileSync(path, "utf8"), "{ broken");
});
