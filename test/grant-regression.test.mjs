import { test } from "node:test";
import assert from "node:assert/strict";
import { baseProfile } from "../lib/profiles.mjs";

const org = { restrictedDomains: ["llm.internal"], openModeExtraDomains: ["duckduckgo.com"] };

/**
 * Replica of pi-sandbox@0.4.3 addWritePathToConfig (index.ts:328) — update on pin bump.
 * @param {any} config
 * @param {string} pathToAdd
 */
function upstreamAddWritePath(config, pathToAdd) {
  const existing = config.filesystem?.allowWrite ?? [];
  if (!existing.includes(pathToAdd)) {
    config.filesystem = {
      ...config.filesystem,
      allowWrite: [...existing, pathToAdd],
      denyRead: config.filesystem?.denyRead ?? [],
      denyWrite: config.filesystem?.denyWrite ?? [],
    };
  }
  return config;
}

test("project write grant on materialized profile does not erase denyWrite", () => {
  const materialized = baseProfile("restricted", org);
  const after = upstreamAddWritePath(materialized, "/some/granted/path");
  assert.ok(after.filesystem.denyWrite.includes(".env"));
  assert.ok(after.filesystem.denyWrite.includes(".pi/sandbox.json"));
  assert.ok(after.filesystem.allowWrite.includes("/some/granted/path"));
});

test("upstream grant on an EMPTY project file would erase guards (documents the footgun)", () => {
  const fresh = {};
  const after = upstreamAddWritePath(fresh, "/some/granted/path");
  assert.deepEqual(after.filesystem.denyWrite, []); // this is why Pion always materializes
});
