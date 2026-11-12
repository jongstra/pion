// Every built-in tool pi ships must be accounted for by name, because pi
// grows tools between releases and Pion's guard list is written by hand.
// pi 0.85 adds `powershell`, which the 0.80.x line does not have, and a bump
// that lands it unlisted is a silent hole: it is a SHELL, and Pion wraps
// `bash` only. `glob` belongs to pi's separate harness tool set rather than
// the coding agent's built-ins, and is guarded pre-emptively in case that
// changes.
//
// This replaces the "revisit this set on every pi pin bump" comment that used
// to sit in extensions/guard.ts: a comment cannot fail CI, this can.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EXCLUDED_TOOLS, FORWARD_LISTED, GUARDED_TOOLS, SANDBOXED_TOOLS } from "../lib/guard.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");
const { allToolNames } = await import(
  pathToFileURL(
    join(PKG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core", "tools", "index.js"),
  ).href
);

/**
 * Pion's verdict on each built-in tool:
 *   guarded   — takes a filesystem path; extensions/guard.ts gates it.
 *   sandboxed — runs through Pion's OS wrap instead.
 *   excluded  — never enabled; the launcher passes --exclude-tools.
 * @param {string} name
 */
const verdictFor = (name) =>
  [
    GUARDED_TOOLS.includes(name) && "guarded",
    SANDBOXED_TOOLS.includes(name) && "sandboxed",
    EXCLUDED_TOOLS.includes(name) && "excluded",
  ].filter(Boolean);

test("every built-in tool the pinned pi ships has exactly one Pion verdict", () => {
  for (const name of allToolNames) {
    assert.deepEqual(
      verdictFor(name),
      verdictFor(name).slice(0, 1),
      `"${name}" is listed in more than one bucket in lib/guard.mjs`,
    );
    assert.equal(
      verdictFor(name).length,
      1,
      `pi ships a "${name}" tool that Pion does not account for. Add it to ` +
        `GUARDED_TOOLS (it takes a path), SANDBOXED_TOOLS (the OS wrap covers ` +
        `it), or EXCLUDED_TOOLS (it must never be enabled) in lib/guard.mjs.`,
    );
  }
});

test("a bucket entry the pinned pi does not ship is declared, not accidental", () => {
  // Stale entries are harmless at runtime but they hide real drift: a bucket
  // full of names from three pi versions ago tells nobody anything. Names
  // added AHEAD of a known pi bump are fine, as long as they say so.
  const shipped = new Set(allToolNames);
  for (const name of [...GUARDED_TOOLS, ...SANDBOXED_TOOLS, ...EXCLUDED_TOOLS]) {
    if (shipped.has(name)) continue;
    assert.ok(
      FORWARD_LISTED.includes(name),
      `"${name}" is in a bucket but the pinned pi does not ship it. If that is ` +
        `deliberate (a tool landing in a later pi), add it to FORWARD_LISTED.`,
    );
  }
});

test("FORWARD_LISTED retires itself once the pin catches up", () => {
  const shipped = new Set(allToolNames);
  for (const name of FORWARD_LISTED) {
    assert.ok(
      !shipped.has(name),
      `the pinned pi now ships "${name}" — drop it from FORWARD_LISTED in ` +
        `lib/guard.mjs, its bucket entry is a live verdict now, not a forecast.`,
    );
  }
});

test("the launcher excludes exactly the tools Pion refuses to enable", () => {
  // The exclusion has to reach pi as a flag; a list nobody passes is a lie.
  const launcher = readFileSync(join(PKG_ROOT, "bin", "pion"), "utf8");
  const declared = launcher.match(/^EXCLUDE_TOOLS="([a-z,]*)"$/m);
  assert.ok(declared, "bin/pion no longer declares EXCLUDE_TOOLS");
  assert.deepEqual(declared[1].split(","), EXCLUDED_TOOLS, "launcher list and EXCLUDED_TOOLS drifted apart");
  // Lines that RUN pi, not the preflight that merely tests the path exists.
  const invocations = launcher.match(/^\s*(?:NODE_OPTIONS="[^"\n]*" )?node "\$PI_CLI" [^\n]*/gm) ?? [];
  assert.ok(invocations.length > 0, "no pi invocation found in bin/pion");
  for (const line of invocations) {
    assert.match(line, /-xt "\$EXCLUDE_TOOLS"/, `pi invoked without the exclusion: ${line.trim()}`);
    assert.match(line, / --no-mcp /, `pi invoked with MCP servers enabled: ${line.trim()}`);
  }
});
