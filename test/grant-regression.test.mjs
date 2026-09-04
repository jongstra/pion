// What a user's "Allow for this project" grant must never do: weaken the
// guards Pion materialized. Re-derived for pi-sandbox 0.6.6 — the shape of
// both halves changed, so both replicas below are pin-bump surface. The
// assertions are on the EFFECTIVE config the sandbox ends up enforcing, not
// on either half's output, so they stay meaningful if upstream reshuffles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { baseProfile } from "../lib/profiles.mjs";

const org = { restrictedDomains: ["llm.internal"], openModeExtraDomains: ["duckduckgo.com"] };

/**
 * Replica of pi-sandbox@0.6.6 addWritePathToConfig (src/config.ts:206).
 * 0.4.3 also stamped `denyRead: []` and `denyWrite: []` into the file while
 * doing this, which is what made a grant on a bare project file dangerous.
 * @param {any} config
 * @param {string} pathToAdd
 */
function upstreamAddWritePath(config, pathToAdd) {
  const existing = config.filesystem?.allowWrite ?? [];
  if (existing.includes(pathToAdd)) return config;
  config.filesystem = { ...config.filesystem, allowWrite: [...existing, pathToAdd] };
  return config;
}

/**
 * Replica of pi-sandbox@0.6.6 mergeConfigLayers array handling
 * (src/config.ts, mergeConfiguredArray): global and project layers are
 * UNIONED per key. 0.4.3 let the project layer replace them wholesale.
 * @param {any} globalCfg
 * @param {any} projectCfg
 * @param {string} key
 */
function effectiveList(globalCfg, projectCfg, key) {
  const g = globalCfg.filesystem?.[key];
  const p = projectCfg.filesystem?.[key];
  if (g === undefined && p === undefined) return undefined;
  return [...new Set([...(g ?? []), ...(p ?? [])])];
}

test("a project write grant leaves Pion's write guards standing", () => {
  const materialized = baseProfile("restricted", org);
  const after = upstreamAddWritePath(materialized, "/some/granted/path");
  assert.ok(after.filesystem.denyWrite.includes(".env"));
  assert.ok(after.filesystem.denyWrite.includes(".pi/sandbox.json"));
  assert.ok(after.filesystem.allowWrite.includes("/some/granted/path"));
});

test("a grant on a bare project file no longer strips the deny lists", () => {
  // The 0.4.3 footgun: the grant wrote denyWrite: [] into an otherwise empty
  // .pi/sandbox.json, and the project layer replaced the global one, so the
  // guards vanished. 0.6.6 writes only the key it is changing.
  const bare = upstreamAddWritePath({}, "/some/granted/path");
  assert.deepEqual(Object.keys(bare.filesystem), ["allowWrite"], "only allowWrite is touched");
  assert.equal(bare.filesystem.denyWrite, undefined, "no empty deny list is stamped in");
});

test("the layered result still denies what Pion denies, whatever the project file says", () => {
  // Belt and braces: even a project file that explicitly empties denyWrite
  // cannot subtract from the global layer, because the layers are unioned.
  const globalCfg = baseProfile("closed", org);
  for (const projectCfg of [
    upstreamAddWritePath({}, "/some/granted/path"),
    { filesystem: { denyWrite: [] } },
    { filesystem: { allowWrite: ["/tmp/x"], denyWrite: [] } },
  ]) {
    const denyWrite = effectiveList(globalCfg, projectCfg, "denyWrite") ?? [];
    assert.ok(denyWrite.includes(".env"), "a project layer must not be able to un-deny .env");
    assert.ok(denyWrite.includes(".pi/sandbox.json"));
    const denyRead = effectiveList(globalCfg, projectCfg, "denyRead") ?? [];
    assert.ok(denyRead.includes("~/.ssh"));
  }
});
