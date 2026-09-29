import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxState, sandboxManager } from '../lib/sandbox-state.mjs';
import { runSandboxed } from '../lib/sandbox-exec.mjs';

const original = { wrapWithSandboxArgv: sandboxManager.wrapWithSandboxArgv, cleanupAfterCommand: sandboxManager.cleanupAfterCommand };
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
