// One isolated project per test file. Load Pion only after setting HOME and
// the agent directory, then run just the sandbox extension with a fake manager.
import { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

/** @param {'restricted'|'closed'} [mode] */
export async function commandFixture(mode = 'restricted') {
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-commands-')));
  const cwd = join(home, 'Projects/app'), other = join(home, 'Projects/other'), docs = join(home, 'Projects/my docs');
  const agent = join(home, '.pion/agent');
  const previous = process.cwd();
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' };
  const prior = { ...process.env };
  after(() => {
    mock.restoreAll();
    process.chdir(previous);
    for (const key of Object.keys(env)) {
      const value = prior[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  for (const dir of [cwd, other, docs, agent, join(home, '.ssh'), join(cwd, 'sub')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'notes.txt'), 'x');
  process.chdir(cwd);
  Object.assign(process.env, env);

  const { sandboxManager: manager, sandboxState } = await import('../lib/sandbox-state.mjs');
  /** @type {unknown} */
  let runtime;
  const capture = (/** @type {unknown} */ config) => { runtime = config; };
  mock.method(manager, 'initialize', capture);
  mock.method(manager, 'updateConfig', capture);
  mock.method(manager, 'reset', async () => {});
  mock.method(manager, 'wrapWithSandboxArgv', async () => ({ argv: ['/bin/sh', '-c', 'true'], env: {} }));
  mock.method(manager, 'cleanupAfterCommand', () => {});

  const { applyMode } = await import('../lib/mode.mjs');
  const { projectStatePath } = await import('../lib/paths.mjs');
  const { baseProfile } = await import('../lib/profiles.mjs');
  const { discoverAndLoadExtensions } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
  writeFileSync(join(agent, 'sandbox.json'), JSON.stringify(baseProfile('closed')));
  if (mode !== 'closed') applyMode(cwd, mode);
  const loaded = await discoverAndLoadExtensions([join(import.meta.dirname, '..')], cwd, agent);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.find(e => e.path.endsWith('sandbox.ts'));
  assert.ok(extension);
  /** @type {string[]} */
  const notices = [];
  /** @type {string[]} */
  const asked = [];
  /** @type {any} Minimal pi UI. Individual tests supply their own answers. */
  const ctx = { cwd, hasUI: true, ui: {
    notify(/** @type {string} */ text) { notices.push(text); }, setStatus() {},
    theme: { fg: (/** @type {string} */ _, /** @type {string} */ text) => text },
  } };
  for (const handler of extension.handlers.get('session_start') ?? []) await handler({}, ctx);

  /** @param {string} name @param {string} [args] */
  const run = async (name, args = '') => {
    notices.length = asked.length = 0;
    const command = extension.commands.get(name);
    assert.ok(command, name);
    await command.handler(args, ctx);
    return notices.join('\n');
  };
  const saved = (/** @type {string} */ group = 'filesystem') =>
    JSON.parse(readFileSync(projectStatePath(cwd, 'sandbox.json'), 'utf8'))[group];
  return { home, cwd, other, docs, agent, sandboxState, runtime: () => runtime, extension, loaded,
    applyMode, projectStatePath, ctx, notices, asked, run, saved, skip: noClosedHome() };
}
