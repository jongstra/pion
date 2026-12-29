// @ts-nocheck -- real extension handlers with a synthetic interactive terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { workspaceFixture } from './command-fixture.mjs';

const fixture = await workspaceFixture('live-rules');
const { cwd, sandboxState, runtime } = fixture;
const { addException, saveGrant, revokeGrant, savedFile, setLocalPorts } = await import('../lib/exceptions.mjs');
const { endLaunch } = await import('../lib/live-network.mjs');
const { applyMode, effectiveAccess, preferences } = await import('../lib/mode.mjs');
const { webPolicy } = await import('../lib/web.mjs');
const { runSandboxed } = await import('../lib/sandbox-exec.mjs');

async function launch(mode = 'open', gitAuth = 'ask', { autoStart = true, git = false } = {}) {
  endLaunch();
  applyMode(cwd, mode, undefined, { gitAuth });
  const { ctx, loaded, notices, extension, run, start } = await fixture.loadCommands();
  const status = new Map();
  ctx.ui.setStatus = (name, value) => status.set(name, value);
  ctx.ui.confirm = async () => assert.fail('unexpected confirmation');
  ctx.sessionManager = { getSessionId: () => 'current', getEntries: () => [], getSessionFile: () => undefined };
  ctx.mode = 'tui';
  const tools = ['read', 'web_search', 'web_fetch'];
  if (git) tools.push('git_remote');
  let active = [...tools];
  loaded.runtime.getAllTools = () => tools.map(name => ({ name }));
  loaded.runtime.getActiveTools = () => active;
  loaded.runtime.setActiveTools = tools => { active = tools; };
  const modeExt = loaded.extensions.find(e => e.path.endsWith('mode.ts'));
  const change = args => modeExt.commands.get('mode').handler(args, ctx);
  const event = async (name, event = {}) => {
    for (const handle of extension.handlers.get(name) ?? []) {
      const result = await handle(event, ctx);
      if (result) return result;
    }
  };
  if (autoStart) await event('session_start', { reason: 'new' });
  const doctor = loaded.extensions.find(e => e.commands.has('doctor')).commands.get('doctor');
  return { ctx, status, run, notices, event, change, start, loaded, modeExt, active: () => active,
    diagnose: (args = '') => doctor.handler(args, ctx) };
}

test('a first successful retry restores access indicators and the available tools', async t => {
  mkdirSync('.pi', { recursive: true });
  const file = '.pi/policy.json';
  for (const stream of [process.stdin, process.stdout]) {
    const tty = stream.isTTY;
    stream.isTTY = true;
    t.after(() => { stream.isTTY = tty; });
  }
  for (const mode of ['open', 'closed']) {
    const app = await launch(mode, mode === 'open' ? 'ask' : 'off', { autoStart: false, git: true });
    // At resume, the selected project can have a broken policy even if
    // the original project passed the launcher's check.
    if (mode === 'open') app.active().splice(1);
    writeFileSync(file, '{');
    try {
      await assert.rejects(app.event('session_start', { reason: 'resume' }), /invalid .*policy/);
      assert.equal(sandboxState.ready, false);
      assert.match(app.status.get('pion-mode'), /Network blocked · Git OFF/);
    } finally { rmSync(file); }
    await app.run('sandbox-enable');
    assert.equal(sandboxState.ready, true);
    assert.equal(sandboxState.wildcard, mode === 'open');
    assert.equal(app.status.get('pion-mode'), mode === 'open' ? 'Network OPEN · Git ASK' : 'Network CLOSED · Git OFF');
    assert.deepEqual(app.active(), mode === 'open' ? ['read', 'git_remote', 'web_search', 'web_fetch'] : ['read']);
    await app.diagnose('--json');
    const report = JSON.parse(app.notices.at(-1));
    assert.equal(report.mode, mode);
    assert.deepEqual(report.loadedTools, app.active());
  }
});

test('repairing policy finishes saving Sensitive and strict once, including upgrades of existing chats', async t => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const { sessionRestrictions } = await import('../lib/session-options.mjs');
  mkdirSync('.pi', { recursive: true });
  const policy = '.pi/policy.json';
  t.after(() => {
    rmSync(policy, { force: true });
    for (const key of ['PION_SENSITIVE', 'PION_STRICT_SECRETS', 'PION_SENSITIVE_SESSION']) delete process.env[key];
    endLaunch();
  });
  for (const existing of [false, true]) {
    const app = await launch('open', 'ask', { autoStart: false, git: true });
    const manager = SessionManager.create(cwd);
    const message = () => manager.appendMessage({ role: 'user', content: 'fixture', timestamp: Date.now() });
    message();
    if (existing) manager.appendCustomEntry('pion-sensitive', true);
    app.ctx.sessionManager = manager;
    app.loaded.runtime.appendEntry = (type, data) => app.ctx.sessionManager.appendCustomEntry(type, data);
    const startMode = () => app.modeExt.handlers.get('session_start')[0]({ reason: 'startup' }, app.ctx);
    const locks = () => SessionManager.open(manager.getSessionFile()).getEntries()
      .filter(e => e.type === 'custom').map(e => e.customType);
    process.env.PION_SENSITIVE = process.env.PION_STRICT_SECRETS = '1';
    writeFileSync(policy, '{');
    assert.throws(startMode, /invalid .*policy/);
    await assert.rejects(app.event('session_start', { reason: 'startup' }), /invalid .*policy/);
    await assert.rejects(app.run('sandbox-enable'), /invalid .*policy/);
    assert.deepEqual(locks(), existing ? ['pion-sensitive'] : []);
    rmSync(policy);
    await app.diagnose();
    assert.match(app.notices.at(-1), /Sensitive chat.*not saved.*sandbox-enable/);
    if (existing) {
      const file = manager.getSessionFile(), original = readFileSync(file);
      const other = JSON.stringify({ type: 'session', id: 'replacement' }) + '\n';
      writeFileSync(file, other);
      await assert.rejects(app.run('sandbox-enable'), /Session file changed/);
      assert.equal(sandboxState.ready, false);
      assert.equal(readFileSync(file, 'utf8'), other);
      writeFileSync(file, original);
      SessionManager.open(file).appendCustomEntry('pion-sensitive', false);
      const changed = readFileSync(file);
      await assert.rejects(app.run('sandbox-enable'), /Session file changed/);
      assert.equal(sandboxState.ready, false);
      assert.deepEqual(readFileSync(file), changed);
      writeFileSync(file, original);
    }
    await app.run('sandbox-enable');
    await app.run('sandbox-enable');
    assert.deepEqual(app.active(), ['read']);
    assert.match(app.status.get('sandbox'), /strict secrets/);
    await app.diagnose();
    assert.match(app.notices.at(-1), /Sensitive chat.*resume Closed with Git Off/);
    message();
    assert.deepEqual(locks(), ['pion-sensitive', 'pion-sensitive-strict']);
    assert.equal(preferences(cwd).mode, 'open');
    endLaunch();
    delete process.env.PION_SENSITIVE;
    delete process.env.PION_STRICT_SECRETS;
    delete process.env.PION_SENSITIVE_SESSION;
    app.ctx.sessionManager = SessionManager.open(manager.getSessionFile());
    startMode();
    const { mode, gitAuth } = effectiveAccess(cwd);
    assert.deepEqual([mode, gitAuth, sessionRestrictions().strictSecrets], ['closed', 'off', true]);
    delete process.env.PION_SENSITIVE_SESSION;
  }
});

test('a failed initial probe can recover without a prior rules snapshot', async () => {
  const app = await launch('open', 'ask', { autoStart: false });
  const manager = sandboxState.manager;
  await fixture.stopSandbox();
  const initialize = manager.initialize;
  manager.initialize = () => { throw new Error('test startup failure'); };
  try {
    await assert.rejects(app.event('session_start', { reason: 'startup' }), /test startup failure/);
    assert.match(app.status.get('pion-mode'), /Network blocked · Git OFF/);
  } finally { manager.initialize = initialize; }
  await app.run('sandbox-enable');
  assert.equal(sandboxState.wildcard, true);
  assert.match(app.status.get('pion-mode'), /Network OPEN · Git OFF · excluded/);
  assert.ok(!app.active().includes('git_remote'));
});

test('a broken live policy blocks shell, tools and network until repaired and explicitly retried', async () => {
  mkdirSync('.pi', { recursive: true });
  const policy = '.pi/policy.json';
  for (const first of ['!', 'tool', 'doctor']) {
    const { event, run, status, notices, diagnose } = await launch();
    const repair = /invalid \.pi\/policy\.json.*\/sandbox-enable/;
    writeFileSync(policy, '{oops');
    try {
      if (first === '!') {
        const { operations } = await event('user_bash');
        let output = '';
        const result = await operations.exec('true', cwd, { onData(chunk) { output += chunk; } });
        assert.equal(result.exitCode, 1);
        assert.match(output, repair);
      } else if (first === 'tool') {
        const blocked = await event('tool_call', { toolName: 'read', input: {} });
        assert.equal(blocked.block, true);
        assert.match(blocked.reason, repair);
      } else await diagnose();
      assert.equal(sandboxState.ready, false);
      assert.equal(sandboxState.wildcard, false);
      assert.match(status.get('sandbox'), /unavailable/);
      assert.match(status.get('pion-mode'), /Network blocked · Git OFF/);
      await diagnose();
      assert.match(notices.at(-1), repair);
      await diagnose('--json');
      assert.match(JSON.parse(notices.at(-1)).sandbox, repair);
      assert.doesNotMatch(notices.at(-1), /oops/);
    } finally { rmSync(policy); }
    assert.equal((await event('user_bash')).result.exitCode, 1);
    await assert.rejects(runSandboxed('true', cwd, { onData() {} }), /blocked/);
    await diagnose();
    assert.match(notices.at(-1), /policy is readable again.*\/sandbox-enable/);
    assert.doesNotMatch(notices.at(-1), /permits (Bubblewrap|sandbox-exec)/);
    await run('sandbox-enable');
    assert.equal(sandboxState.ready, true);
    assert.equal(sandboxState.wildcard, true);
    assert.equal(status.get('sandbox'), 'sandbox on');
    assert.match(status.get('pion-mode'), /Network OPEN/);
  }
});

test('another terminal closes an open sandbox before a no-op, a Git toggle, a tool or !', async () => {
  for (const action of ['closed', 'git off', 'tool', '!', 'permissions', 'sandbox']) {
    const { status, active, change, run, event } = await launch();
    assert.equal(sandboxState.wildcard, true);
    applyMode(cwd, 'closed');
    if (action === 'tool') assert.equal(await event('tool_call', { toolName: 'read', input: {} }), undefined);
    else if (action === '!') assert.equal((await (await event('user_bash')).operations.exec('true', cwd, { onData() {} })).exitCode, 0);
    else if (action === 'permissions' || action === 'sandbox') assert.match(await run(action), /Network[: ]+closed/);
    else await change(action);
    assert.equal(sandboxState.wildcard, false, action);
    assert.deepEqual(active(), ['read']);
    assert.match(status.get('pion-mode'), /CLOSED · Git OFF/);
    applyMode(cwd, 'open', undefined, { gitAuth: 'ask' });
    await run('sandbox-enable');
    assert.equal(sandboxState.wildcard, false, 'no silent widening');
    assert.equal(effectiveAccess(cwd).gitAuth, 'off');
  }
});

test('widening needs local confirmation and a Git toggle preserves pending network preferences', async () => {
  const { ctx, change, notices } = await launch('restricted', 'off');
  applyMode(cwd, 'open', undefined, { gitAuth: 'ask' });
  let asked = 0;
  ctx.ui.confirm = async (_title, body) => { asked++; assert.match(body, /public internet/); return false; };
  await change('open');
  assert.equal(asked, 1);
  assert.equal(sandboxState.wildcard, false);
  await change('git off');
  assert.equal(preferences(cwd).mode, 'open');
  assert.equal(effectiveAccess(cwd).mode, 'restricted');
  ctx.ui.confirm = async () => { applyMode(cwd, 'closed'); return true; };
  await change('open');
  assert.match(notices.at(-1), /Permissions changed/);
  assert.equal(effectiveAccess(cwd).mode, 'closed');
});

test('a Git-only restriction revokes access without interrupting an edit or enabling a later wider preference', async () => {
  const { event, status } = await launch();
  const editing = sandboxState.edits;
  applyMode(cwd, 'open', undefined, { gitAuth: 'off' });
  assert.equal(await event('tool_call', { toolName: 'read', input: {} }), undefined);
  assert.equal(sandboxState.edits, editing);
  assert.match(status.get('pion-mode'), /OPEN · Git OFF/);
  applyMode(cwd, 'open', undefined, { gitAuth: 'ask' });
  await sandboxState.checkNetwork();
  assert.equal(effectiveAccess(cwd).gitAuth, 'off');
  assert.equal(sandboxState.edits, editing);
});

test('domain, deny and local port changes follow the applied rules even when the mode stays put', async () => {
  saveGrant(cwd, 'project', 'domain', 'prior.example');
  setLocalPorts(cwd, true);
  const { event, run, ctx } = await launch('restricted');
  assert.equal(runtime().network.allowLocalBinding, true);
  assert.ok(runtime().network.allowedDomains.includes('prior.example'));
  const path = savedFile(cwd, 'project');
  revokeGrant(cwd, 'project', 'domain', 'prior.example');
  setLocalPorts(cwd, false);
  const raw = JSON.parse(readFileSync(path));
  raw.network.deniedDomains.push('blocked.example');
  writeFileSync(path, JSON.stringify(raw));
  await event('tool_call', { toolName: 'bash', input: { command: 'true' } });
  assert.equal(runtime().network.allowLocalBinding, false);
  assert.ok(!runtime().network.allowedDomains.includes('prior.example'));
  assert.ok(runtime().network.deniedDomains.includes('blocked.example'));
  raw.network.deniedDomains = [];
  writeFileSync(path, JSON.stringify(raw));
  saveGrant(cwd, 'global', 'domain', 'other.example');
  setLocalPorts(cwd, true);
  ctx.ui.select = async () => 'Allow for this project';
  ctx.ui.confirm = async () => true;
  await run('sandbox-allow', 'domain here.example');
  for (const list of [runtime().network.allowedDomains, webPolicy(cwd).allowed]) {
    assert.ok(list.includes('here.example'));
    assert.ok(!list.includes('other.example'));
  }
  assert.ok(webPolicy(cwd).denied.includes('blocked.example'));
  assert.equal(runtime().network.allowLocalBinding, false);
  setLocalPorts(cwd, false);
});

test('a stale chat cannot enable Git Ask during confirmation, but Git Off can always revoke', async t => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  for (const stream of [process.stdin, process.stdout]) {
    const tty = stream.isTTY;
    stream.isTTY = true;
    t.after(() => { stream.isTTY = tty; });
  }
  for (const initial of ['off', 'ask']) {
    const app = await launch('restricted', initial, { autoStart: false, git: true });
    const manager = app.ctx.sessionManager = SessionManager.create(cwd);
    manager.appendMessage({ role: 'user', content: 'saved', timestamp: Date.now() });
    const file = manager.getSessionFile();
    app.modeExt.handlers.get('session_start')[0]({ reason: 'startup' }, app.ctx);
    await app.event('session_start', { reason: 'startup' });
    const protect = () => SessionManager.open(file).appendCustomEntry('pion-sensitive', true);
    if (initial === 'off') {
      app.ctx.ui.confirm = async () => { protect(); return true; };
      await app.change('git ask');
      assert.match(app.notices.at(-1), /Session file changed/);
    } else {
      assert.ok(app.active().includes('git_remote'));
      protect();
      await app.change('git off');
      assert.match(app.notices.at(-1), /approval revoked/);
    }
    assert.equal(preferences(cwd).gitAuth, 'off');
    assert.equal(effectiveAccess(cwd).gitAuth, 'off');
    assert.ok(!app.active().includes('git_remote'));
    assert.equal(SessionManager.open(file).getEntries().at(-1).customType, 'pion-sensitive');
  }
});

test('mode, menu, response and permissions distinguish excluded Git from its saved preference', async () => {
  const { change, notices, status, ctx, run } = await launch();
  let title;
  ctx.ui.select = async (text, choices) => {
    title = text;
    assert.doesNotMatch(choices.join('\n'), /Git ASK/);
  };
  await change('');
  assert.match(title, /Git OFF · excluded\nSaved project · Network open · Git ASK/);
  await change('git ask');
  assert.match(notices.at(-1), /Git OFF · excluded/);
  assert.match(await run('permissions'), /Git auth +OFF · excluded/);
  assert.match(await run('sandbox'), /Git OFF · excluded/);
  await change('git off');
  assert.match(status.get('pion-mode'), /Git OFF/);
});

test('chat switches clear temporary grants, preserve saved rules and discard delayed answers', async () => {
  saveGrant(cwd, 'global', 'domain', 'other.example');
  const { ctx, event, run } = await launch('restricted');
  const grants = sandboxState.allowances;
  for (const reason of ['new', 'resume', 'fork']) {
    for (const kind of ['read', 'write', 'secret', 'domain', 'local'])
      addException(cwd, grants, { scope: 'session', kind, value: kind === 'read' || kind === 'write' ? `${cwd}/sample` : 'sample.example' });
    await event('session_start', { reason });
    assert.deepEqual(grants, { domains: [], readPaths: [], writePaths: [] });
    assert.ok(runtime().network.allowedDomains.includes('other.example'));
  }
  ctx.ui.select = async () => { await event('session_start', { reason: 'new' }); return 'Allow for this session'; };
  assert.match(await run('sandbox-allow', 'domain delayed.example'), /chat changed/i);
  assert.deepEqual(grants.domains, []);
  ctx.ui.select = async () => { applyMode(cwd, 'closed'); return 'Allow for this session'; };
  assert.match(await run('sandbox-allow', 'domain delayed.example'), /permissions changed/i);
  assert.deepEqual(grants.domains, []);
});

test('failed sandbox refresh blocks commands and clears the wildcard until recovery', async () => {
  const { event, run, status } = await launch();
  const manager = sandboxState.manager;
  const update = manager.updateConfig;
  applyMode(cwd, 'closed');
  manager.updateConfig = () => { throw new Error('injected update failure'); };
  try {
    assert.match((await event('tool_call', { toolName: 'read', input: {} })).reason, /injected/);
    assert.equal(sandboxState.ready, false);
    assert.match(status.get('pion-mode'), /Network blocked · Git OFF/);
    assert.equal(sandboxState.wildcard, false);
    assert.equal((await event('user_bash')).result.exitCode, 1);
    await assert.rejects(runSandboxed('true', cwd, { onData() {} }), /blocked/);
  } finally { manager.updateConfig = update; }
  await run('sandbox-enable');
  assert.equal(sandboxState.ready, true);
  assert.equal(sandboxState.wildcard, false);
});
