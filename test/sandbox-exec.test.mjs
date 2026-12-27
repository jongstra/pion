import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { commandTempFolder, sandboxState, sandboxManager, requireSandbox, startSandbox, stopSandbox } from '../lib/sandbox-state.mjs';
import { runSandboxed, SandboxTimeoutError } from '../lib/sandbox-exec.mjs';

const original = { wrapWithSandboxArgv: sandboxManager.wrapWithSandboxArgv, cleanupAfterCommand: sandboxManager.cleanupAfterCommand,
  initialize: sandboxManager.initialize, reset: sandboxManager.reset, updateConfig: sandboxManager.updateConfig };
after(() => { Object.assign(sandboxManager, original); sandboxState.ready = false; });
let cleaned = 0;
sandboxManager.cleanupAfterCommand = () => { cleaned++; };
const options = { onData() {} };

test('each successful wrap is cleaned, including synchronous and asynchronous spawn failures', async () => {
  sandboxState.ready = true;
  for (const argv of [[], ['/pion-test-nonexistent-command'], ['/bin/sh', '-c', 'exit 0']]) {
    sandboxManager.wrapWithSandboxArgv = async () => ({ argv, env: {} });
    const before = cleaned;
    if (argv.length === 3) await runSandboxed('ignored', process.cwd(), options);
    else await assert.rejects(() => runSandboxed('ignored', process.cwd(), options));
    assert.equal(cleaned, before + 1);
  }
});

test('a command timeout has a distinct error and cleans up exactly once', async () => {
  sandboxState.ready = true;
  sandboxManager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'sleep 5'], env: {} });
  const before = cleaned;
  await assert.rejects(runSandboxed('ignored', process.cwd(), { ...options, timeout: 0.05 }),
    error => error instanceof SandboxTimeoutError && error.seconds === 0.05 && error.message === 'Command timed out after 0.05s');
  assert.equal(cleaned, before + 1);
});

test('abort during wrapping releases the count; a rejected wrap is not cleaned twice', async () => {
  sandboxState.ready = true;
  const abort = new AbortController();
  sandboxManager.wrapWithSandboxArgv = async () => { abort.abort(); return { argv: ['/bin/sh', '-c', 'exit 99'], env: {} }; };
  const before = cleaned;
  await assert.rejects(() => runSandboxed('ignored', process.cwd(), { ...options, signal: abort.signal }), /abort/i);
  assert.equal(cleaned, before + 1);
  sandboxManager.wrapWithSandboxArgv = async () => { throw new Error('wrap failed'); };
  await assert.rejects(() => runSandboxed('ignored', process.cwd(), options), /wrap failed/);
  assert.equal(cleaned, before + 1);
});

// The runtime tells every command to use /tmp/claude as its temp folder and
// never makes it. Where nothing else made it, Go, Node's os.tmpdir() and
// mktemp fail. Pion makes a folder of its own and names that to the runtime.
test('a command gets a temp folder that exists: one per session, owner only, made again when it is gone', async () => {
  const first = commandTempFolder();
  assert.match(first, /^\/tmp\/pion-/);
  assert.equal(statSync(first).mode & 0o777, 0o700);
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, first, 'the runtime reads its temp folder from this variable');
  assert.equal(commandTempFolder(), first, 'the same folder for the whole session');

  rmSync(first, { recursive: true });
  const second = commandTempFolder();
  assert.notEqual(second, first);
  assert.ok(statSync(second).isDirectory());

  // Something else in its place is not used: a file here, a link elsewhere.
  rmSync(second, { recursive: true });
  writeFileSync(second, 'not a folder');
  const third = commandTempFolder();
  assert.notEqual(third, second);
  rmSync(second);
  rmSync(third, { recursive: true });
  symlinkSync('/tmp', third);
  const fourth = commandTempFolder();
  assert.notEqual(fourth, third, 'a link to another folder is not followed');
  rmSync(third);

  // Every command makes sure of it before the wrapper names it.
  sandboxState.ready = true;
  rmSync(fourth, { recursive: true });
  let seen = '';
  sandboxManager.wrapWithSandboxArgv = async () => { seen = process.env.CLAUDE_CODE_TMPDIR ?? ''; return { argv: ['/bin/sh', '-c', 'exit 0'], env: {} }; };
  await runSandboxed('ignored', process.cwd(), options);
  assert.ok(statSync(seen).isDirectory(), 'there before the command starts');
});

test('stderr can be separated for searches and stays combined for shell tools', async () => {
  sandboxState.ready = true;
  sandboxManager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'printf result; printf diagnostic >&2'], env: {} });
  let output = '', errors = '';
  await runSandboxed('ignored', process.cwd(), {
    onData: chunk => { output += chunk; }, onStderr: chunk => { errors += chunk; },
  });
  assert.equal(output, 'result');
  assert.equal(errors, 'diagnostic');
  output = '';
  await runSandboxed('ignored', process.cwd(), { onData: chunk => { output += chunk; } });
  assert.match(output, /result/);
  assert.match(output, /diagnostic/);
});

test('initialization stays blocked until a real wrapped startup command completes; config updates reuse readiness', async () => {
  sandboxState.ready = false;
  sandboxManager.initialize = async () => {};
  sandboxManager.reset = async () => {};
  sandboxManager.updateConfig = () => {};
  let release = () => {}, wrapping = () => {};
  const held = new Promise(/** @param {(value?:unknown) => void} resolve */ resolve => { release = resolve; });
  const entered = new Promise(/** @param {(value?:unknown) => void} resolve */ resolve => { wrapping = resolve; });
  let wraps = 0;
  sandboxManager.wrapWithSandboxArgv = async (command, shell, _config, signal, cwd) => {
    wraps++;
    assert.equal(command, 'true');
    assert.equal(shell, '/bin/bash');
    assert.equal(cwd, process.cwd());
    assert.ok(signal);
    wrapping(); await held;
    return { argv: ['/bin/sh', '-c', 'exit 0'], env: {} };
  };
  const config = { network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } };
  const warmup = new Promise(resolve => {
    sandboxState.duringProbe = () => resolve(sandboxState.ready);
  });
  const starting = startSandbox(config);
  await entered;
  assert.equal(await warmup, false, 'client import cannot bypass the running probe');
  delete sandboxState.duringProbe;
  assert.throws(requireSandbox, /blocked/);
  await assert.rejects(() => runSandboxed('should not run', process.cwd(), options), /blocked/);
  release(); await starting;
  assert.equal(sandboxState.ready, true);
  assert.equal(sandboxState.failure, '');
  await startSandbox(config);
  assert.equal(wraps, 1, 'grant refreshes do not run redundant probes');
  await stopSandbox();
  await startSandbox(config);
  assert.equal(wraps, 2, 'reinitialization must verify the OS again');
});

test('a failed startup command leaves tools blocked, records the reason and cleans up; retry recovers', async () => {
  const config = { network: { allowedDomains: [], deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } };
  for (const argv of [['/bin/sh', '-c', 'printf "uid_map failed" >&2; exit 7'], ['/pion-nonexistent-program']]) {
    await stopSandbox();
    sandboxManager.wrapWithSandboxArgv = async () => ({ argv, env: {} });
    const before = cleaned;
    await assert.rejects(() => startSandbox(config), /doctor.*sandbox-enable/s);
    assert.equal(sandboxState.ready, false);
    assert.throws(requireSandbox, /blocked/);
    assert.equal(cleaned, before + 1);
    if (argv.length === 3) assert.match(sandboxState.failure, /exited 7: uid_map failed/);
  }
  sandboxManager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'exit 0'], env: {} });
  await startSandbox(config);
  assert.equal(sandboxState.ready, true);
});

test("the proxy never receives open mode's wildcard; it asks Pion about unlisted hosts instead", async () => {
  await stopSandbox();
  /** @type {any[]} */
  const seen = [];
  /** @type {(request: {host: string, port: number}) => Promise<unknown>} */
  let ask = async () => undefined;
  sandboxManager.initialize = async (config, callback, enableLogMonitor) => {
    assert.equal(enableLogMonitor, false);
    seen.push(config);
    ask = /** @type {any} */ (callback);
  };
  sandboxManager.updateConfig = config => { seen.push(config); };
  sandboxManager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'exit 0'], env: {} });
  const config = (/** @type {string[]} */ allowedDomains) =>
    ({ network: { allowedDomains, deniedDomains: [] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } });

  await startSandbox(config(['llm.internal', '*']));
  assert.deepEqual(seen.at(-1).network.allowedDomains, ['llm.internal']);
  assert.equal(await ask({ host: '93.184.216.34', port: 443 }), true, 'open mode reaches public hosts');
  assert.notEqual(await ask({ host: '127.0.0.1', port: 1234 }), true, 'but not this machine');
  assert.notEqual(await ask({ host: 'localhost', port: 1234 }), true);

  await startSandbox(config(['llm.internal']));
  assert.deepEqual(seen.at(-1).network.allowedDomains, ['llm.internal']);
  assert.notEqual(await ask({ host: '93.184.216.34', port: 443 }), true, 'leaving open mode closes the wildcard at once');
  await stopSandbox();
});
