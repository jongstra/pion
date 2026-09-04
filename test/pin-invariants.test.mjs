// Pin-bump guards: behaviors Pion DELETED its own workarounds for because the
// pinned upstream now provides them. If one of these fails after a bump, the
// workaround has to come back — each test says which one and where.
//
// These read the vendored source rather than exercising the sandbox, because
// exercising it means initializing the real OS sandbox (which hangs inside
// agent harnesses and containers without userns). The point is to fail loudly
// on a pin bump that silently removes the fix, not to re-test upstream.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PKG_ROOT = join(import.meta.dirname, "..");
const SANDBOX = join(PKG_ROOT, "node_modules", "pi-sandbox");
const read = (/** @type {string} */ rel) => readFileSync(join(SANDBOX, rel), "utf8");

test("pinned pi-sandbox sweeps bwrap mount points after every command", () => {
  // Why this matters: on Linux, bwrap denies a NON-EXISTENT path by mounting
  // over a placeholder it materializes in the repo (.bashrc, .git/config, …).
  // pi-sandbox 0.4.3 never called SandboxManager.cleanupAfterCommand(), so
  // those placeholders piled up for a whole session and Pion carried
  // extensions/sandbox-cleanup.ts to call it on every bash tool_execution_end.
  // 0.6.6 calls it itself, in a finally around the wrapped command, so the
  // extension is gone. If this assertion fails, restore that extension (see
  // git history) and its extension-ux tests before shipping the bump.
  const src = read("src/sandbox-runtime.ts");
  assert.match(
    src,
    /finally\s*\{[^}]*SandboxManager\.cleanupAfterCommand\(\)/s,
    "upstream no longer sweeps per command — Pion's sandbox-cleanup extension must come back",
  );
});

test("pinned pi-sandbox writes global grants to Pion's config home, not ~/.pi", () => {
  // Why this matters: "Allow for all projects" is written to getConfigPaths()
  // .globalPath. 0.4.3 hardcoded homedir()/.pi/agent/sandbox.json there while
  // READING from getAgentDir(), so under Pion (PI_CODING_AGENT_DIR=~/.pion/
  // agent) such a grant landed where Pion never looks: it silently did not
  // stick, and Pion shipped a launcher probe (strandedDomains) to tell users
  // where their grant went. 0.6.6 routes the write through getAgentDir() too.
  // If this fails, restore strandedDomains and the launcher notice.
  const src = read("src/config.ts");
  const fn = src.slice(src.indexOf("export function getConfigPaths"));
  assert.ok(fn.length > 0, "getConfigPaths moved — re-verify where global grants are written");
  const body = fn.slice(0, fn.indexOf("\n}"));
  assert.match(body, /globalPath:\s*join\(getAgentDir\(\)/, "global grants must honor PI_CODING_AGENT_DIR");
  assert.doesNotMatch(body, /homedir\(\)/, "a hardcoded home path means grants bypass Pion's config home");
});

test("pinned pi-sandbox still merges Pion's project profile over the global one", () => {
  // Pion materializes a COMPLETE profile per repo (.pi/sandbox.json) and keeps
  // the global one at the locked-down "closed" baseline. That only works while
  // upstream reads both files and combines them; 0.6.6 unions the arrays
  // (mergeConfiguredArray), where 0.4.3 let the project layer replace them.
  // Union is strictly safer for deny lists and equivalent for Pion's allow
  // lists, since a materialized project profile is a superset of the global.
  const src = read("src/config.ts");
  assert.match(src, /export function mergeConfigLayers/, "config layering changed shape");
  assert.match(src, /\[\.\.\.new Set\(\[\.\.\.\(globalEntries \?\? \[\]\), \.\.\.\(projectEntries \?\? \[\]\)\]\)\]/,
    "array layering is no longer a union — re-derive Pion's grant-erasure expectations");
});

test("Pion pins the sandbox engine itself, at the version pi-sandbox wants", () => {
  // The engine is not a test tool: pi-sandbox imports it in its bash wrapper,
  // so it is what actually enforces the sandbox on every command the agent
  // runs. Pion therefore declares the version in `dependencies` rather than
  // letting it live only in the lockfile — this is the most security-relevant
  // package in the tree and belongs in the file an auditor opens first.
  // It must equal what pi-sandbox requires: test/adversarial.mjs imports it
  // directly, and if the two ever resolved differently the drills would
  // certify an engine no session actually uses.
  const pion = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
  const declared = pion.dependencies["@carderne/sandbox-runtime"];
  const required = JSON.parse(read("package.json")).dependencies["@carderne/sandbox-runtime"];
  assert.ok(declared, "@carderne/sandbox-runtime must stay pinned in dependencies");
  assert.equal(
    `^${declared}`,
    required,
    `pi-sandbox wants ${required}, Pion pins ${declared} — bump the devDependency to match`,
  );
});
