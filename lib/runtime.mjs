import { existsSync, readFileSync } from 'node:fs';
const mandatory = ['provider', 'mode', 'search', 'guard', 'read-guard', 'write-guard', 'sandbox'];
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const name of mandatory) {
  if (!manifest.pi.extensions.includes(`./extensions/${name}.ts`) || !existsSync(new URL(`../extensions/${name}.ts`, import.meta.url))) {
    throw new Error(`Pion: mandatory extension ${name} is missing; repair the installation.`);
  }
}
const ordered = manifest.pi.extensions;
if (ordered.indexOf('./extensions/read-guard.ts') > ordered.indexOf('./extensions/write-guard.ts') ||
    ordered.indexOf('./extensions/mode.ts') > ordered.indexOf('./extensions/sandbox.ts')) {
  throw new Error('Pion: mandatory extension order is invalid; repair the installation.');
}
// Pion performs discovery only for configured endpoints; avoid ambient catalog refreshes.
process.env.PI_OFFLINE = '1';
// Mandatory Node preload: hooks swallowed by Pi cannot serve as authorization.
import { ModelRuntime } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import { enforceModelPolicy, loadModelPolicy } from './model-policy.mjs';
import { requireSandbox } from './sandbox-state.mjs';
enforceModelPolicy(ModelRuntime, loadModelPolicy(), requireSandbox);
// Do not preload Pion into Node commands subsequently run by the agent.
const flag = `--import=${import.meta.url}`;
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || '').replace(flag, '').trim();
