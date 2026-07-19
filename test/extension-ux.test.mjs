// @ts-nocheck — this file deliberately drives pi's untyped internals (loaded
// extensions, editor state, provider wrappers); the value is in the runtime
// assertions against the pinned pi, not in static types.
//
// End-to-end UX tests for Pion's extensions, driven through the REAL pi
// loader, autocomplete provider, and editor from the pinned devDependency.
// These exist because the behavior depends on pi internals (popup lifecycle,
// apply semantics): a pi pin bump must re-verify them. They deliberately do
// NOT emit session_start through the full extension set — pi-sandbox would
// initialize the real OS sandbox; instead each extension's handlers are
// invoked directly with stub contexts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PKG_ROOT = join(import.meta.dirname, "..");
const PI = join(PKG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
const piImport = (p) => import(pathToFileURL(join(PI, p)).href);

const cwd = mkdtempSync(join(tmpdir(), "pion-ux-repo-"));
const agentDir = mkdtempSync(join(tmpdir(), "pion-ux-agent-"));
mkdirSync(join(cwd, ".git"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const { discoverAndLoadExtensions } = await piImport("dist/core/extensions/loader.js");
const { CombinedAutocompleteProvider } = await piImport(
  "node_modules/@earendil-works/pi-tui/dist/autocomplete.js",
);
const { Editor } = await piImport("node_modules/@earendil-works/pi-tui/dist/components/editor.js");

const result = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
assert.deepEqual(
  result.errors,
  [],
  "all extensions must load: " + result.errors.map((e) => e.error).join("; "),
);
const ext = (suffix) => result.extensions.find((e) => e.path.endsWith(suffix));

const tick = () => new Promise((r) => setTimeout(r, 40));
const tui = { requestRender: () => {} };
const themeStub = new Proxy({ borderColor: "" }, { get: (t, k) => t[k] ?? ((s) => s) });

/** Run an extension's session_start handlers against a stub ctx. */
async function sessionStart(extension, ui) {
  for (const h of extension.handlers.get("session_start") ?? []) {
    await h({ type: "session_start", reason: "startup" }, { cwd, ui });
  }
}

// Captured once: the extension registers its editor factory a single time
// per module load (session_start re-fires on session switches).
let chainFactory;
await sessionStart(ext("completion-chain.ts"), {
  setEditorComponent: (f) => (chainFactory = f),
  notify: () => {},
});

test("completion-chain: Tab chains command → subcommand → package", async () => {
  const factory = chainFactory;
  assert.equal(typeof factory, "function", "editor factory must register (pin bump broke it?)");

  const commands = [
    { name: "context", ...ext("context.ts").commands.get("context") },
    { name: "mode", ...ext("mode.ts").commands.get("mode") },
  ];
  const editor = factory(tui, themeStub, { matches: () => false });
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, cwd));
  assert.ok(editor instanceof Editor, "chain editor extends pi's editor");

  for (const ch of "/cont") {
    editor.handleInput(ch);
    await tick();
  }
  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/context ");
  assert.ok(editor.autocompleteState, "subcommand popup opens after Tab #1");

  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/context install ");
  assert.ok(editor.autocompleteState, "package popup opens after Tab #2");

  editor.handleInput("\t");
  await tick();
  assert.match(editor.getText(), /^\/context install \S+$/, "Tab #3 completes a package");
});

test("completion-chain: /mode Tab shows closed/restricted/open", async () => {
  const editor = chainFactory(tui, themeStub, { matches: () => false });
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider([{ name: "mode", ...ext("mode.ts").commands.get("mode") }], cwd),
  );
  for (const ch of "/mod") {
    editor.handleInput(ch);
    await tick();
  }
  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/mode ");
  assert.ok(editor.autocompleteState, "mode options popup opens after Tab");
  const labels = editor.autocompleteList.items.map((i) => i.label);
  assert.deepEqual(labels, ["closed", "restricted", "open"]);
});

test("menu-order: '/' leads with the curated commands, typed queries untouched", async () => {
  let wrap;
  await sessionStart(ext("menu-order.ts"), {
    addAutocompleteProvider: (f) => (wrap = f),
  });
  assert.equal(typeof wrap, "function");
  const names = ["settings", "scoped-models", "model", "hotkeys", "compact", "quit", "mode", "context"];
  const base = new CombinedAutocompleteProvider(
    names.map((n) => ({ name: n, description: n })),
    cwd,
  );
  const wrapped = wrap(base);
  const res = await wrapped.getSuggestions(["/"], 0, 1, {});
  assert.deepEqual(res.items.slice(0, 6).map((i) => i.label), [
    "mode",
    "context",
    "model",
    "compact",
    "hotkeys",
    "scoped-models",
  ]);
  const typed = await wrapped.getSuggestions(["/set"], 0, 4, {});
  assert.equal(typed.items[0].label, "settings", "fuzzy ranking wins once letters are typed");
  assert.equal(typeof wrapped.applyCompletion, "function", "delegation intact");
});

test("/context completions: subcommand menu and package stages stay non-blocking shapes", async () => {
  const cmd = ext("context.ts").commands.get("context");
  const menu = await cmd.getArgumentCompletions("");
  assert.deepEqual(
    menu.map((/** @type {{label: string}} */ i) => i.label),
    ["install", "search", "add", "list", "remove", "query"],
  );
  assert.ok(
    menu.every((/** @type {{description?: string}} */ i) => i.description),
    "every subcommand documents itself",
  );
  const install = await cmd.getArgumentCompletions("install ");
  assert.ok(install.length > 0, "catalog names complete after install");
  assert.match(install[0].value, /^install \S+$/);
});

// The same @carderne/sandbox-runtime singleton the loaded extension bound to —
// resolved by explicit path so the spy below lands on the object the handler
// calls. cleanupAfterCommand() itself is safe here (no-op with nothing tracked).
const { SandboxManager } = await import(
  pathToFileURL(join(PKG_ROOT, "node_modules/@carderne/sandbox-runtime/dist/index.js")).href,
);

/** Invoke every tool_execution_end handler the extension registered. */
async function fireToolEnd(toolName) {
  const handlers = ext("sandbox-cleanup.ts").handlers.get("tool_execution_end") ?? [];
  for (const h of handlers) {
    await h(
      { type: "tool_execution_end", toolCallId: "t", toolName, result: {}, isError: false },
      { cwd },
    );
  }
}

test("sandbox-cleanup: only bash completion triggers the per-command mount sweep", async () => {
  const handlers = ext("sandbox-cleanup.ts").handlers.get("tool_execution_end") ?? [];
  assert.equal(handlers.length, 1, "extension registers exactly one tool_execution_end handler");

  const original = SandboxManager.cleanupAfterCommand;
  let calls = 0;
  SandboxManager.cleanupAfterCommand = () => {
    calls++;
  };
  try {
    await fireToolEnd("read");
    await fireToolEnd("edit");
    assert.equal(calls, 0, "non-bash tools never create mount points, so must not sweep");

    await fireToolEnd("bash");
    assert.equal(calls, 1, "each bash completion sweeps exactly once (paired 1:1 with the wrap)");
  } finally {
    SandboxManager.cleanupAfterCommand = original;
  }
});

test("sandbox-cleanup: a throwing sweep never escapes the handler", async () => {
  const original = SandboxManager.cleanupAfterCommand;
  SandboxManager.cleanupAfterCommand = () => {
    throw new Error("boom");
  };
  try {
    await assert.doesNotReject(fireToolEnd("bash"), "housekeeping failure must not disrupt the session");
  } finally {
    SandboxManager.cleanupAfterCommand = original;
  }
});
