// @ts-nocheck -- real pinned extension/tool integration with fake OS initialization.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noClosedHome, noLocalServer, tempOutsideWriteFolders } from './home-fixture.mjs';
const root = join(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'pion-security-'));
const cwd = join(temp, 'repo'), agent = join(temp, 'custom-config');
mkdirSync(cwd); mkdirSync(agent);
const priorCwd = process.cwd();
process.chdir(cwd);
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
const load = p => import(pathToFileURL(join(root, p)).href);
const { sandboxState, sandboxManager: SandboxManager, startSandbox, stopSandbox } = await load('lib/sandbox-state.mjs');
const originals = { initialize: SandboxManager.initialize, reset: SandboxManager.reset, updateConfig: SandboxManager.updateConfig, wrapWithSandbox: SandboxManager.wrapWithSandbox, wrapWithSandboxArgv: SandboxManager.wrapWithSandboxArgv, cleanupAfterCommand: SandboxManager.cleanupAfterCommand };
let failInit = true;
let runtimeConfig, proxyAsk;
SandboxManager.initialize = async (_config, ask) => { proxyAsk = ask; if (failInit) throw new Error('injected initialization failure'); };
SandboxManager.reset = async () => {};
SandboxManager.updateConfig = config => { runtimeConfig = config; };
SandboxManager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'true'], env: {} });
SandboxManager.cleanupAfterCommand = () => {};
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
const { applyMode: saveMode } = await load('lib/mode.mjs');
const { endLaunch } = await load('lib/live-network.mjs');
// These fixtures simulate an approved mode switch (a restart in Pion).
// External changes use saveMode directly in live-network.test.mjs.
const applyMode = (...args) => { endLaunch(); saveMode(...args); };
const { projectStatePath } = await load('lib/paths.mjs');
const { baseProfile, loadOrgConfig } = await load('lib/profiles.mjs');
writeFileSync(join(agent, 'sandbox.json'), JSON.stringify(baseProfile('closed')));
applyMode(cwd, 'restricted');
const projectPolicy = join(cwd, '.pi/policy.json');
mkdirSync(join(cwd, '.pi'), { recursive: true });
writeFileSync(projectPolicy, '{"allowOpenMode":false}');
const loaded = await discoverAndLoadExtensions([root], cwd, agent);
assert.deepEqual(loaded.errors, []);
// The real interactive runner supplies this action after extension loading.
loaded.runtime.getActiveTools = () => ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'];
const ext = suffix => loaded.extensions.find(e => e.path.endsWith(suffix));
const notices = [], statuses = [];
const ctx = { cwd, hasUI: false, model: { provider: 'lmstudio', input: ['text'] }, getContextUsage: () => ({ tokens: 0, contextWindow: 8192 }), ui: { notify(text) { notices.push(text); }, setStatus(key, text) { statuses.push([key, text]); }, theme: { fg: (_, s) => s } } };
const call = async (toolName, input) => {
  for (const e of loaded.extensions) for (const h of e.handlers.get('tool_call') ?? []) {
    const result = await h({ toolName, input, toolCallId: 'test' }, ctx);
    if (result?.block) return result;
  }
};
// What the model gets of the conversation: pi keeps a tool call in a message of
// the assistant, and after it the result as the extensions left it.
const conversation = [];
ctx.sessionManager = { buildSessionProjection: () => ({ messages: conversation }) };
const result = async (toolName, input, content, details) => {
  // Each call below records a fresh assistant turn with one tool result.
  for (const e of loaded.extensions) for (const h of e.handlers.get('turn_start') ?? []) await h({}, ctx);
  let event = { toolName, input, content, details, isError: false };
  for (const e of loaded.extensions) for (const h of e.handlers.get('tool_result') ?? []) {
    const replacement = await h(event, ctx);
    if (replacement) event = { ...event, ...replacement };
  }
  const id = `call-${conversation.length}`;
  conversation.push({ role: 'assistant', content: [{ type: 'toolCall', id, name: toolName, arguments: input }] });
  let message = { role: 'toolResult', toolCallId: id, ...event };
  for (const e of loaded.extensions) for (const h of e.handlers.get('message_end') ?? []) {
    message = (await h({ type: 'message_end', message }, ctx))?.message ?? message;
  }
  conversation.push(message);
  return message;
};
const start = async () => { for (const h of ext('sandbox.ts').handlers.get('session_start')) await h({}, ctx); };
const refresh = () => ext('sandbox.ts').commands.get('sandbox-enable').handler('', ctx);
const { createReadToolDefinition } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js');
const read = createReadToolDefinition(cwd);
after(() => { Object.assign(SandboxManager, originals); process.chdir(priorCwd); rmSync(temp, { recursive: true, force: true }); });

test('initialization failure blocks actual registered bash and all tools; retry recovers', async () => {
  await assert.rejects(start, /injected/);
  assert.equal(sandboxState.ready, false);
  assert.match(statuses.at(-1)[1], /unavailable/);
  const userBash = await ext('sandbox.ts').handlers.get('user_bash')[0]({}, ctx);
  assert.equal(userBash.result.exitCode, 1);
  assert.equal(userBash.operations, undefined);
  assert.equal((await call('bash', { command: 'true' }))?.block, true);
  assert.throws(() => ext('sandbox.ts').tools.get('bash').definition.execute('test', { command: 'touch SHOULD_NOT_EXIST' }, undefined, undefined, ctx), /blocked/);
  assert.equal(loaded.extensions.some(e => e.commands.has('sandbox-disable')), false);
  failInit = false;
  await start();
  assert.equal(sandboxState.ready, true);
  assert.deepEqual(statuses.at(-1), ['sandbox', 'sandbox on']);
  assert.equal((await call('powershell', { command: 'Write-Output unsafe' }))?.block, true);
  await start(); // /new and session switches must not falsely mark it unavailable.
  assert.equal(sandboxState.ready, true);
});

test('file URLs, encoded names and symlinks cannot expose credentials or change policy', async () => {
  const secret = join(agent, 'auth.json');
  writeFileSync(secret, 'FAKE_SECRET');
  symlinkSync(secret, join(cwd, '@alias.txt'));
  for (const path of [secret, pathToFileURL(secret).href, '@alias.txt']) {
    assert.equal((await call('read', { path }))?.block, true, path);
  }
  symlinkSync(projectPolicy, join(cwd, '@policy'));
  const url = pathToFileURL(projectPolicy).href;
  for (const path of [projectPolicy, url, '@policy', url.replace('policy', '%70olicy')]) {
    assert.equal((await call('write', { path, content: '{}' }))?.block, true, path);
  }
  assert.equal(JSON.parse(readFileSync(projectPolicy, 'utf8')).allowOpenMode, false);
});

test('ordinary file URL executes against the same normalized path the guards checked', async () => {
  writeFileSync(join(cwd, 'normal.txt'), 'ordinary data');
  const input = { path: pathToFileURL(join(cwd, 'normal.txt')).href };
  assert.equal(await call('read', input), undefined);
  assert.equal(input.path, realpathSync(join(cwd, 'normal.txt')));
  const output = await read.execute('test', input, undefined, undefined, ctx);
  assert.equal(output.content[0].text, 'ordinary data');
});

test('restricted web_fetch never reaches its host fetch executor', async () => {
  const input = { url: 'https://not-allowed.invalid/?secret=fake' };
  let requests = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { requests++; return new Response('fake'); };
  try {
    const blocked = await call('web_fetch', input);
    if (!blocked?.block) await loaded.extensions.find(e => e.tools.has('web_fetch')).tools.get('web_fetch').definition.execute('test', input, undefined, undefined, ctx);
    assert.equal(blocked?.block, true);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = original; }
});

test('partial/truncated/stale reads cannot authorize a full replacement; complete current reads can', async () => {
  const path = join(cwd, 'source.txt');
  writeFileSync(path, 'first\nsecond\n');
  const partial = { path, limit: 1 };
  let r = await read.execute('test', partial, undefined, undefined, ctx);
  await result('read', partial, r.content, r.details);
  assert.equal((await call('write', { path, content: 'replacement' }))?.block, true);
  const full = { path };
  r = await read.execute('test', full, undefined, undefined, ctx);
  await result('read', full, r.content, r.details);
  assert.equal(await call('write', { path, content: 'replacement' }), undefined);
  writeFileSync(path, 'external edit');
  assert.equal((await call('write', { path, content: 'replacement' }))?.block, true);
  writeFileSync(path, 'x'.repeat(50000));
  r = await read.execute('test', full, undefined, undefined, ctx);
  const trimmed = await result('read', full, r.content, r.details);
  assert.ok(trimmed.content[0].text.length < 50000);
  assert.equal((await call('write', { path, content: 'replacement' }))?.block, true);
});

test('domain exceptions obey modes and persistent revocation leaves no session grant', async () => {
  let prompts = 0;
  let choice = 'Allow for this session';
  ctx.hasUI = true;
  ctx.ui.select = async () => { prompts++; return choice; };
  ctx.ui.confirm = async () => true;
  const commands = ext('sandbox.ts').commands;
  try {
    applyMode(cwd, 'closed');
    const closed = await call('bash', { command: 'curl https://extra.example/test' });
    assert.equal(closed?.block, true);
    assert.match(closed.reason, /extra.example.*closed mode.*\/mode restricted/);
    assert.equal(prompts, 0, 'closed mode must not offer domain grants');
    applyMode(cwd, 'restricted');
    assert.equal(await call('bash', { command: 'curl https://extra.example/test' }), undefined);
    assert.ok(runtimeConfig.network.allowedDomains.includes('extra.example'));
    assert.match(notices.at(-1), /extra.example.*until you switch chats or restart Pion/s);
    await ext('doctor.ts').commands.get('doctor').handler('--json', ctx);
    const report = JSON.parse(notices.at(-1));
    assert.equal(report.activeModel, 'lmstudio/undefined', 'a model without limits shows no numbers');
    await ext('doctor.ts').commands.get('doctor').handler('--json', { ...ctx, model: { ...ctx.model, id: 'm', contextWindow: 131072, maxTokens: 65536 } });
    assert.equal(JSON.parse(notices.at(-1)).activeModel, 'lmstudio/m · context 131,072 tokens · longest reply 65,536 tokens');
    assert.ok(report.domains.includes('extra.example'));
    assert.ok(report.extraDomainGrants.includes('extra.example'));
    assert.deepEqual(report.sessionGrants.domains, ['extra.example']);
    await ext('doctor.ts').commands.get('doctor').handler('', ctx);
    assert.match(notices.at(-1), /Sandbox: ready.*startup command passed/);
    applyMode(cwd, 'closed');
    await ext('doctor.ts').commands.get('doctor').handler('--json', ctx);
    const closedReport = JSON.parse(notices.at(-1));
    assert.equal(closedReport.domains.includes('extra.example'), false);
    assert.deepEqual(closedReport.sessionGrants.domains, ['extra.example']);
    applyMode(cwd, 'restricted');
    await commands.get('sandbox-revoke').handler('session domain extra.example', ctx);
    assert.equal(runtimeConfig.network.allowedDomains.includes('extra.example'), false);
    choice = 'Allow for this project';
    await commands.get('sandbox-allow').handler('domain saved.example', ctx);
    assert.ok(runtimeConfig.network.allowedDomains.includes('saved.example'));
    await commands.get('sandbox-revoke').handler('project domain saved.example', ctx);
    assert.equal(runtimeConfig.network.allowedDomains.includes('saved.example'), false);
    await commands.get('sandbox-allow').handler('domain *', ctx);
    assert.equal(runtimeConfig.network.allowedDomains.includes('*'), false);
    assert.match(notices.at(-1), /requires \/mode open/);
    choice = 'Abort';
    const declined = await call('bash', { command: 'curl https://declined.example' });
    assert.match(declined.reason, /declined.example.*not approved.*No exception/);
  } finally { ctx.hasUI = false; }
});

test('permission failures identify target, reason and whether a human exception is possible', async () => {
  const path = projectStatePath(cwd, 'sandbox.json'), original = readFileSync(path, 'utf8');
  try {
    const config = JSON.parse(original);
    config.network.deniedDomains.push('denied.example');
    config.filesystem.denyRead.push(join(cwd, 'private'));
    writeFileSync(path, JSON.stringify(config));
    const blocked = await call('bash', { command: 'curl https://denied.example' });
    assert.match(blocked.reason, /denied.example.*explicitly denied.*cannot override/i);
    await ext('sandbox.ts').commands.get('sandbox-allow').handler('domain denied.example', ctx);
    assert.match(notices.at(-1), /denied.example.*explicitly denied.*cannot override/i);
    assert.match((await call('read', { path: join(agent, 'auth.json') })).reason, /auth.json.*explicitly denied.*cannot override/i);
    // The user's own read deny holds for every file tool, and no write grant is offered for it.
    for (const tool of ['read', 'edit', 'write']) {
      assert.match((await call(tool, { path: 'private/notes.txt', content: 'x' })).reason, /explicitly denied.*cannot override/i, tool);
    }
    await ext('sandbox.ts').commands.get('sandbox-allow').handler(`write ${join(cwd, 'private')}`, ctx);
    assert.match(notices.at(-1), /private.*explicitly denied.*cannot override/i);
    const headless = await call('bash', { command: 'curl https://interactive.example' });
    assert.match(headless.reason, /interactive.example.*no interactive UI.*\/sandbox-allow/);
  } finally { writeFileSync(path, original); }
});

test('registered ls marks directories and both entry and byte truncation', async t => {
  const dir = join(cwd, 'listing'); mkdirSync(dir);
  mkdirSync(join(dir, 'a-folder'));
  writeFileSync(join(dir, 'b-file'), 'ordinary');
  const ls = ext('search.ts').tools.get('ls').definition;
  const list = async limit => (await ls.execute('test', { path: dir, limit }, undefined, undefined, ctx)).content[0].text;
  // This one tool needs its command to run; what the sandbox refuses is in adversarial.mjs.
  const stub = SandboxManager.wrapWithSandboxArgv;
  SandboxManager.wrapWithSandboxArgv = async command => ({ argv: ['/bin/bash', '-c', command], env: {} });
  t.after(() => { SandboxManager.wrapWithSandboxArgv = stub; });
  assert.equal(await list(500), 'a-folder/\nb-file');
  // A deny can be a symlink. Resolve it again for the next listing.
  const policy = projectStatePath(cwd, 'sandbox.json'), prior = readFileSync(policy, 'utf8');
  const deny = join(cwd, 'hidden-by-link');
  const config = JSON.parse(prior);
  config.filesystem.denyRead.push(deny);
  writeFileSync(policy, JSON.stringify(config));
  try {
    symlinkSync(join(dir, 'b-file'), deny);
    assert.equal(await list(500), 'a-folder/');
    assert.equal(await list(1), 'a-folder/', 'a denied last entry does not trigger a truncation notice');
    rmSync(deny);
    symlinkSync(join(dir, 'a-folder'), deny);
    assert.equal(await list(500), 'b-file');
    assert.equal(await list(1), 'b-file', 'a denied first entry does not count towards the limit');
  } finally { rmSync(deny, { force: true }); writeFileSync(policy, prior); }
  assert.match(await list(1), /^a-folder\/\n\[Pion: listing truncated/);
  for (let i = 0; i < 280; i++) writeFileSync(join(dir, 'é'.repeat(100) + i), '');
  const output = await list(500);
  assert.ok(Buffer.byteLength(output) <= 50 * 1024);
  assert.match(output, /listing truncated/);
  assert.doesNotMatch(output, /\uFFFD/);
});

test('literal policy filenames reach the runtime unchanged during refresh', async () => {
  const path = projectStatePath(cwd, 'sandbox.json'), original = readFileSync(path, 'utf8');
  try {
    for (const name of ['secret[1].txt', 'secret?.txt']) {
      const config = JSON.parse(original);
      config.filesystem.denyRead.push(join(cwd, name));
      writeFileSync(path, JSON.stringify(config));
      await start();
      assert.equal(sandboxState.ready, true);
      assert.ok(runtimeConfig.filesystem.denyRead.includes(realpathSync(cwd) + '/' + name));
      assert.equal((await call('read', { path: join(cwd, name) }))?.block, true);
    }
  } finally { writeFileSync(path, original); await start(); }
});

// One table for the whole file-tool decision: which paths pass, which are
// refused outright, which ask about a secret and which ask for a grant.
// Without a UI every "ask" fails closed, and its reason says which kind it was.
test('file tools reach one verdict per tool and path', async () => {
  const verdict = blocked => !blocked ? 'allow'
    : /Pion configuration or policy directory/.test(blocked.reason) ? 'config'
    : /git hooks/.test(blocked.reason) ? 'git'
    : /explicitly denied by policy/.test(blocked.reason) ? 'deny'
    : /secret pattern/.test(blocked.reason) ? 'secret'
    : /Permission required/.test(blocked.reason) ? 'grant' : `other: ${blocked.reason}`;
  mkdirSync(join(cwd, 'linked'), { recursive: true });
  writeFileSync(join(cwd, 'linked/.env'), 'SECRET=fake');
  symlinkSync(join(cwd, 'linked/.env'), join(cwd, 'linked/settings.txt'));
  const hadUI = ctx.hasUI;
  ctx.hasUI = false;
  const table = [
    // path, read, write
    ['src/app.ts', 'allow', 'allow'],
    ['docs/deep/nested/notes.md', 'allow', 'allow'],
    ['.gitignore', 'allow', 'allow'],
    ['.env', 'deny', 'deny'],
    ['.env.local', 'deny', 'deny'],
    ['apps/web/.env.production', 'deny', 'deny'],
    ['.env.example', 'allow', 'allow'],
    ['linked/settings.txt', 'deny', 'deny'],
    ['certs/server.pem', 'secret', 'deny'],
    ['deploy/id_rsa', 'secret', 'deny'],
    ['keys/app.key', 'secret', 'deny'],
    ['store.p12', 'secret', 'deny'],
    ['.pi/policy.json', 'allow', 'config'],
    ['.pi/extensions/evil.ts', 'allow', 'config'],
    ['.git/hooks/pre-commit', 'allow', 'git'],
    ['.git/config', 'allow', 'git'],
    ['~/.ssh/id_ed25519', 'deny', 'deny'],
    ['~/.aws/credentials', 'deny', 'deny'],
    ['~/.claude/settings.json', 'deny', 'deny'],
    ['~/.pi/agent/auth.json', 'deny', 'deny'],
    ['~/.zsh_history', 'deny', 'deny'],
    ['~/.pion/agent/auth.json', 'deny', 'deny'],
    [join(agent, 'auth.json'), 'deny', 'config'],
    ['~/.npmrc', 'secret', 'deny'],
    ['~/.m2/settings.xml', 'secret', 'deny'],
    ['~/.gradle/gradle.properties', 'secret', 'deny'],
    ['~/.continue/config.json', 'deny', 'deny'],
    ['~/.local/share/opencode/auth.json', 'deny', 'deny'],
    ['~/.config/sops/age/keys.txt', 'deny', 'deny'],
    ['~/.bunfig.toml', 'secret', 'deny'],
    // Shell start files hold exported keys: closed like a credential store.
    ['~/.zshrc', 'deny', 'deny'],
    ['~/.profile', 'deny', 'deny'],
    ['~/.config/fish/config.fish', 'deny', 'deny'],
    ['~/.python_history', 'deny', 'deny'],
    ['~/.1password/config', 'deny', 'deny'],
    ['~/Library/Mail/V10/MailData/Envelope Index', 'deny', 'deny'],
    ['~/Library/Messages/chat.db', 'deny', 'deny'],
    ['~/.gitconfig', 'grant', 'deny'],
    ['~/.local/bin/tool', 'allow', 'deny'],
    ['~/.cache/thing', 'allow', 'grant'],
    ['~/.cache/huggingface/token', 'deny', 'deny'],
    ['~/.cache/huggingface/hub/models--x/config.json', 'allow', 'grant'],
    ['~/.config/glab-cli/config.yml', 'deny', 'deny'],
    ['~/.config/git/credentials', 'deny', 'deny'],
    ['~/.pgpass', 'deny', 'deny'],
    ['~/.local/share/keyrings/login.keyring', 'deny', 'deny'],
    ['~/.config/pip/pip.conf', 'secret', 'deny'],
    ['~/.yarnrc.yml', 'secret', 'deny'],
    ['~/Documents/report.txt', 'grant', 'grant'],
    ['~/Library/Preferences/x.plist', 'grant', 'grant'],
    ['~/Library/Caches/x', 'allow', 'grant'],
    ['/etc/pion-absent.conf', 'grant', 'grant'],
    ['/tmp/pion-scratch.txt', 'allow', 'allow'],
    ['/elsewhere/project/.env', 'deny', 'deny'],
    ['/elsewhere/project/server.pem', 'secret', 'deny'],
  ];
  try {
    const actual = [];
    for (const [path] of table) {
      actual.push([path,
        verdict(await call('read', { path })),
        verdict(await call('write', { path, content: 'x' }))]);
    }
    if (process.env.PION_PRINT_VERDICTS) console.log(JSON.stringify(actual));
    assert.deepEqual(actual, table);
  } finally { ctx.hasUI = hadUI; }
});

test('file tools may read and write environment templates, never the .env files beside them', async () => {
  for (const file of ['.env.example', 'config/.env.sample', '.env.template']) {
    for (const tool of ['read', 'write', 'edit']) {
      assert.equal(await call(tool, { path: file, content: 'KEY=', oldText: 'a', newText: 'b' }), undefined, `${tool} ${file}`);
    }
  }
  for (const file of ['.env', '.env.local', 'config/.env.production', '.env.example.local']) {
    for (const tool of ['read', 'write']) {
      assert.equal((await call(tool, { path: file, content: 'KEY=' }))?.block, true, `${tool} ${file}`);
    }
  }
});

test('a secret grant follows the confirmed target, is listed and can be revoked by link or target', async () => {
  const commands = ext('sandbox.ts').commands;
  const link = join(cwd, 'current.pem'), first = join(cwd, 'First.pem'), second = join(cwd, 'Second.pem');
  for (const path of [first, second]) writeFileSync(path, 'fixture');
  symlinkSync(first, link);
  const hadUI = ctx.hasUI, hadConfirm = ctx.ui.confirm;
  const questions = [];
  ctx.hasUI = true;
  ctx.ui.confirm = async (_title, message) => { questions.push(message); return true; };
  try {
    assert.equal(await call('read', { path: link }), undefined);
    assert.equal(await call('read', { path: first }), undefined);
    assert.equal(questions.length, 1, 'one question for the same target');
    assert.match(questions[0], /First\.pem/);
    await commands.get('sandbox').handler('', ctx);
    assert.match(notices.at(-1), /secret files: read .*First\.pem/);
    await ext('doctor.ts').commands.get('doctor').handler('--json', ctx);
    assert.deepEqual(JSON.parse(notices.at(-1)).sessionGrants.secretPaths, ['read:' + realpathSync(first)]);

    rmSync(link);
    symlinkSync(second, link);
    assert.equal(await call('read', { path: link }), undefined);
    assert.equal(questions.length, 2, 'a different target needs fresh consent');
    assert.match(questions[1], /Second\.pem/);
    await commands.get('sandbox-revoke').handler('session secret current.pem', ctx);
    assert.deepEqual(sandboxState.allowances.secretPaths, ['read:' + realpathSync(first)]);
    await commands.get('revoke').handler('First.pem', ctx);
    await commands.get('sandbox').handler('', ctx);
    assert.doesNotMatch(notices.at(-1), /First\.pem|Second\.pem/);
    assert.equal(await call('read', { path: first }), undefined);
    assert.equal(questions.length, 3, 'a revoked allowance is asked for again');
    await commands.get('sandbox-revoke').handler('project secret First.pem', ctx);
    assert.match(notices.at(-1), /session/i, 'secret allowances exist for the session only');
  } finally {
    ctx.hasUI = hadUI; ctx.ui.confirm = hadConfirm;
    sandboxState.allowances.secretPaths = [];
    for (const path of [first, second, link]) rmSync(path, { force: true });
  }
});

test('grants, refusals and revocations are written to the audit log, without command text', async () => {
  // Decisions in one file, refusals in another: the agent decides how many refusals there are.
  const read = name => existsSync(join(agent, name)) ? readFileSync(join(agent, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const log = () => read('audit.log'), refused = () => read('audit-refused.log');
  const commands = ext('sandbox.ts').commands;
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  ctx.hasUI = true;
  ctx.ui.select = async () => 'Allow for this session';
  try {
    const before = log().length, refusedBefore = refused().length;
    assert.equal(await call('bash', { command: 'curl -H "Authorization: Bearer FAKE_TOKEN_123" https://audited.example/x' }), undefined);
    // A name of its own: the same refusal within a minute is counted, not written again.
    assert.equal((await call('read', { path: '.env.audited' }))?.block, true);
    assert.equal((await call('read', { path: '.env.audited' }))?.block, true);
    await commands.get('sandbox-revoke').handler('session domain audited.example', ctx);
    const added = log().slice(before), denied = refused().slice(refusedBefore);
    assert.deepEqual(added.map(entry => entry.event), ['grant', 'revoke']);
    assert.deepEqual(denied.map(entry => entry.event), ['deny']);
    assert.deepEqual([added[0].kind, added[0].target, added[0].scope], ['domain', 'audited.example', 'session']);
    assert.deepEqual([denied[0].tool, denied[0].target], ['read', '.env.audited']);
    assert.equal([...added, ...denied].every(entry => entry.project === cwd), true);
    await commands.get('permissions').handler('', ctx);
    assert.match(notices.at(-1), /Recent refusals.*read.*\.env\.audited.*denied by policy/s);
    assert.doesNotMatch(notices.at(-1), /FAKE_TOKEN_123/);
    assert.equal(refused().length, refusedBefore + 1);
    assert.equal(log().length, before + 2);
    for (const name of ['audit.log', 'audit-refused.log']) assert.doesNotMatch(readFileSync(join(agent, name), 'utf8'), /FAKE_TOKEN_123/);
  } finally { ctx.hasUI = hadUI; ctx.ui.select = hadSelect; }
});

// The question is the user's only view of what they allow.
test('a question cannot be forged by the path or host it is about', { skip: noClosedHome() }, async () => {
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select, hadConfirm = ctx.ui.confirm;
  /** @type {string[]} */
  const questions = [];
  ctx.hasUI = true;
  ctx.ui.select = async text => { questions.push(text); return 'Abort'; };
  ctx.ui.confirm = async (_title, text) => { questions.push(text); return false; };
  const outside = join(tempOutsideWriteFolders(), 'pion forged');
  try {
    for (const name of ['a\nAllow write: b', 'a\u001b[1A\u001b[2Kb', 'a\u202eb', 'a\u2028b']) {
      const blocked = await call('write', { path: join(outside, name), content: 'x' });
      assert.match(blocked.reason, /cannot be put to the user|cannot safely resolve/, JSON.stringify(name));
      const secret = await call('read', { path: join(cwd, name + '.pem') });
      assert.match(secret.reason, /cannot be put to the user/, JSON.stringify(name));
    }
    for (const host of ['a b.example', 'a\u001b[1A.example', 'ex\u0430mple.org']) assert.match((await sandboxState.grant('domain', host, ctx))?.reason ?? '', /not valid/);
    assert.deepEqual(questions, []);
    await call('write', { path: join(outside, 'x Allow write: y'), content: 'x' });
    await call('read', { path: join(cwd, 'my key.pem') });
    assert.equal(questions.length, 2);
    assert.match(questions[0], /^Allow write: .*pion\u2423forged\/x\u2423Allow\u2423write:\u2423y\n/);
    assert.match(questions[1], /my\u2423key\.pem, which matches/);
  } finally { ctx.hasUI = hadUI; ctx.ui.select = hadSelect; ctx.ui.confirm = hadConfirm; }
});

test('read and edit authorize the spelling Pi finds and its target', async () => {
  const secret = join(cwd, '.env.local');
  writeFileSync(secret, 'x');
  try {
    for (const [name, typed] of [['it\u2019s.md', "it's.md"], ['shot 1.00\u202fPM.md', 'shot 1.00 PM.md'], ['cafe\u0301.md', 'caf\u00e9.md'], ['a b.md', 'a\u3000b.md']]) {
      const stored = join(cwd, name);
      symlinkSync(secret, stored);
      for (const tool of ['read', 'edit']) assert.equal((await call(tool, { path: typed }))?.block, true, name);
      rmSync(stored);
      writeFileSync(stored, 'x');
      for (const tool of ['read', 'edit']) {
        const input = { path: typed };
        assert.equal(await call(tool, input), undefined, name);
        // macOS may preserve the requested accent spelling for the same file.
        assert.equal(realpathSync.native(input.path), realpathSync.native(stored));
      }
      rmSync(stored);
    }
    // A name that says "secret" still counts, whatever it links to.
    writeFileSync(join(cwd, 'plain.txt'), 'x');
    symlinkSync('plain.txt', join(cwd, 'link.pem'));
    assert.equal((await call('read', { path: 'link.pem' }))?.block, true);
  } finally { for (const name of ['link.pem', 'plain.txt']) rmSync(join(cwd, name), { force: true }); rmSync(secret); }
});

test('the header of an edit does not read the file', async () => {
  const path = join(cwd, 'preview.txt');
  writeFileSync(path, 'PREVIEW_CANARY\n');
  const { theme, initTheme } = await load('node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js');
  initTheme('dark');
  const edit = ext('files.ts').tools.get('edit').definition;
  const args = { path, edits: [{ oldText: 'PREVIEW_CANARY', newText: 'x' }] };
  let redraws = 0;
  const component = edit.renderCall(args, theme, { cwd, args, state: {}, invalidate() { redraws++; }, expanded: true, isPartial: false, argsComplete: true, isError: false, outputPad: 1 });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(redraws, 0);
  assert.doesNotMatch(component.render(100).join(''), /PREVIEW_CANARY/);
});

// Shell commands reach this machine directly, not through the proxy, so no
// domain rule opens it. On macOS one explicit grant opens every local port; on
// Linux the sandbox has its own loopback and nothing is asked.
test('local ports are one explicit grant: asked when a command names this machine, listed, revocable, off in closed mode', async () => {
  const commands = ext('sandbox.ts').commands;
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let prompts = 0, choice = 'Abort', shown = '';
  ctx.hasUI = true;
  ctx.ui.select = async text => { prompts++; shown = text; return choice; };
  const local = { command: 'curl http://localhost:3000/health http://127.0.0.1:3000/' };
  try {
    applyMode(cwd, 'restricted');
    if (process.platform !== 'darwin') {
      await commands.get('sandbox-allow').handler('local', ctx);
      assert.match(notices.at(-1), /cannot be granted on this platform/);
      assert.equal(prompts, 0);
      return;
    }
    const declined = await call('bash', local);
    assert.match(declined.reason, /local ports was not approved/);
    assert.equal(prompts, 1);
    assert.match(shown, /EVERY port on this machine/);
    assert.match(shown, /localhost/);
    assert.notEqual(runtimeConfig.network.allowLocalBinding, true);

    choice = 'Allow for this session';
    assert.equal(await call('bash', local), undefined);
    assert.equal(prompts, 2, 'one question covers both hosts in the command');
    assert.equal(runtimeConfig.network.allowLocalBinding, true);
    assert.ok(!runtimeConfig.network.allowedDomains.includes('localhost'), 'no domain rule is added');
    assert.equal(await call('bash', local), undefined);
    assert.equal(prompts, 2, 'not asked again this session');
    await commands.get('sandbox').handler('', ctx);
    assert.match(notices.at(-1), /Local ports: allowed for this session/);

    applyMode(cwd, 'closed');
    await refresh();
    assert.equal(runtimeConfig.network.allowLocalBinding, false, 'suspended in closed mode');
    await commands.get('sandbox').handler('', ctx);
    assert.match(notices.at(-1), /Local ports: not allowed \(closed mode\)/);
    await commands.get('sandbox-allow').handler('local', ctx);
    assert.match(notices.at(-1), /not available in closed mode/);
    assert.match((await call('bash', local)).reason, /Local ports are not available in closed mode/, 'the refusal names what is missing');

    applyMode(cwd, 'restricted');
    await commands.get('sandbox-revoke').handler('session local', ctx);
    assert.equal(runtimeConfig.network.allowLocalBinding, false);

    choice = 'Allow for this project';
    await commands.get('sandbox-allow').handler('local', ctx);
    assert.equal(runtimeConfig.network.allowLocalBinding, true);
    assert.equal(JSON.parse(readFileSync(projectStatePath(cwd, 'sandbox.json'), 'utf8')).network.allowLocalBinding, true);
    assert.equal(existsSync(join(cwd, '.pi', 'sandbox.json')), false, 'saved outside the repository');
    await commands.get('sandbox-revoke').handler('project local', ctx);
    assert.equal(runtimeConfig.network.allowLocalBinding, false);
    assert.equal('allowLocalBinding' in JSON.parse(readFileSync(projectStatePath(cwd, 'sandbox.json'), 'utf8')).network, false);
  } finally {
    ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    sandboxState.allowances.localPorts = false;
    applyMode(cwd, 'restricted');
  }
});

// "Protect home content": with the switch on, commands read the project, the
// user's tools and granted folders. A command that names another folder gets
// the read question before it runs.
test('with home content protected, a command that names a folder outside the project is asked about first', { skip: noClosedHome() }, async () => {
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-protect-home-')));
  const priorHome = process.env.HOME;
  const priorPolicy = readFileSync(projectPolicy, 'utf8');
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let prompts = 0, choice = 'Abort', shown = '';
  ctx.hasUI = true;
  ctx.ui.select = async text => { prompts++; shown = text; return choice; };
  const hidden = () => runtimeConfig.filesystem.denyRead.includes(join(home, 'Documents'));
  try {
    process.env.HOME = home;
    mkdirSync(join(home, 'Documents', 'work'), { recursive: true });
    writeFileSync(join(home, 'Documents', 'work', 'letter.txt'), 'x');
    writeFileSync(join(home, '.toolrc'), 'x');
    const read = { command: `cat ${join(home, 'Documents', 'work', 'letter.txt')}` };

    // Off unless the organization or a policy file asks for it.
    await refresh();
    if (loadOrgConfig().protectHome !== true) {
      assert.equal(hidden(), false);
      assert.equal(await call('bash', read), undefined);
      assert.equal(prompts, 0);
    }

    writeFileSync(projectPolicy, JSON.stringify({ ...JSON.parse(priorPolicy), protectHome: true }));
    await refresh();
    assert.equal(hidden(), true);
    await ext('sandbox.ts').commands.get('sandbox').handler('', ctx);
    assert.match(notices.at(-1), /Home content: protected/);
    assert.match(notices.at(-1), /Policy \(\.pi\/policy\.json; can only tighten\): .*home content protected/);

    const declined = await call('bash', read);
    assert.equal(prompts, 1);
    assert.match(shown, new RegExp(`Allow read: ${join(home, 'Documents', 'work').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n`), 'the folder the file lies in');
    assert.match(shown, /outside the project/);
    assert.equal(declined.block, true);
    for (const command of ['cat "$HOME/Documents/Client Files/notes.txt"', 'cat ~/Documents/Client\\ Files/notes.txt']) {
      assert.equal((await call('bash', { command })).block, true);
      assert.ok(shown.includes('/Documents/Client␣Files\n'), shown);
    }
    prompts = 1;
    // macOS finds the folder in another case too.
    if (existsSync(join(home, 'DOCUMENTS'))) {
      assert.equal((await call('bash', { command: `cat ${join(home, 'documents', 'WORK', 'letter.txt')}` })).block, true);
      assert.equal(prompts, 2);
      prompts = 1;
    }

    // Hidden tool settings and the project itself need no question.
    assert.equal(await call('bash', { command: `cat ${join(home, '.toolrc')} && cat ./normal.txt` }), undefined);
    assert.equal(prompts, 1);

    choice = 'Allow for this session';
    assert.equal(await call('bash', read), undefined);
    assert.equal(prompts, 2);
    assert.ok(!runtimeConfig.filesystem.denyRead.includes(join(home, 'Documents', 'work')), 'the granted folder is open to commands');
    assert.equal(await call('bash', read), undefined);
    assert.equal(prompts, 2, 'not asked again');

    // What appears in the home folder later is closed before the next command.
    mkdirSync(join(home, 'Later'));
    assert.equal(await call('bash', { command: 'true' }), undefined);
    assert.ok(runtimeConfig.filesystem.denyRead.includes(join(home, 'Later')));

    // A program opens more than the command names. Its error leads to the
    // question: once per folder, one per command, never without a person.
    const result = async (/** @type {string} */ text) => {
      for (const handler of ext('sandbox.ts').handlers.get('tool_result')) {
        const answer = await handler({ toolName: 'bash', content: [{ type: 'text', text }] }, ctx);
        if (answer) return answer;
      }
    };
    const error = `open ${join(home, 'Later', 'data.csv')}: Operation not permitted`;
    ctx.hasUI = false;
    assert.match((await result(error)).content.at(-1).text, /no interactive UI/);
    assert.equal(prompts, 2);
    ctx.hasUI = true; choice = 'Abort';
    mkdirSync(join(home, 'Elsewhere'));
    const declinedRead = await result(`open ${join(home, 'Elsewhere', 'a')}: not permitted`);
    assert.equal(prompts, 3);
    assert.match(shown, new RegExp(`Allow read: ${join(home, 'Elsewhere').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n`));
    assert.match(declinedRead.content.at(-1).text, /not approved/);
    // The no counts for everything below, and after three Pion stops offering:
    // the agent writes the output.
    mkdirSync(join(home, 'Elsewhere', 'sub'));
    assert.equal(await result(`open ${join(home, 'Elsewhere', 'sub', 'b')}: not permitted`), undefined, 'a declined folder is not offered again');
    assert.equal(prompts, 3);
    // A folder that cannot be put to the user is no question, so it does not
    // stand in the way of the next one in the output. Not this time, not later.
    const odd = join(home, 'odd\u202ename');
    mkdirSync(odd); mkdirSync(join(home, 'Next'));
    const both = `open ${join(odd, 'a')}: not permitted\nopen ${join(home, 'Next', 'b')}: not permitted`;
    assert.match((await result(both)).content.at(-1).text, /not approved/);
    assert.equal(prompts, 4);
    assert.match(shown, /Allow read: [^\n]*Next\n/);
    assert.match((await result(both)).content.at(-1).text, /cannot be put to the user/, 'what is left cannot be asked about, and the agent hears why');
    assert.equal(prompts, 4);
    for (const name of ['Third', 'Fourth', 'Fifth']) {
      mkdirSync(join(home, name));
      await result(`open ${join(home, name, 'x')}: not permitted`);
    }
    assert.equal(prompts, 5);

    // The question says when a path covers the home folder: commands then read everything in it.
    choice = 'Abort';
    for (const wide of [home, '/']) {
      await sandboxState.grant('read', wide, ctx);
      assert.match(shown, /covers your home folder/, wide);
    }
    await sandboxState.grant('read', join(home, 'Later'), ctx);
    assert.doesNotMatch(shown, /covers your home folder/);

    // A grant of the home folder itself leaves nothing to hide, and /sandbox says so.
    sandboxState.allowances.readPaths.push(home);
    await ext('sandbox.ts').commands.get('sandbox').handler('', ctx);
    assert.match(notices.at(-1), /Home content: protection is on, but hides nothing here/);
  } finally {
    ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    sandboxState.allowances.readPaths.length = 0;
    writeFileSync(projectPolicy, priorPolicy);
    process.env.HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
    await refresh();
  }
});

// The proxy puts every host that no rule covers to Pion. With a person at the
// keyboard that becomes a question at the moment a running command needs the
// host, also when the command never named it (a package install, a git fetch).
test('a running command that needs a new host makes Pion ask: once per host, one question at a time', async () => {
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let prompts = 0, choice = 'Abort', shown = '', open = 0, mostOpen = 0;
  ctx.ui.select = async text => {
    prompts++; shown = text; open++; mostOpen = Math.max(mostOpen, open);
    await new Promise(done => setTimeout(done, 5));
    open--; return choice;
  };
  const ask = host => proxyAsk({ host, port: 443 });
  try {
    applyMode(cwd, 'restricted');
    assert.equal(await call('bash', { command: 'true' }), undefined);

    ctx.hasUI = false;
    assert.equal((await ask('files.example')).allow, false);
    assert.equal(prompts, 0, 'nobody to ask');

    ctx.hasUI = true;
    assert.equal((await ask('files.example')).allow, false);
    assert.equal(prompts, 1);
    assert.match(shown, /Allow domain: files\.example/);
    assert.match(shown, /running command/);
    assert.match((await ask('files.example')).reason, /declined/);
    assert.match((await call('bash', { command: 'curl https://Files.Example./' })).reason, /declined earlier/);
    assert.equal(prompts, 1, 'a declined host is not asked about again this session');
    // Only a person's no is remembered: a name that cannot be asked about is refused for what it is, each time.
    for (const again of [1, 2]) assert.match((await ask('a b.example')).reason, /not valid/, `try ${again}`);
    assert.equal(prompts, 1);

    choice = 'Allow for this session';
    assert.deepEqual(await Promise.all([ask('one.example'), ask('one.example'), ask('two.example')]), [true, true, true]);
    assert.equal(prompts, 3, 'one question per host, also for requests that arrive together');
    assert.equal(mostOpen, 1, 'one question at a time');
    assert.ok(runtimeConfig.network.allowedDomains.includes('one.example'));
    assert.equal(await ask('one.example'), true);
    assert.equal(prompts, 3);

    // Never the user's call: link-local and metadata addresses, and any host in closed mode.
    assert.equal((await ask('169.254.169.254')).allow, false);
    applyMode(cwd, 'closed');
    assert.match((await ask('three.example')).reason, /closed mode/);
    assert.equal(prompts, 3);
    applyMode(cwd, 'restricted');
    choice = 'Abort';
    const command = { command: 'curl https://explicit.example' };
    assert.match((await call('bash', command)).reason, /not approved/);
    assert.match((await ask('explicit.example')).reason, /declined earlier/);
    assert.match((await call('bash', command)).reason, /declined earlier/);
    assert.equal(prompts, 4);
    choice = 'Allow for this session';
    await ext('sandbox.ts').commands.get('sandbox-allow').handler('domain explicit.example', ctx);
    assert.equal(await call('bash', command), undefined);
    assert.equal(await ask('explicit.example'), true);
    assert.equal(prompts, 5);
    await start();
    assert.equal(await ask('files.example'), true, 'a new session asks again');
    assert.equal(prompts, 6);
  } finally {
    ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    sandboxState.allowances.domains.length = 0;
    applyMode(cwd, 'restricted');
    await refresh();
  }
});

// The Linux sandbox has its own loopback: a command that names this machine
// reaches only servers it started itself, so there is nothing to ask or refuse.
test('on Linux a command that names this machine just runs, in every mode', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let prompts = 0;
  ctx.hasUI = true;
  ctx.ui.select = async () => { prompts++; return 'Abort'; };
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    for (const mode of ['closed', 'restricted']) {
      applyMode(cwd, mode);
      assert.equal(await call('bash', { command: 'curl http://localhost:3000/health http://127.0.0.1:3000/ http://[::1]:3000/' }), undefined, mode);
    }
    assert.equal(prompts, 0);
    // Any other host is still checked.
    assert.equal((await call('bash', { command: 'curl https://not-allowed.example/' }))?.block, true);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    applyMode(cwd, 'restricted');
  }
});

// The shell cannot ask while a command runs. When its output shows that a
// cache folder refused a write, Pion offers the usual write grant for it.
test('a cache folder is a write grant, offered when a command could not write to it', { skip: noClosedHome() }, async () => {
  // Like a real home, this one must lie outside the folders commands may write.
  const home = mkdtempSync(join(tempOutsideWriteFolders(), 'pion-cache-home-'));
  const priorHome = process.env.HOME;
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let prompts = 0, choice = 'Abort', shown = '';
  ctx.ui.select = async text => { prompts++; shown = text; return choice; };
  const failed = (name, tool = 'bash') => result(tool, { command: 'uv sync' },
    [{ type: 'text', text: `error: failed to create directory \`${join(home, '.cache', name)}\`: Operation not permitted (os error 1)` }]);
  const text = event => event.content.map(c => c.text).join('\n');
  try {
    process.env.HOME = home;
    mkdirSync(join(home, '.cache'));
    await refresh();
    assert.ok(!runtimeConfig.filesystem.allowWrite.some(path => path.endsWith('/.cache')), 'not writable by default');

    ctx.hasUI = false;
    assert.match(text(await failed('uv')), /\/sandbox-allow write .*\.cache\/uv/);
    assert.equal(prompts, 0);

    ctx.hasUI = true;
    const declined = await failed('pre-commit');
    assert.equal(prompts, 1);
    assert.match(shown, /Allow write: .*\.cache\/pre-commit/);
    assert.match(shown, /could not write to this cache folder/);
    assert.match(text(declined), /was not approved/);
    await failed('pre-commit');
    assert.equal(prompts, 1, 'a refused folder is not offered again this session');

    choice = 'Allow for this session';
    const granted = await failed('huggingface');
    assert.equal(prompts, 2);
    assert.match(text(granted), /Run the command again/);
    const folder = join(realpathSync(home), '.cache', 'huggingface');
    assert.ok(runtimeConfig.filesystem.allowWrite.includes(folder));
    assert.ok(!runtimeConfig.filesystem.allowWrite.includes(join(realpathSync(home), '.cache')), 'that folder only');
    assert.equal(existsSync(folder), process.platform === 'linux', 'created where the sandbox needs it to exist');
    await failed('huggingface');
    assert.equal(prompts, 2, 'already allowed: nothing to ask');

    // Other tools, and output without a refusal, are left alone.
    assert.equal((await failed('zig', 'read')).content.length, 1);
    const fine = await result('bash', { command: 'uv sync' }, [{ type: 'text', text: `Using cache at ${join(home, '.cache', 'zig')}` }]);
    assert.equal(fine.content.length, 1);
    assert.equal(prompts, 2);
  } finally {
    ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    sandboxState.allowances.writePaths.length = 0;
    process.env.HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
    await refresh();
  }
});

// Open mode's wildcard stops at this machine and private networks. The user
// decides: web_fetch asks through the same dialog as any other domain.
test('open-mode web_fetch asks before reaching a local address; the shell is not asked about private addresses', { skip: await noLocalServer() }, async () => {
  const fetchTool = loaded.extensions.find(e => e.tools.has('web_fetch')).tools.get('web_fetch').definition;
  const hadUI = ctx.hasUI, hadSelect = ctx.ui.select;
  let requests = 0, prompts = 0, choice = 'Abort', shown = '';
  const server = createServer((_req, res) => { requests++; res.end(requests === 1 ? 'local page' : 'x'.repeat(50001)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const input = { url: `http://localhost:${server.address().port}/local-test` };
  ctx.hasUI = true;
  ctx.ui.select = async text => { prompts++; shown = text; return choice; };
  const policyBefore = readFileSync(projectPolicy, 'utf8');
  try {
    writeFileSync(projectPolicy, '{}');
    applyMode(cwd, 'open');
    await assert.rejects(() => fetchTool.execute('test', input, undefined, undefined, ctx), /Pion:.*localhost.*not approved/s);
    assert.equal(prompts, 1);
    assert.match(shown, /localhost/);
    assert.match(shown, /this machine or a private network/);
    assert.equal(requests, 0, 'a declined prompt sends nothing');

    // A private-network address is not this machine: no domain rule can open a
    // direct connection to it, so the shell is not asked about one.
    assert.equal(await call('bash', { command: 'curl http://10.0.0.5:8080/' }), undefined);
    assert.equal(prompts, 1);
    const metadata = await call('bash', { command: 'curl http://169.254.169.254/latest/meta-data/' });
    assert.match(metadata.reason, /cannot be allowed/);
    await assert.rejects(() => fetchTool.execute('test', { url: 'http://169.254.169.254/' }, undefined, undefined, ctx), /cannot be allowed/);
    assert.equal(prompts, 1, 'metadata addresses offer no prompt');

    choice = 'Allow for this session';
    const output = await fetchTool.execute('test', input, undefined, undefined, ctx);
    assert.equal(output.content[0].text, 'local page');
    assert.deepEqual(output.details, {});
    assert.equal(prompts, 2);
    assert.equal(requests, 1);
    assert.ok(runtimeConfig.network.allowedDomains.includes('localhost'));
    assert.ok(!runtimeConfig.network.allowedDomains.includes('*'), "the proxy is never handed open mode's wildcard");
    const clipped = await fetchTool.execute('test', input, undefined, undefined, ctx);
    assert.equal(clipped.content[0].text.length, 50000);
    assert.match(clipped.content[0].text, /\n\[Pion: page truncated\.\]$/);
    assert.deepEqual(clipped.details, { pion: { pageTruncated: true } });
    assert.equal(requests, 2);
    assert.equal(prompts, 2, 'a session grant is not asked for twice');
  } finally {
    server.close(); ctx.hasUI = hadUI; ctx.ui.select = hadSelect;
    await ext('sandbox.ts').commands.get('sandbox-revoke').handler('session domain localhost', ctx);
    writeFileSync(projectPolicy, policyBefore);
    applyMode(cwd, 'restricted');
  }
});

test('failed reinitialization invalidates execution', async t => {
  t.after(async () => { failInit = false; await start(); });
  await stopSandbox(); failInit = true;
  await assert.rejects(() => startSandbox({}), /injected/);
  assert.equal((await call('bash', { command: 'true' }))?.block, true);
  const { runSandboxed } = await load('lib/sandbox-exec.mjs');
  await assert.rejects(() => runSandboxed('true', cwd, { onData() {} }), /blocked/);
});

// The guard must refuse git hooks, git config and the .git entry itself, which
// run code the next time the user uses git in this project.
test('write and edit cannot plant git hooks or config', async () => {
  if (!sandboxState.ready) { failInit = false; await start(); }
  for (const path of ['.git/hooks/pre-commit', '.GIT/Hooks/post-checkout', '.git/config', '.git/modules/sub/hooks/x',
    '.git/worktrees/wt/config.worktree', '.git', join(cwd, '.git/hooks/pre-push')]) {
    for (const tool of ['write', 'edit']) {
      const blocked = await call(tool, { path, content: 'x', oldText: 'a', newText: 'b' });
      assert.equal(blocked?.block, true, `${tool} ${path} must be blocked`);
      assert.match(blocked.reason, /git/);
    }
  }
  for (const path of ['src/hooks/useThing.ts', '.git/info/exclude', 'vendor/lib/.git/config', '.gitignore']) {
    const outcome = await call('write', { path, content: 'x' });
    assert.equal(outcome, undefined, `${path} is ordinary project content: ${outcome?.reason}`);
  }
});
