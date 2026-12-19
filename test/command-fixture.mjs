// One isolated project per test file. Load Pion only after setting HOME and
// the agent directory, then run just the sandbox extension with a fake manager.
import { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

/** Set up the environment before importing any of Pion. Sessions start
 * separately so tests can create repositories before the initial scan. */
export async function workspaceFixture(project = 'workspace') {
  const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-' + project + '-')));
  const cwd = join(home, 'Projects', project);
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
  for (const dir of [cwd, agent]) mkdirSync(dir, { recursive: true });
  process.chdir(cwd);
  Object.assign(process.env, env);

  const { sandboxManager: manager, sandboxState, startSandbox, stopSandbox } = await import('../lib/sandbox-state.mjs');
  /** @type {unknown} */
  let runtime;
  const capture = (/** @type {unknown} */ config) => { runtime = config; };
  mock.method(manager, 'initialize', capture);
  mock.method(manager, 'updateConfig', capture);
  mock.method(manager, 'reset', async () => {});
  mock.method(manager, 'wrapWithSandboxArgv', async () => ({ argv: ['/bin/sh', '-c', 'true'], env: {} }));
  mock.method(manager, 'cleanupAfterCommand', () => {});

  const { baseProfile } = await import('../lib/profiles.mjs');
  writeFileSync(join(agent, 'sandbox.json'), JSON.stringify(baseProfile('closed')));
  return { home, cwd, agent, sandboxState, startSandbox, stopSandbox, runtime: () => runtime,
    loadCommands: () => loadCommands(cwd, agent), skip: noClosedHome() };
}

/** @param {string} cwd @param {string} agent */
async function loadCommands(cwd, agent) {
  const { discoverAndLoadExtensions } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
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
  const start = async () => {
    for (const handler of extension.handlers.get('session_start') ?? []) await handler({}, ctx);
  };

  /** @param {string} name @param {string} [args] */
  const run = async (name, args = '') => {
    notices.length = asked.length = 0;
    const command = extension.commands.get(name);
    assert.ok(command, name);
    await command.handler(args, ctx);
    return notices.join('\n');
  };
  return { extension, loaded, ctx, notices, asked, start, run };
}

/** @param {'restricted'|'closed'} [mode] */
export async function commandFixture(mode = 'restricted') {
  const fixture = await workspaceFixture('app');
  const { home, cwd } = fixture;
  const other = join(home, 'Projects/other'), docs = join(home, 'Projects/my docs');
  for (const dir of [other, docs, join(home, '.ssh'), join(cwd, 'sub')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'notes.txt'), 'x');
  const { applyMode } = await import('../lib/mode.mjs');
  const { projectStatePath } = await import('../lib/paths.mjs');
  if (mode !== 'closed') applyMode(cwd, mode);
  const session = await fixture.loadCommands();
  await session.start();
  const saved = (/** @type {string} */ group = 'filesystem') =>
    JSON.parse(readFileSync(projectStatePath(cwd, 'sandbox.json'), 'utf8'))[group];
  return { ...fixture, ...session, other, docs, applyMode, projectStatePath, saved };
}
