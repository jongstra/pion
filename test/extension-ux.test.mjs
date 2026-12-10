// @ts-nocheck — this file deliberately drives pi's untyped internals (loaded
// extensions, editor state, provider wrappers); the value is in the runtime
// assertions against the pinned pi, not in static types.
//
// End-to-end UX tests for Pion's extensions, driven through the REAL pi
// loader, autocomplete provider, and editor from the pinned devDependency.
// These exist because the behavior depends on pi internals (popup lifecycle,
// apply semantics): a pi pin bump must re-verify them. They deliberately do
// NOT emit session_start through the full extension set — Pion would
// initialize the real OS sandbox; instead each extension's handlers are
// invoked directly with stub contexts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { noLocalServer } from "./home-fixture.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");
const PI = join(PKG_ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
const piImport = (p) => import(pathToFileURL(join(PI, p)).href);
// pi-tui as pi itself resolves it: nested under pi when npm could not hoist
// it (older pins), otherwise the top-level copy.
const PI_TUI = [join(PI, "node_modules", "@earendil-works", "pi-tui"), join(PKG_ROOT, "node_modules", "@earendil-works", "pi-tui")]
  .find((dir) => existsSync(dir));
const tuiImport = (p) => import(pathToFileURL(join(PI_TUI, p)).href);

const cwd = mkdtempSync(join(tmpdir(), "pion-ux-repo-"));
const agentDir = mkdtempSync(join(tmpdir(), "pion-ux-agent-"));
mkdirSync(join(cwd, ".git"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(agentDir, { recursive: true, force: true }); });

const { discoverAndLoadExtensions } = await piImport("dist/core/extensions/loader.js");
const { CombinedAutocompleteProvider } = await tuiImport("dist/autocomplete.js");
const { Editor } = await tuiImport("dist/components/editor.js");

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

test('/mode confirms widening network access and skips confirmation when narrowing it', async () => {
  const { applyMode, getMode } = await import('../lib/mode.mjs');
  for (const [from, to, expected] of [
    ['closed', 'restricted', 1], ['closed', 'open', 1], ['restricted', 'open', 1],
    ['open', 'restricted', 0], ['open', 'closed', 0], ['restricted', 'closed', 0],
  ]) {
    applyMode(cwd, from);
    let asked = 0, restarts = 0;
    const ctx = { cwd, sessionManager: { getSessionId: () => 'mode-ux' }, shutdown: () => { restarts++; }, ui: {
      notify() {}, setStatus() {}, theme: { fg: (_, text) => text }, confirm: async () => { asked++; return true; },
    } };
    await ext('mode.ts').commands.get('mode').handler(to, ctx);
    assert.equal(asked, expected, `${from} → ${to}`);
    assert.equal(getMode(cwd), to);
    assert.equal(restarts, 1);
  }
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

// The secret guard is the highest-consequence code in Pion and only its pure
// helper (lib/guard.mjs) was covered. These drive the extension's real
// tool_call handler — the part that decides which tools are gated, digs the
// path out of the tool input, and chooses block vs prompt.
/** Invoke the guard's tool_call handlers and return the first verdict. */
async function fireToolCall(toolName, input, ui = undefined) {
  const handlers = ext("guard.ts").handlers.get("tool_call") ?? [];
  for (const h of handlers) {
    const res = await h({ type: "tool_call", toolCallId: "t", toolName, input }, { cwd, ui, hasUI: !!ui });
    if (res) return res;
  }
  return undefined;
}

test("guard: gates every path-taking tool, not just read/edit/write", async () => {
  for (const tool of ["read", "edit", "write", "grep", "find", "ls"]) {
    const res = await fireToolCall(tool, { path: "~/.ssh/id_rsa" });
    assert.equal(res?.block, true, `${tool} must not reach a secret path unguarded`);
  }
});

test("guard: finds the path under file_path as well as path", async () => {
  // pi's coding-agent tools use `path`; its harness/beta tools use `file_path`.
  // Reading only one key would let the other walk straight past the guard.
  assert.equal((await fireToolCall("write", { file_path: "~/.aws/credentials" }))?.block, true);
  assert.equal((await fireToolCall("read", { file_path: ".env" }))?.block, true);
});

test("guard: leaves ordinary paths and ungated tools alone", async () => {
  assert.equal(await fireToolCall("read", { path: "src/index.ts" }), undefined);
  assert.equal(await fireToolCall("ls", {}), undefined, "no explicit path, nothing to check");
  // bash is the OS sandbox's job, never the path guard's.
  assert.equal(await fireToolCall("bash", { path: "~/.ssh/id_rsa" }), undefined);
});

test("guard: fails closed when there is no UI to ask", async () => {
  const res = await fireToolCall("read", { path: "~/.npmrc" });
  assert.equal(res?.block, true);
  assert.match(res.reason, /access is refused/, "a UI-less mode must refuse, never silently allow");
});

test("guard: a session allowance covers one tool only, never a second one", async () => {
  const asked = [];
  const ui = { confirm: async (t) => (asked.push(t), true) };
  // The file is outside the granted folders, so after the secret question the
  // guard asks for a grant. Stand in for the sandbox extension, which owns
  // that dialog (and must not be started here: it would initialize the OS sandbox).
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  const before = { ready: sandboxState.ready, grant: sandboxState.grant };
  const grants = [];
  sandboxState.ready = true;
  sandboxState.grant = async (kind, target) => {
    grants.push(`${kind} ${target}`);
    sandboxState.allowances[kind === "write" ? "writePaths" : "readPaths"].push(target);
    return undefined;
  };
  try {
    assert.equal(await fireToolCall("read", { path: "~/.m2/settings.xml" }, ui), undefined, "user allowed the read");
    assert.equal(await fireToolCall("read", { path: "~/.m2/settings.xml" }, ui), undefined, "still allowed");
    assert.equal(asked.length, 1, "an allowance is remembered, not re-prompted");
    assert.equal(grants.length, 1, "the secret question is followed by one grant question");
    await fireToolCall("grep", { pattern: "password", path: "~/.m2/settings.xml" }, ui);
    assert.equal(asked.length, 2, "allowing one tool to read must not silently allow another");
    // Package settings decide where the next install fetches its code: no
    // allowance makes them writable, and nothing is asked.
    assert.equal((await fireToolCall("write", { path: "~/.m2/settings.xml" }, ui))?.block, true, "a read allowance never allows a write");
    assert.equal(asked.length, 2, "a write to package settings is refused without a question");
  } finally {
    Object.assign(sandboxState, before);
    Object.assign(sandboxState.allowances, { readPaths: [], writePaths: [], secretPaths: [] });
  }
});

test("guard: a refused prompt blocks and is not remembered as an allowance", async () => {
  let asked = 0;
  const ui = { confirm: async () => (asked++, false) };
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal(asked, 2, "a refusal must be asked again, not cached as denial-forever");
});

// Provider registration has now broken silently twice on a pi bump: the
// extension throws while loading, pi reports no models, and the only visible
// symptom is an empty /model picker. Asserting "the extension loaded" is not
// enough, so this drives the real thing against a stub OpenAI-compatible
// endpoint and checks a model actually arrives with its discovered metadata.
test("provider: discovers models from an endpoint and registers them", { skip: await noLocalServer() }, async () => {
  const { createServer } = await import("node:http");
  const { writeFileSync } = await import("node:fs");
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    // Only the OpenAI-compat route; the LM Studio native route 404s, which is
    // the normal case for a non-LM-Studio server.
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "test/model-a", context_length: 4242 }] }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;

  try {
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
      stub: { baseUrl: base }, capped: { baseUrl: base, maxTokens: 100000 },
    } }));
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ stub: { type: "api_key", key: "k" } }));
    // A fresh load: the extension does its discovery at factory time.
    const fresh = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
    assert.deepEqual(fresh.errors, [], "provider extension must load: " + fresh.errors.map((e) => e.error).join("; "));
    // registerProvider queues onto the loader's runtime, not onto the
    // extension record — that is where a silent registration failure shows.
    const queued = fresh.runtime?.pendingProviderRegistrations ?? [];
    const registered = queued.find((r) => r.name === "stub")?.config;
    assert.ok(registered, "provider.ts registered no provider for the configured endpoint");
    assert.equal(registered.baseUrl, base);
    const model = registered.models.find((m) => m.id === "test/model-a");
    assert.ok(model, "the endpoint's model must reach pi's registry");
    assert.equal(model.contextWindow, 4242, "discovered context length must be carried through");
    // One reply may be long whatever the context size: pi fits each request
    // into the room left. A provider's own maxTokens wins, also above the context.
    assert.equal(model.maxTokens, 65536, "the default reply limit is not cut to a share of the context");
    const capped = queued.find((r) => r.name === "capped")?.config.models.find((m) => m.id === "test/model-a");
    assert.equal(capped?.maxTokens, 100000, "a provider's maxTokens is used as set");
  } finally {
    server.close();
  }
});

// An endpoint that reports no context length falls back to Pion's own number,
// and that number has to leave pi room to work. At 8,192 it did not: against a
// stub server pi asked for max_completion_tokens of 3,231, then 89, then 1,
// and compacted every turn, with no error anywhere. pi clamps each request
// into the room the conversation leaves (CONTEXT_SAFETY_TOKENS plus the
// compaction reserve), so a window this small leaves nothing for the reply.
// This checks the fallback Pion registers and the floor it must clear; it does
// not read pi's reserve constants, so a future pi that needs more room would
// not fail here.
test('provider: an endpoint that reports no context length still gets a usable window', { skip: await noLocalServer() }, async () => {
  const { createServer } = await import('node:http');
  const { writeFileSync } = await import('node:fs');
  const { DEFAULT_CONTEXT_WINDOW } = await import('../lib/endpoints.mjs');
  // No context_length, no max_model_len: exactly what a plain llama.cpp or a
  // vLLM build that omits the field reports.
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'nameless/model' }] }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { bare: { baseUrl: base } } }));
    const fresh = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
    assert.deepEqual(fresh.errors, []);
    const model = (fresh.runtime?.pendingProviderRegistrations ?? [])
      .find(r => r.name === 'bare')?.config.models.find(m => m.id === 'nameless/model');
    assert.ok(model, 'a model with no reported context length must still register');
    assert.equal(model.contextWindow, DEFAULT_CONTEXT_WINDOW, 'the fallback window is the one from lib/endpoints.mjs');
    assert.ok(DEFAULT_CONTEXT_WINDOW >= 32768,
      `the fallback window must leave pi room for a reply; 8192 produced a 1-token limit, got ${DEFAULT_CONTEXT_WINDOW}`);
  } finally { server.close(); }
});

test('provider diagnostics distinguish authentication, empty, malformed, unreachable and available endpoints', { skip: await noLocalServer() }, async () => {
  const { createServer } = await import('node:http');
  const { providerStatus } = await import('../lib/provider-state.mjs');
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const provider = req.url.split('/')[1];
    if (req.url.includes('/api/')) { res.writeHead(401); res.end('optional metadata unavailable'); }
    else if (provider === 'unauthorized' || provider === 'forbidden') { res.writeHead(provider === 'unauthorized' ? 401 : 403); res.end('RESPONSE_SECRET'); }
    else if (provider === 'invalid') res.end('RESPONSE_SECRET');
    else if (provider === 'wrongshape') res.end('{"unexpected":true}');
    else if (provider === 'failed') { res.writeHead(503); res.end('{}'); }
    else if (provider === 'timeout') { /* let the discovery timeout fire */ }
    else res.end(JSON.stringify({ data: provider === 'available' ? [{ id: 'model' }] : [] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const expected = {
    available: 'available', empty: 'no models returned', unauthorized: 'authentication rejected (HTTP 401)',
    forbidden: 'authentication rejected (HTTP 403)', invalid: 'invalid model list', wrongshape: 'invalid model list',
    failed: 'discovery failed (HTTP 503)', timeout: 'discovery timed out', unreachable: 'endpoint unreachable',
  };
  try {
    const providers = Object.fromEntries(Object.keys(expected).map(id => [id, {
      baseUrl: id === 'unreachable' ? 'http://127.0.0.1:1/v1' : `http://127.0.0.1:${server.address().port}/${id}/v1`,
    }]));
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }));
    const loaded = await discoverAndLoadExtensions([join(PKG_ROOT, 'extensions/provider.ts')], cwd, agentDir);
    assert.deepEqual(loaded.errors, []);
    for (const [id, status] of Object.entries(expected)) {
      const actual = providerStatus.get(id);
      assert.equal(actual.status, status, id);
      assert.equal(actual.models, id === 'available' ? 1 : 0, id);
      if (id !== 'available') assert.match(actual.action, /restart Pion/);
    }
    assert.doesNotMatch(JSON.stringify([...providerStatus]), /RESPONSE_SECRET/);
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});
