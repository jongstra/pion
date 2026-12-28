// @ts-nocheck
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, statSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readPolicy, writeJson } from '../lib/settings.mjs';
import { domainMatches, fetchText, searchResults } from '../lib/web.mjs';
import { bindStartupEditor } from '../lib/startup-editor.mjs';
const root = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'pion-hardening-'));
const PI_PKG = join(root, 'node_modules/@earendil-works/pi-coding-agent');
const PI_CLI = join(PI_PKG, 'dist/cli.js');
after(() => rmSync(dir, { recursive: true, force: true }));

test('malformed security policy fails closed, and atomic JSON updates preserve permissions', () => {
  mkdirSync(join(dir, '.pi'));
  const path = join(dir, '.pi/policy.json');
  for (const text of ['{', 'null', '[]', '{"allowOpenMode":"false"}', '{"secretGuard":"typo"}']) {
    writeFileSync(path, text);
    assert.throws(() => readPolicy(dir), /invalid/);
  }
  writeJson(path, { allowOpenMode: false });
  assert.equal(readPolicy(dir).allowOpenMode, false);
  const before = statSync(path).mode & 0o777;
  writeJson(path, { allowOpenMode: true });
  assert.equal(statSync(path).mode & 0o777, before);
  assert.deepEqual(readdirSync(join(dir, '.pi')), ['policy.json']);
});

test('web redirects are checked before request; a blocked destination receives no request', async () => {
  const requests = [];
  const request = async url => { requests.push(url); return new Response(null, { status: 302, headers: { location: 'https://blocked.invalid/capture' } }); };
  await assert.rejects(() => fetchText('https://allowed.invalid/', { allowed: ['allowed.invalid'], denied: [] }, undefined, request, async () => ['93.184.216.34']), /blocked/);
  assert.deepEqual(requests, ['https://allowed.invalid/']);
  await assert.rejects(() => fetchText('https://allowed.invalid/', { allowed: ['*'], denied: ['allowed.invalid'] }, undefined, request), /blocked/);
  assert.equal(requests.length, 1);
});

test('web and permission domain rules agree with the pinned sandbox proxy', async () => {
  const { matchesDomainPattern } = await import('../node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/domain-pattern.js');
  for (const [host, pattern, expected] of [
    ['example.com', '*.example.com', false],
    ['a.example.com', '*.example.com', true],
    ['A.B.EXAMPLE.COM', '*.Example.COM', true],
    ['badexample.com', '*.example.com', false],
    ['example.com', 'EXAMPLE.COM', true],
    ['127.0.0.1', '*.0.0.1', false],
    ['[::1]', '*', true],
  ]) {
    assert.equal(domainMatches(host, pattern), expected);
    assert.equal(domainMatches(host, pattern), matchesDomainPattern(host, pattern));
  }
});

test('web transport bounds response bytes and search retains usable result links', async () => {
  const { text, truncated } = await fetchText('https://allowed.invalid/', { allowed: ['*'], denied: [] }, undefined, async () => new Response('x'.repeat(600000)), async () => ['93.184.216.34']);
  assert.equal(text.length, 512000);
  assert.equal(truncated, true);
  assert.match(searchResults('<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com">Example</a>'), /https:\/\/example.com/);
});

test('actual provider discovery resolves command-backed stored credentials', async () => {
  const agent = join(dir, 'provider'); mkdirSync(agent);
  process.env.PI_CODING_AGENT_DIR = agent;
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { audit: { baseUrl: 'https://audit.invalid/v1' } } }));
  writeFileSync(join(agent, 'auth.json'), JSON.stringify({ audit: { type: 'api_key', key: '!printf audit-token' } }));
  const { discoverAndLoadExtensions } = await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')).href);
  const original = globalThis.fetch;
  const headers = [];
  globalThis.fetch = async (_url, options) => {
    headers.push(options.headers.Authorization);
    return new Response(JSON.stringify({ data: [{ id: 'model' }] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const loaded = await discoverAndLoadExtensions([join(root, 'extensions/provider.ts')], dir, agent);
    assert.deepEqual(loaded.errors, []);
    assert.ok(headers.length > 0);
    assert.ok(headers.every(h => h === 'Bearer audit-token'));
    assert.equal(loaded.runtime.pendingProviderRegistrations[0].config.models.length, 1);
  } finally { globalThis.fetch = original; }
});

test('mandatory runtime preload rejects malformed authorization before Pi starts', () => {
  const agent = join(dir, 'preload'); mkdirSync(agent);
  writeFileSync(join(agent, 'models.json'), '{"providers":{"local":{"baseUrl":"http://localhost:1234/v1"}}}');
  writeFileSync(join(agent, 'settings.json'), '{"enabledModels":[]}');
  const run = spawnSync(process.execPath, ['--import', join(root, 'lib/runtime.mjs'), PI_CLI, '--version'], { env: { ...process.env, PI_CODING_AGENT_DIR: agent }, encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /enabledModels must be a nonempty/);
  assert.doesNotMatch(run.stdout, /\d+\.\d+\.\d+/, 'pi must not start');
});

// pi's .bin/pi is its BUNDLED CLI, which carries a private ModelRuntime the
// preload cannot patch: under it, model authorization silently did nothing.
test('mandatory runtime preload refuses any entry but the modular pi CLI', () => {
  const agent = join(dir, 'preload-entry'); mkdirSync(agent);
  writeFileSync(join(agent, 'models.json'), '{"providers":{"local":{"baseUrl":"http://localhost:1234/v1"}}}');
  writeFileSync(join(agent, 'settings.json'), '{"enabledModels":["local/**"]}');
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent };
  const preload = ['--import', join(root, 'lib/runtime.mjs')];
  for (const entry of [join(PI_PKG, 'dist/bundle/cli.js'), join(root, 'node_modules/.bin/pi')]) {
    const run = spawnSync(process.execPath, [...preload, entry, '--version'], { env, encoding: 'utf8' });
    assert.notEqual(run.status, 0, `${entry} must be refused`);
    assert.match(run.stderr, /modular entry/);
  }
  const ok = spawnSync(process.execPath, [...preload, PI_CLI, '--version'], { env, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  for (const flag of ['-a', '--no-sandbox']) {
    const args = ['--name', '--agent-dir', agent, '--name', flag];
    const run = spawnSync(process.execPath, [...preload, PI_CLI, '--no-approve', ...args, '--version'], { env, encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /requires sandboxing/);
  }
});

// What pi draws, and what it prints to a terminal, is filtered by the same preload.
test('mandatory runtime preload filters what pi draws and prints', () => {
  const agent = join(dir, 'preload-terminal'); mkdirSync(agent);
  writeFileSync(join(agent, 'models.json'), '{"providers":{"local":{"baseUrl":"http://localhost:1234/v1"}}}');
  writeFileSync(join(agent, 'settings.json'), '{"enabledModels":["local/**"]}');
  const before = join(dir, 'terminal.mjs'), after = join(dir, 'drawn.mjs');
  writeFileSync(before, 'process.stdout.isTTY = true;');
  writeFileSync(after, `import { TuiMainScreen, TuiAltScreen } from ${JSON.stringify(join(root, 'node_modules/@earendil-works/pi-tui/dist/index.js'))};
    const attack = 'x\\x1b]52;c;YQ==\\x07y';
    process.stderr.write(new TuiMainScreen({}).prepareLine(attack, 0, new Set()));
    process.stderr.write(new TuiAltScreen({}).applyLineResets([attack])[0]);
    process.stdout.write('<' + attack + '>');`);
  const run = spawnSync(process.execPath, ['--import', before, '--import', join(root, 'lib/runtime.mjs'), '--import', after, PI_CLI, '--version'],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agent }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('<xy>'), JSON.stringify(run.stdout));
  assert.match(run.stderr, /xyxy/);
  assert.doesNotMatch(run.stderr, /\]52;/);
});

// Outside the main screen pi prints too: model names an endpoint chose
// (--list-models), warnings that quote a repository's file, errors. On a
// terminal none of it may carry an escape sequence, whatever the mode.
test('mandatory runtime preload filters what pi prints beside its screen: lists, warnings and errors', () => {
  const agent = join(dir, 'preload-printed'); mkdirSync(agent);
  writeFileSync(join(agent, 'models.json'), '{"providers":{"local":{"baseUrl":"http://localhost:1234/v1"}}}');
  writeFileSync(join(agent, 'settings.json'), '{"enabledModels":["local/**"]}');
  const attack = 'x\\x1b]52;c;YQ==\\x07\\x1b]0;title\\x07\\x1b[2Jy';
  const after = join(dir, 'printed.mjs');
  // Stops before pi starts: only the preload's own work is looked at.
  writeFileSync(after, `const attack = '${attack}';
    process.stdout.write('<out ' + attack + '>\\n'); process.stderr.write('<err ' + attack + '>\\n');
    console.log('<log ' + attack + '>'); console.info('<info %s>', attack); console.error('<error ' + attack + '>'); console.warn(new Error('<warn ' + attack + '>').message);
    console.log({ nested: attack }); console.log(new Error('<thrown ' + attack + '>'));
    process.exit(0);`);
  const run = (/** @type {{stdin: boolean, stdout: boolean, stderr: boolean}} */ tty, /** @type {string[]} */ args) => {
    const before = join(dir, `tty-${Object.values(tty).join('-')}.mjs`);
    writeFileSync(before, `process.stdin.isTTY = ${tty.stdin}; process.stdout.isTTY = ${tty.stdout}; process.stderr.isTTY = ${tty.stderr};`);
    const result = spawnSync(process.execPath, ['--import', before, '--import', join(root, 'lib/runtime.mjs'), '--import', after, PI_CLI, ...args],
      { env: { ...process.env, PI_CODING_AGENT_DIR: agent }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const raw = /\x1b\]52;|\x1b\]0;|\x1b\[2J/;
  const all = { stdin: true, stdout: true, stderr: true };
  // At the keyboard, not the main screen: everything is cleaned.
  for (const args of [['--list-models'], ['--help'], ['--version'], ['--export', 'x.jsonl'], ['-p', 'hi'],
    ['--mode', 'text', '-p', 'hi'], ['--mode', 'text', '--list-models'], ['--mode', 'json', 'hi'], ['--mode', 'rpc']]) {
    const printed = run(all, args);
    assert.doesNotMatch(printed.stdout + printed.stderr, raw, args.join(' '));
    for (const mark of ['<out xy>', '<log xy>', '<info xy>']) assert.ok(printed.stdout.includes(mark), `${args.join(' ')}: ${mark} in ${JSON.stringify(printed.stdout)}`);
    for (const mark of ['<err xy>', '<error xy>', '<warn xy>']) assert.ok(printed.stderr.includes(mark), `${args.join(' ')}: ${mark} in ${JSON.stringify(printed.stderr)}`);
  }
  // The main screen: pi draws on stdout itself (filtered line by line elsewhere),
  // so only its direct writes stay as they are. Warnings and console output are cleaned.
  for (const args of [[], ['--mode', 'text']]) {
    const screen = run(all, args);
    assert.match(screen.stdout, /<out x\x1b\]52;/, 'the screen is drawn through this stream');
    assert.doesNotMatch(screen.stdout.replace(/<out [^\n]*\n/, '') + screen.stderr, raw);
    for (const mark of ['<log xy>', '<info xy>']) assert.ok(screen.stdout.includes(mark), mark);
    for (const mark of ['<err xy>', '<error xy>', '<warn xy>']) assert.ok(screen.stderr.includes(mark), mark);
  }
  assert.doesNotMatch(run({ ...all, stdin: false }, ['--mode', 'text']).stdout, raw);
  // Print mode with the answer sent to a file: warnings still go to the terminal.
  const piped = run({ stdin: true, stdout: false, stderr: true }, ['-p', 'hi']);
  assert.match(piped.stdout, /<out x\x1b\]52;/, 'output for a file or another program is left alone');
  assert.doesNotMatch(piped.stderr, raw);
  // Nothing is a terminal: nothing is changed.
  const files = run({ stdin: false, stdout: false, stderr: false }, ['-p', 'hi']);
  assert.match(files.stdout, /<log x\x1b\]52;/); assert.match(files.stderr, /<error x\x1b\]52;/);
});

test('early Enter queues one message for Pi after init and leaves commands as drafts', async () => {
  const { InteractiveMode } = await import('@earendil-works/pi-coding-agent');
  const interactive = /** @type {any} */ (InteractiveMode);
  const { handleStartupSubmit, getUserInput } = interactive.prototype;
  let draft = '', status = '';
  const ui = {
    pendingUserInputs: [], editor: { setText(/** @type {string} */ text) { draft = text; } },
    showStatus(/** @type {string} */ message) { status = message; },
  };
  handleStartupSubmit.call(ui, 'plain pi');
  assert.equal(draft, 'plain pi');
  assert.deepEqual(ui.pendingUserInputs, []);
  const history = [];
  ui.editor.handleInput = () => { draft = ''; };
  ui.editor.addToHistory = text => history.push(text);
  ui.pionInput = bindStartupEditor(ui.editor, { matches: key => ['\x03', '\x1b'].includes(key) }, ui.showStatus);
  for (const command of [' /mode', '!pwd', '!!pwd', '  ']) {
    ui.editor.onSubmit(command);
    assert.equal(draft, command);
    assert.match(status, /Draft kept/);
    assert.equal(ui.pionInput.queued, false);
  }
  for (const cancel of ['\x03', '\x1b']) {
    ui.editor.onSubmit('withdraw me');
    assert.match(status, /queued/);
    ui.editor.onSubmit('second');
    ui.editor.handleInput(cancel);
    assert.match(status, /cancelled/);
    assert.equal(draft, 'second');
    assert.equal(ui.pionInput.take(), undefined);
    assert.deepEqual(ui.pendingUserInputs, []);
    assert.deepEqual(history, []);
  }
  ui.editor.onSubmit(' hello ');
  ui.pendingUserInputs.push('next');
  assert.equal(await getUserInput.call(ui), 'hello');
  assert.deepEqual(history, ['hello']);
  assert.equal(await getUserInput.call(ui), 'next');
  ui.editor.handleInput('\x03');
  assert.equal(draft, '', 'Pi handles Ctrl+C after startup');
});

test('interactive quit resumes the exact saved chat through Pion only', () => {
  // Run the pinned shutdown path in a child because it calls process.exit().
  const file = join(dir, "user's saved chat.jsonl");
  const agent = join(dir, 'resume-agent');
  mkdirSync(agent);
  writeFileSync(join(agent, 'models.json'), '{"providers":{"test":{"baseUrl":"http://127.0.0.1:1/v1"}}}');
  writeFileSync(join(agent, 'settings.json'), '{"enabledModels":["test/**"]}');
  const quit = (/** @type {Record<string, string>} */ options = {}, /** @type {string[]} */ flags = []) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { SessionManager } from './node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js';
    import { InteractiveMode, formatResumeCommand } from './node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js';
    const saved = SessionManager.open(process.argv[1]);
    saved.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
    assert.equal(formatResumeCommand(saved), undefined); // piped output
    process.stdout.isTTY = true;
    assert.equal(formatResumeCommand(SessionManager.inMemory(process.cwd())), undefined);
    assert.match(formatResumeCommand(saved), /^pi /);
    const path = process.argv[1];
    process.argv.splice(1, 2, process.argv[2], '--api-key', 'hidden', '--exclude-tools', 'powershell,grep');
    await import('./lib/runtime.mjs');
    const unsafe = SessionManager.open(path + '\\nline.jsonl');
    unsafe.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
    assert.equal(formatResumeCommand(unsafe), undefined);
    await InteractiveMode.prototype.shutdown.call({
      sessionManager: saved, stop() {}, themeController: { disableAutoSync() {} },
      ui: { terminal: { drainInput() {} } }, runtimeHost: { dispose() {} },
    });
  `, file, PI_CLI, ...flags], { cwd: root, env: { ...process.env, ...options, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' }, encoding: 'utf8' });
  const result = quit();
  assert.equal(result.status, 0, result.stderr);
  const session = " --session '" + file.replaceAll("'", "'\\''") + "'";
  assert.equal(result.stdout.trim().split('\n').at(-1), "pion --exclude-tools grep" + session);
  assert.doesNotMatch(result.stdout, /hidden|--api-key/);
  for (const [flags, expected] of /** @type {const} */ ([
    [['-nt'], '--no-tools'], [['-nbt', '-t', 'read, find'], "--no-builtin-tools --tools 'read,find'"],
    [['--tools', 'read', '--', '--tools', 'hidden'], '--tools read'],
  ])) {
    const selected = quit({}, [...flags]);
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout.trim().split('\n').at(-1), 'pion ' + expected + ' --exclude-tools grep' + session);
  }
  const limited = quit({ PION_REVIEW: '1', PION_STRICT_SECRETS: '1', PION_ONLY_PROVIDER: 'test', PION_ONLY_MODEL: 'group/a b' },
    ['--tools', 'read,grep,find,ls']);
  assert.equal(limited.status, 0, limited.stderr);
  assert.equal(limited.stdout.trim().split('\n').at(-1),
    "pion --review --exclude-tools grep --strict-secrets --only-provider test --model 'test/group/a b'" + session);
  assert.doesNotMatch(limited.stdout, /hidden|--api-key/);
});

// The preload is what makes the security extensions mandatory. A manifest that
// drops one, or loads the sandbox before the mode it reads, must stop pi.
test('mandatory runtime preload checks extension presence, order and the minimatch pin', async () => {
  const pkg = join(dir, 'tampered');
  cpSync(join(root, 'lib'), join(pkg, 'lib'), { recursive: true });
  cpSync(join(root, 'extensions'), join(pkg, 'extensions'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(pkg, 'node_modules'));
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const listed = manifest.pi.extensions;
  const { checkExtensionManifest } = await import(pathToFileURL(join(pkg, 'lib/extension-check.mjs')).href);
  const write = (extensions, dependencies = manifest.dependencies) =>
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ dependencies, pi: { extensions } }));

  // Exercise the real preload once. Check the other malformed manifests in process.
  write(listed.filter(path => path !== './extensions/files.ts'));
  const dropped = spawnSync(process.execPath, ['--import', join(pkg, 'lib/runtime.mjs'), '-e', '0'], { encoding: 'utf8' });
  assert.notEqual(dropped.status, 0);
  assert.match(dropped.stderr, /mandatory extension files is missing/);

  write(listed.filter(path => path !== './extensions/guard.ts'));
  assert.throws(checkExtensionManifest, /mandatory extension guard is missing/);
  write([...listed, './extensions/extra.ts']);
  assert.throws(checkExtensionManifest, /extension order is invalid/);
  const reversed = [...listed];
  const read = listed.indexOf('./extensions/read-guard.ts'), edit = listed.indexOf('./extensions/write-guard.ts');
  [reversed[read], reversed[edit]] = [reversed[edit], reversed[read]];
  write(reversed);
  assert.throws(checkExtensionManifest, /extension order is invalid/);

  write(listed, { minimatch: '0.0.0' });
  assert.throws(checkExtensionManifest, /pinned minimatch/);
  // Optional UX extensions do not prevent an otherwise safe startup.
  write(listed.filter(path => path !== './extensions/menu-order.ts'));
  checkExtensionManifest();
  write(listed);
  rmSync(join(pkg, 'extensions/menu-order.ts'));
  checkExtensionManifest();
  rmSync(join(pkg, 'extensions/sandbox.ts'));
  assert.throws(checkExtensionManifest, /mandatory extension sandbox is missing/);
});

test('preload refuses a separate minimatch under pi even at the same version', async () => {
  const pkg = join(dir, 'split');
  const matcher = 'node_modules/minimatch/package.json';
  for (const file of ['package.json', 'lib/extension-check.mjs', matcher]) {
    cpSync(join(root, file), join(pkg, file));
  }
  symlinkSync(join(root, 'extensions'), join(pkg, 'extensions'));
  cpSync(join(root, matcher), join(pkg, 'node_modules/@earendil-works/pi-coding-agent', matcher));
  const { checkExtensionManifest } = await import(pathToFileURL(join(pkg, 'lib/extension-check.mjs')).href);
  assert.throws(checkExtensionManifest, /pinned minimatch/);
});
