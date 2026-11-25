// @ts-nocheck -- real pinned extension loading with fake OS initialization.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { noClosedHome, tempOutsideWriteFolders } from './home-fixture.mjs';

const root = join(import.meta.dirname, '..');
const home = realpathSync(mkdtempSync(join(tempOutsideWriteFolders(), 'pion-revoke-')));
const cwd = join(home, 'Projects/app'), gone = join(home, 'Projects/gone'), agent = join(home, '.pion/agent');
for (const dir of [cwd, gone, agent]) mkdirSync(dir, { recursive: true });
const prior = { cwd: process.cwd(), home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR };
process.chdir(cwd);
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = '1';
const load = p => import(pathToFileURL(join(root, p)).href);
const { sandboxManager: manager, sandboxState } = await load('lib/sandbox-state.mjs');
const originals = Object.fromEntries(['initialize', 'reset', 'updateConfig', 'wrapWithSandboxArgv', 'cleanupAfterCommand'].map(name => [name, manager[name]]));
manager.initialize = async () => {}; manager.reset = async () => {}; manager.updateConfig = () => {};
manager.wrapWithSandboxArgv = async () => ({ argv: ['/bin/sh', '-c', 'true'], env: {} });
manager.cleanupAfterCommand = () => {};
const { projectStatePath } = await load('lib/paths.mjs');
const { baseProfile } = await load('lib/profiles.mjs');
const { saveGrant } = await load('lib/exceptions.mjs');
const { discoverAndLoadExtensions } = await load('node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
writeFileSync(join(agent, 'sandbox.json'), JSON.stringify(baseProfile('closed')));
const loaded = await discoverAndLoadExtensions([root], cwd, agent);
const extension = loaded.extensions.find(e => e.path.endsWith('sandbox.ts'));
const notices = [];
const ctx = { cwd, hasUI: true, ui: { notify(text) { notices.push(text); }, setStatus() {}, theme: { fg: (_, s) => s } } };
for (const handler of extension.handlers.get('session_start')) await handler({}, ctx);
after(() => {
  Object.assign(manager, originals);
  process.chdir(prior.cwd);
  for (const [key, value] of [['HOME', prior.home], ['PI_CODING_AGENT_DIR', prior.agent]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(home, { recursive: true, force: true });
});

test('/sandbox-revoke takes a grant back when its path is a link to nowhere by now', { skip: noClosedHome() }, async () => {
  saveGrant(cwd, 'project', 'write', gone);
  sandboxState.allowances.writePaths.push(gone);
  rmSync(gone, { recursive: true });
  symlinkSync(join(home, 'nowhere'), gone);
  await extension.commands.get('sandbox-revoke').handler(`project write ${gone}`, ctx);
  assert.ok(!JSON.parse(readFileSync(projectStatePath(cwd, 'sandbox.json'), 'utf8')).filesystem.allowWrite.includes(gone), notices.join('\n'));
  await extension.commands.get('sandbox-revoke').handler(`session write ${gone}`, ctx);
  assert.ok(!sandboxState.allowances.writePaths.includes(gone));
  assert.match(notices.join('\n'), /Exception removed/);
});
