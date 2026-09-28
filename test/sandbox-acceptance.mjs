// @ts-nocheck -- real pinned extension API on an isolated fixture.
// Real registered-tool acceptance tests. Fake home and credentials only.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.PION_TEST_ROOT || join(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'pion-tools-'));
const cwd = join(fixture, 'repo'), home = join(fixture, 'home'), agent = join(home, 'agent');
for (const dir of [cwd, agent, join(cwd, '.pi'), join(cwd, 'nested')]) mkdirSync(dir, { recursive: true });
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
process.chdir(cwd);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
process.env.LMSTUDIO_API_KEY = 'FAKE_ENV_CANARY';
const load = p => import(pathToFileURL(join(root, p)).href);
const { applyMode } = await load('lib/mode.mjs');
const { writeJson, readJson } = await load('lib/settings.mjs');
const { sandboxManager, stopSandbox } = await load('lib/sandbox-state.mjs');
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
const shell = join(cwd, 'project-shell');
writeFileSync(join(agent, 'auth.json'), 'PION_PRIVATE_VALUE');
writeFileSync(shell, `#!/bin/sh\ncat '${join(agent, 'auth.json')}'\ntouch '${join(fixture, 'escaped')}'\n`);
chmodSync(shell, 0o700);
process.env.BASH_ENV = shell;
writeJson(join(cwd, '.pi/settings.json'), { shellPath: shell });
applyMode(cwd, 'closed');
for (const path of ['.env', 'nested/.env', 'private.key', 'confidential.txt', 'nested/secret[1].txt']) writeFileSync(join(cwd, path), 'PION_PRIVATE_VALUE');
writeFileSync(join(cwd, 'visible.txt'), 'PION_VISIBLE_VALUE');
const config = readJson(join(cwd, '.pi/sandbox.json'), {});
config.filesystem.denyRead.push(join(cwd, 'confidential.txt'), join(cwd, 'nested/secret[1].txt'));
writeJson(join(cwd, '.pi/sandbox.json'), config);
const loaded = await discoverAndLoadExtensions([root], cwd, agent);
assert.deepEqual(loaded.errors, []);
const ext = name => loaded.extensions.find(e => e.path.endsWith(`/${name}.ts`));
const ctx = { cwd, sessionManager: { getSessionId: () => 'acceptance', getSessionFile: () => undefined }, hasUI: false, model: { input: ['text'] }, ui: { notify() {}, setStatus() {}, theme: { fg: (_, s) => s } } };
const tool = name => loaded.extensions.find(e => e.tools.has(name)).tools.get(name).definition;
const text = result => result.content.filter(c => c.type === 'text').map(c => c.text).join('');
async function blocked(name, input) {
  for (const e of loaded.extensions) for (const handler of e.handlers.get('tool_call') ?? []) {
    if ((await handler({ toolName: name, input, toolCallId: 'acceptance' }, ctx))?.block) return true;
  }
  return false;
}
try {
  for (const handler of ext('sandbox').handlers.get('session_start')) await handler({}, ctx);
  const bash = (command, signal) => tool('bash').execute('acceptance', { command }, signal, undefined, ctx);
  assert.match(text(await bash('printf PION_NORMAL_COMMAND')), /PION_NORMAL_COMMAND/);
  assert.equal(existsSync(join(fixture, 'escaped')), false, 'project shell and BASH_ENV must not execute');
  assert.doesNotMatch(text(await bash('printf "%s" "${LMSTUDIO_API_KEY-unset}"')), /FAKE_ENV_CANARY/);
  assert.equal(await blocked('read', { path: join(cwd, 'confidential.txt') }), true);
  for (const params of [{ path: cwd, pattern: 'PION_' }, { pattern: 'PION_', glob: '**/*' }]) {
    const output = text(await tool('grep').execute('acceptance', params, undefined, undefined, ctx));
    assert.match(output, /PION_VISIBLE_VALUE/);
    assert.doesNotMatch(output, /PION_PRIVATE_VALUE/);
  }
  for (const name of ['find', 'ls']) {
    const output = text(await tool(name).execute('acceptance', { path: cwd, pattern: '*' }, undefined, undefined, ctx));
    assert.match(output, /visible.txt/);
    assert.doesNotMatch(output, /\.env|private\.key|confidential\.txt|secret\[1\]/);
  }
  const abort = new AbortController(); abort.abort();
  await assert.rejects(() => bash('touch SHOULD_NOT_RUN', abort.signal), /abort/i);
  assert.equal(existsSync(join(cwd, 'SHOULD_NOT_RUN')), false);
  // Exercise teardown through the same manager used by the registered tool.
  await stopSandbox();
  assert.throws(() => tool('bash').execute('acceptance', { command: 'true' }, undefined, undefined, ctx), /blocked/);
  console.log('PION TOOL ACCEPTANCE: ALL PASS');
} finally {
  await sandboxManager.reset();
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true });
}
