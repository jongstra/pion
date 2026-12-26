import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkExtensionManifest, PI_CLI } from './extension-check.mjs';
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
import { requireSandbox } from './sandbox-state.mjs';
import { EXCLUDED_TOOLS } from './guard.mjs';
import { enforceNoUpload } from './no-upload.mjs';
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
// A copyable resume command must keep Pion restrictions. Never copy other
// arguments (such as an API key, an attachment, or the user's prompt).
const prefix = ['pion'];
if (process.env.PION_REVIEW === '1') {
  prefix.push('--review');
  const excluded = parsed.excludeTools?.filter(name => !EXCLUDED_TOOLS.includes(name));
  if (excluded?.length) prefix.push('--exclude-tools', excluded.join(','));
}
if (process.env.PION_STRICT_SECRETS === '1') prefix.push('--strict-secrets');
const only = process.env.PION_ONLY_PROVIDER;
if (only && process.env.PION_ONLY_MODEL) prefix.push('--only-provider', only, '--model', only + '/' + process.env.PION_ONLY_MODEL);
Object.defineProperty(InteractiveMode, 'pionLauncher', { value: prefix });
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
