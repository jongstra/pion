// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// Slash commands, completion and the editor in the real pi loader (see extension-fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { PKG_ROOT, piImport, cwd, agentDir, discoverAndLoadExtensions, CombinedAutocompleteProvider, Editor, result, ext, tick, tui, themeStub, sessionStart } from "./extension-fixture.mjs";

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

test('/mode distinguishes command networking from the model in every mode', async t => {
  const { applyMode } = await import('../lib/mode.mjs');
  t.after(() => applyMode(cwd, 'closed'));
  const extension = ext('mode.ts'), command = extension.commands.get('mode');
  for (const [mode, scope] of [['closed', /organization.*No web search/], ['restricted', /approved hosts.*web search/], ['open', /Public internet.*risk/]]) {
    applyMode(cwd, mode);
    const notices = [], statuses = [];
    const ui = { notify: text => notices.push(text), setStatus: (...args) => statuses.push(args), theme: { fg: (_, text) => text } };
    await sessionStart(extension, ui);
    assert.equal(statuses[0][0], 'pion-mode');
    assert.match(statuses[0][1], new RegExp(`Network mode ${mode === 'open' ? 'OPEN' : mode}$`));
    await command.handler('', { cwd, ui });
    const [option] = command.getArgumentCompletions(mode);
    assert.match(option.description, scope);
    assert.ok(notices.at(-1).includes(option.description));
    assert.match(notices.at(-1), /prompts and tool results.*model in every mode/);
    assert.match(notices.at(-1), /outside the command sandbox.*\/sandbox/);
  }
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
  const names = ["settings", "scoped-models", "model", "hotkeys", "compact", "quit", "mode", "context", "sandbox", "allow", "doctor", "revoke"];
  const commands = names.map(name => ({ name, description: name }));
  // An argument that starts with a slash still belongs to its command.
  commands.find(c => c.name === "model").getArgumentCompletions = () => ["sandbox", "mode"].map(label => ({ label, value: label }));
  const base = new CombinedAutocompleteProvider(commands, cwd);
  const wrapped = wrap(base);
  const res = await wrapped.getSuggestions(["/"], 0, 1, {});
  assert.deepEqual(res.items.map((i) => i.label), [
    "mode", "model", "doctor", "allow", "sandbox",
    "revoke", "context", "compact", "hotkeys", "scoped-models",
    "settings", "quit",
  ]);
  for (const line of ["/set", "/mo", "/model /"]) {
    assert.deepEqual(await wrapped.getSuggestions([line], 0, line.length, {}),
      await base.getSuggestions([line], 0, line.length, {}), line);
  }
  assert.equal(typeof wrapped.applyCompletion, "function", "delegation intact");
});

async function contextFixture() {
  const root = mkdtempSync(join(agentDir, 'context-fixture-'));
  for (const dir of ['extensions', 'lib', 'templates', 'node_modules/.bin']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['extensions/context.ts', 'lib/arguments.mjs', 'lib/display.mjs', 'lib/context-catalog.mjs', 'templates/context-catalog.txt']) {
    copyFileSync(join(PKG_ROOT, file), join(root, file));
  }
  const bin = join(root, 'node_modules/.bin/context');
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.log"\ncat "$0.out"\ncat "$0.err" >&2\n', { mode: 0o700 });
  writeFileSync(bin + '.out', '');
  writeFileSync(bin + '.err', '');
  const loaded = await discoverAndLoadExtensions([join(root, 'extensions/context.ts')], cwd, agentDir);
  assert.deepEqual(loaded.errors, []);
  const { handler } = loaded.extensions[0].commands.get('context');
  const output = [];
  const ctx = { ui: { notify: text => output.push(text) } };
  return { handler, bin, output, ctx };
}

test('/context forwards registry arguments and refuses unsupported source options before spawning', async () => {
  const { handler, bin, output, ctx } = await contextFixture();
  await handler('install python 3.11', ctx);
  assert.match(output.at(-1), /source recipe/);
  await handler('install py --server staging', ctx);
  assert.match(output.at(-1), /source recipe/);
  assert.equal(existsSync(bin + '.log'), false);
  await handler('install react 18.2.0 --server staging', ctx);
  assert.equal(readFileSync(bin + '.log', 'utf8'), 'install\nnpm/react\n18.2.0\n--server\nstaging\n');
  for (const [name, id] of [['fastapi', 'pip/fastapi'], ['nextjs', 'npm/next'], ['npm/fastapi', 'npm/fastapi'], ['python', 'python']]) {
    await handler(`search ${name} --server staging`, ctx);
    assert.equal(readFileSync(bin + '.log', 'utf8'), `browse\n${id}\n--server\nstaging\n`);
  }
});

test('/context query keeps the best matches and sends a multiword topic as one argument', async () => {
  const { handler, bin, output, ctx } = await contextFixture();
  const results = Array.from({ length: 6 }, (_, i) => ({
    title: 'Topic ' + i, source: i + '.md', content: 'First line\nSecond line\x1b[2J',
  }));
  writeFileSync(bin + '.out', JSON.stringify({ library: 'guide@1', results }, null, 2));
  writeFileSync(bin + '.err', 'A separate warning\n');
  for (const topic of ['asyncio task groups', "'asyncio task groups'"]) {
    await handler('query guide@1 ' + topic, ctx);
    assert.equal(readFileSync(bin + '.log', 'utf8'), 'query\nguide@1\nasyncio task groups\n');
    assert.match(output.at(-1), /^guide@1\n\n1\. Topic 0 · 0\.md\nFirst line\nSecond line.*6\. Topic 5.*A separate warning$/s);
    assert.doesNotMatch(output.at(-1), /\x1b/);
  }
  writeFileSync(bin + '.err', '');
  writeFileSync(bin + '.out', JSON.stringify({ results: [], message: 'No matches.' }));
  await handler('query guide@1 unknown', ctx);
  assert.equal(output.at(-1), 'No matches.');
  writeFileSync(bin + '.out', 'Plain output');
  await handler('query guide@1 unknown', ctx);
  assert.equal(output.at(-1), 'Plain output');
  await handler('query guide@1 -- --flags', ctx);
  assert.equal(readFileSync(bin + '.log', 'utf8'), 'query\nguide@1\n--\n--flags\n');
});

test('/context keeps long listings in order and bounds oversized results and install logs', async () => {
  const { handler, bin, output, ctx } = await contextFixture();
  const many = Array.from({ length: 30 }, (_, i) => 'package ' + i).join('\n');
  writeFileSync(bin + '.out', many);
  for (const command of ['list', 'search fastapi']) {
    await handler(command, ctx);
    assert.equal(output.at(-1), many);
  }
  await handler('install react', ctx);
  assert.equal(output.at(-1), many.split('\n').slice(-20).join('\n'));
  writeFileSync(bin + '.out', 'first' + 'x'.repeat(70000) + 'last');
  await handler('list', ctx);
  assert.match(output.at(-1), /^firstx+\n\[Results truncated\]$/);
  assert.ok(output.at(-1).length < 66000);
});

test('/context shows a next step instead of opening a picker with no packages', async () => {
  const { handler, bin, output, ctx } = await contextFixture();
  const home = process.env.HOME;
  process.env.HOME = mkdtempSync(join(agentDir, 'empty-docs-'));
  try {
    writeFileSync(bin + '.out', 'No packages installed.\nRun: context add <package.db>');
    for (const command of ['query', 'remove', 'list']) {
      await handler(command, ctx);
      assert.match(output.at(-1), /No offline docs installed.*\/context install/);
    }
    const packages = join(process.env.HOME, '.context/packages');
    mkdirSync(packages, { recursive: true });
    writeFileSync(join(packages, 'guide@1.db'), '');
    ctx.ui.select = (_, items) => items[0];
    ctx.ui.input = () => 'task groups';
    await handler('query', ctx);
    assert.equal(readFileSync(bin + '.log', 'utf8'), 'query\nguide@1\ntask groups\n');
  } finally { process.env.HOME = home; }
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
    assert.deepEqual(await cmd.getArgumentCompletions("query node/docs@main task"), []);
    await cmd.handler("install", { ui: {
      select: (_, items) => { assert.deepEqual(items.map(item => item.split(" · ")[0]), labels); },
      notify() {},
    } });
  } finally { process.env.HOME = home; }
});
