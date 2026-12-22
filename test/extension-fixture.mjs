// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// Pion's extensions loaded by the REAL pi loader, for test/extension-*.test.mjs,
// with the autocomplete provider and editor of the pinned devDependency. Those
// tests exist because the behavior depends on pi internals (popup lifecycle,
// apply semantics): a pi pin bump must re-verify them. They deliberately do
// NOT emit session_start through the full extension set: Pion would initialize
// the real OS sandbox. Instead each extension's handlers are invoked directly
// with stub contexts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PKG_ROOT = join(import.meta.dirname, "..");
const PI = join(PKG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
export const piImport = (p) => import(pathToFileURL(join(PI, p)).href);
// pi-tui as pi itself resolves it: nested under pi when npm could not hoist
// it (older pins), otherwise the top-level copy.
const PI_TUI = [join(PI, "node_modules", "@earendil-works", "pi-tui"), join(PKG_ROOT, "node_modules", "@earendil-works", "pi-tui")]
  .find((dir) => existsSync(dir));
const tuiImport = (p) => import(pathToFileURL(join(PI_TUI, p)).href);

export const cwd = mkdtempSync(join(tmpdir(), "pion-ux-repo-"));
export const agentDir = mkdtempSync(join(tmpdir(), "pion-ux-agent-"));
mkdirSync(join(cwd, ".git"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
// Not after(): it also runs while a file with few tests still awaits something
// before its next one.
process.on("exit", () => { for (const dir of [cwd, agentDir]) rmSync(dir, { recursive: true, force: true }); });

export const { discoverAndLoadExtensions } = await piImport("dist/core/extensions/loader.js");
export const { CombinedAutocompleteProvider } = await tuiImport("dist/autocomplete.js");
export const { Editor } = await tuiImport("dist/components/editor.js");

export const result = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
assert.deepEqual(
  result.errors,
  [],
  "all extensions must load: " + result.errors.map((e) => e.error).join("; "),
);
export const ext = (suffix) => result.extensions.find((e) => e.path.endsWith(suffix));

export const tick = () => new Promise((r) => setTimeout(r, 40));
export const tui = { requestRender: () => {} };
export const themeStub = new Proxy({ borderColor: "" }, { get: (t, k) => t[k] ?? ((s) => s) });

/** Run an extension's session_start handlers against a stub ctx. */
export async function sessionStart(extension, ui, context = {}, reason = "startup") {
  for (const h of extension.handlers.get("session_start") ?? []) {
    await h({ type: "session_start", reason }, { cwd, ui, ...context });
  }
}
