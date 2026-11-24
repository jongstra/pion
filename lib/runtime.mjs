import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
// The patch below lands on the MODULAR ModelRuntime. pi's bundled CLI
// (dist/bundle/cli.js, the .bin/pi shim) has its own private copy that this
// patch never reaches, so refuse to run under any entry but the modular one.
const modularCli = realpathSync(fileURLToPath(new URL('../node_modules/@earendil-works/pi-coding-agent/dist/cli.js', import.meta.url)));
let entry = '';
try { entry = realpathSync(process.argv[1] || ''); } catch { /* missing entry: refused below */ }
if (entry !== modularCli) {
  throw new Error(`Pion: Pi must start from its modular entry (${modularCli}); refusing to run without model authorization.`);
}
import { ModelRuntime } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js';
import { DefaultResourceLoader } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.js';
import { enforceContextPolicy, linkRefusal } from './context-files.mjs';
import { parseArgs } from '../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js';
import { TuiBase } from '../node_modules/@earendil-works/pi-tui/dist/tui.js';
import { Image } from '../node_modules/@earendil-works/pi-tui/dist/components/image.js';
import { cleanPrintOutput, enforceTerminalPolicy } from './terminal-output.mjs';
import { enforceModelPolicy, loadModelPolicy } from './model-policy.mjs';
import { requireSandbox } from './sandbox-state.mjs';
enforceModelPolicy(ModelRuntime, loadModelPolicy(), requireSandbox);
enforceContextPolicy(DefaultResourceLoader);
enforceTerminalPolicy(TuiBase, Image);
// pi's own test for print mode: asked for, or nobody at the keyboard.
if (parseArgs(process.argv.slice(2)).print || !process.stdin.isTTY) cleanPrintOutput(process.stdout);
// pi reads @file arguments with the user's rights and sends them to the model.
const refusal = process.argv.slice(2).map(arg => linkRefusal(arg, process.cwd())).find(Boolean);
if (refusal) { process.stderr.write(`ERROR: ${refusal}\n`); process.exit(1); }
// Do not preload Pion into Node commands subsequently run by the agent.
const flag = `--import=${import.meta.url}`;
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || '').replace(flag, '').trim();
