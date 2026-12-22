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
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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
async function sessionStart(extension, ui, context = {}, reason = "startup") {
  for (const h of extension.handlers.get("session_start") ?? []) {
    await h({ type: "session_start", reason }, { cwd, ui, ...context });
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

test('/mode confirms widening network access and resumes a saved chat without asking when narrowing', async t => {
  const send = process.send;
  t.after(() => { process.send = send; });
  let request;
  process.send = message => { request = message; };
  const { applyMode, getMode } = await import('../lib/mode.mjs');
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const sessionManager = SessionManager.create(cwd, relative(process.cwd(), join(agentDir, 'sessions')));
  sessionManager.appendMessage({ role: 'user', content: 'saved chat', timestamp: Date.now() });
  for (const [from, to, expected] of [
    ['closed', 'restricted', 1], ['closed', 'open', 1], ['restricted', 'open', 1],
    ['open', 'restricted', 0], ['open', 'closed', 0], ['restricted', 'closed', 0],
  ]) {
    applyMode(cwd, from);
    let asked = 0, restarts = 0;
    const ctx = { cwd, hasUI: true, sessionManager, shutdown: () => { restarts++; }, ui: {
      notify() {}, setStatus() {}, theme: { fg: (_, text) => text }, confirm: async () => { asked++; return true; },
    } };
    await ext('mode.ts').commands.get('mode').handler(to, ctx);
    assert.equal(request.sessionFile, resolve(sessionManager.getSessionFile()));
    assert.equal(asked, expected, `${from} → ${to}`);
    assert.equal(getMode(cwd), to);
    assert.equal(restarts, 1);
  }

  // /resume can open a saved file even when the launcher started with --no-session.
  applyMode(cwd, 'restricted');
  const original = process.argv;
  const prompts = [];
  try {
    process.argv = [...original.slice(0, 2), '--no-session'];
    await ext('mode.ts').commands.get('mode').handler('closed', { cwd, sessionManager, hasUI: true, ui: {
      confirm: async (_, msg) => { prompts.push(msg); return false; },
    } });
  } finally { process.argv = original; }
  assert.equal(getMode(cwd), 'restricted');
  assert.match(prompts[0], /--no-session.*saved.*new chat/is);
  assert.doesNotMatch(prompts[0], /discard|session resumes/i);
});

test('/mode asks before discarding an in-memory chat, even when narrowing access', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, getMode } = await import('../lib/mode.mjs');
  const restartsSent = [];
  const send = process.send;
  t.after(() => { process.send = send; });
  process.send = message => restartsSent.push(message);
  const mode = ext('mode.ts').commands.get('mode').handler;
  const empty = SessionManager.inMemory(cwd);
  empty.appendMessage({ role: 'system', content: 'setup', timestamp: Date.now() });
  applyMode(cwd, 'restricted');
  await mode('closed', { cwd, sessionManager: empty, hasUI: true, shutdown() {}, ui: {
    notify() {}, setStatus() {}, theme: { fg: (_, text) => text }, confirm: assert.fail,
  } });
  assert.equal(getMode(cwd), 'closed');
  for (const [from, to] of [['restricted', 'closed'], ['closed', 'open']]) {
    restartsSent.length = 0;
    applyMode(cwd, from);
    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendMessage({ role: 'user', content: 'unsaved chat', timestamp: Date.now() });
    const prompts = [], notices = [];
    let restarts = 0, accept = false;
    const ctx = { cwd, sessionManager, hasUI: false, shutdown: () => restarts++, ui: {
      notify: msg => notices.push(msg), setStatus() {}, theme: { fg: (_, text) => text },
      confirm: async (_, msg) => { prompts.push(msg); return accept; },
    } };
    await mode(to, ctx);
    assert.equal(prompts.length, 0);
    ctx.hasUI = true;
    await mode(to, ctx);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /discard.*unsaved/i);
    if (to === 'open') assert.match(prompts[0], /public internet/);
    assert.equal(getMode(cwd), from);
    assert.equal(restartsSent.length, 0);
    assert.equal(restarts, 0);
    accept = true;
    await mode(to, ctx);
    assert.equal(prompts.length, 2);
    assert.equal(getMode(cwd), to);
    assert.deepEqual(restartsSent, [{ type: 'pion:restart', cwd, sessionId: sessionManager.getSessionId(), sessionFile: undefined }]);
    assert.equal(restarts, 1);
    assert.equal(sessionManager.getSessionFile(), undefined);
    assert.doesNotMatch([...prompts, ...notices].join(' '), /session resumes/i);
  }
});

test('/mode reports the policy in force when a policy file changes mid-session', async () => {
  const { applyMode } = await import('../lib/mode.mjs');
  const policy = join(agentDir, 'policy.json');
  const notices = [];
  const ctx = { cwd, ui: { notify: text => notices.push(text) } };
  const mode = ext('mode.ts').commands.get('mode');
  applyMode(cwd, 'open');
  try {
    writeFileSync(policy, '{"allowOpenMode":false}');
    await mode.handler('', ctx);
    await mode.handler('open', ctx);
    assert.match(notices[0], /restricted/);
    assert.match(notices[1], /forbidden/);
  } finally { rmSync(policy, { force: true }); applyMode(cwd, 'closed'); }
});

test('web tools follow the active project on /resume and /tree without changing other tools', async t => {
  const { applyMode } = await import('../lib/mode.mjs');
  const other = mkdtempSync(join(tmpdir(), 'pion-web-'));
  applyMode(cwd, 'closed');
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const web = ext('web.ts');
  let active = ['read', 'subagent', 'web_fetch'];
  t.mock.method(result.runtime, 'getActiveTools', () => active);
  t.mock.method(result.runtime, 'getAllTools', () => [...web.tools.keys()].map(name => ({ name })));
  t.mock.method(result.runtime, 'setActiveTools', tools => { active = tools; });
  const resume = async (project, ...expected) => {
    await sessionStart(web, {}, { cwd: project }, 'resume');
    assert.deepEqual(active, ['read', 'subagent', ...expected]);
  };
  mkdirSync(join(other, '.pi'));
  writeFileSync(join(other, '.pi/pion.json'), '{"mode":"open"}');
  await resume(other); // a repository cannot choose its mode
  applyMode(other, 'open');
  await resume(other, 'web_search', 'web_fetch');
  await resume(cwd);
  // /tree can restore an older branch with fewer or more tools.
  const tree = async project => {
    for (const handler of web.handlers.get('session_tree')) await handler({ type: 'session_tree' }, { cwd: project });
  };
  await tree(other);
  assert.deepEqual(active, ['read', 'subagent', 'web_search', 'web_fetch']);
  await tree(cwd);
  assert.deepEqual(active, ['read', 'subagent']);
  writeFileSync(join(other, '.pi/policy.json'), '{"allowOpenMode":false}');
  await resume(other, 'web_search');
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

test('/context forwards registry arguments and refuses unsupported source options before spawning', async () => {
  const root = join(agentDir, 'context-fixture');
  for (const dir of ['extensions', 'lib', 'templates', 'node_modules/.bin']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['extensions/context.ts', 'lib/arguments.mjs', 'lib/context-catalog.mjs', 'templates/context-catalog.txt']) {
    copyFileSync(join(PKG_ROOT, file), join(root, file));
  }
  const bin = join(root, 'node_modules/.bin/context');
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$0.log"\n', { mode: 0o700 });
  const loaded = await discoverAndLoadExtensions([join(root, 'extensions/context.ts')], cwd, agentDir);
  assert.deepEqual(loaded.errors, []);
  const { handler } = loaded.extensions[0].commands.get('context');
  const output = [];
  const ctx = { ui: { notify: text => output.push(text) } };
  await handler('install python 3.11', ctx);
  assert.match(output.at(-1), /source recipe/);
  await handler('install py --server staging', ctx);
  assert.match(output.at(-1), /source recipe/);
  assert.equal(existsSync(bin + '.log'), false);
  await handler('install react 18.2.0 --server staging', ctx);
  assert.equal(readFileSync(bin + '.log', 'utf8'), 'install\nnpm/react\n18.2.0\n--server\nstaging\n');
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
  const home = process.env.HOME, dir = join(agentDir, ".context/packages");
  mkdirSync(dir, { recursive: true });
  process.env.HOME = agentDir;
  try {
    for (const name of ["python__docs@old", "node__docs@main", ".downloading-react@1"]) {
      writeFileSync(join(dir, name + ".db"), "");
    }
    const choices = await cmd.getArgumentCompletions("install ");
    const labels = choices.map(item => item.label);
    assert.ok(labels.includes("python") && labels.includes("react") && !labels.includes("node"));
    assert.deepEqual((await cmd.getArgumentCompletions("remove ")).map(item => item.label).sort(),
      ["node/docs@main", "python/docs@old"]);
    await cmd.handler("install", { ui: {
      select: (_, items) => { assert.deepEqual(items.map(item => item.split(" · ")[0]), labels); },
      notify() {},
    } });
  } finally { process.env.HOME = home; }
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

// The decision logic has its own unit tests (test/tool-call-repair.test.mjs);
// this drives the real message_end handler, which is where the wiring lives:
// which replies it ignores, that it asks pi exactly once, and that the bound
// is read from the conversation rather than from a variable beside it. The
// factory is re-run against a fake pi, as test/hardening-files.test.mjs does
// for the guard: the loaded instance closes over the loader's own pi, whose
// action methods refuse to run outside a session.
const { default: repairFactory } = await import(pathToFileURL(join(PKG_ROOT, "extensions/tool-call-repair.ts")).href);

/** One loaded copy of the extension, with everything it did to pi recorded.
 * Kept separate from firing so the once-a-session notice is observable: a
 * fresh factory per fire would reset it and the assertion could never fail. */
function repairHarness({ tools = ["bash", "read"] } = {}) {
  const sent = [], notices = [];
  let onMessageEnd;
  repairFactory({
    on: (name, handler) => { if (name === "message_end") onMessageEnd = handler; },
    getActiveTools: () => tools,
    sendMessage: (m, o) => sent.push({ ...m, ...o }),
  });
  assert.equal(typeof onMessageEnd, "function", "the extension must hook message_end");
  return {
    sent, notices,
    /** Fire one reply. `projection: null` stands for a session that cannot
     * supply one, so the bound is unreadable.
     * @returns the handler's own return value, which pi would apply to the message */
    fire: (message, projection = []) => onMessageEnd({ type: "message_end", message }, {
      cwd,
      ui: { notify: (text) => notices.push(text) },
      sessionManager: projection === null ? {} : { buildSessionProjection: () => ({ messages: projection }) },
    }),
  };
}

/** Fire a single reply through a fresh harness. */
async function fireMessageEnd(message, { projection = [], tools = ["bash", "read"] } = {}) {
  const harness = repairHarness({ tools });
  const result = await harness.fire(message, projection);
  return { sent: harness.sent, notices: harness.notices, result };
}

const assistantText = (text) => ({
  role: "assistant", stopReason: "stop", content: [{ type: "text", text }],
});

test("tool-call-repair: asks once when a reply holds a call the server could not parse", async () => {
  const dud = assistantText('<tool_call>\n{"name": "bash", "arguments": {"command": "ls"\n');
  const { sent, notices, result } = await fireMessageEnd(dud);
  // The guard that matters: returning a message here would let pi replace the
  // finalized assistant turn, which is how a forged tool call would get in.
  assert.equal(result, undefined, "the reply is never rewritten, only answered");
  assert.equal(sent.length, 1, "one follow-up, not a rewrite of what the model said");
  assert.equal(sent[0].deliverAs, "followUp");
  assert.equal(sent[0].customType, "pion-tool-call-repair");
  assert.equal(sent[0].display, false);
  assert.match(sent[0].content, /Re-issue it as a real tool call/);
  assert.equal(notices.length, 1, "the user is told why an extra request happened");

  // Already repaired in this run: the model had its one attempt.
  const again = await fireMessageEnd(dud, {
    projection: [{ role: "user" }, { role: "assistant" }, { role: "custom", customType: "pion-tool-call-repair" }],
  });
  assert.equal(again.sent.length, 0, "the bound comes from the conversation, so it really bounds");

  // A bound it cannot read is no bound: without a projection, do not nudge.
  const unreadable = repairHarness();
  assert.equal(await unreadable.fire(dud, null), undefined);
  assert.equal(unreadable.sent.length, 0, "an unreadable projection must not open the gate");
});

test("tool-call-repair: the notice is shown once a session, the nudge once a turn", async () => {
  const dud = assistantText('<tool_call>\n{"name": "bash", "arguments": {"command": "ls"\n');
  const harness = repairHarness();
  await harness.fire(dud, [{ role: "user" }]);
  // A second user turn earns a second nudge, but not a second explanation.
  await harness.fire(dud, [{ role: "user" }, { role: "assistant" }, { role: "user" }]);
  assert.equal(harness.sent.length, 2, "each user turn gets its own attempt");
  assert.equal(harness.notices.length, 1, "the explanation is not repeated every turn");
});

test("tool-call-repair: leaves every other reply alone", async () => {
  const cases = {
    // Text that WOULD qualify on its own, beside a call that really parsed:
    // without the toolCall check this one is nudged.
    "a real tool call next to markup": { role: "assistant", stopReason: "stop", content: [
      { type: "text", text: 'Also listing it: <tool_call>{"name": "read", "arguments": {"path": "."' },
      { type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
    "ordinary prose": assistantText("All tests pass; I ran bash earlier."),
    "markup only in reasoning": { role: "assistant", stopReason: "stop", content: [
      { type: "thinking", thinking: '<tool_call>{"name":"bash"}' }, { type: "text", text: "Done." }] },
    "markup naming no live tool": assistantText('<tool_call>{"name": "browse_the_web"}'),
    "an aborted turn": { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: '<tool_call>{"name":"bash"}' }] },
    "an errored turn": { role: "assistant", stopReason: "error", content: [{ type: "text", text: '<tool_call>{"name":"bash"}' }] },
    // Shaped exactly like a reply that would qualify, so only the role rejects it.
    "a message that is not the assistant's": { role: "custom", stopReason: "stop", content: [
      { type: "text", text: '<tool_call>{"name":"bash"' }] },
  };
  for (const [label, message] of Object.entries(cases)) {
    const { sent } = await fireMessageEnd(message);
    assert.equal(sent.length, 0, `${label} must not be nudged`);
  }
});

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

test("only tool results share the output budget, fresh on the next turn", async () => {
  const handlers = ext("read-guard.ts").handlers;
  const [guard] = handlers.get("message_end");
  const ctx = { getContextUsage: () => ({ tokens: 20000, contextWindow: 32768 }), ui: { notify() {} } };
  const read = { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(14000) }] };
  const failed = { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "x".repeat(35000) }] };
  for (const role of ["assistant", "user", "system", "custom"]) {
    assert.equal(await guard({ message: { role, content: failed.content } }, ctx), undefined);
  }
  // Both share one snapshot of the turn's usage. Each fits alone.
  const finish = message => guard({ message }, ctx);
  assert.equal(await finish(read), undefined);
  assert.match((await finish(read)).message.content[0].text, /output trimmed/);
  const [start] = handlers.get("turn_start");
  await start({}, ctx);
  const { message } = await finish(failed);
  assert.equal(message.isError, true);
  assert.match(message.content[0].text, /tool failed, output trimmed/);
  assert.equal((await finish(read)).message.content[0].text, "[text omitted]");
  await start({}, ctx);
  assert.equal(await finish(read), undefined);
});

async function workerFixture(t, loaded = result) {
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  const ready = sandboxState.ready;
  t.after(() => { sandboxState.ready = ready; });
  sandboxState.ready = true;
  const provider = { timeoutMs: 10800000, maxRetries: 0, maxRetryDelayMs: 10000 };
  const retry = { provider, maxRetries: 2, baseDelayMs: 1 };
  t.mock.method(loaded.runtime, "getActiveTools", () => ["read", "bash"]);
  const registered = ["read", "bash"].map(name => ({ name }));
  t.mock.method(loaded.runtime, "getAllTools", () => registered);
  t.mock.method(loaded.runtime, "getSettings", () => ({ retry }));
  const usage = t.mock.method(loaded.runtime, "appendUsage", () => {});
  const tool = loaded.extensions.find(e => e.path.endsWith("subagent.ts")).tools.get("subagent").definition;
  const calls = ["read", "bash"].map(name => ({ type: "toolCall", name, id: name, arguments: {} }));
  const file = "x".repeat(14000), requests = [], replies = [];
  const ctx = {
    cwd, model: { contextWindow: 32768, maxTokens: 250000 }, tools: calls,
    sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 200000 }), ui: { notify() {} },
    modelRegistry: { streamSimple(_model, { messages }, options) {
      requests.push({ messages: messages.slice(), options });
      return { result: () => ({ role: "assistant", content: [], usage: { totalTokens: 10000 }, ...replies.shift(), timestamp: Date.now() }) };
    } },
    async executeTool(toolName) {
      return { result: { content: [{ type: "text", text: file }] }, isError: toolName === "bash" };
    },
  };
  const run = (signal, tasks, mode) => tool.execute("outer", tasks ? { tasks, mode } : { tasks: ["Check both"], mode: "work" }, signal, undefined, ctx);
  return { calls, ctx, file, provider, registered, replies, requests, retry, run, tool, usage };
}
const says = text => ({ stopReason: "stop", content: [{ type: "text", text }] });
const reportNote = /This is your last reply\. Do not call tools\. Report what you found/;

test("subagent: budget pending reads in the worker, inherit request settings and report failures", async t => {
  const { calls, file, provider, replies, requests, run, usage } = await workerFixture(t);
  replies.push(
    { stopReason: "toolUse", content: calls, usage: { totalTokens: 16000 } },
    { stopReason: "length" },
  );
  const failed = await run();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /limit/i);
  assert.match(failed.content[0].text, /partial changes/);
  assert.equal(usage.mock.callCount(), 2);
  for (const [key, value] of Object.entries(provider)) assert.equal(requests[0].options[key], value);
  const reads = requests[1].messages.slice(-2).map(m => m.content[0].text);
  assert.equal(reads[0].length, file.length);
  assert.match(reads[1], /tool failed, output trimmed/);
  assert.equal(requests[1].messages.at(-1).isError, true);
  await assert.rejects(run(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(requests.length, 2);
  replies.push({ stopReason: "error" });
  assert.match((await run()).content[0].text, /Model stopped \(error\)\..*partial changes/);
});

test("subagent: retry a textual call once between valid calls, execute only structured calls", async t => {
  const { calls, ctx, replies, requests, run, usage } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const malformed = says('<tool_call>{"name":"read","arguments":');
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(malformed, read, says("Finished"));
  const fixed = await run();
  assert.equal(fixed.isError, false);
  assert.match(fixed.content[0].text, /^Task 1: Finished/);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(usage.mock.callCount(), 3);
  assert.equal(requests[1].messages.at(-2).content, malformed.content);
  assert.match(requests[1].messages.at(-1).content, /Re-issue/);
  replies.push(malformed, malformed);
  const failed = await run();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /tool call.*partial changes/i);
  assert.equal(requests.length, 5);
  assert.equal(execute.mock.callCount(), 1);
  replies.push(malformed, read, malformed, read, says("Finished"));
  assert.match((await run()).content[0].text, /^Task 1: Finished/, "a valid call allows another retry");
  assert.equal(requests.length, 10);
  replies.push(...Array(49).fill(read), malformed);
  assert.equal((await run()).isError, true);
  assert.equal(requests.length, 10 + 50, "repair cannot extend the turn limit");
});

test("subagent: a worker that reaches a limit reports what it found and is marked unfinished", async t => {
  const { calls, ctx, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const read = { stopReason: "toolUse", content: [calls[0]] };
  const reads = count => ({ stopReason: "toolUse", content: Array(count).fill(calls[0]) });
  const early = async () => {
    const report = await run();
    assert.equal(report.isError, false);
    assert.match(report.content[0].text, /^Task 1: \[Stopped early\. The task may be unfinished\.\]\nFindings/);
    // Some chat templates reject a user message right after tool results.
    const last = requests.at(-1).messages.at(-1);
    assert.equal(last.role, "toolResult");
    assert.match(last.content.at(-1).text, reportNote);
    assert.doesNotMatch(JSON.stringify(requests.at(-2).messages), reportNote);
  };
  replies.push(...Array(49).fill(read), says("Findings"));
  await early();
  assert.equal(requests.length, 50);
  replies.push(...Array(50).fill(read));
  assert.match((await run()).content[0].text, /Failed\. No final report/);
  assert.equal(requests.length, 100);

  // The context fills up long before the request limit.
  requests.length = 0;
  replies.push(read, { ...read, usage: { totalTokens: 21000 } }, says("Findings"));
  await early();
  assert.equal(requests.length, 3);

  // Tool calls run out exactly, or a batch would pass the limit. That batch does not run.
  const small = t.mock.method(ctx, "executeTool", async () => ({ result: { content: [{ type: "text", text: "ok" }] }, isError: false }));
  replies.push(reads(200), says("Findings"));
  await early();
  assert.equal(small.mock.callCount(), 200);
  replies.push(reads(150), reads(51), says("Findings"));
  await early();
  assert.equal(small.mock.callCount(), 350);

  // A reply that was cut off is not an answer, but a cut-off report still is.
  replies.push(read, { ...says("Half an ans"), stopReason: "length" }, { ...says("Findings, cut"), stopReason: "length" });
  await early();
  assert.ok(execute.mock.callCount() > 0);
});

test("subagent: a request that overflows the server is asked once more without the newest results", async t => {
  const { calls, file, replies, requests, run } = await workerFixture(t);
  const overflow = { stopReason: "error", errorMessage: "the request exceeds the available context size, try increasing it" };
  const both = { stopReason: "toolUse", content: calls };
  replies.push(both, both, overflow, says("Findings"));
  const report = await run();
  assert.match(report.content[0].text, /Stopped early.*Findings/s);
  const texts = requests[3].messages.filter(m => m.role === "toolResult").map(m => m.content.map(c => c.text));
  assert.equal(texts[0][0], file, "older results stay");
  assert.deepEqual(texts[2], ["[text omitted]"]);
  assert.equal(texts[3][0], "[tool failed]");
  assert.match(texts[3][1], reportNote);

  // The request for the report can be the one that does not fit.
  requests.length = 0;
  replies.push({ ...both, usage: { totalTokens: 21000 } }, overflow, says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.match(requests[1].messages.at(-1).content.at(-1).text, reportNote);
  assert.match(requests[2].messages.at(-1).content.at(-1).text, reportNote);

  requests.length = 0;
  replies.push(both, overflow, overflow);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): the request exceeds/);
  assert.equal(requests.length, 3);
  replies.push(overflow);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): the request exceeds/);
  assert.equal(requests.length, 4, "nothing to report yet, and the same prompt would fail again");
});

test("subagent: server errors are retried like the main agent's and reported in the server's words", async t => {
  const { replies, requests, retry, run } = await workerFixture(t);
  const busy = { stopReason: "error", errorMessage: "503 server overloaded" };
  replies.push(busy, busy, says("Finished"));
  assert.match((await run()).content[0].text, /^Task 1: Finished/);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].messages, requests[0].messages);
  replies.push(busy, busy, busy);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): 503 server overloaded\. Check/);
  assert.equal(requests.length, 6);
  replies.push({ stopReason: "error", errorMessage: "400 bad\n template\u001b[2J " + "x".repeat(1000) });
  const { text } = (await run()).content[0];
  assert.match(text, /\(error\): 400 bad template/);
  assert.ok(!text.includes("\u001b") && text.length < 450, text);
  assert.equal(requests.length, 7, "an error that would come back is not retried");
  retry.enabled = false;
  replies.push(busy);
  await run();
  assert.equal(requests.length, 8);

  // Cancelling also ends the wait before a retry.
  Object.assign(retry, { enabled: true, baseDelayMs: 60000 });
  replies.push(busy);
  const abort = new AbortController();
  const waiting = run(abort.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(requests.length, 9);
});

test("subagent: retry replies of doubled tool names without replaying or running them", async t => {
  const { calls, ctx, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const reply = (...names) => ({ stopReason: "toolUse", content: names.map(name => ({ type: "toolCall", id: name, name, arguments: {} })) });
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(reply("bash.bash"), reply("bash.bash", "read.read"), read, says("Finished"));
  const fixed = await run();
  assert.equal(fixed.isError, false);
  assert.match(fixed.content[0].text, /Finished/);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0]), ["read"]);
  const [first, second, third, last] = requests.map(request => request.messages);
  for (const retry of [second, third]) {
    assert.match(retry[0].content, /Unknown tool\. Nothing ran/);
    assert.deepEqual([{ ...retry[0], content: first[0].content }, ...retry.slice(1)], first, "only the note differs");
  }
  assert.deepEqual(last[0], first[0], "the note is gone after a valid call");
  assert.equal(last.length, 4);
  const before = requests.length;
  replies.push(...Array(4).fill(reply("bash.bash")));
  assert.match((await run()).content[0].text, /Failed\. Worker kept using invalid doubled tool names/);
  assert.equal(requests.length, before + 4, "the fourth in a row stops a worker with nothing to report");
  replies.push(...Array(3).fill(reply("bash.bash")), read, ...Array(4).fill(reply("bash.bash")), says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.equal(requests.length, before + 4 + 9, "a valid call resets the count");
  assert.equal(execute.mock.callCount(), 2);
});

test("subagent: an unavailable tool or invalid arguments return an error, and only valid calls run", async t => {
  const { calls, ctx, registered, replies, requests, run } = await workerFixture(t);
  const execute = t.mock.method(ctx, "executeTool");
  const named = name => ({ type: "toolCall", id: name, name, arguments: {} });
  const reply = (...content) => ({ stopReason: "toolUse", content });
  const broken = { ...calls[0], id: "broken", argumentsError: "Unexpected end of input" };
  registered.push({ name: "read.read" }, { name: "edit" });
  // Doubled next to a valid call, registered under that dotted name, not offered here, and broken.
  replies.push(reply(named("bash.bash"), calls[0]), reply(named("read.read"), named("edit")), reply(broken), reply(calls[0]), says("Finished"));
  const report = await run();
  assert.equal(report.isError, false);
  assert.match(report.content[0].text, /^Task 1: Finished/);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments[0]), ["read", "read"]);
  const results = requests.at(-1).messages.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(m => [m.toolCallId, m.isError]),
    [["bash.bash", true], ["read", false], ["read.read", true], ["edit", true], ["broken", true], ["read", false]]);
  assert.equal(results[0].content[0].text, "Tool bash.bash is not available. Use one of: read, bash.");
  assert.match(results[4].content[0].text, /Invalid arguments for tool read: Unexpected end/);

  const before = requests.length;
  replies.push(...Array(3).fill(reply(named("foo"))));
  assert.match((await run()).content[0].text, /Failed\. Worker kept making invalid tool calls/);
  assert.equal(requests.length, before + 3);
  replies.push(reply(calls[0]), ...Array(3).fill(reply(broken)), says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  assert.equal(execute.mock.callCount(), 3);
});

test("subagent: reads overlap, work runs in order and stops at an unfinished task, and a batch shares its report space", async t => {
  const { ctx, requests, run } = await workerFixture(t);
  const answer = { role: "assistant", stopReason: "stop", usage: {}, content: [{ type: "text", text: "x".repeat(20000) }] };
  let open = 0, peak = 0;
  const failing = new Set();
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ async result() {
    requests.push(messages);
    peak = Math.max(peak, ++open);
    await new Promise(resolve => setImmediate(resolve));
    open--;
    return failing.has(messages[1].content.split("\n")[0]) ? { ...answer, stopReason: "error" } : answer;
  } });
  const started = () => requests.map(messages => messages[1].content.split("\n")[0]);
  const tasks = Array.from({ length: 8 }, (_, i) => "Task " + i);
  const reads = await run(undefined, tasks);
  assert.equal(peak, 3);
  assert.deepEqual(started(), tasks);
  assert.equal(reads.isError, false);
  assert.match(requests[0][1].content, /at most 6000 characters/);
  for (const { text } of reads.content.slice(1)) assert.equal(text.match(/x+/)[0].length, 6000);
  const single = await run(undefined, ["One"]);
  assert.equal(single.content[0].text.match(/x+/)[0].length, 16000);
  assert.equal(requests.at(-1)[0].content, requests[0][0].content, "servers can reuse the system prompt across batches");

  peak = requests.length = 0;
  failing.add("Task 2");
  const edits = await run(undefined, tasks.slice(0, 5), "work");
  assert.equal(peak, 1);
  assert.deepEqual(started(), ["Task 0", "Task 1", "Task 2"]);
  assert.equal(edits.isError, true);
  assert.equal(edits.content[0].text, "Task 1 OK, Task 2 OK, Task 3 failed, Task 4 skipped, Task 5 skipped\n");
  assert.match(edits.content[3].text, /Failed.*partial changes/);
  assert.equal(edits.content[4].text, "Task 4: Not started, since an earlier task did not finish.");

  // Cancelling stops the queue instead of moving on to the next edit.
  requests.length = 0;
  const abort = new AbortController();
  const cancelled = run(abort.signal, ["A", "B"], "work");
  while (!requests.length) await null;
  abort.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(requests.length, 1);
});

test("subagent: an edit that stopped early keeps the next edit from starting, but not the next read", async t => {
  const { calls, replies, requests, run } = await workerFixture(t);
  const full = { stopReason: "toolUse", content: [calls[0]], usage: { totalTokens: 21000 } };
  replies.push(full, says("Half done"));
  const edits = await run(undefined, ["First", "Second"], "work");
  assert.equal(edits.content[0].text, "Task 1 stopped early, Task 2 skipped\n");
  assert.match(edits.content[1].text, /may be unfinished\.\]\nHalf done/);
  assert.equal(edits.isError, true);
  assert.equal(requests.length, 2);
  // All three overlap, so the third answers before the first two report.
  replies.push(full, full, says("All"), says("Some"), says("Some"));
  const reads = await run(undefined, ["First", "Second", "Third"]);
  assert.equal(reads.content[0].text, "Task 1 stopped early, Task 2 stopped early, Task 3 OK\n");
  assert.equal(reads.isError, false);
});

/** The subagent extension by itself, with these settings per server in models.json. */
async function subagentWith(t, servers) {
  const models = join(agentDir, "models.json");
  writeFileSync(models, JSON.stringify({ providers: Object.fromEntries(
    Object.entries(servers).map(([id, settings]) => [id, { baseUrl: "http://127.0.0.1:9/v1", ...settings }])) }));
  t.after(() => rmSync(models, { force: true }));
  const loaded = await discoverAndLoadExtensions([join(PKG_ROOT, "extensions", "subagent.ts")], cwd, agentDir);
  assert.deepEqual(loaded.errors, []);
  return { ...await workerFixture(t, loaded), models, command: loaded.extensions[0].commands.get("subagents") };
}

test("subagent: maxSubagents sets how many reads overlap for its own server and allows a larger batch", async t => {
  const { ctx, run, tool } = await subagentWith(t, { big: { maxSubagents: 12 }, small: { maxSubagents: 1 }, other: {} });
  assert.equal(tool.parameters.properties.tasks.maxItems, 12);
  assert.equal(ext("subagent.ts").tools.get("subagent").definition.parameters.properties.tasks.maxItems, 8);
  let open = 0, peak = 0;
  ctx.modelRegistry.streamSimple = () => ({ async result() {
    peak = Math.max(peak, ++open);
    await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", usage: {}, ...says("Finished") };
  } });
  const tasks = Array.from({ length: 12 }, (_, i) => "Task " + i);
  for (const [provider, mode, expected] of [["big", "read", 12], ["small", "read", 1], ["other", "read", 3], ["big", "work", 1]]) {
    peak = 0;
    ctx.model = { ...ctx.model, provider };
    assert.equal((await run(undefined, tasks, mode)).isError, false);
    assert.equal(peak, expected, `${provider} ${mode}`);
  }
});

const noMemory = { stopReason: "error", errorMessage: "400 oMLX prefill memory guard rejected this prompt: Prefill would require ~50.1 GB peak" };

test("subagent: a server that runs out of memory gets fewer workers at once for the rest of the session", async t => {
  const { ctx, retry, run } = await subagentWith(t, { omlx: { maxSubagents: 12 }, other: {} });
  retry.enabled = false;
  const notices = [];
  ctx.ui.notify = (text, level) => notices.push([level, text]);
  let open = 0, peak = 0, fits = 3, asked = [];
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ async result() {
    const task = messages[1].content.split("\n")[0];
    asked.push(task);
    peak = Math.max(peak, ++open);
    const refused = open > fits;
    const reply = refused ? noMemory : says("Report on " + task);
    // A refusal comes back before any answer, so the limit drops before a slot is free.
    for (let i = refused ? 1 : 3; i; i--) await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", usage: {}, ...reply };
  } });
  const batch = async (provider, count) => {
    peak = 0;
    asked = [];
    ctx.model = { ...ctx.model, provider };
    const tasks = Array.from({ length: count }, (_, i) => "Task " + i);
    const { content, isError } = await run(undefined, tasks);
    assert.equal(isError, false, content[0].text);
    assert.deepEqual(content.slice(1).map(c => c.text), tasks.map((task, i) => `Task ${i + 1}: Report on ${task}`));
    return peak;
  };
  assert.equal(await batch("omlx", 12), 12);
  // Nine requests failed together, which halved the limit once. Six were still too many.
  assert.deepEqual(notices.map(([level, text]) => [level, text.match(/run (\w+) at a time/)[1]]), [["warning", "6"], ["warning", "3"]]);
  assert.equal(notices[1][1], "Pion: omlx ran out of memory. Subagents now run 3 at a time, for this session only. To make this permanent: /subagents 3");
  assert.equal(await batch("omlx", 12), 3, "the next call starts at the lowered number");
  assert.equal(notices.length, 2);

  // Another server keeps its own number. Tasks that already began go before new ones.
  fits = 1;
  assert.equal(await batch("other", 4), 3);
  assert.deepEqual(asked.slice(0, 3), ["Task 0", "Task 1", "Task 2"]);
  assert.equal(asked.at(-1), "Task 3");
  assert.match(notices[2][1], /other ran out of memory.*run one at a time, for this session only\. To make this permanent: \/subagents 1$/);
  assert.equal(await batch("other", 4), 1);
  assert.equal(notices.length, 3);
});

test("subagent: /subagents shows and changes the number for the active model's server", async t => {
  const { ctx, retry, run, command, models } = await subagentWith(t, { omlx: {}, other: { maxSubagents: 4 } });
  const { providerState } = await import("../lib/provider-state.mjs");
  retry.enabled = false;
  const notices = [];
  ctx.ui.notify = (text, level) => notices.push([level, text]);
  const reply = async (args, level, pattern) => {
    await command.handler(args, ctx);
    const [shown, text] = notices.pop();
    assert.equal(shown, level, text);
    assert.match(text, pattern);
  };
  await reply("", "error", /Select a model first/);
  ctx.model = { ...ctx.model, provider: "other" };
  await reply("", "info", /other runs up to 4 read-only subagents at once \(set by you\)/);
  ctx.model = { ...ctx.model, provider: "omlx" };
  await reply("", "info", /omlx runs up to 3 read-only subagents at once \(Pion's default\)\. Use \/subagents <1-16> to change it.*edit always run one after another/);
  for (const wrong of ["0", "17", "2.5", "-1", "lots", "3 4"]) await reply(wrong, "error", /from 1 to 16/);

  let open = 0, peak = 0, fits = 16;
  ctx.modelRegistry.streamSimple = () => ({ async result() {
    peak = Math.max(peak, ++open);
    const refused = open > fits;
    for (let i = refused ? 1 : 3; i; i--) await new Promise(resolve => setImmediate(resolve));
    open--;
    return { role: "assistant", content: [], usage: {}, ...(refused ? noMemory : says("Done")) };
  } });
  const batch = async () => { peak = 0; assert.equal((await run(undefined, Array(8).fill("Task"))).isError, false); return peak; };
  // It works at once, and the next session finds it in the file.
  await reply("6", "info", /omlx now runs up to 6.*Saved in models\.json.*server's memory/);
  assert.equal(await batch(), 6);
  assert.deepEqual(JSON.parse(readFileSync(models, "utf8")).providers.omlx, { baseUrl: "http://127.0.0.1:9/v1", maxSubagents: 6 });
  await reply("", "info", /runs up to 6 .*set by you/);

  // What Pion lowered can be raised again.
  fits = 3;
  await batch();
  assert.match(notices.pop()[1], /run 3 at a time/);
  assert.equal(providerState.subagents.get("omlx").lowered, 3);
  await reply("", "info", /runs up to 3 .*lowered from 6 because it ran out of memory\. Use \/subagents 6 to try 6 again/);
  fits = 16;
  assert.equal(await batch(), 3);
  await reply("6", "info", /now runs up to 6/);
  assert.equal(await batch(), 6);

  await reply("2", "info", /now runs up to 2 read-only subagents at once\. Saved in models\.json for later sessions\.$/);
  await reply("12", "info", /more than 8 tasks after you restart/);
  // A new session loads the extension again. It keeps the saved number, not the lowered one.
  providerState.subagents.get("omlx").lowered = 1;
  await discoverAndLoadExtensions([join(PKG_ROOT, "extensions", "subagent.ts")], cwd, agentDir);
  assert.deepEqual(providerState.subagents.get("omlx"), { most: 12, source: "models.json" });
  writeFileSync(models, "{ broken");
  await reply("5", "warning", /now runs up to 5 .*This session only.*Add "maxSubagents": 5 to omlx/);
  assert.equal(readFileSync(models, "utf8"), "{ broken");
  assert.equal(await batch(), 5);
  assert.deepEqual(command.getArgumentCompletions("1").map(c => c.value), ["1", "16"]);
});

test("subagent: a worker that runs out of memory alone reports what it has", async t => {
  const { calls, ctx, file, replies, requests, run } = await subagentWith(t, { omlx: {} });
  ctx.model = { ...ctx.model, provider: "omlx" };
  const read = { stopReason: "toolUse", content: [calls[0]] };
  replies.push(read, read, noMemory, says("Findings"));
  assert.match((await run()).content[0].text, /Stopped early.*Findings/s);
  const results = requests[3].messages.filter(m => m.role === "toolResult").map(m => m.content.map(c => c.text));
  assert.equal(results[0][0], file);
  assert.equal(results[1][0], "[text omitted]");
  assert.match(results[1][1], /the limit of the server's memory\. This is your last reply/);
  replies.push(noMemory);
  assert.match((await run()).content[0].text, /Failed\. Model stopped \(error\): 400 oMLX prefill memory guard/);
  assert.equal(requests.length, 5, "the same prompt alone would fail again");

  // Two workers: the first waits for the second, tries again alone, then reports.
  const { streamSimple } = ctx.modelRegistry, order = [];
  let finish;
  const first = [read, noMemory, noMemory, says("Findings")];
  const answer = reply => ({ role: "assistant", content: [], usage: {}, ...reply, timestamp: Date.now() });
  ctx.modelRegistry.streamSimple = (_model, { messages }) => ({ result() {
    const task = messages[1].content.split("\n")[0];
    order.push(task);
    if (task === "Second") return new Promise(resolve => { finish = () => { order.push("Second is done"); resolve(answer(says("All of it"))); }; });
    if (first.length === 3) setTimeout(() => finish(), 20);
    return answer(first.shift());
  } });
  const both = await run(undefined, ["First", "Second"]);
  assert.equal(both.content[0].text, "Task 1 stopped early, Task 2 OK\n");
  assert.match(both.content[1].text, /Findings/);
  assert.deepEqual(order, ["First", "Second", "First", "Second is done", "First", "First"]);
  ctx.modelRegistry.streamSimple = streamSimple;

  // Cancelling also reaches a worker that waits for the others.
  const abort = new AbortController();
  let open = 0;
  ctx.model = { ...ctx.model, provider: "elsewhere" };
  ctx.modelRegistry.streamSimple = (_model, _context, { signal }) => ({ result: () => open++ === 0
    ? { role: "assistant", content: [], usage: {}, ...noMemory }
    : new Promise(resolve => signal.addEventListener("abort", () => resolve({ role: "assistant", content: [], usage: {}, stopReason: "aborted" }))) });
  const waiting = run(abort.signal, ["A", "B"]);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(open, 2);
  abort.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(open, 2, "nothing is sent after cancelling");
});

test("subagent: tell a server without memory from other failures", async () => {
  const { isOutOfMemory } = await import("../lib/subagent.mjs");
  const error = errorMessage => ({ stopReason: "error", errorMessage });
  for (const text of [noMemory.errorMessage,
    "oMLX memory guard: Request aborted mid-prefill: process memory limit exceeded (usage 45.1 GB)",
    "Memory limit exceeded during prefill (chunked) at 4096/9000 tokens: 45.1GB exceeds physical cap 44.0GB (after reclaim)",
    "Prefill context too large for available memory",
    "Request could not be admitted because no request or cache cleanup progress was observed for 60.0s (admission_paused).",
    "500 CUDA out of memory", "[METAL] Command buffer execution failed: Insufficient Memory"]) assert.ok(isOutOfMemory(error(text)), text);
  for (const reply of [error("503 server overloaded"), error("the request exceeds the available context size"), error(undefined),
    error("Request could not be admitted because store-cache cleanup stayed full for 60.0s"),
    { stopReason: "stop", errorMessage: "out of memory" }]) assert.ok(!isOutOfMemory(reply), reply.errorMessage);
});

test("subagent: a long success cannot hide another worker's failure when reports are trimmed", async t => {
  const { ctx, replies, run } = await workerFixture(t);
  replies.push(says("x".repeat(7990)), { stopReason: "error" });
  const batch = await run(undefined, ["Long", "Failed"]);
  assert.equal(batch.isError, true);
  const handlers = ext("read-guard.ts").handlers;
  const shown = async (batch, tokens) => {
    ctx.getContextUsage = () => ({ tokens, contextWindow: 32768 });
    await handlers.get("turn_start")[0]({}, ctx);
    const changed = await handlers.get("message_end")[0]({ message: { ...batch, role: "toolResult", toolName: "subagent" } }, ctx);
    return changed?.message.content ?? batch.content;
  };
  for (const room of [2000, 20, 0]) {
    const content = await shown(batch, 26624 - room);
    assert.match(content[0].text, /^Task 1 OK.*Task 2 failed/);
    if (room === 2000) assert.match(content[0].text, /Task 1: xxx.*output trimmed/s);
  }

  // Reports are sized to the parent's free room up front, so none is cut off the end.
  const tasks = Array.from({ length: 8 }, (_, i) => "Task " + i);
  for (const tokens of [4000, 14000, 20000, 24000]) {
    ctx.getContextUsage = () => ({ tokens, contextWindow: 32768 });
    replies.push(...tasks.map(() => says("Found it.\n".repeat(2000))));
    const content = await shown(await run(undefined, tasks), tokens);
    assert.equal(content.length, 9, `${tokens} tokens used`);
    const lengths = content.slice(1).map(c => c.text.length);
    assert.ok(Math.min(...lengths) >= 500 && new Set(lengths).size === 1, `${tokens}: ${lengths}`);
  }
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

test("guard rechecks a stricter secret policy after a confirmation", async () => {
  const policy = join(agentDir, "policy.json");
  const ui = { confirm: async () => { writeFileSync(policy, '{"secretGuard":"block"}'); return true; } };
  const { sandboxState } = await import("../lib/sandbox-state.mjs");
  try {
    const result = await fireToolCall("read", { path: "cert.pem" }, ui);
    assert.match(result?.reason, /blocked by policy/);
  } finally {
    rmSync(policy, { force: true });
    sandboxState.allowances.secretPaths = [];
  }
});

test("guard: a refused prompt blocks and is not remembered as an allowance", async () => {
  let asked = 0;
  const ui = { confirm: async () => (asked++, false) };
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal((await fireToolCall("read", { path: "~/.pion-test/secrets.pem" }, ui))?.block, true);
  assert.equal(asked, 2, "a refusal must be asked again, not cached as denial-forever");
});

test("provider: a fresh session names the actual fallback and the picker's save shortcut", async t => {
  const settings = join(agentDir, "settings.json"), keys = join(agentDir, "keybindings.json");
  t.after(() => { rmSync(settings, { force: true }); rmSync(keys, { force: true }); });
  writeFileSync(settings, JSON.stringify({ defaultProvider: "old", defaultModel: "org/q:6" }));
  const notices = [];
  const ui = { notify: (text, level) => notices.push({ text, level }) };
  const start = (model, reason = "startup", previous) => sessionStart(ext("provider.ts"), ui, {
    hasUI: true, model, sessionManager: { buildSessionProjection: () =>
      ({ messages: previous ? [{ role: "user" }] : [], model: previous }) },
  }, reason);
  const fallback = { provider: "other", id: "org/q:6" };
  const { diagnostics } = await import("../lib/doctor.mjs");
  await start(fallback, "resume", { provider: "old", modelId: "org/q:6" });
  assert.match((await diagnostics(cwd, { model: fallback })).fallbackReason, /could not restore old\/org\/q:6.*models.json/);
  await start(fallback, "startup", { provider: "other", modelId: "org/q:6" });
  assert.deepEqual(notices, []);
  assert.match((await diagnostics(cwd, { model: fallback })).selectionReason, /restored the model/);
  await start(fallback);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].text, /old\/org\/q:6.*other\/org\/q:6.*\/model.*Ctrl\+S/s);
  assert.match((await diagnostics(cwd, { model: fallback })).fallbackReason, /models.json/);
  writeFileSync(keys, JSON.stringify({ "app.models.save": "ctrl+y" }));
  const { Agent } = await import("@earendil-works/pi-agent-core");
  await start(new Agent({ streamFn: () => {} }).state.model, "new");
  assert.match(notices.at(-1).text, /No model is available.*\/doctor.*Ctrl\+Y/s);
  const empty = await diagnostics(cwd, { model: undefined });
  assert.equal(empty.fallbackReason, undefined);
  assert.match(empty.selectionReason, /models.json/);
});

async function modelServer(t, respond) {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    respond(req.url, res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("print recovery restores only terminal overflows or length stops and leaves successful retries alone", async () => {
  const [settle] = ext("provider.ts").handlers.get("agent_before_settle");
  const text = { type: "text", text: "partial" };
  const reply = { type: "message", id: "a", message: { role: "assistant", stopReason: "length",
    content: [{ type: "thinking", thinking: "private" }, text] } };
  const omission = { type: "context_edit", targetId: "a", replacement: null };
  const finish = (mode, ...entries) => settle({
    entries: [], context: { contextEntries: entries.map(sourceEntry => ({ sourceEntry })) },
  }, { mode });
  assert.deepEqual(await finish("print", reply, omission), { entries: [{ ...omission, replacement: { content: [text] } }] });
  for (const mode of ["tui", "rpc", "json"]) assert.equal(await finish(mode, reply, omission), undefined);
  assert.equal(await finish("print", reply, omission, { type: "message", id: "b" }), undefined);
  assert.equal(await finish("print", reply, { ...omission, targetId: "other" }), undefined);
  assert.equal(await finish("print", { ...reply, message: { ...reply.message, stopReason: "error" } }, omission), undefined);
  const overflow = { ...reply, message: { ...reply.message, stopReason: "error", errorMessage: "maximum context length exceeded" } };
  assert.deepEqual(await finish("print", overflow, omission), { entries: [{ ...omission, replacement: { content: [text] } }] });
  assert.equal(await finish("print", overflow, omission, { ...reply, id: "b" }), undefined);
});

// Registration has broken silently on pi upgrades. Check what actually
// reached the registry, including endpoints with no context metadata.
test("provider registers discovered models, fallback windows and explicit limits", { skip: await noLocalServer() }, async t => {
  const { DEFAULT_CONTEXT_WINDOW } = await import("../lib/endpoints.mjs");
  const base = await modelServer(t, (url, res) => {
    if (url === "/v1/models") res.end(JSON.stringify({ data: [
      { id: "test/model-a", context_length: 4242 },
      { id: "small-output", max_output_tokens: 8192 },
      { id: "large-output", max_completion_tokens: 500000 },
    ] }));
    else if (url === "/bare/v1/models") res.end(JSON.stringify({ data: [{ id: "nameless/model" }] }));
    else { res.writeHead(404); res.end("{}"); } // No optional LM Studio metadata.
  });
  const baseUrl = base + "/v1";
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    stub: { baseUrl }, capped: { baseUrl, maxTokens: 100000 }, bare: { baseUrl: base + "/bare/v1" },
  } }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ stub: { type: "api_key", key: "k" } }));
  const fresh = await discoverAndLoadExtensions([PKG_ROOT], cwd, agentDir);
  assert.deepEqual(fresh.errors, []);
  const registered = name => fresh.runtime.pendingProviderRegistrations.find(r => r.name === name)?.config;
  const model = (name, id) => registered(name)?.models.find(m => m.id === id);
  assert.equal(registered("stub")?.baseUrl, baseUrl);
  const discovered = model("stub", "test/model-a");
  assert.equal(discovered?.contextWindow, 4242);
  // Pi fits each reply into the remaining window. Keep the configured ceiling.
  assert.equal(discovered.maxTokens, 250000);
  assert.equal(model("stub", "large-output")?.maxTokens, 250000);
  assert.equal(model("stub", "small-output")?.maxTokens, 8192);
  assert.equal(model("capped", "small-output")?.maxTokens, 100000, "an explicit setting overrides discovery");
  assert.equal(model("bare", "nameless/model")?.maxTokens, 250000);
  assert.equal(model("capped", "test/model-a")?.maxTokens, 100000);
  assert.equal(model("bare", "nameless/model")?.contextWindow, DEFAULT_CONTEXT_WINDOW);
});

test('provider diagnostics distinguish authentication, empty, malformed, unreachable and available endpoints', { skip: await noLocalServer() }, async t => {
  const { providerState } = await import('../lib/provider-state.mjs');
  const base = await modelServer(t, (url, res) => {
    const provider = url.split('/')[1];
    if (url.includes('/api/')) { res.writeHead(401); res.end('optional metadata unavailable'); }
    else if (provider === 'unauthorized' || provider === 'forbidden') { res.writeHead(provider === 'unauthorized' ? 401 : 403); res.end('RESPONSE_SECRET'); }
    else if (provider === 'embeddings') res.end(JSON.stringify({ data: [{ id: 'vectors', type: 'embeddings' }] }));
    else if (provider === 'invalid') res.end('RESPONSE_SECRET');
    else if (provider === 'wrongshape') res.end('{"unexpected":true}');
    else if (provider === 'failed') { res.writeHead(503); res.end('{}'); }
    else if (provider === 'timeout') { /* let the discovery timeout fire */ }
    else res.end(JSON.stringify({ data: provider === 'available' ? [{ id: 'model' }] : [] }));
  });
  const expected = {
    available: 'available', empty: 'no models returned', embeddings: 'no chat models returned', unauthorized: 'authentication rejected (HTTP 401)',
    forbidden: 'authentication rejected (HTTP 403)', invalid: 'invalid model list', wrongshape: 'invalid model list',
    failed: 'discovery failed (HTTP 503)', timeout: 'discovery timed out', unreachable: 'endpoint unreachable',
  };
  try {
    const providers = Object.fromEntries(Object.keys(expected).map(id => [id, {
      baseUrl: id === 'unreachable' ? 'http://127.0.0.1:1/v1' : `${base}/${id}/v1`,
    }]));
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers }));
    const loaded = await discoverAndLoadExtensions([join(PKG_ROOT, 'extensions/provider.ts'), join(PKG_ROOT, 'extensions/doctor.ts')], cwd, agentDir);
    assert.deepEqual(loaded.errors, []);
    for (const [id, status] of Object.entries(expected)) {
      const actual = providerState.endpoints.get(id);
      assert.equal(actual.status, status, id);
      assert.equal(actual.models, id === 'available' ? 1 : 0, id);
      if (id !== 'available') assert.match(actual.action, /restart Pion/);
    }
    const provider = loaded.extensions.find(e => e.path.endsWith('provider.ts'));
    const doctor = loaded.extensions.find(e => e.path.endsWith('doctor.ts')).commands.get('doctor');
    loaded.runtime.getActiveTools = () => [];
    let output;
    const ctx = { cwd, hasUI: true, ui: { notify: text => output = text }, model: { provider: 'available', id: 'model' },
      sessionManager: { buildSessionProjection: () => ({ messages: [] }) }, modelRegistry: { find: () => undefined } };
    const save = (defaultProvider, defaultModel) =>
      writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider, defaultModel }));
    const report = async () => {
      await doctor.handler('--json', ctx);
      assert.doesNotMatch(output, /RESPONSE_SECRET/);
      return JSON.parse(output);
    };
    save('unauthorized', 'org/old');
    await sessionStart(provider, ctx.ui, ctx);
    assert.match((await report()).fallbackReason, /authentication rejected \(HTTP 401\)/);
    save('available', 'org/old');
    assert.match((await report()).selectionReason, /saved default changed/);
    await sessionStart(provider, ctx.ui, ctx);
    await doctor.handler('', ctx);
    assert.match(output, /Default model: available\/org\/old\nActive model: available\/model\nFallback reason: .*exact default model ID/);
    for (const id of ['another', 'model']) {
      ctx.model = { provider: 'available', id };
      for (const select of provider.handlers.get('model_select')) await select({ source: 'set', model: ctx.model }, ctx);
      assert.match((await report()).selectionReason, /changed during this session/);
    }
    save('available', 'model');
    assert.equal((await report()).fallbackReason, undefined);
    ctx.model = { provider: 'other', id: 'm' };
    await sessionStart(provider, ctx.ui, ctx);
    assert.match((await report()).fallbackReason, /enabledModels/);
  } finally {
    rmSync(join(agentDir, 'settings.json'), { force: true });
  }
});

test("tool-call-repair: only turns pi rejected entirely for doubled names are hidden on retry", () => {
  const hooks = {};
  const flat = ["bash", "read"];
  const registered = [...flat, "foo.bar"];
  let active = flat;
  let stops = 0;
  const notices = [];
  repairFactory({
    on: (name, handler) => { hooks[name] = handler; },
    getActiveTools: () => active,
    getAllTools: () => registered.map(name => ({ name })),
    sendMessage: () => assert.fail("pi already continues after tool errors"),
  });
  const ctx = { abort: () => stops++, ui: { notify: text => notices.push(text) } };
  const system = { role: "system", content: "base", toolsAdded: [{ name: "bash" }], sections: { a: "b" } };
  const user = { role: "user", content: "show my working directory" };
  const pair = (name = "bash.bash") => [
    { role: "assistant", stopReason: "toolUse", content: [
      { type: "thinking", thinking: "private" },
      { type: "toolCall", id: "c", name, arguments: { command: "untrusted" } },
    ] },
    { role: "toolResult", toolCallId: "c", toolName: name, isError: true,
      content: [{ type: "text", text: "Tool " + name + " not found" }] },
  ];
  const retry = (...messages) => hooks.context_with_system({ messages }, ctx)?.messages;
  const original = [system, user, ...pair()];
  const saved = structuredClone(original);
  // A hint on a fresh request can itself trigger a doubled name.
  for (const id of ["Muse-Glimmer-1.5-30B", "other-model"]) {
    for (const tools of [flat, ["read"], [...flat, "foo.bar"]]) {
      active = tools;
      const messages = [{ ...system, toolsAdded: tools.map(name => ({ name })) }, user];
      const before = structuredClone(messages);
      const request = hooks.context_with_system({ messages }, { ...ctx, model: { id } });
      assert.deepEqual(request?.messages ?? messages, before);
      assert.deepEqual(messages, before);
    }
  }
  active = ["read"];
  assert.equal(retry(...original), undefined, "a disabled bash must not trigger a retry hint");
  active = flat;
  const cleaned = retry(...original);
  assert.deepEqual(original, saved);
  assert.equal(cleaned.length, 2);
  assert.deepEqual(cleaned[1], user);
  assert.match(cleaned[0].content, /^base\s+Unknown tool\. Nothing ran/);
  assert.doesNotMatch(cleaned[0].content, /private|untrusted|bash\.bash/);
  assert.deepEqual({ ...cleaned[0], content: "base" }, system);
  const valid = pair("bash");
  valid[1].isError = false;
  valid[1].content[0].text = "/work";
  assert.deepEqual(retry(...original, ...valid, user), [system, user, ...valid, user]);
  const structured = { ...system, content: [{ type: "text", text: "base" }] };
  assert.equal(retry(structured, user, ...pair("read.read"))[0].content[1].type, "text");
  assert.equal(retry(user, ...pair()), undefined);
  for (const name of ["bash", "foo.bar", "foo.foo", "x.bash", "bash.bash.bash", "bash.read"]) {
    assert.equal(retry(system, user, ...pair(name)), undefined);
  }
  registered.push("bash.bash");
  assert.equal(retry(...original), undefined);
  registered.pop();
  active.push("bash.bash");
  assert.equal(retry(...original), undefined);
  active.pop();
  for (const change of [
    (a, r) => { r.isError = false; },
    (a, r) => { r.toolName = "read"; },
    (a, r) => { r.toolCallId = "other"; },
    (a, r) => { r.toolCallId = a.content[1].id = ""; },
    (a, r) => { r.content[0].text += " extra"; },
    (a, r) => { r.content.push({ type: "text", text: "extra" }); },
    a => { a.content.push(valid[0].content[1]); },
  ]) {
    const p = pair();
    change(...p);
    assert.equal(retry(system, user, ...p), undefined);
  }
  // Seen with Glimmer 1.5: one bad call, then two in one reply, then another.
  const batch = (...names) => {
    const turns = names.map((name, i) => {
      const [message, result] = pair(name);
      message.content[1].id = result.toolCallId = "c" + i;
      return [message, result];
    });
    const [first] = turns[0];
    first.content = [first.content[0], ...turns.map(([message]) => message.content[1])];
    return [first, ...turns.map(([, result]) => result)];
  };
  const both = batch("bash.bash", "read.read");
  const hidden = retry(system, user, ...pair(), ...both, ...pair());
  assert.equal(hidden.length, 2);
  assert.match(hidden[0].content, /Unknown tool\. Nothing ran/);
  assert.deepEqual(retry(system, user, ...both, ...valid), [system, user, ...valid]);
  // Any sibling that is not itself a rejected double keeps the turn whole.
  assert.equal(retry(system, user, ...batch("bash.bash", "foo.foo")), undefined);
  assert.equal(retry(system, user, ...both.slice(0, 2)), undefined, "a missing result");
  assert.equal(retry(system, user, both[0], both[2], both[1]), undefined, "results out of order");
  const mixed = batch("bash.bash", "read");
  mixed[2].isError = false;
  mixed[2].content[0].text = "contents";
  assert.equal(retry(system, user, ...mixed), undefined);

  const end = ([message, ...toolResults]) => hooks.turn_end({ message, toolResults }, ctx);
  hooks.agent_start();
  for (const reset of [() => end(valid), () => end(mixed), () => hooks.agent_start()]) {
    end(pair());
    end(both);
    end(pair("read.read"));
    reset();
  }
  // A reply without calls is not a rejected one.
  end([{ role: "assistant", stopReason: "stop", content: [] }]);
  end(pair());
  end(both);
  end(pair());
  assert.equal(stops, 0);
  end(both);
  assert.equal(stops, 1);
  assert.equal(notices.length, 1);
});
