// @ts-nocheck: drives pi's untyped internals (loaded extensions, editor state,
// provider wrappers). The value is in the runtime assertions against the pinned
// pi, not in static types.
//
// Slash commands, completion and the editor in the real pi loader (see extension-fixture.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { piImport, cwd, agentDir, CombinedAutocompleteProvider, Editor, result, ext, tick, tui, themeStub, sessionStart } from "./extension-fixture.mjs";
import { bindStartupEditor } from "../lib/startup-editor.mjs";

const { CustomEditor } = await piImport("dist/modes/interactive/components/custom-editor.js");
function commandEditor() {
  const keys = { matches: () => false };
  const editor = new CustomEditor(tui, themeStub, keys);
  bindStartupEditor(editor, keys, () => {});
  return editor;
}

test("completion-chain: Tab chains command → subcommand → argument", async () => {
  const commands = [
    { name: "choose", getArgumentCompletions: (prefix) => {
      if (!prefix) return [{ label: "color", value: "color " }];
      if (prefix === "color ") return [{ label: "blue", value: "color blue" }];
      return [];
    } },
    { name: "mode", ...ext("mode.ts").commands.get("mode") },
  ];
  const editor = commandEditor();
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, cwd));
  assert.ok(editor instanceof Editor, "chain editor extends pi's editor");

  for (const ch of "/cho") {
    editor.handleInput(ch);
    await tick();
  }
  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/choose ");
  assert.ok(editor.autocompleteState, "subcommand popup opens after Tab #1");

  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/choose color ");
  assert.ok(editor.autocompleteState, "argument popup opens after Tab #2");

  editor.handleInput("\t");
  await tick();
  assert.equal(editor.getText(), "/choose color blue");
});

test("completion-chain: /mode Tab shows four choices and typing still finds every shortcut", async () => {
  const editor = commandEditor();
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
  assert.deepEqual(labels, ["daily", "sensitive", "sensitive strict", "more"]);
  const command = ext('mode.ts').commands.get('mode');
  for (const value of ['sensitive new', 'git ask', 'git off', 'closed', 'restricted', 'open', 'daily restricted', 'daily open'])
    assert.ok(command.getArgumentCompletions(value[0]).some(item => item.value === value));
});

test('/mode keeps advanced choices reachable, respects policy and rechecks after every selection', async t => {
  const { applyMode, preferences } = await import('../lib/mode.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'pion-menu-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const change = ext('mode.ts').commands.get('mode').handler;
  const pages = [], notices = [], prompts = [];
  const picks = ['More', '‹ Back', 'More', undefined];
  const ctx = { cwd: folder, hasUI: true, sessionManager: {
    getSessionFile: () => undefined, getSessionId: () => 'current', getEntries: () => [],
  }, ui: {
    notify: text => notices.push(text),
    select: async (title, items) => {
      pages.push(items);
      assert.match(title, /outside the sandbox/);
      const pick = picks.shift();
      if (pick) return items.find(name => name.startsWith(pick)) ?? assert.fail(pick);
    },
    confirm: async (title, text) => { prompts.push(text); return false; },
  } };
  await change('', ctx);
  assert.equal(pages[0].length, 4);
  assert.deepEqual(pages[0], pages[2]);
  assert.deepEqual(pages[1], pages[3]);
  assert.equal(preferences(folder).mode, 'closed');
  assert.equal(prompts.length, 0);
  picks.push('Network · Open');
  await change('more', ctx);
  assert.match(prompts.at(-1), /public internet/);
  assert.equal(preferences(folder).mode, 'closed');
  mkdirSync(join(folder, '.pi'));
  writeFileSync(join(folder, '.pi/policy.json'), '{"allowOpenMode":false}');
  picks.push('More');
  await change('', ctx);
  assert.match(pages.at(-2)[0], /RESTRICTED/);
  assert.doesNotMatch(pages.at(-1).join(' '), /\bopen\b/i);
  ctx.ui.select = async (_title, items) => {
    if (items[0].startsWith('Daily')) return items.at(-1);
    applyMode(folder, 'restricted');
    return items.find(item => item.startsWith('Network · Closed'));
  };
  await change('', ctx);
  assert.match(notices.at(-1), /Permissions changed/);
  assert.equal(preferences(folder).mode, 'restricted');
});

test('Sensitive can add strict secrets to a closed chat, with consent and a backward compatible resume', async t => {
  const { effectivePolicy } = await import('../lib/policy.mjs');
  const { applyMode } = await import('../lib/mode.mjs');
  const { diagnostics, formatDiagnostics } = await import('../lib/doctor.mjs');
  const { ASK_FIRST_PATTERNS } = await import('../lib/guard.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'pion-strict-'));
  const extension = ext('mode.ts'), change = extension.commands.get('mode').handler;
  const entries = [{ type: 'custom', customType: 'pion-sensitive', data: true }], prompts = [], restarts = [];
  const send = process.send;
  t.after(() => {
    process.send = send;
    delete process.env.PION_SENSITIVE_SESSION;
    rmSync(folder, { recursive: true, force: true });
  });
  process.send = message => restarts.push(message);
  t.mock.method(result.runtime, 'appendEntry', (customType, data) => entries.push({ type: 'custom', customType, data }));
  let accept = false;
  const ctx = { cwd: folder, hasUI: true, shutdown() {}, sessionManager: {
    getSessionFile: () => undefined, getSessionId: () => 'test', getEntries: () => entries,
  }, ui: {
    notify() {}, setStatus() {}, theme: { fg: (_, text) => text },
    select: async (title, items) => {
      assert.match(title, /Strict secrets OFF.*commands may read project keys/i);
      return items.find(s => s.startsWith('Sensitive + strict'));
    },
    confirm: async (title, text) => { prompts.push(text); return accept; },
  } };
  await sessionStart(extension, ctx.ui, ctx);
  assert.equal(effectivePolicy(folder).strictSecrets, false);
  assert.match(formatDiagnostics(await diagnostics(folder)), /Sensitive chat.*Strict secrets OFF/s);
  await change('', ctx);
  assert.match(prompts.at(-1), /project keys.*certificate tests/);
  assert.equal(restarts.length, 0);
  assert.equal(entries.length, 1);
  accept = true;
  await change('sensitive strict', ctx);
  assert.equal(restarts[0].sensitive, 'strict');
  assert.equal(restarts[0].strictSecrets, true);
  assert.deepEqual(entries.map(e => e.customType), ['pion-sensitive', 'pion-sensitive-strict']);
  applyMode(folder, 'open', undefined, { gitAuth: 'ask' });
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  const config = effectivePolicy(folder);
  assert.deepEqual([config.mode, config.gitAuth, config.guardMode, config.strictSecrets], ['closed', 'off', 'block', true]);
  for (const rule of ASK_FIRST_PATTERNS) assert.ok(config.filesystem.denyRead.includes(rule));
  assert.match(formatDiagnostics(await diagnostics(folder)), /Sensitive chat.*Strict secrets ON/s);
  assert.equal(entries.length, 2, 'resume should not duplicate the markers');
  accept = false;
  await change('daily', ctx);
  assert.match(prompts.at(-1), /turns off strict secrets/);
  assert.equal(entries.length, 2);
  accept = true;
  await change('daily', ctx);
  assert.deepEqual(entries.at(-1), { type: 'custom', customType: 'pion-sensitive', data: false });
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  assert.equal(effectivePolicy(folder).strictSecrets, false);
  assert.equal(effectivePolicy(folder).mode, 'open');
  await change('sensitive', ctx);
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  assert.equal(effectivePolicy(folder).strictSecrets, false, 'ordinary Sensitive remains separate');
});

test('fork and clone keep the stronger Sensitive protection across earlier branches and later restarts', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { effectivePolicy } = await import('../lib/policy.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'pion-branch-'));
  process.env.PION_DAILY_PROJECT = folder;
  t.after(() => {
    delete process.env.PION_SENSITIVE_SESSION;
    delete process.env.PION_DAILY_PROJECT;
    rmSync(folder, { recursive: true, force: true });
  });
  const extension = ext('mode.ts');
  const ui = { notify() {}, setStatus() {}, theme: { fg: (_, text) => text } };
  let manager;
  const start = reason => sessionStart(extension, ui, { cwd: folder, sessionManager: manager }, reason);
  t.mock.method(result.runtime, 'appendEntry', (type, data) => manager.appendCustomEntry(type, data));
  const message = content => manager.appendMessage({ role: 'user', content, timestamp: Date.now() });
  const check = strict => {
    const { mode, gitAuth, strictSecrets } = effectivePolicy(folder);
    assert.deepEqual([mode, gitAuth, strictSecrets], ['closed', 'off', strict]);
  };
  for (const strict of [false, true]) {
    manager = SessionManager.create(folder);
    const earlier = message('before Sensitive');
    manager.appendCustomEntry('pion-sensitive', true);
    if (strict) manager.appendCustomEntry('pion-sensitive-strict', true);
    await start('resume');
    check(strict);
    const parent = manager.getSessionFile();
    for (const clone of [false, true]) {
      manager = SessionManager.open(parent);
      manager.branch(earlier);
      const leaf = clone ? message('work on earlier branch') : earlier;
      const child = manager.createBranchedSession(leaf);
      const markers = () => manager.getEntries().filter(e => e.type === 'custom').map(e => e.customType);
      assert.deepEqual(markers(), [], 'Pi copied the selected ancestry only');
      await start('fork'); // Pi uses this reason for /fork and /clone.
      check(strict);
      delete process.env.PION_SENSITIVE_SESSION; // a fresh launcher
      manager = SessionManager.open(child);
      await start('startup');
      check(strict);
      assert.deepEqual(markers(), strict ? ['pion-sensitive', 'pion-sensitive-strict'] : ['pion-sensitive']);
    }
    manager = SessionManager.create(folder);
    await start('new');
    assert.equal(effectivePolicy(folder).mode, 'open');
    assert.equal(effectivePolicy(folder).strictSecrets, false);
  }
});

test('before the first turn, Closed retains Sensitive and an empty fork keeps its inherited strict lock', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, effectiveAccess } = await import('../lib/mode.mjs');
  const { sessionRestrictions } = await import('../lib/session-options.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'pion-empty-lock-'));
  const extension = ext('mode.ts'), send = process.send;
  const ui = { notify() {}, setStatus() {}, theme: { fg: (_, text) => text }, confirm: assert.fail };
  const ctx = { cwd: folder, hasUI: true, ui, shutdown() {} };
  const start = reason => sessionStart(extension, ui, ctx, reason);
  const message = () => ctx.sessionManager.appendMessage({ role: 'user', content: 'first', timestamp: Date.now() });
  const check = strict => {
    const { mode, sensitive, gitAuth } = effectiveAccess(folder);
    assert.deepEqual([mode, sensitive, gitAuth, sessionRestrictions().strictSecrets], ['closed', true, 'off', strict]);
  };
  let request;
  process.send = value => { request = value; };
  t.mock.method(result.runtime, 'appendEntry', (type, data) => ctx.sessionManager.appendCustomEntry(type, data));
  t.after(() => {
    process.send = send;
    for (const key of ['PION_SENSITIVE', 'PION_SENSITIVE_SESSION', 'PION_DAILY_PROJECT']) delete process.env[key];
    rmSync(folder, { recursive: true, force: true });
  });
  for (const [strict, action] of [[false, 'closed'], [true, 'sensitive'], [true, 'closed']]) {
    applyMode(folder, 'open', undefined, { gitAuth: 'ask' });
    ctx.sessionManager = SessionManager.create(folder);
    if (strict) {
      message();
      ctx.sessionManager.appendCustomEntry('pion-sensitive', true);
      ctx.sessionManager.appendCustomEntry('pion-sensitive-strict', true);
      await start('resume');
      ctx.sessionManager = SessionManager.create(folder);
      await start('fork');
    } else {
      process.env.PION_SENSITIVE = '1';
      await start('startup');
    }
    check(strict);
    request = undefined;
    await extension.commands.get('mode').handler(action, ctx);
    assert.equal(request.sensitive, strict ? 'strict' : '1');
    assert.equal(request.strictSecrets, undefined, 'an inherited lock must not become launch-wide');
    assert.ok(!existsSync(ctx.sessionManager.getSessionFile()));
    delete process.env.PION_SENSITIVE;
    process.env.PION_SENSITIVE_SESSION = request.sensitive;
    ctx.sessionManager = SessionManager.create(folder);
    await start('startup');
    check(strict);
    message();
    const file = ctx.sessionManager.getSessionFile();
    delete process.env.PION_SENSITIVE_SESSION;
    process.env.PION_DAILY_PROJECT = folder;
    ctx.sessionManager = SessionManager.open(file);
    await start('startup');
    check(strict);
    ctx.sessionManager = SessionManager.create(folder);
    await start('new');
    assert.equal(effectiveAccess(folder).mode, 'open');
    assert.equal(sessionRestrictions().strictSecrets, false);
    delete process.env.PION_DAILY_PROJECT;
  }
});

test('Daily needs approval, remembers Restricted, and Sensitive stays closed on resume', async t => {
  const { applyMode, effectiveAccess } = await import('../lib/mode.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'pion-mode-'));
  t.after(() => { delete process.env.PION_SENSITIVE_SESSION; rmSync(folder, { recursive: true, force: true }); });
  const entries = [], confirms = [], restarts = [], notices = [];
  const extension = ext('mode.ts'), change = extension.commands.get('mode').handler;
  const send = process.send;
  t.after(() => { process.send = send; });
  process.send = message => restarts.push(message);
  t.mock.method(result.runtime, 'appendEntry', (customType, data) => entries.push({ type: 'custom', customType, data }));
  let accept = false;
  const ctx = { cwd: folder, hasUI: true, shutdown() {}, sessionManager: {
    getSessionFile: () => undefined, getSessionId: () => 'test', getEntries: () => entries,
  }, ui: {
    notify: text => notices.push(text), setStatus() {}, theme: { fg: (_, text) => text },
    confirm: async (title, text) => { confirms.push([title, text]); return accept; },
    select: async (title, options) => { assert.match(title, /organization hosts/); return options[0]; },
  } };
  await change('', ctx);
  assert.match(confirms.at(-1)[0], /OPEN.*ASK/);
  assert.match(confirms.at(-1)[1], /public internet.*SSH/s);
  assert.equal(effectiveAccess(folder).mode, 'closed');
  assert.equal(restarts.length, 0);
  const racing = { ...ctx, ui: { ...ctx.ui, confirm: async () => { applyMode(folder, 'restricted'); return true; } } };
  await change('daily', racing);
  assert.match(notices.at(-1), /Permissions changed/);
  assert.equal(effectiveAccess(folder).mode, 'restricted');
  assert.equal(restarts.length, 0);
  accept = true;
  await change('daily restricted', ctx);
  const check = (network, auth) => {
    const { mode, gitAuth } = effectiveAccess(folder);
    assert.deepEqual([mode, gitAuth], [network, auth]);
  };
  check('restricted', 'ask');
  assert.equal(restarts.length, 1);
  await change('git off', ctx);
  check('restricted', 'off');
  assert.equal(restarts.length, 1, 'Git alone does not restart or discard a conversation');
  await change('daily', ctx);
  check('restricted', 'ask');
  await change('sensitive', ctx);
  check('closed', 'off');
  assert.equal(entries.at(-1).data, true);
  applyMode(folder, 'open', undefined, { gitAuth: 'ask' }); // another terminal
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  check('closed', 'off');
  await change('git ask', ctx);
  assert.match(notices.at(-1), /requires Restricted/);
  await change('daily', ctx);
  assert.equal(entries.at(-1).data, false);
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  check('restricted', 'ask');
  await change('sensitive new', ctx);
  assert.equal(restarts.at(-1).fresh, true);
  assert.equal(restarts.at(-1).sessionFile, undefined);
  check('closed', 'off');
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
    assert.match(statuses[0][1], new RegExp(`Network ${mode.toUpperCase()} · Git OFF$`));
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

test('/mode refuses a different chat at the same path, including a replacement during confirmation', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, preferences } = await import('../lib/mode.mjs');
  const extension = ext('mode.ts'), change = extension.commands.get('mode').handler;
  const chat = () => {
    const manager = SessionManager.create(cwd);
    manager.appendMessage({ role: 'user', content: 'saved', timestamp: Date.now() });
    return manager;
  };
  const sessionManager = chat(), file = sessionManager.getSessionFile();
  const original = readFileSync(file), other = readFileSync(chat().getSessionFile());
  const notices = [], requests = [], send = process.send;
  t.after(() => { process.send = send; applyMode(cwd, 'closed'); });
  process.send = value => requests.push(value);
  t.mock.method(result.runtime, 'appendEntry', (type, data) => sessionManager.appendCustomEntry(type, data));
  const ctx = { cwd, sessionManager, hasUI: true, shutdown() {}, ui: {
    notify: text => notices.push(text), setStatus() {}, theme: { fg: (_, text) => text }, confirm: assert.fail,
  } };
  applyMode(cwd, 'restricted');
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  const before = preferences(cwd);
  for (const during of [false, true]) {
    writeFileSync(file, during ? original : other);
    ctx.ui.confirm = async () => { writeFileSync(file, other); return true; };
    await change(during ? 'sensitive strict' : 'sensitive', ctx);
    assert.equal(requests.length, 0);
    assert.deepEqual(preferences(cwd), before);
    assert.deepEqual(readFileSync(file), other);
    assert.match(notices.at(-1), /session file|transcript/i);
  }
  writeFileSync(file, original);
  await change('sensitive', ctx);
  assert.equal(requests[0].sessionFile, file, 'restoring the original ID is safe');
});

test('/mode refuses stale protection in either direction, including during confirmation', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, preferences } = await import('../lib/mode.mjs');
  const extension = ext('mode.ts'), change = extension.commands.get('mode').handler;
  const notices = [], requests = [], send = process.send;
  const ui = { notify: text => notices.push(text), setStatus() {}, theme: { fg: (_, text) => text } };
  const ctx = { cwd, hasUI: true, ui, shutdown() {} };
  t.after(() => {
    process.send = send;
    delete process.env.PION_SENSITIVE_SESSION;
    applyMode(cwd, 'closed');
  });
  process.send = value => requests.push(value);
  t.mock.method(result.runtime, 'appendEntry', (type, data) => ctx.sessionManager.appendCustomEntry(type, data));
  const protect = manager => {
    manager.appendCustomEntry('pion-sensitive', true);
    manager.appendCustomEntry('pion-sensitive-strict', true);
  };
  for (const action of ['tighten', 'leave', 'during', 'truncated', 'already']) {
    applyMode(cwd, action === 'already' ? 'closed' : 'restricted');
    const manager = ctx.sessionManager = SessionManager.create(cwd);
    manager.appendMessage({ role: 'user', content: 'original', timestamp: Date.now() });
    if (action === 'leave' || action === 'already') protect(manager);
    const file = manager.getSessionFile(), other = SessionManager.open(file);
    await sessionStart(extension, ui, ctx, 'resume');
    const beforeFork = extension.handlers.get('session_before_fork')[0];
    assert.equal(beforeFork({}, ctx), undefined, 'an unchanged chat can fork');
    const before = preferences(cwd);
    ui.confirm = assert.fail;
    if (action === 'leave' || action === 'already') other.appendCustomEntry('pion-sensitive', false);
    if (action === 'tighten') protect(other);
    if (action === 'truncated') writeFileSync(file, readFileSync(file).subarray(0, -1));
    let expected = readFileSync(file);
    if (action === 'during') ui.confirm = async () => {
      protect(other);
      expected = readFileSync(file);
      return true;
    };
    notices.length = 0;
    await change(action === 'during' ? 'daily' : 'sensitive', ctx);
    assert.deepEqual(requests, [], action);
    assert.deepEqual(preferences(cwd), before, action);
    assert.deepEqual(readFileSync(file), expected, action);
    assert.match(notices.at(-1), /session file changed.*resume/is, action);
    assert.deepEqual(beforeFork({}, ctx), { cancel: true }, 'a stale chat cannot fork or clone');
  }
});

test('a failed chat marker cannot leave the project open on the next launch', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, effectiveAccess } = await import('../lib/mode.mjs');
  const { projectStatePath } = await import('../lib/paths.mjs');
  const extension = ext('mode.ts'), change = extension.commands.get('mode').handler;
  const folder = mkdtempSync(join(tmpdir(), 'pion-mode-save-'));
  const sessionManager = SessionManager.create(folder);
  sessionManager.appendMessage({ role: 'user', content: 'saved', timestamp: Date.now() });
  sessionManager.appendCustomEntry('pion-sensitive', true);
  sessionManager.appendCustomEntry('pion-sensitive-strict', true);
  const send = process.send;
  t.after(() => {
    process.send = send;
    delete process.env.PION_SENSITIVE_SESSION;
    rmSync(folder, { recursive: true, force: true });
  });
  process.send = assert.fail;
  // Inject the same failure for root and unprivileged test runners.
  t.mock.method(result.runtime, 'appendEntry', () => { throw new Error('read-only transcript'); });
  const ctx = { cwd: folder, sessionManager, hasUI: true, shutdown: assert.fail, ui: {
    notify() {}, setStatus() {}, theme: { fg: (_, text) => text }, confirm: async () => true,
  } };
  applyMode(folder, 'closed', undefined, { dailyMode: 'restricted' });
  await sessionStart(extension, ctx.ui, ctx, 'resume');
  for (const name of ['pion.json', 'sandbox.json']) {
    const file = projectStatePath(folder, name);
    writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))));
  }
  const snapshot = () => [projectStatePath(folder, 'pion.json'), projectStatePath(folder, 'sandbox.json'),
    sessionManager.getSessionFile()].map(path => readFileSync(path, 'utf8'));
  const before = snapshot();
  await assert.rejects(change('daily open', ctx), /read-only transcript|could not save/i);
  assert.deepEqual(snapshot(), before);
  delete process.env.PION_SENSITIVE_SESSION;
  const { mode, gitAuth, dailyMode } = effectiveAccess(folder);
  assert.deepEqual([mode, gitAuth, dailyMode], ['closed', 'off', 'restricted']);
});

test('/mode keeps only the active pending transcript and title', async t => {
  const { SessionManager } = await piImport('dist/core/session-manager.js');
  const { applyMode, getMode } = await import('../lib/mode.mjs');
  const file = join(agentDir, 'explicit chat.jsonl');
  const extension = ext('mode.ts'), mode = extension.commands.get('mode').handler;
  const original = process.argv, send = process.send;
  const restarts = [], notices = [];
  t.after(() => {
    process.argv = original;
    process.send = send;
    delete process.env.PION_PENDING_NAME;
    applyMode(cwd, 'closed');
  });
  process.argv = [...original.slice(0, 2), '--session', file, '-n', 'Original'];
  process.send = request => restarts.push(request);
  const ctx = { cwd, sessionManager: SessionManager.open(file, undefined, cwd), hasUI: true, shutdown() {}, ui: {
    notify: text => notices.push(text), setStatus() {}, theme: { fg: (_, text) => text }, confirm: assert.fail,
  } };
  t.mock.method(result.runtime, 'setSessionName', name => ctx.sessionManager.appendSessionInfo(name));
  applyMode(cwd, 'restricted');
  await sessionStart(extension, ctx.ui, ctx, 'startup');
  ctx.sessionManager.appendSessionInfo('Updated');
  await sessionStart(extension, ctx.ui, ctx, 'reload');
  ctx.ui.confirm = async () => { writeFileSync(file, 'claimed while choosing'); return true; };
  await mode('open', ctx);
  assert.equal(restarts.length, 0);
  assert.equal(getMode(cwd), 'restricted');
  assert.match(notices.at(-1), /session file|transcript/i);
  rmSync(file);
  ctx.ui.confirm = assert.fail;
  await mode('closed', ctx);
  assert.equal(restarts[0].sessionFile, file);
  assert.equal(restarts[0].pending, true);
  assert.equal(restarts[0].pendingName, 'Updated');

  // The pending name is consumed once and never applied to a different chat.
  ctx.sessionManager = SessionManager.open(file, undefined, cwd);
  process.env.PION_PENDING_NAME = restarts[0].pendingName;
  await sessionStart(extension, ctx.ui, ctx, 'startup');
  assert.equal(ctx.sessionManager.getSessionName(), 'Updated');
  assert.equal(process.env.PION_PENDING_NAME, undefined);
  ctx.sessionManager.appendMessage({ role: 'user', content: 'first turn', timestamp: Date.now() });
  applyMode(cwd, 'restricted');
  await mode('closed', ctx);
  assert.equal(restarts[1].sessionFile, file);
  assert.equal(restarts[1].pending, undefined);
  assert.equal(restarts[1].pendingName, undefined);
  rmSync(file);
  applyMode(cwd, 'restricted');
  await mode('closed', ctx);
  assert.equal(restarts.length, 2, 'a lost transcript must not become a new chat');
  assert.equal(getMode(cwd), 'restricted');
  assert.match(notices.at(-1), /session file|transcript/i);
  ctx.sessionManager = SessionManager.create(cwd);
  await sessionStart(extension, ctx.ui, ctx, 'new');
  await sessionStart(extension, ctx.ui, ctx, 'reload');
  await mode('closed', ctx);
  assert.equal(restarts[2].sessionFile, undefined);
  assert.equal(restarts[2].pendingName, undefined);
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
    assert.match(notices[0], /^Network RESTRICTED · Git OFF/);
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
  const names = ["settings", "scoped-models", "model", "hotkeys", "compact", "quit", "mode", "sandbox", "allow", "doctor", "revoke", "permissions", "changes"];
  const commands = names.map(name => ({ name, description: name }));
  // An argument that starts with a slash still belongs to its command.
  commands.find(c => c.name === "model").getArgumentCompletions = () => ["sandbox", "mode"].map(label => ({ label, value: label }));
  const base = new CombinedAutocompleteProvider(commands, cwd);
  const wrapped = wrap(base);
  const res = await wrapped.getSuggestions(["/"], 0, 1, {});
  assert.deepEqual(res.items.map((i) => i.label), [
    "mode", "model", "doctor", "permissions", "changes", "allow", "sandbox",
    "revoke", "compact", "hotkeys", "scoped-models",
    "settings", "quit",
  ]);
  for (const line of ["/set", "/mo", "/model /"]) {
    assert.deepEqual(await wrapped.getSuggestions([line], 0, line.length, {}),
      await base.getSuggestions([line], 0, line.length, {}), line);
  }
  assert.equal(typeof wrapped.applyCompletion, "function", "delegation intact");
});
