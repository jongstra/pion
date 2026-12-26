import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkExtensionManifest, PI_CLI } from './extension-check.mjs';
// Pi's own timings start after Node has already loaded these static imports.
if (process.env.PI_TIMING === '1') process.stderr.write(`Pion child and imports ${Math.round(performance.now())} ms\n`);
checkExtensionManifest();
// Pion performs discovery only for configured endpoints; avoid ambient catalog refreshes.
process.env.PI_OFFLINE = '1';
// Mandatory Node preload: hooks swallowed by Pi cannot serve as authorization.
// Use one entry in every layout. Upstream's .bin/pi has a private copy
// of ModelRuntime the preload cannot patch. The installed shim delegates
// to the modular CLI, but is still reserved for plain pi.
const modularCli = realpathSync(fileURLToPath(new URL(`../${PI_CLI}`, import.meta.url)));
let entry = '';
try { entry = realpathSync(process.argv[1] || ''); } catch { /* missing entry: refused below */ }
if (entry !== modularCli) {
  throw new Error(`Pion: Pi must start from its modular entry (${modularCli}); refusing to run without model authorization.`);
}
import { DefaultResourceLoader, InteractiveMode, ModelRuntime, parseArgs } from '@earendil-works/pi-coding-agent';
import { enforceContextPolicy, linkRefusal } from './context-files.mjs';
import { Image, TuiMainScreen, TuiAltScreen } from '@earendil-works/pi-tui';
import { cleanConsole, cleanPrintOutput, enforceTerminalPolicy } from './terminal-output.mjs';
import { enforceModelPolicy, loadModelPolicy } from './model-policy.mjs';
import { limitRun } from './model-transport.mjs';
import { requireSandbox, sandboxState } from './sandbox-state.mjs';
import { resumeLauncher, sessionRestrictions } from './session-options.mjs';
import { enforceNoUpload } from './no-upload.mjs';
sandboxState.runSignal = limitRun(process.env);
enforceModelPolicy(ModelRuntime, loadModelPolicy(), requireSandbox);
enforceContextPolicy(DefaultResourceLoader);
enforceTerminalPolicy(TuiMainScreen, TuiAltScreen, Image);
enforceNoUpload(InteractiveMode);
// pi draws its screen on stdout only at the keyboard and when nothing else was
// asked for (its own rule, plus the commands that print and exit). There the
// screen is filtered line by line, above. Everything else pi prints is
// filtered here: answers in print mode, --list-models with the names an
// endpoint chose, and on stderr every warning and error, in every mode.
const parsed = parseArgs(process.argv.slice(2));
// A print run needs the client immediately. Overlap its local import with
// the OS probe. Pi still owns client creation and reports any import error.
if (parsed.print || parsed.mode === 'json') {
  sandboxState.duringProbe = () => {
    void import('@earendil-works/pi-ai/api/openai-completions').catch(() => {});
  };
}
Object.defineProperty(InteractiveMode, 'pionLauncher', { value: resumeLauncher(sessionRestrictions(), parsed.excludeTools) });
const screen = process.stdin.isTTY && process.stdout.isTTY && !parsed.print && parsed.mode === undefined &&
  !parsed.help && !parsed.version && parsed.listModels === undefined && parsed.export === undefined;
if (!screen) cleanPrintOutput(process.stdout);
cleanPrintOutput(process.stderr);
cleanConsole(console, process.stdout);
// pi reads @file arguments with the user's rights and sends them to the model.
const refusal = process.argv.slice(2).map(arg => linkRefusal(arg, process.cwd())).find(Boolean);
if (refusal) { process.stderr.write(`ERROR: ${refusal}\n`); process.exit(1); }
// Do not preload Pion into Node commands subsequently run by the agent.
const flag = `--import=${import.meta.url}`;
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || '').replace(flag, '').trim();
